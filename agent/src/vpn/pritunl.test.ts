import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Pritunl, attemptsFor, connectionEventsFor, ovpnFiles, parseServerOutput, parseSystemLog } from './pritunl.ts'

const LOG = [
  '[host-1][2026-11-19 08:43:37,120][INFO] Authenticating user',
  '  user_name = "ana@example.com"',
  '  factors   = ["otp"]',
  '[host-1][2026-11-19 08:44:10,500][INFO] Authenticating user',
  '  user_name = "ana@example.com"',
  '[host-1][2026-11-19 08:45:00,001][INFO] Client authentication cached, skipping password',
  '  user_name   = "ana@example.com"',
  '[host-1][2026-11-19 08:50:00,001][INFO] Authenticating user',
  '  user_name = "ana@example.com"',
  '[host-1][2026-11-19 08:50:01,001][INFO] Authenticating user',
  '  user_name = "bruno@example.com"',
]

const OUTPUT = [
  '[host-1] 2026-11-19 08:43:37 ERROR User auth failed "Challenge OTP code"',
  '[host-1] 2026-11-19 08:44:10 COM> SUCCESS: client-auth command succeeded',
  '[host-1] 2026-11-19 08:44:11 User connected user_id=abc123',
  '[host-1] 2026-11-19 08:47:00 abc123/udp6:1.2.3.4:5 [abc123] Inactivity timeout (--ping-restart), restarting',
  '[host-1] 2026-11-19 08:47:00 User disconnected user_id=abc123',
  '[host-1] 2026-11-19 08:47:30 User connected user_id=other',
  '[host-1] 2026-11-19 08:50:02 ERROR User auth failed "Invalid OTP code"',
  'not a log line',
]

test('reads the system log entries with their fields', () => {
  const entries = parseSystemLog(LOG)
  assert.equal(entries.length, 5)
  assert.deepEqual(entries[0], { at: '2026-11-19 08:43:37', message: 'Authenticating user', fields: { user_name: 'ana@example.com', factors: '["otp"]' } })
})

test('matches each sign-in attempt with a refusal close in time', () => {
  const attempts = attemptsFor('ANA@example.com', parseSystemLog(LOG), parseServerOutput(OUTPUT))
  assert.deepEqual(attempts, [
    { at: '2026-11-19 08:43:37', outcome: 'refused', reason: 'Challenge OTP code' },
    { at: '2026-11-19 08:44:10', outcome: 'accepted' },
    { at: '2026-11-19 08:45:00', outcome: 'accepted' },
    { at: '2026-11-19 08:50:00', outcome: 'unclear', reason: 'Invalid OTP code' },
  ])
})

test('lists only the connection events of that profile', () => {
  assert.deepEqual(connectionEventsFor('abc123', parseServerOutput(OUTPUT)), [
    { at: '2026-11-19 08:44:11', event: 'connected' },
    { at: '2026-11-19 08:47:00', event: 'dropped' },
    { at: '2026-11-19 08:47:00', event: 'disconnected' },
  ])
})

const PROFILE_TEXT = 'client\n<key>\nPRIVATE-KEY\n</key>\n'

type TarEntry = { name: string; body: string; type?: string; magic?: string; prefix?: string }

function tarOf(entries: TarEntry[]): Uint8Array<ArrayBuffer> {
  const encoder = new TextEncoder()
  const blocks: Uint8Array[] = []
  for (const entry of entries) {
    const body = encoder.encode(entry.body)
    const header = new Uint8Array(512)
    header.set(encoder.encode(entry.name), 0)
    header.set(encoder.encode(`${body.length.toString(8).padStart(11, '0')}\0`), 124)
    header.set(encoder.encode(entry.type ?? '0'), 156)
    header.set(encoder.encode(entry.magic ?? 'ustar\u000000'), 257)
    if (entry.prefix) header.set(encoder.encode(entry.prefix), 345)
    blocks.push(header, body, new Uint8Array((512 - (body.length % 512)) % 512))
  }
  blocks.push(new Uint8Array(1024))
  const tar = new Uint8Array(blocks.reduce((total, block) => total + block.length, 0))
  let offset = 0
  for (const block of blocks) {
    tar.set(block, offset)
    offset += block.length
  }
  return tar
}

