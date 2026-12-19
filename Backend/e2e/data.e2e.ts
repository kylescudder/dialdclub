// Beans, brews and the free extraction limit through the real upload route.
import { describe, expect, test } from 'bun:test'
import { api, createAccount, database, upload } from './helpers'

const read = async (token: string, table: string, id: string) => {
  const response = await api(`/api/data/${table}/${id}`, { token })
  return {
    status: response.status,
    row:
      response.status === 200
        ? ((await response.json()) as Record<string, unknown>)
        : undefined
  }
}
const brew = (id: string, data: object = {}) => ({
  table: 'brew_sessions',
  id,
  op: 'put',
  data: { method: 'espresso', dose_grams: 18, extraction_seconds: 30, ...data }
})

describe('beans', () => {
  test('a bean can be added, edited and removed, leaving a tombstone', async () => {
    const { token } = await createAccount()
    const id = crypto.randomUUID()
    expect(
      (
        await upload(token, {
          table: 'beans',
          id,
          op: 'put',
          data: { name: 'Gesha', roaster: 'Roaster A' }
        })
      ).status
    ).toBe(200)
    expect(
      (
        await upload(token, {
          table: 'beans',
          id,
          op: 'patch',
          data: { origin: 'Panama', roaster: 'Roaster B' }
        })
      ).status
    ).toBe(200)
    const edited = await read(token, 'beans', id)
    expect(edited.row).toMatchObject({
      name: 'Gesha',
      roaster: 'Roaster B',
      origin: 'Panama',
      deleted_at: null
    })
    expect(
      (await upload(token, { table: 'beans', id, op: 'delete' })).status
    ).toBe(200)
    expect((await read(token, 'beans', id)).row?.deleted_at).toBeTruthy()
  })

  test('invalid changes are refused and leave nothing behind', async () => {
    const { token } = await createAccount()
    const id = crypto.randomUUID()
    const cases = [
      {
        table: 'beans',
        id,
        op: 'put',
        data: { name: 'X', roaster: 'Y', price: 12 }
      },
      {
        table: 'beans',
        id: 'not-a-uuid',
        op: 'put',
        data: { name: 'X', roaster: 'Y' }
      },
      { table: 'auth_user', id, op: 'put', data: {} },
      { table: 'beans', id, op: 'truncate', data: {} }
    ]
    for (const change of cases)
      expect((await upload(token, change)).status).toBe(422)
    expect((await read(token, 'beans', id)).status).toBe(404)
    // Editing or removing a bean that was never created is refused too.
    expect(
      (
        await upload(token, {
          table: 'beans',
          id,
          op: 'patch',
          data: { name: 'Ghost' }
        })
      ).status
    ).toBe(403)
  })
})

describe('another account’s data', () => {
  test('cannot be read, edited or removed, and ownership cannot be spoofed', async () => {
    const owner = await createAccount()
    const stranger = await createAccount()
    const id = crypto.randomUUID()
    expect(
      (await upload(owner.token, brew(id, { title: 'Mine' }))).status
    ).toBe(200)
    expect((await read(stranger.token, 'brew_sessions', id)).status).toBe(404)
    expect(
      (
        await upload(stranger.token, {
          table: 'brew_sessions',
          id,
          op: 'patch',
          data: { title: 'Stolen' }
        })
      ).status
    ).toBe(403)
    expect(
      (
        await upload(stranger.token, {
          table: 'brew_sessions',
          id,
          op: 'delete'
        })
      ).status
    ).toBe(403)
    const spoofed = crypto.randomUUID()
    expect(
      (
        await upload(stranger.token, {
          table: 'beans',
          id: spoofed,
          op: 'put',
          data: { owner_id: owner.id, name: 'Planted', roaster: 'R' }
        })
      ).status
    ).toBe(403)
    expect(
      (
        await upload(stranger.token, {
          table: 'profiles',
          id: owner.id,
          op: 'patch',
          data: { display_name: 'Hijacked' }
        })
      ).status
    ).toBe(403)
    const mine = await read(owner.token, 'brew_sessions', id)
    expect(mine.row).toMatchObject({ title: 'Mine', deleted_at: null })
    expect((await read(owner.token, 'beans', spoofed)).status).toBe(404)
  })
})

describe('the free extraction limit', () => {
  test('five brews are accepted, the sixth is refused, and edits still work', async () => {
    const { token } = await createAccount()
    const ids = Array.from({ length: 6 }, () => crypto.randomUUID())
    for (const id of ids.slice(0, 5))
      expect((await upload(token, brew(id))).status).toBe(200)
    const sixth = await upload(token, brew(ids[5]!))
    expect(sixth.status).toBe(422)
    expect(((await sixth.json()) as { code: string }).code).toBe('DX001')
    expect(
      (
        await upload(token, {
          table: 'brew_sessions',
          id: ids[0]!,
          op: 'patch',
          data: { rating: 5 }
        })
      ).status
    ).toBe(200)
    // Removing a brew never gives back an allowance.
    expect(
      (
        await upload(token, {
          table: 'brew_sessions',
          id: ids[1]!,
          op: 'delete'
        })
      ).status
    ).toBe(200)
    expect((await upload(token, brew(crypto.randomUUID()))).status).toBe(422)
    const status = await api('/api/extractions/status', { token })
    expect(await status.json()).toEqual({
      lifetime_count: 5,
      free_limit: 5,
      has_verified_entitlement: false
    })
  })
})

describe('profile name', () => {
  test('fills an empty display name once and never overwrites it', async () => {
    const account = await createAccount()
    const me = async () =>
      (
        (await (await api('/api/me', { token: account.token })).json()) as {
          display_name: string | null
        }
      ).display_name
    // Sign-up copies its name into the profile; clear it to start empty.
    await database.query(
      'update profiles set display_name = null where id = $1',
      [account.id]
    )
    expect(await me()).toBeNull()
    expect(
      (
        await api('/api/profile/name', {
          token: account.token,
          body: { name: 'First Name' }
        })
      ).status
    ).toBe(200)
    expect(await me()).toBe('First Name')
    expect(
      (
        await api('/api/profile/name', {
          token: account.token,
          body: { name: 'Second Name' }
        })
      ).status
    ).toBe(200)
    expect(await me()).toBe('First Name')
    expect(
      (
        await api('/api/profile/name', {
          token: account.token,
          body: { name: '   ' }
        })
      ).status
    ).toBe(400)
  })
})
