// Loopback stand-in for Brevo's transactional email API, the only outbound
// provider the end-to-end stack replaces. The API under test still renders,
// budgets and sends each message itself; this only receives the HTTP call.
export type CapturedMail = { to: string; subject: string; html: string }

export function startBrevoFixture() {
  const messages: CapturedMail[] = []
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      if (request.method === 'POST' && url.pathname === '/v3/smtp/email') {
        if (!request.headers.get('api-key'))
          return Response.json({ code: 'unauthorized' }, { status: 401 })
        const body = (await request.json()) as {
          to: { email: string }[]
          subject: string
          htmlContent: string
        }
        for (const { email } of body.to)
          messages.push({
            to: email.toLowerCase(),
            subject: body.subject,
            html: body.htmlContent
          })
        return Response.json(
          { messageId: crypto.randomUUID() },
          { status: 201 }
        )
      }
      // Test-only read-back, served on loopback by the fixture, never the API.
      if (request.method === 'GET' && url.pathname === '/__messages') {
        const to = url.searchParams.get('to')?.toLowerCase()
        return Response.json(messages.filter((m) => !to || m.to === to))
      }
      return new Response('Not found', { status: 404 })
    }
  })
  return {
    url: `http://127.0.0.1:${server.port}`,
    messages,
    stop: () => server.stop(true)
  }
}

/** The single link in a captured message, as the recipient would follow it. */
export function linkFrom(mail: CapturedMail) {
  const match = mail.html.match(/href="([^"]+)"/)
  if (!match) throw new Error('Captured email has no link')
  return match[1]!.replaceAll('&amp;', '&')
}
