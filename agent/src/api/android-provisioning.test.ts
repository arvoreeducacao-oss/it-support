import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, type KeyObject, randomBytes, sign } from 'node:crypto'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { type IncomingMessage, type ServerResponse, createServer, request as httpRequest } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { isoBase64URL, isoCBOR } from '@simplewebauthn/server/helpers'
import { Audit, listAudit } from '../audit.ts'
import type { Mesh } from '../mesh.ts'
import { openStore } from '../store.ts'
import { ANDROID_ENROLL_PATH, AndroidProvisioning, DEFAULT_ANDROID_APP_ID, PhoneCodes, adminComponent, androidAppId, enrollExtras, provisioningDetail, provisioningPayload, signatureChecksum } from './android-provisioning.ts'
import { ANDROID_APP_PURPOSE, androidAppLink } from './downloads.ts'
import { Enrollments } from './enrollments.ts'
import { Fleet } from './fleet.ts'
import { DownloadLinks } from './links.ts'
import { type PasskeyConfig, Passkeys, type SignedGrant } from './passkeys.ts'
import { type Services, buildApi } from './routes.ts'

const ORIGIN = 'https://ti.example.com'
const CONFIG: PasskeyConfig = { origin: ORIGIN, rpId: 'ti.example.com', rpName: 'IT panel', required: true }
const OWNER = 'owner@example.com'
const CERT = '03:A4:64:89:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:A7:D7:89'
const GROUP = 'mesh//phonesGroup$Id'
const LINKS = new DownloadLinks(Buffer.alloc(32, 9))

const b64 = (bytes: Uint8Array) => isoBase64URL.fromBuffer(new Uint8Array(bytes))
const sha256 = (data: Uint8Array | string) => new Uint8Array(createHash('sha256').update(data).digest())
const join8 = (...parts: Uint8Array[]) => new Uint8Array(Buffer.concat(parts))

type Authenticator = { credentialId: string; privateKey: KeyObject; cosePublicKey: Uint8Array; counter: number }

function newAuthenticator(): Authenticator {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const jwk = publicKey.export({ format: 'jwk' })
  const cosePublicKey = isoCBOR.encode(
    new Map<number, number | Uint8Array>([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, isoBase64URL.toBuffer(jwk.x!)],
      [-3, isoBase64URL.toBuffer(jwk.y!)],
    ]),
  )
  return { credentialId: b64(randomBytes(32)), privateKey, cosePublicKey, counter: 0 }
}

function clientData(type: string, challenge: string): Uint8Array {
  return new Uint8Array(Buffer.from(JSON.stringify({ type, challenge, origin: ORIGIN, crossOrigin: false }), 'utf8'))
}

function assertion(auth: Authenticator, challenge: string) {
  auth.counter += 1
  const counter = new Uint8Array([0, 0, (auth.counter >> 8) & 0xff, auth.counter & 0xff])
  const authenticatorData = join8(sha256(CONFIG.rpId), new Uint8Array([0x05]), counter)
  const data = clientData('webauthn.get', challenge)
  const signature = sign('sha256', join8(authenticatorData, sha256(data)), auth.privateKey)
  return { authenticatorData: b64(authenticatorData), clientDataJSON: b64(data), signature: b64(new Uint8Array(signature)) }
}

async function register(passkeys: Passkeys, operator: string, auth: Authenticator) {
  const options = await passkeys.registrationOptions(operator)
  const idBytes = isoBase64URL.toBuffer(auth.credentialId)
  const length = new Uint8Array([idBytes.length >> 8, idBytes.length & 0xff])
  const authData = join8(sha256(CONFIG.rpId), new Uint8Array([0x45]), new Uint8Array(4), new Uint8Array(16), length, idBytes, auth.cosePublicKey)
  const attestationObject = isoCBOR.encode(
    new Map<string, string | Uint8Array | Map<string, string>>([
      ['fmt', 'none'],
      ['attStmt', new Map()],
      ['authData', authData],
    ]) as Parameters<typeof isoCBOR.encode>[0],
  )
  await passkeys.register(
    operator,
    {
      id: auth.credentialId,
      rawId: auth.credentialId,
      type: 'public-key',
      clientExtensionResults: {},
      response: { clientDataJSON: b64(clientData('webauthn.create', options.challenge)), attestationObject: b64(attestationObject), transports: ['internal'] },
    },
    'phone',
  )
  const login = await passkeys.loginOptions(operator)
  return passkeys.login(operator, { id: auth.credentialId, rawId: auth.credentialId, type: 'public-key', clientExtensionResults: {}, response: assertion(auth, login.challenge) })
}

