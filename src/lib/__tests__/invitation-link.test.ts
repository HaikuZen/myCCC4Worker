import { afterEach, expect, it, vi } from 'vitest'
import { EmailService } from '../email-service'

afterEach(() => { vi.restoreAllMocks() })

it.each(['https://example.com', 'https://example.com/'])('builds a working invitation link from %s', async (app_url) => {
  const send = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ id: 'sent' }))
  const service = new EmailService({ from_email: 'a@example.com', from_name: 'App', app_url, provider: 'resend', resend_api_key: 'key' })

  expect(await service.sendInvitationEmail({
    to_email: 'b@example.com', to_name: 'B', inviter_name: 'A', invitation_token: 'abc', role: 'user'
  })).toBe(true)

  const mail = JSON.parse(send.mock.calls[0][1]!.body as string)
  const link = 'https://example.com/accept-invitation?token=abc'
  expect(mail.html).toContain(`href="${link}"`)
  expect(mail.text).toContain(`\n${link}\n`)
})
