// The PowerSync round trip with a real client, the pinned service and the
// production sync config: offline queues survive a restart, uploads retry
// after an outage, refused changes don't jam the queue, and accounts only
// ever receive their own rows.
import { afterAll, describe, expect, test } from 'bun:test'
import { Worker } from 'node:worker_threads'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  PowerSyncDatabase,
  Schema,
  Table,
  column,
  type AbstractPowerSyncDatabase,
  type PowerSyncBackendConnector
} from '@powersync/node'
import { api, control, createAccount, syncURL, type Account } from './helpers'

const directory = await mkdtemp(join(tmpdir(), 'diald-sync-e2e-'))
const opened: PowerSyncDatabase[] = []
afterAll(async () => {
  for (const database of opened) await database.close().catch(() => {})
  await rm(directory, { recursive: true, force: true })
})

const schema = new Schema({
  profiles: new Table({ display_name: column.text }),
  beans: new Table({
    owner_id: column.text,
    name: column.text,
    roaster: column.text,
    deleted_at: column.text
  }),
  brew_sessions: new Table({
    owner_id: column.text,
    method: column.text,
    title: column.text,
    dose_grams: column.real,
    extraction_seconds: column.integer,
    deleted_at: column.text
  })
})
const open = (name: string) => {
  const database = new PowerSyncDatabase({
    schema,
    database: {
      dbFilename: join(directory, name),
      implementation: { type: 'node:sqlite' },
      openWorker: (_url, options) =>
        new Worker(
          new URL(
            '../scripts/verification/powersync-worker.ts',
            import.meta.url
          ),
          options
        )
    }
  })
  opened.push(database)
  return database
}

/** Mirrors the app's APIConnector: permanent rejections are acknowledged, anything else retries. */
const connector = (
  account: Account,
  rejected: { id: string; code: string }[] = []
): PowerSyncBackendConnector => ({
  fetchCredentials: async () => {
    const response = await api('/api/auth/token', { token: account.token })
    if (!response.ok) throw new Error(`Token returned ${response.status}`)
    return {
      endpoint: syncURL,
      token: ((await response.json()) as { token: string }).token
    }
  },
  uploadData: async (database: AbstractPowerSyncDatabase) => {
    const batch = await database.getCrudBatch()
    if (!batch) return
    for (const entry of batch.crud) {
      const response = await api('/api/sync/upload', {
        token: account.token,
        body: {
          table: entry.table,
          id: entry.id,
          op: entry.op.toLowerCase(),
          data: entry.opData ?? {}
        }
      })
      if (response.status === 422 || response.status === 403)
        rejected.push({
          id: entry.id,
          code: ((await response.json()) as { code: string }).code
        })
      else if (!response.ok)
        throw new Error(`Upload returned ${response.status}`)
    }
    await batch.complete()
  }
})

const waitFor = async (
  what: string,
  check: () => Promise<boolean>,
  ms = 30_000
) => {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (await check()) return
    await Bun.sleep(250)
  }
  throw new Error(`Timed out waiting for ${what}`)
}
const serverHas = async (account: Account, table: string, id: string) =>
  (await api(`/api/data/${table}/${id}`, { token: account.token })).status ===
  200

