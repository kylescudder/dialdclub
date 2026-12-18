// Shared helpers for the `*.e2e.ts` suites. They talk to the running stack
// over HTTP exactly as the app does; the database pool is for assertions.
import { Pool } from 'pg'
import { linkFrom, type CapturedMail } from './brevo-fixture'

function required(name: string) {
  const value = process.env[name]
  if (!value)
    throw new Error(`${name} is missing; run through \`bun run test:stack\``)
  return value
}

export const apiURL = required('E2E_API_URL')
export const syncURL = required('E2E_SYNC_URL')
const brevoURL = required('E2E_BREVO_URL')
export const database = new Pool({
  connectionString: required('E2E_DATABASE_URL'),
  max: 2
})

let address = 0
export async function api(
  path: string,
  {
    token,
    body,
    method
  }: { token?: string; body?: unknown; method?: string } = {}
) {
  return fetch(apiURL + path, {
    method: method ?? (body === undefined ? 'GET' : 'POST'),
    redirect: 'manual',
    headers: {
      // Cloudflare's client address, so per-address auth limits stay per test.
      'cf-connecting-ip': `198.51.100.${(++address % 250) + 1}`,
      origin: apiURL,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(token ? { authorization: 'Bearer ' + token } : {})
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  })
}

export async function mailTo(email: string) {
  for (let attempt = 0; attempt < 40; attempt++) {
    const mail = (await (
      await fetch(`${brevoURL}/__messages?to=${encodeURIComponent(email)}`)
    ).json()) as CapturedMail[]
    if (mail.length) return mail
    await Bun.sleep(100)
  }
  throw new Error('No email was delivered to the Brevo fixture')
}

export type Account = {
  email: string
  password: string
  token: string
  id: string
}

/** Sign up, follow the emailed confirmation link, then sign in, as a person would. */
export async function createAccount({ verify = true } = {}): Promise<Account> {
  const email = `e2e-${crypto.randomUUID()}@example.test`
  const password = crypto.randomUUID()
  const signUp = await api('/api/auth/sign-up/email', {
    body: { email, password, name: 'E2E', callbackURL: 'diald://auth-callback' }
  })
  if (signUp.status !== 200)
    throw new Error(`Sign-up returned ${signUp.status}`)
  const [confirmation] = await mailTo(email)
  if (!verify) return { email, password, token: '', id: '' }
  const confirmed = await fetch(linkFrom(confirmation!), { redirect: 'manual' })
  if (![200, 302].includes(confirmed.status))
    throw new Error(`Confirmation returned ${confirmed.status}`)
  return { email, password, ...(await signIn(email, password)) }
}

export async function signIn(email: string, password: string) {
  const response = await api('/api/auth/sign-in/email', {
    body: { email, password }
  })
  const token = response.headers.get('set-auth-token')
  if (response.status !== 200 || !token)
    throw new Error(`Sign-in returned ${response.status}`)
  const me = await api('/api/me', { token })
  if (me.status !== 200) throw new Error(`/api/me returned ${me.status}`)
  return { token, id: ((await me.json()) as { id: string }).id }
}

export async function upload(
  token: string,
  change: { table: string; id: string; op: string; data?: object }
) {
  return api('/api/sync/upload', { token, body: change })
}

export async function control(
  action: 'sync/stop' | 'sync/start' | 'api/stop' | 'api/start'
) {
  const response = await fetch(`${required('E2E_CONTROL_URL')}/${action}`, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + required('E2E_CONTROL_TOKEN') }
  })
  if (response.status !== 204)
    throw new Error(`Control ${action} returned ${response.status}`)
}
