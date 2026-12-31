import assert from 'node:assert/strict'
import { test } from 'node:test'
import { signInSearchTerm, ZeroTrust } from './zero-trust.ts'

test('the sign-in search uses the longest plain run of the email, since the filter refuses dots and @', () => {
  assert.equal(signInSearchTerm('Amaya.Castellano@example.com'), 'castellano')
  assert.equal(signInSearchTerm('ana@example.com'), 'ana')
  assert.equal(signInSearchTerm('jo.li@example.com'), '')
  assert.equal(signInSearchTerm('@example.com'), '')
})

test('signInsOf keeps only the exact person, even when the search matches others', async () => {
  const asked: URL[] = []
  const zeroTrust = new ZeroTrust({
    accountId: 'acc',
    token: 'tok',
    team: 'acme',
    seatLimit: 50,
    fetch: (async (url: URL) => {
      asked.push(url)
      return new Response(
        JSON.stringify({
          success: true,
          result: [
            { user_email: 'ana.silva@example.com', app_domain: 'tools.example.com', allowed: false, created_at: '2026-11-19T10:49:00Z', ip_address: '2001:db8::1' },
            { user_email: 'mariana.silva@example.com', app_domain: 'tools.example.com', allowed: true, created_at: '2026-11-19T10:40:00Z', ip_address: '203.0.113.9' },
          ],
        }),
      )
    }) as typeof fetch,
  })
  const result = await zeroTrust.signInsOf('Ana.Silva@example.com', new Date('2026-11-18T11:00:00Z'))
  assert.deepEqual(result, { signIns: [{ app: 'tools.example.com', allowed: false, at: '2026-11-19T10:49:00Z', ip: '2001:db8::1' }], complete: true })
  assert.equal(asked.length, 1)
  assert.equal(asked[0].pathname, '/client/v4/accounts/acc/access/logs/access_requests')
  assert.equal(asked[0].searchParams.get('email'), 'silva')
  assert.equal(asked[0].searchParams.get('emailOp'), 'contains')
  assert.equal(asked[0].searchParams.get('since'), '2026-11-18T11:00:00.000Z')
})

test('signInsOf walks the pages until one comes back short, and says when it stopped early', async () => {
  const pages: string[] = []
  const full = Array.from({ length: 200 }, (_, index) => ({
    user_email: index === 0 ? 'jo.li@example.com' : 'other@example.com',
    app_domain: 'tools.example.com',
    allowed: false,
    created_at: '2026-11-19T10:00:00Z',
    ip_address: '2001:db8::1',
  }))
  const zeroTrust = new ZeroTrust({
    accountId: 'acc',
    token: 'tok',
    team: 'acme',
    seatLimit: 50,
    fetch: (async (url: URL) => {
      pages.push(url.searchParams.get('page') ?? '')
      assert.equal(url.searchParams.get('email'), null)
      return new Response(JSON.stringify({ success: true, result: full }))
    }) as typeof fetch,
  })
  const result = await zeroTrust.signInsOf('jo.li@example.com', new Date('2026-11-18T11:00:00Z'))
  assert.equal(result.complete, false)
  assert.equal(result.signIns.length, 10)
  assert.deepEqual(pages, ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10'])
})

test('vpnTools keeps the tools a VPN opens, says which VPN and whether Pritunl asks for a sign-in, and skips open paths', async () => {
  const pages: string[] = []
  const posture = { device_posture: { integration_uid: 'p1' } }
  const company = [{ email_domain: { domain: 'example.com' } }]
  const zeroTrust = new ZeroTrust({
    accountId: 'acc',
    token: 'tok',
    team: 'acme',
    seatLimit: 50,
    fetch: (async (url: URL) => {
      pages.push(`${url.pathname}?${url.searchParams.get('page')}`)
      return new Response(
        JSON.stringify({
          success: true,
          result: [
            {
              name: 'Deploys',
              domain: 'deploy.example.dev',
              type: 'self_hosted',
              policies: [
                { decision: 'allow', include: company, require: [posture] },
                { decision: 'allow', include: company, require: [{ ip: { ip: '203.0.113.9/32' } }] },
                { decision: 'non_identity', include: [{ service_token: { token_id: 't' } }], require: [] },
              ],
            },
            {
              name: 'Wiki',
              domain: 'wiki.example.com',
              type: 'self_hosted',
              policies: [
                { decision: 'allow', include: company, require: [posture] },
                { decision: 'bypass', include: [{ ip: { ip: '203.0.113.9/32' } }], require: [] },
              ],
            },
            {
              name: 'IT panel',
              domain: 'it.example.com',
              type: 'self_hosted',
              policies: [{ decision: 'allow', include: [{ email: { email: 'op@example.com' } }], require: [posture] }],
            },
            {
              name: 'Payroll',
              domain: 'payroll.example.com',
              type: 'self_hosted',
              policies: [{ decision: 'allow', include: company, require: [posture, { group: { id: 'finance' } }] }],
            },
            { name: 'Webhooks', domain: 'deploy.example.dev/api/deploy', type: 'self_hosted', policies: [{ decision: 'bypass', include: [{ everyone: {} }], require: [] }] },
            { name: 'Office only', domain: 'office.example.com', type: 'self_hosted', policies: [{ decision: 'allow', include: company, require: [{ ip: { ip: '198.51.100.1/32' } }] }] },
            { name: 'Blocked', domain: 'api.example.com/internal', type: 'self_hosted', policies: [{ decision: 'deny', include: [{ everyone: {} }], require: [] }] },
            { name: 'Finance DB', domain: 'db.example.dev', type: 'self_hosted', policies: [{ decision: 'allow', include: [{ email: { email: 'fin@example.com' } }], require: [] }] },
          ],
        }),
      )
    }) as typeof fetch,
  })
  assert.deepEqual(await zeroTrust.vpnTools(['203.0.113.9']), [
    { name: 'Deploys', address: 'deploy.example.dev', cloudflareOne: true, pritunl: 'sign-in', somePeopleOnly: false },
    { name: 'IT panel', address: 'it.example.com', cloudflareOne: true, pritunl: null, somePeopleOnly: true },
    { name: 'Payroll', address: 'payroll.example.com', cloudflareOne: true, pritunl: null, somePeopleOnly: true },
    { name: 'Wiki', address: 'wiki.example.com', cloudflareOne: true, pritunl: 'no sign-in', somePeopleOnly: false },
  ])
  assert.deepEqual(pages, ['/client/v4/accounts/acc/access/apps?1'])
})