describe('sync', () => {
  test('a change made offline survives a restart, uploads, and reaches a fresh device', async () => {
    const owner = await createAccount()
    const id = crypto.randomUUID()
    const offline = open('offline.sqlite')
    await offline.execute(
      'insert into beans(id, owner_id, name, roaster) values (?, ?, ?, ?)',
      [id, owner.id, 'Offline bean', 'Test']
    )
    await offline.close()
    const reopened = open('offline.sqlite')
    expect((await reopened.getCrudBatch())?.crud.map((c) => c.id)).toEqual([id])
    await reopened.connect(connector(owner))
    await waitFor('the queued bean to upload', () =>
      serverHas(owner, 'beans', id)
    )
    await waitFor(
      'the queue to drain',
      async () => !(await reopened.getCrudBatch())
    )
    // PowerSync replicates from Postgres asynchronously, so the first
    // checkpoint a fresh device sees may predate the upload.
    const fresh = open('fresh.sqlite')
    await fresh.connect(connector(owner))
    await waitFor(
      'the bean to reach a fresh device',
      async () =>
        !!(await fresh.getOptional('select 1 from beans where id = ?', [id]))
    )
    expect(
      await fresh.getOptional('select name from beans where id = ?', [id])
    ).toEqual({ name: 'Offline bean' })
  })

  test('another account never receives someone else’s rows', async () => {
    const owner = await createAccount()
    const stranger = await createAccount()
    const id = crypto.randomUUID()
    expect(
      (
        await api('/api/sync/upload', {
          token: owner.token,
          body: {
            table: 'beans',
            id,
            op: 'put',
            data: { name: 'Private', roaster: 'R' }
          }
        })
      ).status
    ).toBe(200)
    // Only once the owner's own device has the row is its absence from the
    // stranger's device meaningful.
    const mine = open('owner.sqlite')
    await mine.connect(connector(owner))
    await waitFor(
      'the row to reach the owner',
      async () =>
        !!(await mine.getOptional('select 1 from beans where id = ?', [id]))
    )
    const theirs = open('stranger.sqlite')
    await theirs.connect(connector(stranger))
    await theirs.waitForFirstSync({ signal: AbortSignal.timeout(30_000) })
    expect(await theirs.getAll('select id from beans')).toEqual([])
    expect(
      await theirs.getAll('select id from profiles where id <> ?', [
        stranger.id
      ])
    ).toEqual([])
  })

  test('uploads made during an API outage are kept and retried once it is back', async () => {
    const owner = await createAccount()
    const device = open('outage.sqlite')
    await device.connect(connector(owner))
    await device.waitForFirstSync({ signal: AbortSignal.timeout(30_000) })
    await control('api/stop')
    const id = crypto.randomUUID()
    try {
      await device.execute(
        'insert into beans(id, owner_id, name, roaster) values (?, ?, ?, ?)',
        [id, owner.id, 'During outage', 'Test']
      )
      await Bun.sleep(2_000)
      expect((await device.getCrudBatch())?.crud.map((c) => c.id)).toEqual([id])
    } finally {
      await control('api/start')
    }
    await waitFor(
      'the retried upload',
      () => serverHas(owner, 'beans', id),
      60_000
    )
  })

  test('a refused change is acknowledged, rolled back, and does not block later changes', async () => {
    const owner = await createAccount()
    for (let i = 0; i < 5; i++)
      expect(
        (
          await api('/api/sync/upload', {
            token: owner.token,
            body: {
              table: 'brew_sessions',
              id: crypto.randomUUID(),
              op: 'put',
              data: {
                method: 'espresso',
                dose_grams: 18,
                extraction_seconds: 30
              }
            }
          })
        ).status
      ).toBe(200)
    const rejected: { id: string; code: string }[] = []
    const device = open('rejected.sqlite')
    await device.connect(connector(owner, rejected))
    await device.waitForFirstSync({ signal: AbortSignal.timeout(30_000) })
    const refused = crypto.randomUUID()
    const later = crypto.randomUUID()
    await device.execute(
      'insert into brew_sessions(id, owner_id, method, dose_grams, extraction_seconds) values (?, ?, ?, ?, ?)',
      [refused, owner.id, 'espresso', 18, 30]
    )
    await device.execute(
      'insert into beans(id, owner_id, name, roaster) values (?, ?, ?, ?)',
      [later, owner.id, 'After refusal', 'Test']
    )
    await waitFor('the later change to upload', () =>
      serverHas(owner, 'beans', later)
    )
    // Refused for the free limit, not for being malformed.
    expect(rejected).toEqual([{ id: refused, code: 'DX001' }])
    expect(await serverHas(owner, 'brew_sessions', refused)).toBe(false)
    // PowerSync restores server state: the refused brew disappears locally.
    await waitFor(
      'the refused brew to roll back',
      async () =>
        !(await device.getOptional(
          'select id from brew_sessions where id = ?',
          [refused]
        ))
    )
  })
})
