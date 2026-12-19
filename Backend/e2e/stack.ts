// A disposable copy of the production backend: PostgreSQL provisioned the way
// Herman provisions it, the production API artifact (`bun run build`, then
// `dist/index.js`) and the pinned PowerSync container with the real service
// and sync configuration.
// Only Brevo is replaced, at its HTTP boundary. Every resource is removed by
// `stop()`, which the runner calls even when a step fails.
import { Pool } from 'pg'
import { spawn, type Subprocess } from 'bun'
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deploymentConfig, identifier } from '../scripts/config'
import {
  provisionDatabases,
  provisionRoles,
  provisionSync
} from '../scripts/provision'
import { migrateDeployment } from '../scripts/infra-migrations'
import { migrateApplication } from '../db/application'
import { connectDatabase } from '../src/database'
import { startBrevoFixture } from './brevo-fixture'

const backend = new URL('..', import.meta.url).pathname
// Homebrew PostgreSQL refuses to start without a locale in a bare shell.
const postgresEnv = { ...process.env, LC_ALL: 'C' }

export async function freePort() {
  return await new Promise<number>((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number }
      server.close(() => resolve(port))
    })
  })
}

const secret = () => crypto.randomUUID().replaceAll('-', '')

async function run(command: string[], env = postgresEnv) {
  const child = spawn(command, { env, stdout: 'pipe', stderr: 'pipe' })
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited
  ])
  if (code !== 0)
    throw new Error(`${command[0]} exited ${code}: ${(err || out).trim()}`)
  return out.trim()
}

async function waitFor(
  what: string,
  check: () => Promise<boolean>,
  ms: number
) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (await check().catch(() => false)) return
    await Bun.sleep(250)
  }
  throw new Error(`Timed out waiting for ${what}`)
}

/** A container's output, both streams, for error messages. */
async function containerLogs(name: string) {
  return run(['sh', '-c', `docker logs ${name} 2>&1`]).catch(String)
}

async function powerSyncImage() {
  const compose = await readFile(
    join(backend, 'deploy/compose.shared.yaml'),
    'utf8'
  )
  const image = compose.match(
    /image:\s*(journeyapps\/powersync-service@sha256:[0-9a-f]{64})/
  )?.[1]
  if (!image)
    throw new Error('Pinned PowerSync image not found in compose.shared.yaml')
  return image
}

export type Stack = Awaited<ReturnType<typeof startStack>>

