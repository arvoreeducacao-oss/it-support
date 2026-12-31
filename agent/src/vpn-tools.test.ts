import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Audit, listAudit } from './audit.ts'
import type { OutgoingFile } from './requester.ts'
import { setLocale } from './i18n.ts'
import { qrPng } from './installer-tool.ts'
import { openStore } from './store.ts'
import type { Pritunl, VpnProfile } from './vpn/pritunl.ts'
import type { ZeroTrust } from './vpn/zero-trust.ts'
import { VPN_BRIEF, vpnServicesFromEnv, vpnTools } from './vpn-tools.ts'

setLocale('pt-BR')

const PROFILE: VpnProfile = { orgId: 'o', orgName: 'users', id: 'u1', name: 'ana@example.com', email: 'ana@example.com', disabled: false, connected: false, hasPin: false, servers: ['main'] }

const OVPN = new TextEncoder().encode('client\n<key>\nPRIVATE-KEY\n</key>\n')
const OTP_URI = 'otpauth://totp/ana%40example.com@users?secret=OTPSECRET&issuer=Pritunl'
const SECRETS = /PRIVATE-KEY|OTPSECRET|otpauth|vpn\.example\.com|\/k\/|\/key\//

type Upload = { text: string; files: OutgoingFile[] }

function fakePritunl(profiles: VpnProfile[], links: string[] = [], created: string[] = [], creatable = false, kitError?: Error, pinsRemoved: string[] = [], pinError?: Error) {
  return {
    removePin: async (profile: VpnProfile) => {
      if (pinError) throw pinError
      pinsRemoved.push(profile.id)
    },
    profilesOf: async (email: string) => profiles.filter((profile) => profile.email === email),
    canCreateProfiles: () => creatable,
    createProfile: async (email: string) => {
      created.push(email)
      return { profile: { ...PROFILE, id: 'u9', name: email, email }, created: true }
    },
    newProfileKit: async () => {
      links.push('made')
      if (kitError) throw kitError
      return { files: [{ filename: 'users_ana@example.com_main.ovpn', data: OVPN }], otpUri: OTP_URI }
    },
    servers: async () => [{ name: 'main', online: true, usersOnline: 3 }],
    activity: async () => ({
      since: '2026-11-19 06:00:00',
      attempts: [{ at: '2026-11-19 08:43:37', outcome: 'refused' as const, reason: 'Challenge OTP code' }],
      events: [{ at: '2026-11-19 08:47:00', event: 'dropped' as const }],
    }),
  } as unknown as Pritunl
}

const SIGN_INS = [
  { app: 'tools.example.com', allowed: false, at: '2026-11-19T10:49:00Z', ip: '2001:db8::1' },
  { app: 'tools.example.com', allowed: false, at: '2026-11-19T10:27:00Z', ip: '2001:db8::1' },
  { app: 'books.example.com', allowed: true, at: '2026-11-19T10:29:00Z', ip: '203.0.113.9' },
  { app: 'tools.example.com', allowed: true, at: '2026-11-19T10:55:00Z', ip: '203.0.113.9' },
]

function fakeZeroTrust(used: number, hasSeat = false) {
  return {
    signInsOf: async () => ({ signIns: SIGN_INS, complete: true }),
    team: 'acme',
    devicesOf: async () => [
      { id: 'd1', name: 'LAPTOP-1', type: 'windows', clientVersion: '2026.8', lastSeenAt: '2026-11-19T10:58:00Z' },
      { id: 'd2', name: 'iPhone', type: 'ios', clientVersion: '2026.8', lastSeenAt: '2026-11-17T10:00:00Z' },
    ],
    liveStatus: async (id: string) => (id === 'd1' ? { status: 'connected', mode: 'warp+doh' } : null),
    seats: async () => ({ used, limit: 50, hasSeat }),
    vpnTools: async () => [
      { name: 'Deploys', address: 'deploy.example.dev', cloudflareOne: true, pritunl: 'sign-in', somePeopleOnly: false },
      { name: 'IT panel', address: 'it.example.com', cloudflareOne: true, pritunl: 'sign-in', somePeopleOnly: true },
      { name: 'Wiki', address: 'wiki.example.com', cloudflareOne: true, pritunl: 'no sign-in', somePeopleOnly: false },
    ],
  } as unknown as ZeroTrust
}