async function setup(options: { required?: boolean; app?: boolean; cert?: string | null } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'android-provisioning-test-'))
  const store = openStore(join(dir, 'panel.db'))
  const start = Date.now()
  let now = start
  const clock = () => now
  const mesh = {
    listDevices: async () => [],
    lastConnects: async () => ({}),
    listGroups: async () => [{ id: GROUP, name: 'Android phones' }],
    inviteLink: async () => ({ groupId: GROUP, url: 'https://mesh.example/agentinvite?c=abc' }),
    agentCertificateHash: async () => 'AGENT$HASH',
    trustKey: async () => {},
    distrustKey: async () => {},
  } as unknown as Mesh
  const fleet = new Fleet(mesh, store)
  const audit = new Audit(store, 'panel')
  const passkeys = new Passkeys(store, audit, { ...CONFIG, required: options.required ?? true }, () => new Set([OWNER]), mesh, clock)
  const enrollments = new Enrollments(fleet, audit, { pc: 'Windows PCs', phone: 'Android phones', mac: 'Macs', linux: 'Linux', test: 'Test devices' }, 'https://ti-agentes.example.com', { panelUrl: ORIGIN, links: LINKS }, new PhoneCodes(fleet.store, 'https://ti.example.com'))
  const provisioning = new AndroidProvisioning(store, audit, { panelUrl: ORIGIN, appLink: () => androidAppLink(ORIGIN, LINKS), signingCertSha256: options.cert === undefined ? CERT : options.cert }, clock)
  const androidApp = join(dir, 'app.apk')
  if (options.app ?? true) await writeFile(androidApp, 'apk')
  const router = buildApi({
    store,
    fleet,
    enrollments,
    audit,
    passkeys,
    provisioning,
    androidApp,
    meshUrl: 'http://mesh',
    panelUrl: ORIGIN,
    links: LINKS,
    guardRootKeys: async () => [],
  } as unknown as Services)
  const owner = newAuthenticator()
  const token = await register(passkeys, OWNER, owner)

  const call = async (method: string, path: string, body?: unknown) => {
    let status = 0
    let text = ''
    const res = {
      headersSent: false,
      writeHead(code: number) {
        status = code
        return { end: (chunk?: string) => (text = chunk ?? '') }
      },
      setHeader() {},
    } as unknown as ServerResponse
    const raw = body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body))
    const req = {
      method,
      url: path,
      headers: { 'x-forwarded-email': OWNER, cookie: `it_passkey=${token}`, 'x-requested-with': 'panel', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      headersDistinct: {},
      [Symbol.asyncIterator]: async function* () {
        if (raw.length) yield raw
      },
    } as unknown as IncomingMessage
    await router.handle(req, res, new URL(path, 'http://local'))
    return { status, json: text ? (JSON.parse(text) as Record<string, unknown>) : null }
  }

  const signEnroll = async (group: 'phone' | 'test' = 'phone'): Promise<SignedGrant> => {
    const { json } = await call('POST', '/api/grants/options', { scope: 'enroll', group })
    const { options: requestOptions, grant } = json as { options: { challenge: string }; grant: string }
    return { grant, credentialId: owner.credentialId, ...assertion(owner, requestOptions.challenge) }
  }

  const server = createServer((req, res) => void provisioning.handle(req, res))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  const phone = (body: string, method = 'POST', contentType = 'application/json') =>
    new Promise<{ status: number; json: Record<string, unknown> }>((resolve, reject) => {
      const outgoing = httpRequest({ host: '127.0.0.1', port, method, path: ANDROID_ENROLL_PATH, headers: { 'content-type': contentType } }, (res) => {
        let text = ''
        res.setEncoding('utf8')
        res.on('data', (chunk: string) => (text += chunk))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, json: JSON.parse(text) as Record<string, unknown> }))
      })
      outgoing.on('error', reject)
      outgoing.end(body)
    })

  return { store, provisioning, call, signEnroll, phone, start, close: () => server.close(), advance: (ms: number) => (now += ms) }
}