export async function startStack({ logDirectory }: { logDirectory: string }) {
  const config = await deploymentConfig()
  const work = await mkdtemp(join(tmpdir(), `${config.project}-e2e-`))
  const cleanup: (() => Promise<unknown>)[] = []
  const stop = async () => {
    for (const step of cleanup.reverse()) await step().catch(() => {})
    cleanup.length = 0
  }
  await mkdir(logDirectory, { recursive: true })
  try {
    const docker = Bun.which('docker')
      ? await run(['docker', 'info', '--format', '{{.ServerVersion}}']).catch(
          () => ''
        )
      : ''
    if (!docker) throw new Error('Docker is required for the PowerSync service')
    const id = config.project + '-e2e-' + secret().slice(0, 8)
    const superuserSecret = secret()

    // PostgreSQL: Homebrew initdb on macOS, the CI image elsewhere.
    const mode =
      process.env.E2E_POSTGRES ??
      (process.platform === 'darwin' && Bun.which('initdb')
        ? 'initdb'
        : 'docker')
    const pgPort = await freePort()
    let syncHost: string
    let network: string | undefined
    if (mode === 'initdb') {
      const data = join(work, 'pgdata')
      const pwfile = join(work, 'pwfile')
      await writeFile(pwfile, superuserSecret, { mode: 0o600 })
      await run([
        'initdb',
        '-D',
        data,
        '-U',
        'postgres',
        '--auth-local=trust',
        '--auth-host=scram-sha-256',
        '--pwfile',
        pwfile
      ])
      await rm(pwfile)
      await run([
        'pg_ctl',
        '-D',
        data,
        '-l',
        join(logDirectory, 'postgres.log'),
        '-w',
        'start',
        '-o',
        `-p ${pgPort} -c listen_addresses=127.0.0.1 -c unix_socket_directories='${work}' -c wal_level=logical -c max_connections=100 -c fsync=off`
      ])
      cleanup.push(() => run(['pg_ctl', '-D', data, '-m', 'immediate', 'stop']))
      // Colima, Docker Desktop and OrbStack route host-gateway to host loopback.
      syncHost = `host.docker.internal:${pgPort}`
    } else {
      network = id
      await run(['docker', 'network', 'create', network])
      cleanup.push(() => run(['docker', 'network', 'rm', network!]))
      await run([
        'docker',
        'run',
        '-d',
        '--name',
        id + '-postgres',
        '--network',
        network,
        '--network-alias',
        'postgres',
        '-p',
        `127.0.0.1:${pgPort}:5432`,
        '-e',
        `POSTGRES_PASSWORD=${superuserSecret}`,
        'postgres:18.6-alpine',
        '-c',
        'wal_level=logical',
        '-c',
        'fsync=off'
      ])
      cleanup.push(() => run(['docker', 'rm', '-f', id + '-postgres']))
      syncHost = 'postgres:5432'
    }
    const serverURL = (
      user: string,
      credential: string,
      database: string,
      host = `127.0.0.1:${pgPort}`
    ) => {
      const url = new URL(`postgresql://${host}/${database}`)
      url.username = user
      url.password = credential
      return url.href
    }
    const admin = new Pool({
      connectionString: serverURL('postgres', superuserSecret, 'postgres'),
      max: 1
    })
    cleanup.push(() => admin.end())
    await waitFor(
      'PostgreSQL',
      async () => (await admin.query('select 1')).rowCount === 1,
      60_000
    )

    // Herman's platform tool: owner and runtime logins, then the database.
    const platformRuntime = config.database + '_runtime'
    const roleSecrets: Record<string, string> = {}
    for (const role of [config.ownerRole, platformRuntime]) {
      await admin.query(
        `create role ${identifier(role)} login nosuperuser nocreatedb nocreaterole noreplication nobypassrls noinherit connection limit 8`
      )
    }
    await admin.query(
      `create database ${identifier(config.database)} owner ${identifier(config.ownerRole)}`
    )
    await admin.query(
      `revoke all on database ${identifier(config.database)} from public`
    )
    await admin.query(
      `grant connect on database ${identifier(config.database)} to ${identifier(config.ownerRole)}, ${identifier(platformRuntime)}`
    )
    const appAdmin = new Pool({
      connectionString: serverURL('postgres', superuserSecret, config.database),
      max: 2
    })
    cleanup.push(() => appAdmin.end())
    for (const statement of [
      'revoke all on schema public from public',
      `alter schema public owner to ${identifier(config.ownerRole)}`,
      `grant usage on schema public to ${identifier(platformRuntime)}`,
      `alter default privileges for role ${identifier(config.ownerRole)} in schema public grant select, insert, update, delete on tables to ${identifier(platformRuntime)}`,
      `alter default privileges for role ${identifier(config.ownerRole)} in schema public grant usage, select on sequences to ${identifier(platformRuntime)}`,
      `alter default privileges for role ${identifier(config.ownerRole)} revoke execute on functions from public`
    ])
      await appAdmin.query(statement)

    // The documented DBA steps: storage database, roles, migrations, sync.
    const adminClient = await admin.connect()
    try {
      await provisionDatabases(adminClient, config)
    } finally {
      adminClient.release()
    }
    const roleClient = await appAdmin.connect()
    try {
      await provisionRoles(roleClient, config)
    } finally {
      roleClient.release()
    }
    const ownerURL = new URL(
      serverURL('postgres', superuserSecret, config.database)
    )
    ownerURL.searchParams.set('options', `-c role=${config.ownerRole}`)
    const migration = connectDatabase(ownerURL.href)
    try {
      await migrateDeployment(migration.db, migration.pool, migrateApplication)
    } finally {
      await migration.pool.end()
    }
    const syncClient = await appAdmin.connect()
    try {
      await provisionSync(syncClient, config)
    } finally {
      syncClient.release()
    }
    for (const role of [
      config.runtimeRole,
      config.syncRole,
      config.syncStorageRole
    ]) {
      roleSecrets[role] = secret()
      await admin.query(
        `alter role ${identifier(role)} password '${roleSecrets[role]}'`
      )
    }

    // The recovery verifier publishes a fresh lease every five minutes and the
    // guard fences writes once it is ten minutes old; mirror that cadence.
    const publishLease = () =>
      appAdmin.query(
        "insert into recovery_lease values (1, clock_timestamp(), clock_timestamp(), 'e2e-fixture') on conflict (id) do update set snapshot_started_at = excluded.snapshot_started_at, verified_at = excluded.verified_at, snapshot_id = excluded.snapshot_id"
      )
    await publishLease()
    const lease = setInterval(
      () => void publishLease().catch(() => {}),
      240_000
    )
    cleanup.push(async () => clearInterval(lease))

    const brevo = startBrevoFixture()
    cleanup.push(async () => brevo.stop())

    const apiPort = await freePort()
    const syncPort = await freePort()
    const apiURL = `http://127.0.0.1:${apiPort}`
    const syncURL = `http://127.0.0.1:${syncPort}`
    const runtimeURL = new URL(
      serverURL(
        config.runtimeRole,
        roleSecrets[config.runtimeRole]!,
        config.database
      )
    )
    runtimeURL.searchParams.set(
      'options',
      `-c role=${config.runtimeDefaultRole}`
    )
    const spoolDirectory = join(work, 'notifications')
    await mkdir(spoolDirectory, { mode: 0o700 })
    const apiLog = Bun.file(join(logDirectory, 'api.log'))
    // Stable across restarts, like the protected api.env on Herman.
    const authSecret = secret() + secret()
    // The production artifact, built exactly as the Dockerfile builds it, so
    // bundling breakage fails here rather than on Herman.
    const build = spawn(['bun', 'run', 'build'], {
      cwd: backend,
      stdout: apiLog,
      stderr: apiLog
    })
    if ((await build.exited) !== 0)
      throw new Error('bun run build failed; see api.log')
    let api: Subprocess | undefined
    const startAPI = async () => {
      api = spawn(['bun', 'dist/index.js'], {
        cwd: backend,
        stdout: apiLog,
        stderr: apiLog,
        env: {
          PATH: process.env.PATH,
          NODE_ENV: 'test',
          PORT: String(apiPort),
          DATABASE_URL: runtimeURL.href,
          BETTER_AUTH_URL: apiURL,
          BETTER_AUTH_SECRET: authSecret,
          POWERSYNC_URL: syncURL,
          BREVO_API_KEY: 'e2e-fixture',
          BREVO_API_URL: brevo.url,
          AUTH_EMAIL_FROM: 'e2e@example.test',
          AUTH_EMAIL_DAILY_LIMIT: '300',
          APPLE_APP_ID: '1',
          APPLE_ENVIRONMENTS: 'Sandbox',
          APPLE_CLIENT_ID: 'e2e.invalid',
          APPLE_CLIENT_SECRET: 'e2e-unused',
          GOOGLE_CLIENT_ID: 'e2e.invalid',
          GOOGLE_CLIENT_SECRET: 'e2e-unused',
          NOTIFICATION_SPOOL: spoolDirectory
        }
      })
      await waitFor(
        'API readiness',
        async () => (await fetch(apiURL + '/health/ready')).ok,
        30_000
      )
    }
    const stopAPI = async () => {
      api?.kill('SIGTERM')
      await api?.exited
      api = undefined
    }
    // Register before starting, so a failed readiness wait still tears down.
    cleanup.push(stopAPI)
    await startAPI()

    const syncName = id + '-sync'
    const adminToken = secret()
    const image = await powerSyncImage()
    const startSync = async () => {
      const configFolder = join(backend, 'deploy/powersync')
      await run([
        'docker',
        'run',
        '-d',
        '--name',
        syncName,
        ...(network ? ['--network', network] : []),
        '--add-host',
        'host.docker.internal:host-gateway',
        '-p',
        `127.0.0.1:${syncPort}:8080`,
        '-v',
        `${configFolder}:/config:ro`,
        '-e',
        'POWERSYNC_CONFIG_PATH=/config/service.yaml',
        '-e',
        `PS_DATA_SOURCE_URI=${serverURL(config.syncRole, roleSecrets[config.syncRole]!, config.database, syncHost)}`,
        '-e',
        `PS_STORAGE_SOURCE_URI=${serverURL(config.syncStorageRole, roleSecrets[config.syncStorageRole]!, config.syncStorageDatabase, syncHost)}`,
        '-e',
        `PS_JWKS_URL=http://host.docker.internal:${apiPort}/api/auth/jwks`,
        '-e',
        `PS_JWT_AUDIENCE=${syncURL}`,
        '-e',
        `PS_ADMIN_TOKEN=${adminToken}`,
        image,
        'start',
        '-r',
        'unified'
      ])
      // Colima and some Docker setups share only the home folder, so a checkout
      // elsewhere mounts an empty /config and the service never goes live.
      // `docker cp` reads the mount without needing tools in the image.
      await run([
        'docker',
        'cp',
        `${syncName}:/config/service.yaml`,
        '-'
      ]).catch(async (error: Error) => {
        const logs = await containerLogs(syncName)
        throw new Error(
          `Docker cannot see ${configFolder}; share that folder with Docker (Colima shares only the home folder). ${error.message}\n${logs}`
        )
      })
      await waitFor(
        'PowerSync liveness',
        async () => (await fetch(syncURL + '/probes/liveness')).ok,
        120_000
      ).catch(async (error: Error) => {
        // Say why, e.g. an image built for another CPU ("exec format error").
        const logs = await containerLogs(syncName)
        throw new Error(`${error.message}\n${logs}`)
      })
      // Live comes before initial replication; until that finishes, new rows
      // are not streamed.
      await waitFor(
        'PowerSync initial replication',
        async () => {
          const response = await fetch(syncURL + '/api/admin/v1/diagnostics', {
            method: 'POST',
            headers: {
              authorization: `Bearer ${adminToken}`,
              'content-type': 'application/json'
            },
            body: '{}'
          })
          if (!response.ok) return false
          const { data } = (await response.json()) as {
            data?: {
              active_sync_rules?: {
                connections?: { initial_replication_done?: boolean }[]
              }
            }
          }
          const connections = data?.active_sync_rules?.connections ?? []
          return (
            connections.length > 0 &&
            connections.every((c) => c.initial_replication_done === true)
          )
        },
        120_000
      )
    }
    const stopSync = async () => {
      await run(['docker', 'logs', syncName]).then(
        (logs) =>
          writeFile(join(logDirectory, 'powersync.log'), logs, { flag: 'a' }),
        () => {}
      )
      await run(['docker', 'rm', '-f', syncName]).catch(() => {})
    }
    cleanup.push(stopSync)
    await startSync()

    return {
      apiURL,
      syncURL,
      brevoURL: brevo.url,
      /** Superuser URL of the app database, for assertions and fixtures only. */
      databaseURL: serverURL('postgres', superuserSecret, config.database),
      startAPI,
      stopAPI,
      startSync,
      stopSync,
      stop: async () => {
        await stop()
        await rm(work, { recursive: true, force: true })
      }
    }
  } catch (error) {
    await stop()
    await rm(work, { recursive: true, force: true })
    throw error
  }
}
