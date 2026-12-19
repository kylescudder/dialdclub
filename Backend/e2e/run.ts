// `bun run test:stack` (backend journeys) and `bun run test:ios-e2e` (native
// journeys): start the disposable backend stack, run the end-to-end suites
// against it, check their results, and always tear everything down.
//   --ios       also run the native DialdE2E UI tests in a fresh simulator
//   --ios-only  skip the backend suites (the stack still starts)
import { spawn } from 'bun'
import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { startStack } from './stack'

// The fewest tests each suite must run; raise them when adding journeys.
const BACKEND_E2E_TESTS = 26
const IOS_E2E_TESTS = 4

const backend = new URL('..', import.meta.url).pathname
const repository = join(backend, '..')
const artifacts = join(backend, 'artifacts/e2e')
const args = new Set(process.argv.slice(2))
const ios = args.has('--ios') || args.has('--ios-only')
const backendSuites = !args.has('--ios-only')

await rm(artifacts, { recursive: true, force: true })
await mkdir(artifacts, { recursive: true })

const stack = await startStack({ logDirectory: artifacts })
let stopping: Promise<void> | undefined
const stop = () => (stopping ??= stack.stop())
for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.on(signal, () => void stop().then(() => process.exit(130)))

// Lets a test stop and restart services to prove offline queues and retries.
// It lives in this runner on loopback, never in the application.
const controlToken = crypto.randomUUID()
const control = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(request) {
    if (request.headers.get('authorization') !== 'Bearer ' + controlToken)
      return new Response('Forbidden', { status: 403 })
    const action = new URL(request.url).pathname
    if (action === '/sync/stop') await stack.stopSync()
    else if (action === '/sync/start') await stack.startSync()
    else if (action === '/api/stop') await stack.stopAPI()
    else if (action === '/api/start') await stack.startAPI()
    else return new Response('Not found', { status: 404 })
    return new Response(null, { status: 204 })
  }
})

const sqlite =
  process.env.POWERSYNC_SQLITE_LIBRARY ??
  (process.platform === 'darwin'
    ? [
        '/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib',
        '/usr/local/opt/sqlite/lib/libsqlite3.dylib'
      ].find((path) => Bun.file(path).size > 0)
    : undefined)
const env: Record<string, string | undefined> = {
  ...process.env,
  E2E_API_URL: stack.apiURL,
  E2E_SYNC_URL: stack.syncURL,
  E2E_BREVO_URL: stack.brevoURL,
  E2E_DATABASE_URL: stack.databaseURL,
  E2E_CONTROL_URL: `http://127.0.0.1:${control.port}`,
  E2E_CONTROL_TOKEN: controlToken,
  ...(sqlite ? { POWERSYNC_SQLITE_LIBRARY: sqlite } : {})
}

async function step(name: string, command: string[], cwd = backend) {
  console.log(`\n▶ ${name}`)
  const child = spawn(command, {
    cwd,
    env,
    stdout: 'inherit',
    stderr: 'inherit'
  })
  const code = await child.exited
  if (code !== 0) throw new Error(`${name} failed (exit ${code})`)
}