type SetupOptions = {
  profiles?: VpnProfile[]
  used?: number
  privateChat?: boolean
  email?: string | null
  hasSeat?: boolean
  area?: string | null
  creatable?: boolean
  domains?: string[]
  leftCompany?: boolean
  kitError?: Error
  pinError?: Error
  upload?: ((text: string, files: OutgoingFile[]) => Promise<void>) | null
  otherEmails?: string[] | Error
}

function setup(options: SetupOptions = {}) {
  const store = openStore(':memory:')
  const replies: string[] = []
  const uploads: Upload[] = []
  const links: string[] = []
  const created: string[] = []
  const pinsRemoved: string[] = []
  const upload = async (text: string, files: OutgoingFile[]) => {
    uploads.push({ text, files })
  }
  const tools = vpnTools({
    pritunl: fakePritunl(options.profiles ?? [PROFILE], links, created, options.creatable, options.kitError, pinsRemoved, options.pinError),
    zeroTrust: fakeZeroTrust(options.used ?? 10, options.hasSeat),
    downloadUrl: 'https://download.example.com',
    email: options.email === undefined ? 'Ana@Example.com' : options.email,
    otherEmails:
      options.otherEmails === undefined
        ? undefined
        : async () => {
            if (options.otherEmails instanceof Error) throw options.otherEmails
            return options.otherEmails ?? []
          },
    privateChat: options.privateChat ?? true,
    actor: 'U1',
    area: options.area,
    leftCompany: options.leftCompany,
    newProfileDomains: options.domains,
    audit: new Audit(store, 'slack'),
    reply: async (text) => {
      replies.push(text)
    },
    replyWithFiles: options.upload === null ? undefined : (options.upload ?? upload),
    now: () => new Date('2026-11-19T11:00:00Z'),
    exitIps: ['203.0.113.9'],
  })
  const run = (name: string, input: unknown = {}) => (tools[name].execute as (input: unknown, options: unknown) => Promise<string>)(input, {})
  return { store, replies, uploads, links, created, pinsRemoved, run, tools }
}

test('check_vpn reports the profile, refused codes, drops and the Cloudflare devices of the person only', async () => {
  const { run, store } = setup()
  const report = await run('check_vpn')
  assert.match(report, /ana@example\.com/)
  assert.match(report, /enabled, not connected right now/)
  assert.match(report, /refused "Challenge OTP code"/)
  assert.match(report, /dropped/)
  assert.match(report, /main online \(3 connected\)/)
  assert.match(report, /LAPTOP-1 \(windows, app 2026\.8\): connected right now \(warp\+doh\), last seen 2 min ago/)
  assert.match(report, /iPhone \(ios, app 2026\.8\): no live status in the last 10 minutes/)
  assert.doesNotMatch(report, /UTC/)
  assert.ok(listAudit(store).some((event) => event.action === 'vpn check' && event.detail === 'ana@example.com'))
})

test('check_vpn shows each refused sign-in to a tool and whether it came through the VPN', async () => {
  const { run } = setup()
  const report = await run('check_vpn')
  assert.match(report, /tools\.example\.com: REFUSED 2x, latest .*, from outside the Pritunl VPN, over IPv6; allowed 1x, latest .*, through the Pritunl VPN/)
  assert.match(report, /books\.example\.com: allowed 1x, latest .*, through the Pritunl VPN/)
  assert.ok(report.indexOf('tools.example.com') < report.indexOf('books.example.com'))
  assert.doesNotMatch(report, /2001:db8/)
})

