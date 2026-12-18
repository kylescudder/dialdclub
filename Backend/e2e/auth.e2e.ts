// Sign-in, sessions and signed-out access against the running API.
import { describe, expect, test } from 'bun:test'
import { api, createAccount, database, signIn } from './helpers'

describe('signing in', () => {
  test('a confirmed account signs in and reaches its own profile', async () => {
    const account = await createAccount()
    const me = await api('/api/me', { token: account.token })
    expect(me.status).toBe(200)
    expect(((await me.json()) as { id: string }).id).toBe(account.id)
  })

  test('a wrong password is rejected without issuing a session', async () => {
    const account = await createAccount()
    const response = await api('/api/auth/sign-in/email', {
      body: { email: account.email, password: account.password + '-wrong' }
    })
    expect(response.status).toBe(401)
    expect(response.headers.get('set-auth-token')).toBeNull()
  })

  test('an unconfirmed account cannot sign in', async () => {
    const account = await createAccount({ verify: false })
    const response = await api('/api/auth/sign-in/email', {
      body: { email: account.email, password: account.password }
    })
    expect(response.status).toBe(403)
    expect(response.headers.get('set-auth-token')).toBeNull()
  })
})

describe('sessions', () => {
  test('signing out revokes the bearer session on the server', async () => {
    const account = await createAccount()
    const out = await api('/api/auth/sign-out', {
      token: account.token,
      body: {}
    })
    expect(out.status).toBe(200)
    expect((await api('/api/me', { token: account.token })).status).toBe(401)
    // Signing in again issues a new, working session.
    const again = await signIn(account.email, account.password)
    expect(again.token).not.toBe(account.token)
  })

  test('an expired session is refused', async () => {
    const account = await createAccount()
    await database.query(
      "update auth_session set expires_at = now() - interval '1 minute' where user_id = $1",
      [account.id]
    )
    expect((await api('/api/me', { token: account.token })).status).toBe(401)
  })

  test('a malformed or unknown bearer token is refused', async () => {
    for (const token of ['not-a-session', crypto.randomUUID() + '.forged'])
      expect((await api('/api/me', { token })).status).toBe(401)
  })

  test('a sync token is issued only to a signed-in account', async () => {
    const account = await createAccount()
    const issued = await api('/api/auth/token', { token: account.token })
    expect(issued.status).toBe(200)
    expect(((await issued.json()) as { token: string }).token).toBeTruthy()
    expect((await api('/api/auth/token')).status).toBe(401)
  })
})

describe('signed-out access', () => {
  const id = crypto.randomUUID()
  const routes: [string, string, unknown?][] = [
    ['GET', '/api/me'],
    ['DELETE', '/api/account'],
    ['POST', '/api/profile/name', { name: 'Nobody' }],
    ['GET', '/api/extractions/status'],
    ['POST', '/api/sync/upload', { table: 'beans', id, op: 'put', data: {} }],
    ['POST', '/api/iap/transactions', { signedTransactionInfo: 'x' }],
    ['POST', '/api/devices', { apns_token: 'a'.repeat(64) }],
    ['DELETE', '/api/devices', { apns_token: 'a'.repeat(64) }],
    ['GET', '/api/data/beans/' + id]
  ]
  for (const [method, path, body] of routes)
    test(`${method} ${path} requires a signed-in account`, async () => {
      const response = await api(path, { method, body })
      expect(response.status).toBe(401)
      expect(((await response.json()) as { code: string }).code).toBe('DX002')
    })
})

describe('deleting an account', () => {
  test('removes the account, its data and its session, and nobody else’s', async () => {
    const owner = await createAccount()
    const other = await createAccount()
    const bean = crypto.randomUUID()
    expect(
      (
        await api('/api/sync/upload', {
          token: owner.token,
          body: {
            table: 'beans',
            id: bean,
            op: 'put',
            data: { name: 'Doomed', roaster: 'R' }
          }
        })
      ).status
    ).toBe(200)
    expect(
      (await api('/api/account', { token: owner.token, method: 'DELETE' }))
        .status
    ).toBe(200)
    expect((await api('/api/me', { token: owner.token })).status).toBe(401)
    expect(
      (await database.query('select 1 from beans where id = $1', [bean]))
        .rowCount
    ).toBe(0)
    expect((await api('/api/me', { token: other.token })).status).toBe(200)
  })
})