function fakeVpn(calls: string[], user: Record<string, unknown> = { id: 'u2', name: 'bruno', otp_secret: 'OTPSECRET' }) {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    calls.push(`${init?.method ?? 'GET'} ${url.host}${url.pathname}${url.search}`.replace('vpn.internal', ''))
    const json = (body: unknown, cookie?: string) =>
      new Response(JSON.stringify(body), { status: 200, headers: cookie ? { 'set-cookie': `session=${cookie}; Path=/` } : {} })
    if (url.pathname === '/key/KEY2.tar') {
      assert.equal((init?.headers as Record<string, string>).Cookie, undefined)
      return new Response(tarOf([{ name: 'users_bruno_main.ovpn', body: PROFILE_TEXT }]), { status: 200 })
    }
    if (url.pathname === '/auth/session') return json({ authenticated: true }, 's1')
    if (url.pathname === '/state') {
      assert.equal((init?.headers as Record<string, string>).Cookie, 'session=s1')
      return json({ csrf_token: 'c1' })
    }
    assert.equal((init?.headers as Record<string, string>)['Csrf-Token'], 'c1')
    if (url.pathname === '/organization') return json([{ id: 'org1', name: 'users' }])
    if (url.pathname === '/user/org1' && url.search === '?page=0') {
      return json({ page_total: 1, users: [{ id: 'u1', name: 'ana@example.com', email: 'ana@example.com', status: true, servers: [{ name: 'main' }] }] })
    }
    if (url.pathname === '/user/org1' && url.search === '?page=1') {
      return json({ page_total: 1, users: [{ id: 'u2', name: 'bruno', email: 'Bruno@Example.com', disabled: true, pin: true }] })
    }
    if (url.pathname === '/user/org1/u2' && init?.method === 'PUT') return json({ ...JSON.parse(String(init.body)), pin: false })
    if (url.pathname === '/user/org1/u2') return json(user)
    if (url.pathname === '/data/org1/u2') return json({ view_url: '/k/abc', key_url: '/key/KEY2.tar', key_zip_url: '/key/KEY2.zip' })
    if (url.pathname === '/user/org1' && init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as { name: string; email: string; disabled: boolean }
      return json([{ id: 'u3', name: body.name, email: body.email, disabled: body.disabled }])
    }
    return new Response('not found', { status: 404 })
  }) as typeof fetch
}

test('finds a profile by email or name across pages', async () => {
  const calls: string[] = []
  const vpn = new Pritunl({ url: 'https://vpn.internal/', username: 'bot', password: 'pw', fetch: fakeVpn(calls) })
  const [bruno] = await vpn.profilesOf('bruno@example.com')
  assert.equal(bruno.id, 'u2')
  assert.equal(bruno.disabled, true)
  assert.equal((await vpn.profilesOf('ana@example.com'))[0].connected, true)
  assert.deepEqual(await vpn.profilesOf('nobody@example.com'), [])
  assert.equal(calls.filter((call) => call === 'POST /auth/session').length, 1)
  assert.equal(calls.filter((call) => call === 'GET /organization').length, 1)
})

test('the profile kit is the .ovpn from a new link, downloaded with no session, and the code line of the user', async () => {
  const calls: string[] = []
  const vpn = new Pritunl({ url: 'https://vpn.internal/', username: 'bot', password: 'pw', fetch: fakeVpn(calls) })
  const [bruno] = await vpn.profilesOf('bruno@example.com')
  const kit = await vpn.newProfileKit(bruno)
  assert.deepEqual(
    kit.files.map((file) => [file.filename, new TextDecoder().decode(file.data)]),
    [['users_bruno_main.ovpn', PROFILE_TEXT]],
  )
  assert.equal(kit.otpUri, 'otpauth://totp/bruno@users?secret=OTPSECRET&issuer=Pritunl')
  assert.deepEqual(calls.slice(-3), ['GET /user/org1/u2', 'GET /data/org1/u2', 'GET /key/KEY2.tar'])
})

test('without a code secret no new link is made, so the earlier one still works', async () => {
  const calls: string[] = []
  const vpn = new Pritunl({ url: 'https://vpn.internal', username: 'bot', password: 'pw', fetch: fakeVpn(calls, { id: 'u2', name: 'bruno', otp_secret: '' }) })
  const [bruno] = await vpn.profilesOf('bruno@example.com')
  await assert.rejects(vpn.newProfileKit(bruno), /no code secret/)
  assert.equal(calls.some((call) => call.startsWith('GET /data/')), false)
})

test('a failed download says only the status, never the download address', async () => {
  const failing = (async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input).includes('/key/')) return new Response('gone', { status: 404 })
    return fakeVpn([])(input, init)
  }) as typeof fetch
  const vpn = new Pritunl({ url: 'https://vpn.internal', username: 'bot', password: 'pw', fetch: failing })
  const [bruno] = await vpn.profilesOf('bruno@example.com')
  await assert.rejects(vpn.newProfileKit(bruno), (error: Error) => {
    assert.equal(error.message, 'VPN profile download failed (404)')
    return true
  })
})