test('without a known exit address the sign-ins only say IPv4 or IPv6', async () => {
  const store = openStore(':memory:')
  const tools = vpnTools({
    pritunl: null,
    zeroTrust: fakeZeroTrust(10),
    downloadUrl: 'https://download.example.com',
    email: 'ana@example.com',
    privateChat: true,
    actor: 'U1',
    audit: new Audit(store, 'slack'),
    reply: async () => undefined,
    now: () => new Date('2026-11-19T11:00:00Z'),
  })
  const report = await (tools.check_vpn.execute as (input: unknown, options: unknown) => Promise<string>)({}, {})
  assert.match(report, /books\.example\.com: allowed 1x, latest .*, over IPv4/)
  assert.doesNotMatch(report, /Pritunl VPN/)
})

test('send_vpn_link posts the .ovpn and the QR of the code line as files in the private chat, with no link', async () => {
  const { run, replies, uploads, store } = setup()
  const answer = await run('send_vpn_link', { reason: 'code_refused' })
  assert.match(answer, /Posted the profile files/)
  assert.equal(replies.length, 0)
  assert.equal(uploads.length, 1)
  const [ovpn, qr] = uploads[0].files
  assert.equal(ovpn.filename, 'users_ana@example.com_main.ovpn')
  assert.deepEqual(ovpn.data, OVPN)
  assert.equal(ovpn.altText, undefined)
  assert.equal(qr.filename, 'vpn-code.png')
  assert.deepEqual(qr.data, await qrPng(OTP_URI))
  assert.equal(qr.title, 'Código QR da VPN')
  assert.match(uploads[0].text, /apague as linhas antigas da VPN/)
  assert.match(uploads[0].text, /leia o código QR desta mensagem por dentro do app/)
  assert.match(uploads[0].text, /\*Import\*.*arquivo \.ovpn desta mensagem/)
  assert.match(uploads[0].text, /Não encaminhe para ninguém/)
  for (const text of [answer, uploads[0].text, ...listAudit(store, { limit: 10 }).map((event) => `${event.action} ${event.detail}`)]) assert.doesNotMatch(text, SECRETS)
  assert.ok(listAudit(store, { limit: 10 }).some((event) => event.action === 'vpn link sent' && event.detail === 'ana@example.com · code_refused'))
  assert.match(await run('send_vpn_link', { reason: 'code_refused' }), /Already posted/)
  assert.equal(uploads.length, 1)
})

test('the profile steps install the Pritunl Client, import the .ovpn from the message, read the QR and say the files are only the person\'s', async () => {
  const { run, uploads } = setup()
  await run('send_vpn_link', { reason: 'new_computer' })
  const text = uploads[0].text
  assert.match(text, /client\.pritunl\.com/)
  assert.match(text, /Não use o OpenVPN Connect/)
  assert.match(text, /Baixe o arquivo \.ovpn desta mensagem\. No Pritunl Client, clique em \*Import\*/)
  assert.match(text, /leia o código QR desta mensagem/)
  assert.match(text, /\*Connect\* e digite os 6 números/)
  assert.match(text, /Estes arquivos são só seus/)
  assert.doesNotMatch(text, /Show More|botão vermelho|link|\.zip/)
})

test('a profile that cannot be fetched or posted is not counted, and the answer keeps every secret out', async () => {
  const sentCount = (store: ReturnType<typeof openStore>) => listAudit(store, { limit: 1000 }).filter((event) => event.action === 'vpn link sent').length
  const broken = setup({ kitError: new Error('VPN profile download failed (404)') })
  const before = sentCount(broken.store)
  const answer = await broken.run('send_vpn_link', { reason: 'expired_or_lost' })
  assert.match(answer, /could not be posted \(VPN profile download failed \(404\)\)/)
  assert.equal(broken.uploads.length, 0)
  const refused = setup({
    upload: async () => {
      throw new Error('An API error occurred: not_allowed')
    },
  })
  const refusedAnswer = await refused.run('send_vpn_link', { reason: 'expired_or_lost' })
  assert.match(refusedAnswer, /could not be posted \(Slack refused the upload\)/)
  assert.doesNotMatch(refusedAnswer, SECRETS)
  assert.equal(refused.links.length, 1)
  assert.match(await refused.run('send_vpn_link', { reason: 'expired_or_lost' }), /could not be posted/)
  assert.equal(sentCount(refused.store), before)
})