function extrasOf(qr: string) {
  const payload = JSON.parse(qr) as Record<string, unknown>
  return { payload, extras: payload['android.app.extra.PROVISIONING_ADMIN_EXTRAS_BUNDLE'] as Record<string, string> }
}

test('the signature checksum is the url-safe base64 of the certificate SHA-256, with or without colons', () => {
  const hex = '00'.repeat(31) + 'fb'
  assert.equal(signatureChecksum(hex), Buffer.from(hex, 'hex').toString('base64url'))
  assert.equal(signatureChecksum(CERT), signatureChecksum(CERT.replace(/:/g, '').toLowerCase()))
  assert.doesNotMatch(signatureChecksum(CERT), /[+/=]/)
  assert.throws(() => signatureChecksum('03:A4'), /64 hex digits/)
})

test('a managed phone QR names our admin, the APK behind a one-hour link and its signing key, and carries a one-time code instead of the group id', async () => {
  const { call, signEnroll, close } = await setup()
  try {
    const created = await call('POST', '/api/enrollments', { kind: 'phone', managed: true, grant: await signEnroll() })
    assert.equal(created.status, 200)
    assert.equal(created.json!.managed, true)
    const qr = created.json!.provisioning as string
    const { payload, extras } = extrasOf(qr)
    assert.equal(payload['android.app.extra.PROVISIONING_DEVICE_ADMIN_COMPONENT_NAME'], adminComponent(DEFAULT_ANDROID_APP_ID))
    const download = new URL(payload['android.app.extra.PROVISIONING_DEVICE_ADMIN_PACKAGE_DOWNLOAD_LOCATION'] as string)
    assert.equal(`${download.origin}${download.pathname}`, `${ORIGIN}/app/it-support.apk`)
    assert.ok(LINKS.valid(ANDROID_APP_PURPOSE, download.searchParams.get('t')))
    assert.equal(payload['android.app.extra.PROVISIONING_DEVICE_ADMIN_SIGNATURE_CHECKSUM'], signatureChecksum(CERT))
    assert.equal(payload['android.app.extra.PROVISIONING_LEAVE_ALL_SYSTEM_APPS_ENABLED'], true)
    assert.equal(extras[enrollExtras(DEFAULT_ANDROID_APP_ID).url], `${ORIGIN}${ANDROID_ENROLL_PATH}`)
    assert.match(extras[enrollExtras(DEFAULT_ANDROID_APP_ID).code], /^[A-Za-z0-9_-]{43}$/)
    assert.doesNotMatch(qr, /phonesGroup|AGENT\$HASH|mc:\/\//)
    const again = await call('GET', `/api/enrollments/${created.json!.id as string}`)
    assert.equal(again.json!.managed, true)
    assert.equal(again.json!.provisioning, undefined)
  } finally {
    close()
  }
})

test('without a passkey signature, a reused one or one for another group, the panel makes no managed QR', async () => {
  const { call, signEnroll, store, close } = await setup()
  try {
    assert.equal((await call('POST', '/api/enrollments', { kind: 'phone', managed: true })).status, 403)
    const forTest = await signEnroll('test')
    assert.equal((await call('POST', '/api/enrollments', { kind: 'phone', managed: true, grant: forTest })).status, 403)
    const grant = await signEnroll()
    assert.equal((await call('POST', '/api/enrollments', { kind: 'phone', managed: true, grant })).status, 200)
    assert.equal((await call('POST', '/api/enrollments', { kind: 'phone', managed: true, grant })).status, 403)
    assert.equal((await call('POST', '/api/enrollments', { kind: 'pc', managed: true, grant: await signEnroll() })).status, 400)
    assert.equal((store.prepare('SELECT COUNT(*) AS n FROM android_provisioning').get() as { n: number }).n, 1)
  } finally {
    close()
  }
})

test('the managed mode stays off without the signing certificate or without an APK to install', async () => {
  for (const options of [{ cert: null }, { app: false }]) {
    const { call, signEnroll, close } = await setup(options)
    try {
      assert.equal((await call('GET', '/api/downloads')).json!.managedPhones, false)
      assert.equal((await call('POST', '/api/enrollments', { kind: 'phone', managed: true, grant: await signEnroll() })).status, 409)
    } finally {
      close()
    }
  }
  const { call, close } = await setup()
  try {
    assert.equal((await call('GET', '/api/downloads')).json!.managedPhones, true)
  } finally {
    close()
  }
})

test('the phone trades its code for the pairing link once, inside the enrollment window', async () => {
  const { call, signEnroll, phone, store, advance, close } = await setup()
  try {
    const created = await call('POST', '/api/enrollments', { kind: 'phone', managed: true, grant: await signEnroll() })
    const code = extrasOf(created.json!.provisioning as string).extras[enrollExtras(DEFAULT_ANDROID_APP_ID).code]
    const first = await phone(JSON.stringify({ code }))
    assert.equal(first.status, 200)
    assert.equal(first.json.link, 'mc://ti-agentes.example.com,AGENT$HASH,phonesGroup$Id')
    assert.equal((await phone(JSON.stringify({ code }))).status, 404)
    assert.equal((await phone(JSON.stringify({ code: 'x'.repeat(43) }))).status, 404)
    assert.equal((await phone('{}')).status, 400)
    assert.equal((await phone('', 'GET')).status, 405)
    assert.equal((await phone(JSON.stringify({ code }), 'POST', 'text/plain')).status, 415)
    const stored = store.prepare('SELECT code_hash FROM android_provisioning').get() as { code_hash: string }
    assert.notEqual(stored.code_hash, code)
    assert.ok(listAudit(store).some((event) => event.action === 'managed phone used its enrollment code'))

    const late = await call('POST', '/api/enrollments', { kind: 'phone', managed: true, grant: await signEnroll() })
    const lateCode = extrasOf(late.json!.provisioning as string).extras[enrollExtras(DEFAULT_ANDROID_APP_ID).code]
    advance(61 * 60_000)
    assert.equal((await phone(JSON.stringify({ code: lateCode }))).status, 410)
  } finally {
    close()
  }
})

test('a new managed QR from the same operator ends the previous one', async () => {
  const { call, signEnroll, phone, advance, close } = await setup()
  try {
    const first = await call('POST', '/api/enrollments', { kind: 'phone', managed: true, grant: await signEnroll() })
    await call('POST', '/api/enrollments', { kind: 'phone', managed: true, grant: await signEnroll() })
    advance(1_000)
    const code = extrasOf(first.json!.provisioning as string).extras[enrollExtras(DEFAULT_ANDROID_APP_ID).code]
    assert.equal((await phone(JSON.stringify({ code }))).status, 410)
  } finally {
    close()
  }
})

test('using the code keeps the enrollment open long enough for the phone to arrive', async () => {
  const { call, signEnroll, phone, store, start, advance, close } = await setup()
  try {
    const created = await call('POST', '/api/enrollments', { kind: 'phone', managed: true, grant: await signEnroll() })
    advance(58 * 60_000)
    const code = extrasOf(created.json!.provisioning as string).extras[enrollExtras(DEFAULT_ANDROID_APP_ID).code]
    assert.equal((await phone(JSON.stringify({ code }))).status, 200)
    const row = store.prepare('SELECT expires_at FROM enrollments WHERE id = ?').get(created.json!.id as string) as { expires_at: string }
    assert.equal(row.expires_at, new Date(start + 58 * 60_000 + 15 * 60_000).toISOString())
  } finally {
    close()
  }
})

test('wrong codes never lock out the phone holding a real one', async () => {
  const { call, phone, close } = await setup()
  try {
    const created = await call('POST', '/api/enrollments', { kind: 'phone' })
    for (let attempt = 0; attempt < 40; attempt++) assert.equal((await phone(JSON.stringify({ code: randomBytes(32).toString('base64url') }))).status, 404)
    const code = (created.json!.link as string).split('/').pop()!
    assert.equal((await phone(JSON.stringify({ code }))).status, 200)
  } finally {
    close()
  }
})

test('without passkeys required, a managed QR needs no signature', async () => {
  const { call, close } = await setup({ required: false })
  try {
    const created = await call('POST', '/api/enrollments', { kind: 'phone', managed: true })
    assert.equal(created.status, 200)
    assert.equal(typeof created.json!.provisioning, 'string')
    assert.equal(provisioningDetail('test'), 'android managed: test')
  } finally {
    close()
  }
})

test('a regular phone gets a pairing link that carries a one-time code instead of the group id, and it works once', async () => {
  const { call, phone, store, close } = await setup()
  try {
    const created = await call('POST', '/api/enrollments', { kind: 'phone' })
    assert.equal(created.status, 200)
    assert.equal(created.json!.managed, false)
    const link = created.json!.link as string
    const match = /^mc:\/\/ti\.example\.com\/pair\/([A-Za-z0-9_-]{43})$/.exec(link)
    assert.ok(match, link)
    assert.doesNotMatch(link, /phonesGroup|AGENT\$HASH/)
    const answer = await phone(JSON.stringify({ code: match[1] }))
    assert.equal(answer.status, 200)
    assert.equal(answer.json.link, 'mc://ti-agentes.example.com,AGENT$HASH,phonesGroup$Id')
    assert.equal((await phone(JSON.stringify({ code: match[1] }))).status, 404)
    const row = store.prepare('SELECT managed FROM android_provisioning').get() as { managed: number }
    assert.equal(row.managed, 0)
    assert.equal((await call('GET', `/api/enrollments/${created.json!.id as string}`)).json!.link, link)
  } finally {
    close()
  }
})

test('a regular phone pairing link dies with its enrollment hour', async () => {
  const { call, phone, advance, close } = await setup()
  try {
    const created = await call('POST', '/api/enrollments', { kind: 'phone' })
    const code = (created.json!.link as string).split('/').pop()!
    advance(61 * 60_000)
    assert.equal((await phone(JSON.stringify({ code }))).status, 410)
  } finally {
    close()
  }
})

test('codes issued before the regular link existed still redeem after the upgrade', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'android-provisioning-upgrade-'))
  const file = join(dir, 'panel.db')
  const source = await readFile(new URL('../store.ts', import.meta.url), 'utf8')
  const list = source.slice(source.indexOf('const MIGRATIONS = ['), source.indexOf('\n]\n', source.indexOf('const MIGRATIONS = [')))
  const migrations = list.split('`').filter((_, index) => index % 2 === 1)
  const old = new DatabaseSync(file)
  for (const migration of migrations.slice(0, -1)) old.exec(migration)
  old.exec(`PRAGMA user_version = ${migrations.length - 1}`)
  const now = new Date()
  const later = new Date(now.getTime() + 60 * 60_000).toISOString()
  old.prepare("INSERT INTO enrollments (id, kind, group_id, known_node_ids, link, expires_at, created_by, created_at) VALUES ('e1', 'phone', 'mesh//g', '[]', 'mc://mesh.example,HASH,g', ?, 'op@example.com', ?)").run(later, now.toISOString())
  old.prepare("INSERT INTO android_provisioning (code_hash, enrollment_id, expires_at, created_by, created_at) VALUES (?, 'e1', ?, 'op@example.com', ?)").run(createHash('sha256').update('c'.repeat(43)).digest('hex'), later, now.toISOString())
  old.close()
  const store = openStore(file)
  const row = store.prepare('SELECT link, managed FROM android_provisioning').get() as { link: string; managed: number }
  assert.deepEqual({ ...row }, { link: 'mc://mesh.example,HASH,g', managed: 1 })
  const provisioning = new AndroidProvisioning(store, new Audit(store, 'panel'), { panelUrl: ORIGIN, appLink: () => androidAppLink(ORIGIN, LINKS), signingCertSha256: CERT })
  assert.deepEqual(await provisioning.redeem('c'.repeat(43), 'test'), { link: 'mc://mesh.example,HASH,g' })
})

test('the managed QR names the package the app was built with', () => {
  assert.equal(androidAppId({}), DEFAULT_ANDROID_APP_ID)
  assert.equal(androidAppId({ ANDROID_APP_ID: ' com.example.help ' }), 'com.example.help')
  assert.throws(() => androidAppId({ ANDROID_APP_ID: 'not a package' }), /Android package name/)
  const payload = JSON.parse(provisioningPayload('https://it.example.com', 'https://it.example.com/app.apk', 'sum', 'code', 'com.example.help')) as Record<string, unknown>
  assert.equal(payload['android.app.extra.PROVISIONING_DEVICE_ADMIN_COMPONENT_NAME'], 'com.example.help/com.meshcentral.agent.SupportAdminReceiver')
  assert.deepEqual(payload['android.app.extra.PROVISIONING_ADMIN_EXTRAS_BUNDLE'], {
    'com.example.help.ENROLL_URL': `https://it.example.com${ANDROID_ENROLL_PATH}`,
    'com.example.help.ENROLL_CODE': 'code',
  })
})