test('reads every .ovpn of the archive by its own name and skips the rest', () => {
  const tar = tarOf([
    { name: '', body: '30 path=users_ana_second.ovpn\n', type: 'x' },
    { name: 'ignored-short-name', body: 'second' },
    { name: 'notes.txt', body: 'not a profile' },
    { name: 'users_ana_main.ovpn', body: 'main', prefix: 'folder' },
    { name: 'users_ana_old.ovpn', body: 'old', magic: 'ustar  \0', prefix: 'garbage' },
    { name: 'dir.ovpn', body: '', type: '5' },
  ])
  assert.deepEqual(
    ovpnFiles(tar).map((file) => [file.filename, new TextDecoder().decode(file.data)]),
    [
      ['users_ana_second.ovpn', 'second'],
      ['users_ana_main.ovpn', 'main'],
      ['users_ana_old.ovpn', 'old'],
    ],
  )
  assert.deepEqual(ovpnFiles(tar.subarray(0, 700)), [])
})

test('makes a new profile named by the email in the configured group and finds it afterwards', async () => {
  const calls: string[] = []
  const vpn = new Pritunl({ url: 'https://vpn.internal', username: 'bot', password: 'pw', newProfileOrg: 'users', fetch: fakeVpn(calls) })
  assert.equal(vpn.canCreateProfiles(), true)
  await vpn.profilesOf('ana@example.com')
  const { profile: created, created: made } = await vpn.createProfile(' Carla@Example.com ')
  assert.equal(made, true)
  assert.deepEqual([created.id, created.name, created.email, created.orgId, created.disabled], ['u3', 'carla@example.com', 'carla@example.com', 'org1', false])
  await vpn.profilesOf('ana@example.com')
  assert.equal(calls.filter((call) => call === 'GET /user/org1?page=0').length, 3)
})

test('two requests at the same time make a single profile', async () => {
  const calls: string[] = []
  const vpn = new Pritunl({ url: 'https://vpn.internal', username: 'bot', password: 'pw', newProfileOrg: 'users', fetch: fakeVpn(calls) })
  const [first, second] = await Promise.all([vpn.createProfile('carla@example.com'), vpn.createProfile('Carla@Example.com')])
  assert.equal(first, second)
  assert.equal(calls.filter((call) => call === 'POST /user/org1').length, 1)
})

test('a profile that shows up before the creation is used instead of a new one, unless it is disabled', async () => {
  const calls: string[] = []
  const vpn = new Pritunl({ url: 'https://vpn.internal', username: 'bot', password: 'pw', newProfileOrg: 'users', fetch: fakeVpn(calls) })
  const found = await vpn.createProfile('ana@example.com')
  assert.deepEqual([found.created, found.profile.id], [false, 'u1'])
  await assert.rejects(vpn.createProfile('bruno@example.com'), /disabled/)
  assert.equal(calls.some((call) => call.startsWith('POST /user/')), false)
})

test('makes no profile without a group, or when the group does not exist', async () => {
  const none = new Pritunl({ url: 'https://vpn.internal', username: 'bot', password: 'pw', fetch: fakeVpn([]) })
  assert.equal(none.canCreateProfiles(), false)
  await assert.rejects(none.createProfile('carla@example.com'), /no VPN group/)
  const calls: string[] = []
  const missing = new Pritunl({ url: 'https://vpn.internal', username: 'bot', password: 'pw', newProfileOrg: 'contractors', fetch: fakeVpn(calls) })
  await assert.rejects(missing.createProfile('carla@example.com'), /not found/)
  assert.equal(calls.some((call) => call.startsWith('POST /user/')), false)
})

test('reads whether a profile asks for a PIN and removes it by sending the whole user back with an empty PIN', async () => {
  const calls: string[] = []
  const bodies: Record<string, unknown>[] = []
  const http = fakeVpn(calls, { id: 'u2', name: 'bruno', email: 'Bruno@Example.com', pin: true, groups: ['sales'], disabled: false })
  const watched = (async (input: string | URL | Request, init?: RequestInit) => {
    if (init?.method === 'PUT') bodies.push(JSON.parse(String(init.body)))
    return http(input, init)
  }) as typeof fetch
  const vpn = new Pritunl({ url: 'https://vpn.internal/', username: 'bot', password: 'pw', fetch: watched })
  const [bruno] = await vpn.profilesOf('bruno@example.com')
  assert.equal(bruno.hasPin, true)
  assert.equal((await vpn.profilesOf('ana@example.com'))[0].hasPin, false)
  await vpn.removePin(bruno)
  assert.ok(calls.includes('PUT /user/org1/u2'))
  assert.deepEqual(bodies, [{ id: 'u2', name: 'bruno', email: 'Bruno@Example.com', pin: '', groups: ['sales'], disabled: false }])
  await vpn.profilesOf('bruno@example.com')
  assert.equal(calls.filter((call) => call === 'GET /user/org1?page=0').length, 2)
})