test('without a way to post files nothing is fetched from Pritunl', async () => {
  const { run, links, replies } = setup({ upload: null })
  assert.match(await run('send_vpn_link', { reason: 'expired_or_lost' }), /Files cannot be posted in this conversation/)
  assert.equal(links.length, 0)
  assert.equal(replies.length, 0)
})

test('send_vpn_link never makes a link for someone without a profile, with a disabled one, or outside a direct message', async () => {
  const none = setup({ profiles: [] })
  assert.match(await none.run('send_vpn_link', { reason: 'expired_or_lost' }), /no Pritunl profile/)
  const disabled = setup({ profiles: [{ ...PROFILE, disabled: true }] })
  assert.match(await disabled.run('send_vpn_link', { reason: 'expired_or_lost' }), /disabled, on purpose/)
  const channel = setup({ privateChat: false })
  assert.match(await channel.run('send_vpn_link', { reason: 'expired_or_lost' }), /direct message/)
  for (const attempt of [none, disabled, channel]) {
    assert.equal(attempt.links.length, 0)
    assert.equal(attempt.replies.length, 0)
    assert.equal(attempt.uploads.length, 0)
  }
})

test('send_cloudflare_setup posts the steps with the team name, unless the seats are full', async () => {
  const open = setup({ profiles: [] })
  await open.run('send_cloudflare_setup')
  assert.match(open.replies[0], /\*acme\*/)
  assert.match(open.replies[0], /download\.example\.com/)
  const full = setup({ used: 50 })
  assert.match(await full.run('send_cloudflare_setup'), /no free seat.*not sent/)
  assert.equal(full.replies.length, 0)
  const seated = setup({ used: 50, hasSeat: true })
  await seated.run('send_cloudflare_setup')
  assert.equal(seated.replies.length, 1)
})

test('without a work email nothing is read or sent', async () => {
  const { run, replies, uploads } = setup({ email: null })
  assert.match(await run('check_vpn'), /no work email/)
  assert.match(await run('send_vpn_link', { reason: 'expired_or_lost' }), /no work email/)
  assert.equal(replies.length, 0)
  assert.equal(uploads.length, 0)
})

test('the tools exist only for the services that are configured', () => {
  const none = vpnServicesFromEnv({})
  assert.equal(none.pritunl, null)
  assert.equal(none.zeroTrust, null)
  assert.deepEqual(Object.keys(vpnTools({ ...none, email: 'a@b.c', privateChat: true, actor: 'U1', audit: {} as Audit, reply: async () => undefined })), [])
  const both = vpnServicesFromEnv({
    VPN_PRITUNL_URL: 'https://vpn.internal',
    VPN_PRITUNL_USER: 'bot',
    VPN_PRITUNL_PASSWORD: 'pw',
    CLOUDFLARE_ACCOUNT_ID: 'acc',
    CLOUDFLARE_API_TOKEN: 'tok',
    CLOUDFLARE_TEAM: 'acme',
    CLOUDFLARE_SEAT_LIMIT: '50',
    VPN_EXIT_IPS: ' 203.0.113.9, 198.51.100.7 ',
  })
  assert.deepEqual(both.exitIps, ['203.0.113.9', '198.51.100.7'])
  assert.ok(both.pritunl)
  assert.equal(both.zeroTrust?.team, 'acme')
})

test('check_vpn answers only in a direct message, and the link stops after two in a day', async () => {
  const channel = setup({ privateChat: false })
  assert.match(await channel.run('check_vpn'), /direct message/)
  const store = openStore(':memory:')
  const replies: string[] = []
  const links: string[] = []
  const tools = vpnTools({
    pritunl: fakePritunl([PROFILE], links),
    zeroTrust: null,
    downloadUrl: 'https://download.example.com',
    email: 'ana@example.com',
    privateChat: true,
    actor: 'U1',
    audit: new Audit(store, 'slack'),
    reply: async (text) => void replies.push(text),
    replyWithFiles: async (text) => void replies.push(text),
    linksToday: () => 2,
  })
  const answer = await (tools.send_vpn_link.execute as (input: unknown, options: unknown) => Promise<string>)({ reason: 'expired_or_lost' }, {})
  assert.match(answer, /already got 2 VPN profiles/)
  assert.equal(replies.length, 0)
  assert.equal(links.length, 0)
})