let failed = false
try {
  if (backendSuites) {
    const report = join(artifacts, 'backend-e2e.xml')
    const files = [...new Bun.Glob('e2e/*.e2e.ts').scanSync(backend)]
      .sort()
      .map((f) => './' + f)
    try {
      await step('Backend end-to-end tests', [
        'bun',
        'test',
        '--timeout',
        '60000',
        '--reporter=junit',
        `--reporter-outfile=${report}`,
        ...files
      ])
    } finally {
      await step('Check backend results', [
        'bun',
        '../Scripts/e2e/verify-test-results.ts',
        '--minimum',
        String(BACKEND_E2E_TESTS),
        report
      ])
    }
  }
  if (ios) {
    // Throwaway accounts made through real sign-up and email confirmation.
    // Credentials reach the UI tests only through this child's environment.
    Object.assign(process.env, env)
    const { api, createAccount, upload, database } = await import('./helpers')
    const accounts = {
      AUTH: await createAccount(),
      SESSION: await createAccount(),
      BEAN: await createAccount(),
      QUOTA: await createAccount()
    }
    const beanName = 'E2E bean ' + crypto.randomUUID().slice(0, 8)
    for (let n = 1; n <= 4; n++) {
      const seeded = await upload(accounts.QUOTA.token, {
        table: 'brew_sessions',
        id: crypto.randomUUID(),
        op: 'put',
        data: {
          title: `Seeded brew ${n}`,
          method: 'espresso',
          dose_grams: 18,
          extraction_seconds: 30,
          brewed_at: new Date(Date.now() - n * 60_000).toISOString()
        }
      })
      if (seeded.status !== 200)
        throw new Error(`Seeding brew ${n} returned ${seeded.status}`)
    }
    // End the harness's own sessions, so every session left afterwards
    // was made by the app.
    for (const account of Object.values(accounts)) {
      const out = await api('/api/auth/sign-out', {
        token: account.token,
        body: {}
      })
      if (out.status !== 200)
        throw new Error(`Signing out the harness returned ${out.status}`)
    }
    for (const [name, account] of Object.entries(accounts)) {
      env[`TEST_RUNNER_E2E_${name}_EMAIL`] = account.email
      env[`TEST_RUNNER_E2E_${name}_PASSWORD`] = account.password
    }
    env.TEST_RUNNER_E2E_BEAN_NAME = beanName
    await step(
      'Native end-to-end tests',
      ['sh', 'Scripts/e2e/run-ios.sh', artifacts],
      repository
    )
    // What the device did must have reached the server.
    const sessions = await database.query(
      'select count(*)::int as n from auth_session where user_id = $1',
      [accounts.SESSION.id]
    )
    // The auth journey stays signed in, so the app's session must be there.
    const kept = await database.query(
      'select count(*)::int as n from auth_session where user_id = $1',
      [accounts.AUTH.id]
    )
    const bean = await database.query(
      'select owner_id, deleted_at from beans where name = $1',
      [beanName]
    )
    const quota = await database.query(
      'select lifetime_count::int as lifetime_count from extraction_creation_quotas where user_id = $1',
      [accounts.QUOTA.id]
    )
    const sixth = await database.query(
      "select 1 from brew_sessions where owner_id = $1 and title = 'Sixth brew'",
      [accounts.QUOTA.id]
    )
    const problems = [
      sessions.rows[0].n !== 0 &&
        'signing out in the app left a server session',
      kept.rows[0].n !== 1 &&
        `expected the app's one session for the auth account, found ${kept.rows[0].n}`,
      bean.rowCount !== 1 &&
        `expected one synced bean named ${beanName}, found ${bean.rowCount}`,
      bean.rows[0] &&
        bean.rows[0].owner_id !== accounts.BEAN.id &&
        'the synced bean belongs to another account',
      bean.rows[0] &&
        !bean.rows[0].deleted_at &&
        'removing the bean in the app did not reach the server',
      Number(quota.rows[0]?.lifetime_count) !== 5 &&
        `expected 5 lifetime brews, found ${quota.rows[0]?.lifetime_count}`,
      sixth.rowCount !== 0 && 'a brew over the free limit reached the server'
    ].filter(Boolean)
    await database.end()
    if (problems.length)
      throw new Error(
        'Server state after the native journeys: ' + problems.join('; ')
      )
    console.log('✔ Server state matches the native journeys')
    await step(
      'Check native results',
      [
        'bun',
        'Scripts/e2e/verify-xcresult.ts',
        '--minimum',
        String(IOS_E2E_TESTS),
        '--bundle',
        'DialdUITests',
        join(artifacts, 'DialdE2E.xcresult')
      ],
      repository
    )
  }
} catch (error) {
  failed = true
  console.error(`\n✖ ${(error as Error).message}. Logs: ${artifacts}`)
} finally {
  control.stop(true)
  await stop()
}
process.exit(failed ? 1 : 0)