test('the VPN brief adds the company notes from the configuration', async () => {
  const { vpnBrief, VPN_BRIEF } = await import('./vpn-tools.ts')
  assert.equal(vpnBrief({}), VPN_BRIEF)
  assert.match(vpnBrief({ VPN_NOTES: 'Behind the VPN: the CRM.' }), /Online For[\s\S]*Behind the VPN: the CRM\.$/)
})

test('the VPN brief sends the profile as files and no longer walks anyone through the link page', async () => {
  const { VPN_BRIEF } = await import('./vpn-tools.ts')
  assert.match(VPN_BRIEF, /send_vpn_link posts it in the message as files: the \.ovpn profile, one per VPN server[\s\S]*and the QR code of the 6-digit code line/)
  assert.match(VPN_BRIEF, /when someone asks for the VPN link, send the files/)
  assert.match(VPN_BRIEF, /Never ask anyone to forward the files/)
  assert.doesNotMatch(VPN_BRIEF, /Show More|red button|Download Profiles|\.zip/)
})

test('the VPN brief treats refused codes before the first connection as a setup mistake and redoes the code line instead of Cloudflare', async () => {
  const { VPN_BRIEF } = await import('./vpn-tools.ts')
  assert.match(VPN_BRIEF, /Refused codes before the person has ever connected are a setup mistake/)
  assert.match(VPN_BRIEF, /redo the code line with send_vpn_link \(reason code_refused\); never send Cloudflare One for those refusals/)
  assert.match(VPN_BRIEF, /more than one refusal in the day\) for someone who connected before/)
})

test('check_vpn says the area from the IT panel, and says when it is unknown', async () => {
  assert.match(await setup({ area: 'Tech' }).run('check_vpn'), /- Area in the IT panel: Tech\./)
  assert.match(await setup({ area: null }).run('check_vpn'), /- Area in the IT panel: unknown\./)
})

test('send_vpn_link makes the profile of a company email that has none and posts its files and the first-time steps only here', async () => {
  const { run, replies, uploads, created, store } = setup({ profiles: [], creatable: true, domains: ['@Example.com'] })
  const answer = await run('send_vpn_link', { reason: 'expired_or_lost' })
  assert.match(answer, /Made a Pritunl profile/)
  assert.deepEqual(created, ['ana@example.com'])
  assert.equal(replies.length, 0)
  assert.equal(uploads.length, 1)
  assert.match(uploads[0].text, /Criei o seu perfil da VPN/)
  assert.match(uploads[0].text, /instale o Google Authenticator, toque em \*\+\* e leia o código QR desta mensagem/)
  assert.match(uploads[0].text, /Online For/)
  assert.match(uploads[0].text, /Estes arquivos são só seus/)
  assert.deepEqual(uploads[0].files.map((file) => file.filename), ['users_ana@example.com_main.ovpn', 'vpn-code.png'])
  const actions = listAudit(store, { limit: 10 }).map((event) => `${event.action} ${event.detail}`)
  assert.ok(actions.includes('vpn profile created ana@example.com · users'))
  assert.ok(actions.includes('vpn link sent ana@example.com · first_profile'))
  for (const text of [answer, uploads[0].text, ...actions]) assert.doesNotMatch(text, SECRETS)
})

test('send_vpn_link makes no profile without the setting, for another domain, for someone who left, or outside a direct message', async () => {
  const cases = [
    { options: { creatable: false, domains: ['example.com'] }, reason: /only by the IT team/ },
    { options: { creatable: true, domains: ['other.com'] }, reason: /not a company email/ },
    { options: { creatable: true, domains: [] }, reason: /not a company email/ },
    { options: { creatable: true, domains: ['example.com'], leftCompany: true }, reason: /left the company/ },
    { options: { creatable: true, domains: ['example.com'], privateChat: false }, reason: /direct message/ },
  ]
  for (const { options, reason } of cases) {
    const { run, replies, uploads, created } = setup({ profiles: [], ...options })
    assert.match(await run('send_vpn_link', { reason: 'expired_or_lost' }), reason)
    assert.deepEqual(created, [])
    assert.deepEqual(replies, [])
    assert.deepEqual(uploads, [])
  }
})

test('send_vpn_link never makes a second profile when the person has a disabled one', async () => {
  const { run, created } = setup({ profiles: [{ ...PROFILE, disabled: true }], creatable: true, domains: ['example.com'] })
  assert.match(await run('send_vpn_link', { reason: 'expired_or_lost' }), /disabled, on purpose/)
  assert.deepEqual(created, [])
})

test('the new profile settings come from the configuration', () => {
  const off = vpnServicesFromEnv({ VPN_PRITUNL_URL: 'https://vpn.example.com', VPN_PRITUNL_USER: 'bot', VPN_PRITUNL_PASSWORD: 'pw' })
  assert.equal(off.pritunl?.canCreateProfiles(), false)
  assert.deepEqual(off.newProfileDomains, [])
  const on = vpnServicesFromEnv({
    VPN_PRITUNL_URL: 'https://vpn.example.com',
    VPN_PRITUNL_USER: 'bot',
    VPN_PRITUNL_PASSWORD: 'pw',
    VPN_PRITUNL_NEW_PROFILE_ORG: 'users',
    VPN_NEW_PROFILE_DOMAINS: 'example.com, example.org',
  })
  assert.equal(on.pritunl?.canCreateProfiles(), true)
  assert.deepEqual(on.newProfileDomains, ['example.com', 'example.org'])
})

test('list_vpn_tools says which VPN opens each tool, only in a direct message, and the brief points to it and to the Forbidden page', async () => {
  assert.match(await setup({ privateChat: false }).run('list_vpn_tools'), /only goes in a direct message/)
  const { run } = setup()
  const answer = await run('list_vpn_tools')
  assert.match(answer, /- Deploys, deploy\.example\.dev: Cloudflare One or Pritunl, then a sign-in with the work email\n/)
  assert.match(answer, /- IT panel, it\.example\.com: .*; only for some named people\n/)
  assert.match(answer, /- Wiki, wiki\.example\.com: Cloudflare One or Pritunl, with no sign-in$/)
  const { VPN_BRIEF } = await import('./vpn-tools.ts')
  assert.match(VPN_BRIEF, /list_vpn_tools/)
  assert.match(VPN_BRIEF, /You don't have permission to view this[\s\S]*neither VPN/)
})

test('check_vpn says when the profile asks for a PIN, and code_refused removes it before posting the files', async () => {
  const pinned = { ...PROFILE, hasPin: true }
  const { run, uploads, pinsRemoved, store } = setup({ profiles: [pinned] })
  assert.match(await run('check_vpn'), /asks for a PIN before the code/)
  const result = await run('send_vpn_link', { reason: 'code_refused' })
  assert.deepEqual(pinsRemoved, ['u1'])
  assert.match(result, /Removed the PIN/)
  assert.equal(uploads.length, 1)
  assert.match(uploads[0].text, /campo \*Pin\*, deixe vazio/)
  assert.ok(listAudit(store).some((event) => event.action === 'vpn pin removed' && event.detail === 'ana@example.com'))
})

test('the PIN stays for any other reason and on a profile without one, and a failed removal posts nothing', async () => {
  const pinned = { ...PROFILE, hasPin: true }
  const lost = setup({ profiles: [pinned] })
  await lost.run('send_vpn_link', { reason: 'expired_or_lost' })
  assert.deepEqual(lost.pinsRemoved, [])
  const plain = setup()
  assert.equal(await plain.run('send_vpn_link', { reason: 'code_refused' }), 'Posted the profile files and their steps here.')
  assert.deepEqual(plain.pinsRemoved, [])
  const failing = setup({ profiles: [pinned], pinError: new Error('VPN admin user failed (403)') })
  assert.match(await failing.run('send_vpn_link', { reason: 'code_refused' }), /could not be removed \(VPN admin user failed \(403\)\), so nothing was posted/)
  assert.equal(failing.uploads.length, 0)
})

test('the VPN brief reads "Challenge pin" as a missing PIN and the seats page as no Cloudflare, and never promises a free seat', async () => {
  const { vpnBrief } = await import('./vpn-tools.ts')
  const brief = vpnBrief({})
  assert.match(brief, /"Challenge pin" means the PIN was missing or wrong, never a wrong code/)
  assert.match(brief, /removes the PIN/)
  assert.match(brief, /never tell a person there is a free seat/)
  assert.match(brief, /"has used all of its available seats" means Cloudflare One cannot take this person now/)
  assert.doesNotMatch(brief, /send_cloudflare_setup checks the seats/)
})

test('the VPN brief puts everyone who can on Pritunl, Tech included, and keeps Cloudflare One for whom Pritunl does not work', async () => {
  const { vpnBrief } = await import('./vpn-tools.ts')
  const brief = vpnBrief({})
  assert.match(brief, /Everyone who can use Pritunl uses Pritunl, whatever their area, Tech included/)
  assert.match(brief, /only for people whose Pritunl does not work/)
  assert.doesNotMatch(brief, /Tech area use Cloudflare One first/)
  assert.doesNotMatch(brief, /ask the person which team they are on/)
})

const OLD_PROFILE: VpnProfile = { ...PROFILE, id: 'u2', name: 'ana@example.org', email: 'ana@example.org', connected: true }

test('check_vpn also reads the profile under the other company email of the same person and says it is theirs', async () => {
  const { run } = setup({ profiles: [OLD_PROFILE], domains: ['example.com', 'example.org'], otherEmails: ['Ana@Example.org', 'ana@example.com', 'ana@gmail.test'] })
  const report = await run('check_vpn')
  assert.match(report, /VPN check for ana@example\.com, and for ana@example\.org, their other company email in Slack/)
  assert.match(report, /- Pritunl profile under this email: none\./)
  assert.match(report, /"ana@example\.org" \(group users, under their other company email\): enabled, connected right now/)
  assert.match(report, /belongs to this same person/)
  assert.doesNotMatch(report, /gmail/)
  assert.match(report, /refused "Challenge OTP code"/)
})

test('check_vpn reads only the Slack email when the other emails cannot be read', async () => {
  const report = await setup({ domains: ['example.com', 'example.org'], otherEmails: new Error('slack down') }).run('check_vpn')
  assert.match(report, /VPN check for ana@example\.com, now/)
  assert.match(report, /"ana@example\.com" \(group users\): enabled, not connected right now/)
})

test('send_vpn_link makes no second profile and posts nothing when the other company email of the same person has one', async () => {
  const { run, uploads, created } = setup({ profiles: [OLD_PROFILE], creatable: true, domains: ['example.com', 'example.org'], otherEmails: ['ana@example.org'] })
  const answer = await run('send_vpn_link', { reason: 'expired_or_lost' })
  assert.match(answer, /no Pritunl profile under ana@example\.com, but has one under their other company email \(ana@example\.org, connected right now\)/)
  assert.deepEqual(created, [])
  assert.equal(uploads.length, 0)
})

test('send_vpn_link ignores another email outside the company domains and makes the profile as before', async () => {
  const outside: VpnProfile = { ...OLD_PROFILE, name: 'ana@gmail.test', email: 'ana@gmail.test' }
  const { run, created } = setup({ profiles: [outside], creatable: true, domains: ['example.com'], otherEmails: ['ana@gmail.test'] })
  assert.match(await run('send_vpn_link', { reason: 'expired_or_lost' }), /Made a Pritunl profile/)
  assert.deepEqual(created, ['ana@example.com'])
})

test('the brief says a connected Pritunl with a Forbidden page is the browser going around the VPN, and two emails are never the cause', () => {
  assert.match(VPN_BRIEF, /connected right now and a tool still shows that Forbidden page, the VPN is up but the browser is not going through it/)
  assert.match(VPN_BRIEF, /send the line that starts with ip=/)
  assert.match(VPN_BRIEF, /never hand a ticket to the IT team to change an email or merge accounts because of a VPN problem/)
})
