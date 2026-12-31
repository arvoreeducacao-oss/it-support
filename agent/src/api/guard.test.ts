import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, type KeyObject, randomBytes, sign } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { type IncomingMessage, type ServerResponse, createServer, request as httpRequest } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { isoBase64URL, isoCBOR } from '@simplewebauthn/server/helpers'
import { Audit, listAudit } from '../audit.ts'
import { approveOnComputer } from '../guard-messages.ts'
import { waitingAccessGate } from '../mcp/access-gate.ts'
import { setLocale } from '../i18n.ts'
import type { Device, Mesh } from '../mesh.ts'
import { openStore } from '../store.ts'
import { Terms } from '../terms.ts'
import { findDevice } from '../tools.ts'
import { DeviceActions } from './actions.ts'
import { AndroidProvisioning, PhoneCodes } from './android-provisioning.ts'
import { Approvals } from './approvals.ts'
import { androidAppLink } from './downloads.ts'
import { Enrollments } from './enrollments.ts'
import { DownloadLinks } from './links.ts'
import { Fleet } from './fleet.ts'
import {
  GuardApi,
  type GuardLost,
  type GuardOutside,
  GuardPackages,
  type GuardSystem,
  GuardWatch,
  Guards,
  type GuardRootKey,
  guardDownloadUrl,
  guardKeyFrom,
  guardName,
  guardPath,
  linuxInstallScript,
  macInstallScript,
  readGuardRootKeys,
  windowsInstallScript,
  signedPayload,
} from './guard.ts'
import type { Inventory } from './inventory.ts'
import { Jobs } from './jobs.ts'
import { type PasskeyConfig, Passkeys, type PublicJwk, type SignedGrant } from './passkeys.ts'
import { createPerson } from './people.ts'
import { GUARD_OUTSIDE, buildApi, identityDetail, ownerDetail } from './routes.ts'
import { ScreenTickets } from './screen.ts'

const TEST_LINKS = { panelUrl: 'https://ti.example.com', links: new DownloadLinks(Buffer.alloc(32, 7)) }
setLocale('pt-BR')

const ORIGIN = 'https://ti.example.com'
const CONFIG: PasskeyConfig = { origin: ORIGIN, rpId: 'ti.example.com', rpName: 'IT panel', required: true }
const OWNER = 'owner@example.com'
const OPERATOR = 'operator@example.com'
const MAC = 'node//mac1'
const PC = 'node//pc1'
const OTHER_MAC = 'node//mac2'
const LINUX = 'node//linux1'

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

async function enroll(passkeys: Passkeys, operator: string, auth: Authenticator) {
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
  return passkeys.register(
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
}

async function signIn(passkeys: Passkeys, operator: string, auth: Authenticator) {
  const options = await passkeys.loginOptions(operator)
  return passkeys.login(operator, { id: auth.credentialId, rawId: auth.credentialId, type: 'public-key', clientExtensionResults: {}, response: assertion(auth, options.challenge) })
}

async function signGrant(passkeys: Passkeys, operator: string, auth: Authenticator, request: Parameters<Passkeys['grantOptions']>[2]): Promise<SignedGrant> {
  const { options, grant } = await passkeys.grantOptions(operator, auth.credentialId, request)
  return { grant, credentialId: auth.credentialId, ...assertion(auth, options.challenge) }
}

type DeviceKey = { privateKey: KeyObject; jwk: { kty: 'EC'; crv: 'P-256'; x: string; y: string } }

function deviceKey(): DeviceKey {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const jwk = publicKey.export({ format: 'jwk' })
  return { privateKey, jwk: { kty: 'EC', crv: 'P-256', x: jwk.x!, y: jwk.y! } }
}

function deviceHeaders(key: DeviceKey, method: string, path: string, node: string, body: string, time = Math.floor(Date.now() / 1000)) {
  const payload = signedPayload(method, path, node, String(time), Buffer.from(body))
  const signature = sign('sha256', Buffer.from(payload), { key: key.privateKey, dsaEncoding: 'der' }).toString('base64url')
  return { 'x-guard-node': node, 'x-guard-time': String(time), 'x-guard-signature': signature, ...(body ? { 'content-type': 'application/json' } : {}) }
}

const ROOT_KEYS: GuardRootKey[] = [{ credentialId: 'root-credential', owner: OWNER, jwk: deviceKey().jwk }]

function computer(id: string, groupId: string, kind: Device['kind'], online: boolean): Device {
  return { id, name: id.toUpperCase(), groupId, kind, owner: '', online, system: '', ip: '' }
}

async function setup(options: { installs?: Record<GuardSystem, boolean>; guardedGroupNames?: ReadonlySet<string> } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'guard-test-'))
  const store = openStore(join(dir, 'panel.db'))
  let now = Date.now()
  const clock = () => now
  const devices = [computer(MAC, 'mesh//macs', 'mac', false), computer(PC, 'mesh//pc', 'pc', true), computer(OTHER_MAC, 'mesh//macs', 'mac', false)]
  const notices: { id: string; title: string; grant: SignedGrant | null }[] = []
  const scripts: { id: string; script: string; grant: SignedGrant | null; shell: 'zsh' | 'powershell' | 'linux' }[] = []
  const installed = deviceKey()
  let installOutput = `installed\nGUARD-KEY ${JSON.stringify(installed.jwk)}`
  const moves: { id: string; system: string; detail: string | null }[] = []
  let moveRefusal: string | null = null
  const mesh = {
    listDevices: async () => devices.map((device) => ({ ...device })),
    lastConnects: async () => ({}),
    listGroups: async () => [
      { id: 'mesh//macs', name: 'Macs' },
      { id: 'mesh//guarded-macs', name: 'Guarded Macs' },
      { id: 'mesh//pc', name: 'Windows PCs' },
      { id: 'mesh//linux', name: 'Linux' },
      { id: 'mesh//guarded-linux', name: 'Guarded Linux' },
    ],
    systemInfo: async () => null,
    notifyOnScreen: async (id: string, title: string, _message: string, grant: SignedGrant | null) => {
      notices.push({ id, title, grant })
    },
    runShell: async (id: string, script: string, options: { grant?: SignedGrant | null }) => {
      scripts.push({ id, script, grant: options.grant ?? null, shell: 'zsh' })
      return installOutput
    },
    runLinuxShell: async (id: string, script: string, options: { grant?: SignedGrant | null }) => {
      scripts.push({ id, script, grant: options.grant ?? null, shell: 'linux' })
      return installOutput
    },
    runPowershell: async (id: string, script: string, options: { grant?: SignedGrant | null }) => {
      scripts.push({ id, script, grant: options.grant ?? null, shell: 'powershell' })
      return installOutput
    },
    inviteLink: async (group: string) => ({ groupId: group === 'Macs' ? 'mesh//macs' : 'mesh//pc', url: 'https://mesh.example/agentinvite?c=abc' }),
    agentCertificateHash: async () => 'HASH',
    trustKey: async () => {},
    distrustKey: async () => {},
    moveGuardGroup: async (id: string, system: string, grant: SignedGrant | null) => {
      if (moveRefusal) throw new Error(moveRefusal)
      const detail = grant ? (JSON.parse(grant.grant) as { detail: string }).detail : null
      moves.push({ id, system, detail })
      devices.find((candidate) => candidate.id === id)!.groupId = detail === 'guard install' ? 'mesh//guarded-macs' : 'mesh//macs'
    },
  } as unknown as Mesh
  const fleet = new Fleet(mesh, store, undefined, undefined, undefined, options.guardedGroupNames)
  for (const device of devices) fleet.confirm(device.id, null, device.id === MAC ? 'MacBook da Marina' : device.name, OWNER)
  const audit = new Audit(store, 'panel')
  const passkeys = new Passkeys(store, audit, CONFIG, () => new Set([OWNER]), mesh, clock)
  const guards = new Guards(store, new Audit(store, 'guard'), async (node) => (await fleet.get(node)).name, clock)
  const packagesDir = join(dir, 'guard')
  const packages = packagesDir
  await mkdir(packages)
  await writeFile(join(packages, 'guard-macos.tar.gz'), 'the guard package')
  await writeFile(join(packages, 'guard-linux.tar.gz'), 'the Linux guard package')
  const guardPackages = new GuardPackages(packages)
  const jobs = new Jobs()
  const enrollments = new Enrollments(fleet, audit, { pc: 'Windows PCs', phone: 'Android phones', mac: 'Macs', linux: 'Linux', test: 'Test devices' }, 'https://mesh.example', TEST_LINKS, new PhoneCodes(fleet.store, 'https://ti.example.com'))
  const router = buildApi({
    store,
    fleet,
    enrollments,
    actions: new DeviceActions(fleet, jobs, audit),
    approvals: new Approvals(store),
    inventory: { itemForDevice: () => null } as unknown as Inventory,
    terms: new Terms(store, audit),
    jobs,
    audit,
    passkeys,
    screenTickets: new ScreenTickets(clock),
    guards,
    guardPackages,
    guardRootKeys: async () => ROOT_KEYS,
    guardInstalls: options.installs,
    meshUrl: 'http://mesh',
    panelUrl: ORIGIN,
    androidApp: join(dir, 'none.apk'),
    provisioning: new AndroidProvisioning(store, audit, { panelUrl: ORIGIN, appLink: () => androidAppLink(ORIGIN, TEST_LINKS.links), signingCertSha256: null }),
    links: TEST_LINKS.links,
  })
  const guardApi = new GuardApi(guards, { keys: () => passkeys.approvedKeys(), revoked: () => passkeys.revocations() }, guardPackages, TEST_LINKS.links, clock)
  const owner = newAuthenticator()
  await enroll(passkeys, OWNER, owner)
  const token = await signIn(passkeys, OWNER, owner)

  const call = async (method: string, path: string, body?: unknown, as: { email: string; token: string } = { email: OWNER, token }) => {
    let status = 0
    let text = ''
    const res = {
      headersSent: false,
      writeHead(code: number) {
        status = code
        return {
          end(chunk?: string) {
            text = chunk ?? ''
          },
        }
      },
      setHeader() {},
    } as unknown as ServerResponse
    const raw = body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body))
    const req = {
      method,
      url: path,
      headers: {
        'x-forwarded-email': as.email,
        cookie: `it_passkey=${as.token}`,
        'x-requested-with': 'panel',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      headersDistinct: {},
      [Symbol.asyncIterator]: async function* () {
        if (raw.length) yield raw
      },
    } as unknown as IncomingMessage
    await router.handle(req, res, new URL(path, 'http://local'))
    return { status, json: text ? (JSON.parse(text) as Record<string, unknown>) : null }
  }

  const server = createServer((req, res) => void guardApi.handle(req, res, new URL(req.url ?? '/', 'http://local')))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  const device = (method: string, path: string, headers: Record<string, string> = {}, body = '') =>
    new Promise<{ status: number; text: string }>((resolve, reject) => {
      const outgoing = httpRequest({ host: '127.0.0.1', port, method, path, headers }, (res) => {
        let text = ''
        res.setEncoding('utf8')
        res.on('data', (chunk: string) => (text += chunk))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text }))
      })
      outgoing.on('error', reject)
      outgoing.end(body)
    })
  const signedCall = (key: DeviceKey, method: string, path: string, node = MAC, body = '', time?: number) => device(method, path, deviceHeaders(key, method, path, node, body, time), body)

  return {
    store,
    fleet,
    guards,
    passkeys,
    owner,
    devices,
    notices,
    scripts,
    installed,
    setInstallOutput: (output: string) => (installOutput = output),
    moves,
    refuseMoves: (reason: string) => (moveRefusal = reason),
    enrollments,
    addDevice: (device: Device) => {
      devices.push(device)
      fleet.invalidate()
    },
    call,
    device,
    signedCall,
    advance: (ms: number) => (now += ms),
    clock,
    inGroup: (id: string, groupId: string) => {
      devices.find((candidate) => candidate.id === id)!.groupId = groupId
      fleet.invalidate()
    },
    seconds: () => Math.floor(now / 1000),
    packagesDir,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    online: (id: string, on: boolean) => {
      devices.find((candidate) => candidate.id === id)!.online = on
      fleet.invalidate()
    },
  }
}

function watchFor(ctx: Awaited<ReturnType<typeof setup>>) {
  const alerts: GuardLost[] = []
  const outside: GuardOutside[] = []
  const watch = new GuardWatch({
    fleet: ctx.fleet,
    guards: ctx.guards,
    audit: new Audit(ctx.store, 'guard'),
    guardedGroups: { mac: 'Guarded Macs', windows: 'Guarded Windows PCs', linux: 'Guarded Linux' },
    clock: ctx.clock,
  })
  watch.notifier = async (lost) => void alerts.push(lost)
  watch.outsideNotifier = async (found) => void outside.push(found)
  const check = async () => {
    ctx.fleet.invalidate()
    await watch.check()
  }
  return { alerts, outside, check }
}

async function guardedMac(ctx: Awaited<ReturnType<typeof setup>>): Promise<DeviceKey> {
  const key = deviceKey()
  await ctx.guards.install(MAC, key.jwk, OWNER)
  return key
}

test('a computer without the guard keeps working as before: the action runs with the signature, no request', async (t) => {
  const ctx = await setup()
  t.after(ctx.close)
  const grant = await signGrant(ctx.passkeys, OWNER, ctx.owner, { scope: 'device', node: PC, detail: 'notice: Oi' })
  const result = await ctx.call('POST', '/api/devices/pc1/notice', { title: 'Oi', message: 'Tudo certo?', grant })
  assert.equal(result.status, 204)
  assert.equal(ctx.notices.length, 1)
  assert.equal(ctx.notices[0].grant?.grant, grant.grant)
  assert.equal(ctx.store.prepare('SELECT count(*) AS n FROM guard_requests').get()!.n, 0)
})

test('an action on a guarded computer waits for the person, then runs with the same signature once the guard opens and the agent is online', async (t) => {
  const ctx = await setup()
  t.after(ctx.close)
  const key = await guardedMac(ctx)
  const grant = await signGrant(ctx.passkeys, OWNER, ctx.owner, { scope: 'device', node: MAC, detail: 'notice: Oi' })

  const first = await ctx.call('POST', '/api/devices/mac1/notice', { title: 'Oi', message: 'Tudo certo?', grant, reason: 'a impressora não aparece' })
  assert.equal(first.status, 200)
  const waiting = first.json!.waiting as { id: string; status: string; kind: string; reason: string; expiresAt: number; createdAt: number }
  assert.deepEqual([waiting.status, waiting.kind, waiting.reason, waiting.expiresAt - waiting.createdAt], ['pending', 'device', 'a impressora não aparece', 300])
  assert.equal(ctx.notices.length, 0)

  const again = await ctx.call('POST', '/api/devices/mac1/notice', { title: 'Oi', message: 'Tudo certo?', grant, reason: 'a impressora não aparece' })
  assert.ok(again.status === 403 || (again.json!.waiting as { id: string }).id === waiting.id)
  assert.equal(ctx.store.prepare('SELECT count(*) AS n FROM guard_requests').get()!.n, 1)

  const polled = await ctx.signedCall(key, 'GET', '/guard/v1/requests')
  assert.equal(polled.status, 200)
  const listed = JSON.parse(polled.text) as { requests: { id: string; asker: { type: string; name: string; grant: SignedGrant } }[] }
  assert.equal(listed.requests.length, 1)
  assert.equal(listed.requests[0].id, waiting.id)
  assert.equal(listed.requests[0].asker.type, 'operator')
  assert.equal(listed.requests[0].asker.grant.grant, grant.grant)

  const early = await ctx.call('POST', '/api/devices/mac1/notice', { title: 'Oi', message: 'Tudo certo?', guardRequest: waiting.id })
  assert.equal(early.status, 409)

  const until = ctx.seconds() + 1800
  const decision = JSON.stringify({ decision: 'approved', until, user: 'marina' })
  assert.equal((await ctx.signedCall(key, 'POST', `/guard/v1/requests/${waiting.id}/decision`, MAC, decision)).status, 204)
  const notYet = await ctx.call('GET', `/api/devices/mac1/guard/requests/${waiting.id}`)
  assert.deepEqual([(notYet.json!.request as { status: string }).status, notYet.json!.ready], ['approved', false])

  ctx.online(MAC, true)
  const ready = await ctx.call('GET', `/api/devices/mac1/guard/requests/${waiting.id}`)
  assert.equal(ready.json!.ready, true)

  const otherAction = await ctx.call('POST', '/api/devices/mac1/screen-ticket', { guardRequest: waiting.id })
  assert.equal(otherAction.status, 403)
  const ran = await ctx.call('POST', '/api/devices/mac1/notice', { title: 'Oi', message: 'Tudo certo?', guardRequest: waiting.id })
  assert.equal(ran.status, 204)
  assert.equal(ctx.notices.length, 1)
  assert.equal(ctx.notices[0].grant?.grant, grant.grant)

  const open = await signGrant(ctx.passkeys, OWNER, ctx.owner, { scope: 'device', node: MAC, detail: 'notice: De novo' })
  const direct = await ctx.call('POST', '/api/devices/mac1/notice', { title: 'De novo', message: 'Ainda aí?', grant: open, reason: 'conferir' })
  assert.equal(direct.status, 204)
  assert.equal(ctx.store.prepare('SELECT count(*) AS n FROM guard_requests').get()!.n, 1)

  const actions = listAudit(ctx.store, { deviceId: MAC, deviceName: 'MAC1', limit: 50 }).map((event) => `${event.source}:${event.action}:${event.actor}`)
  assert.ok(actions.includes(`panel:guard request:${OWNER}`))
  assert.ok(actions.includes('guard:guard approved:marina'))
  assert.ok(actions.includes('guard:guard window opened:guard'))
})

test('an open window lets only the approved operator act directly; another operator asks the person again', async (t) => {
  const ctx = await setup()
  t.after(ctx.close)
  const key = await guardedMac(ctx)
  const other = newAuthenticator()
  await enroll(ctx.passkeys, OPERATOR, other)
  await ctx.passkeys.approve(OWNER, other.credentialId, await signGrant(ctx.passkeys, OWNER, ctx.owner, { scope: 'key', approve: other.credentialId }))
  const operator = { email: OPERATOR, token: await signIn(ctx.passkeys, OPERATOR, other) }

  const grant = await signGrant(ctx.passkeys, OWNER, ctx.owner, { scope: 'device', node: MAC, detail: 'notice: Oi' })
  const waiting = (await ctx.call('POST', '/api/devices/mac1/notice', { title: 'Oi', message: 'x', grant, reason: 'teste' })).json!.waiting as { id: string }
  const body = JSON.stringify({ decision: 'approved', until: ctx.seconds() + 1800, user: 'marina' })
  assert.equal((await ctx.signedCall(key, 'POST', `/guard/v1/requests/${waiting.id}/decision`, MAC, body)).status, 204)
  ctx.online(MAC, true)

  const mine = (await ctx.call('GET', '/api/devices/mac1')).json!.guard as { openUntil: number; yoursUntil: number | null }
  const theirs = (await ctx.call('GET', '/api/devices/mac1', undefined, operator)).json!.guard as { openUntil: number; yoursUntil: number | null }
  assert.equal(mine.yoursUntil, mine.openUntil)
  assert.equal(theirs.yoursUntil, null)

  const again = await signGrant(ctx.passkeys, OWNER, ctx.owner, { scope: 'device', node: MAC, detail: 'notice: De novo' })
  assert.equal((await ctx.call('POST', '/api/devices/mac1/notice', { title: 'De novo', message: 'x', grant: again, reason: 'teste' })).status, 204)

  const stranger = await signGrant(ctx.passkeys, OPERATOR, other, { scope: 'device', node: MAC, detail: 'notice: Eu' })
  const asked = await ctx.call('POST', '/api/devices/mac1/notice', { title: 'Eu', message: 'x', grant: stranger, reason: 'outro operador' }, operator)
  assert.equal((asked.json!.waiting as { status: string }).status, 'pending')
  assert.equal((await ctx.call('POST', '/api/devices/mac1/notice', { title: 'Oi', message: 'x', guardRequest: waiting.id }, operator)).status, 404)
  assert.equal(ctx.notices.length, 1)

  const [pending] = await ctx.guards.pending(MAC)
  assert.ok(pending.asker.type === 'operator' && JSON.parse(pending.asker.grant.grant).op === OPERATOR)
})

async function approvedWindow(ctx: Awaited<ReturnType<typeof setup>>, key: DeviceKey): Promise<string> {
  const grant = await signGrant(ctx.passkeys, OWNER, ctx.owner, { scope: 'device', node: MAC, detail: 'notice: Oi' })
  const { waiting } = (await ctx.call('POST', '/api/devices/mac1/notice', { title: 'Oi', message: 'x', grant, reason: 'teste' })).json as { waiting: { id: string } }
  const body = JSON.stringify({ decision: 'approved', until: ctx.seconds() + 1800, user: 'marina' })
  assert.equal((await ctx.signedCall(key, 'POST', `/guard/v1/requests/${waiting.id}/decision`, MAC, body)).status, 204)
  ctx.online(MAC, true)
  return waiting.id
}

async function endedIn(ctx: Awaited<ReturnType<typeof setup>>, key: DeviceKey, node = MAC): Promise<unknown> {
  const polled = await ctx.signedCall(key, 'GET', '/guard/v1/requests', node, '', ctx.seconds())
  assert.equal(polled.status, 200)
  return (JSON.parse(polled.text) as { ended: unknown }).ended
}

test('ending the session sends the request through the signed poll, says who ended it, and asking again needs the person', async (t) => {
  const ctx = await setup()
  t.after(ctx.close)
  const key = await guardedMac(ctx)
  const other = deviceKey()
  await ctx.guards.install(OTHER_MAC, other.jwk, OWNER)
  const id = await approvedWindow(ctx, key)
  assert.deepEqual(await endedIn(ctx, key), [])

  assert.equal((await ctx.call('POST', '/api/devices/mac1/guard/end', {})).status, 204)

  assert.deepEqual(await endedIn(ctx, key), [{ id, by: OWNER }])
  assert.deepEqual(await endedIn(ctx, other, OTHER_MAC), [])
  assert.equal(ctx.guards.openFor(MAC, OWNER), false)
  assert.equal(((await ctx.call('GET', '/api/devices/mac1')).json!.guard as { yoursUntil: number | null }).yoursUntil, null)

  assert.equal((await ctx.call('POST', '/api/devices/mac1/notice', { title: 'Oi', message: 'x', guardRequest: id })).status, 409)
  const grant = await signGrant(ctx.passkeys, OWNER, ctx.owner, { scope: 'device', node: MAC, detail: 'notice: De novo' })
  const asked = await ctx.call('POST', '/api/devices/mac1/notice', { title: 'De novo', message: 'x', grant, reason: 'de novo' })
  assert.equal((asked.json!.waiting as { status: string }).status, 'pending')
  assert.equal(ctx.notices.length, 0)

  assert.equal((await ctx.call('POST', '/api/devices/mac1/guard/end', {})).status, 204)
  const events = listAudit(ctx.store, { deviceId: MAC, deviceName: 'MAC1', limit: 50 }).map((event) => `${event.source}:${event.action}:${event.actor}`)
  assert.deepEqual(events.filter((event) => event.includes('guard window ended')), [`panel:guard window ended:${OWNER}`])

  const body = JSON.stringify({ open: false, until: null, version: '1.2.0' })
  assert.equal((await ctx.signedCall(key, 'POST', '/guard/v1/state', MAC, body, ctx.seconds())).status, 204)
  assert.deepEqual(await endedIn(ctx, key), [{ id, by: OWNER }])
  ctx.advance(1861_000)
  assert.deepEqual(await endedIn(ctx, key), [])
})

test('an operator ends only their own window: not another operator\'s, and not one the person asked for on Slack', async (t) => {
  const ctx = await setup()
  t.after(ctx.close)
  const key = await guardedMac(ctx)
  const other = newAuthenticator()
  await enroll(ctx.passkeys, OPERATOR, other)
  await ctx.passkeys.approve(OWNER, other.credentialId, await signGrant(ctx.passkeys, OWNER, ctx.owner, { scope: 'key', approve: other.credentialId }))
  const operator = { email: OPERATOR, token: await signIn(ctx.passkeys, OPERATOR, other) }
  await approvedWindow(ctx, key)

  assert.equal((await ctx.call('POST', '/api/devices/mac1/guard/end', {}, operator)).status, 204)
  assert.deepEqual(await endedIn(ctx, key), [])
  assert.equal(ctx.guards.openFor(MAC, OWNER), true)

  const asker = { type: 'self' as const, channel: 'slack' as const, email: OPERATOR, text: 'meu Mac está lento' }
  const self = await ctx.guards.request({ node: MAC, kind: 'ai', asker, reason: 'Mac lento', holder: 'request:1' }, new Audit(ctx.store, 'slack'), OPERATOR)
  const body = JSON.stringify({ decision: 'approved', until: ctx.seconds() + 1800, user: 'marina' })
  assert.equal((await ctx.signedCall(key, 'POST', `/guard/v1/requests/${self.id}/decision`, MAC, body)).status, 204)

  assert.equal((await ctx.call('POST', '/api/devices/mac1/guard/end', {})).status, 204)
  const ended = (await endedIn(ctx, key)) as { id: string }[]
  assert.ok(ended.length === 1 && ended[0].id !== self.id)
  assert.equal(ctx.guards.openFor(MAC, 'request:1'), true)
})

for (const closing of [
  { how: 'the person ends it', elapsedMs: 60_000, byOperator: false },
  { how: 'its time runs out on a guard clock ahead of the panel', elapsedMs: 1_750_000, byOperator: false },
  { how: 'its operator ends it in the panel', elapsedMs: 60_000, byOperator: true },
]) {
  test(`after a window closes because ${closing.how}, approving another operator does not bring the older request back`, async (t) => {
    const ctx = await setup()
    t.after(ctx.close)
    const key = await guardedMac(ctx)
    const other = newAuthenticator()
    await enroll(ctx.passkeys, OPERATOR, other)
    await ctx.passkeys.approve(OWNER, other.credentialId, await signGrant(ctx.passkeys, OWNER, ctx.owner, { scope: 'key', approve: other.credentialId }))
    const operator = { email: OPERATOR, token: await signIn(ctx.passkeys, OPERATOR, other) }
    const first = await approvedWindow(ctx, key)

    ctx.advance(closing.elapsedMs)
    if (closing.byOperator) assert.equal((await ctx.call('POST', '/api/devices/mac1/guard/end', {})).status, 204)
    const closed = JSON.stringify({ open: false, until: null, version: '1.2.0' })
    assert.equal((await ctx.signedCall(key, 'POST', '/guard/v1/state', MAC, closed, ctx.seconds())).status, 204)

    const grant = await signGrant(ctx.passkeys, OPERATOR, other, { scope: 'device', node: MAC, detail: 'notice: Eu' })
    const { waiting } = (await ctx.call('POST', '/api/devices/mac1/notice', { title: 'Eu', message: 'x', grant, reason: 'outro operador' }, operator)).json as { waiting: { id: string } }
    const approved = JSON.stringify({ decision: 'approved', until: ctx.seconds() + 1800, user: 'marina' })
    assert.equal((await ctx.signedCall(key, 'POST', `/guard/v1/requests/${waiting.id}/decision`, MAC, approved, ctx.seconds())).status, 204)

    assert.equal(ctx.guards.openFor(MAC, OPERATOR), true)
    assert.equal(ctx.guards.openFor(MAC, OWNER), false)
    assert.equal(((await ctx.call('GET', '/api/devices/mac1')).json!.guard as { yoursUntil: number | null }).yoursUntil, null)
    assert.notEqual((await ctx.call('POST', '/api/devices/mac1/notice', { title: 'Oi', message: 'x', guardRequest: first })).status, 204)
    const again = await signGrant(ctx.passkeys, OWNER, ctx.owner, { scope: 'device', node: MAC, detail: 'notice: De novo' })
    const asked = await ctx.call('POST', '/api/devices/mac1/notice', { title: 'De novo', message: 'x', grant: again, reason: 'de novo' })
    assert.equal((asked.json!.waiting as { status: string }).status, 'pending')
    assert.equal(ctx.notices.length, 0)

    assert.deepEqual(await endedIn(ctx, key), closing.byOperator ? [{ id: first, by: OWNER }] : [])
  })
}

test('ending the session on a computer with no open window changes nothing', async (t) => {
  const ctx = await setup()
  t.after(ctx.close)
  const key = await guardedMac(ctx)
  assert.equal((await ctx.call('POST', '/api/devices/mac1/guard/end', {})).status, 204)
  assert.deepEqual(await endedIn(ctx, key), [])
  assert.equal(listAudit(ctx.store, { deviceId: MAC, deviceName: 'MAC1' }).filter((event) => event.action === 'guard window ended').length, 0)
})

test('an operator releases a computer from its guard with a passkey signature, without asking the person, and the panel acts on it as before', async (t) => {
  const ctx = await setup()
  t.after(ctx.close)
  const key = await guardedMac(ctx)
  const grant = await signGrant(ctx.passkeys, OWNER, ctx.owner, { scope: 'device', node: MAC, detail: 'notice: Oi' })
  const waiting = (await ctx.call('POST', '/api/devices/mac1/notice', { title: 'Oi', message: 'x', grant, reason: 'teste' })).json!.waiting as { id: string }

  assert.equal((await ctx.call('POST', '/api/devices/mac1/guard/forget', {})).status, 403)
  const wrong = await signGrant(ctx.passkeys, OWNER, ctx.owner, { scope: 'device', node: MAC, detail: 'guard install' })
  assert.equal((await ctx.call('POST', '/api/devices/mac1/guard/forget', { grant: wrong })).status, 403)
  assert.equal(ctx.guards.has(MAC), true)

  const forget = await signGrant(ctx.passkeys, OWNER, ctx.owner, { scope: 'device', node: MAC, detail: 'guard forget' })
  assert.equal((await ctx.call('POST', '/api/devices/mac1/guard/forget', { grant: forget })).status, 204)
  assert.equal(ctx.guards.has(MAC), false)
  assert.deepEqual(ctx.moves.at(-1), { id: MAC, system: 'mac', detail: 'guard forget' })
  assert.equal((await ctx.guards.viewFresh(waiting.id))?.status, 'expired')
  assert.equal((await ctx.signedCall(key, 'GET', '/guard/v1/requests')).status, 401)
  assert.equal((await ctx.call('POST', '/api/devices/mac1/guard/forget', { grant: forget })).status, 404)
  assert.equal(ctx.store.prepare('SELECT count(*) AS n FROM guard_requests').get()!.n, 1)

  ctx.online(MAC, true)
  const direct = await signGrant(ctx.passkeys, OWNER, ctx.owner, { scope: 'device', node: MAC, detail: 'notice: Oi' })
  assert.equal((await ctx.call('POST', '/api/devices/mac1/notice', { title: 'Oi', message: 'x', grant: direct })).status, 204)
  assert.equal(ctx.notices.length, 1)
  assert.ok(listAudit(ctx.store, { deviceId: MAC }).some((event) => event.action === 'guard forgotten' && event.actor === OWNER && event.source === 'panel'))
})

test('a screen grant lives 2 minutes, so after a slow approval the panel must sign again and the new signature opens the screen', async (t) => {
  const ctx = await setup()
  t.after(ctx.close)
  const key = await guardedMac(ctx)
  const grant = await signGrant(ctx.passkeys, OWNER, ctx.owner, { scope: 'screen', node: MAC, detail: 'screen' })
  const waiting = (await ctx.call('POST', '/api/devices/mac1/screen-ticket', { grant, reason: 'ver a impressora' })).json!.waiting as { id: string; kind: string; grantExpiresAt: number }
  assert.equal(waiting.kind, 'screen')
  assert.equal(waiting.grantExpiresAt, JSON.parse(grant.grant).exp)

  ctx.advance(150_000)
  const decision = JSON.stringify({ decision: 'approved', until: ctx.seconds() + 1800, user: 'marina' })
  assert.equal((await ctx.signedCall(key, 'POST', `/guard/v1/requests/${waiting.id}/decision`, MAC, decision, ctx.seconds())).status, 204)
  ctx.online(MAC, true)

  const stale = await ctx.call('POST', '/api/devices/mac1/screen-ticket', { guardRequest: waiting.id })
  assert.equal(stale.status, 403)
  assert.match(String(stale.json!.error), /expired/)

  const fresh = await signGrant(ctx.passkeys, OWNER, ctx.owner, { scope: 'screen', node: MAC, detail: 'screen' })
  const opened = await ctx.call('POST', '/api/devices/mac1/screen-ticket', { grant: fresh })
  assert.equal(opened.status, 200)
  assert.equal(typeof opened.json!.ticket, 'string')
})

test('a guarded computer needs a passkey signature and a reason before the panel asks the person', async (t) => {
  const ctx = await setup()
  t.after(ctx.close)
  await guardedMac(ctx)
  const grant = await signGrant(ctx.passkeys, OWNER, ctx.owner, { scope: 'device', node: MAC, detail: 'notice: Oi' })
  assert.equal((await ctx.call('POST', '/api/devices/mac1/notice', { title: 'Oi', message: 'x', grant })).status, 400)
  assert.equal((await ctx.call('POST', '/api/devices/mac1/notice', { title: 'Oi', message: 'x', reason: 'teste' })).status, 403)
  const other = await signGrant(ctx.passkeys, OWNER, ctx.owner, { scope: 'device', node: OTHER_MAC, detail: 'notice: Oi' })
  assert.equal((await ctx.call('POST', '/api/devices/mac1/notice', { title: 'Oi', message: 'x', grant: other, reason: 'teste' })).status, 403)
  assert.equal(ctx.store.prepare('SELECT count(*) AS n FROM guard_requests').get()!.n, 0)
})

test('the guard routes accept only a call signed by the device key of that node, recent, and never by the login header', async (t) => {
  const ctx = await setup()
  t.after(ctx.close)
  const key = await guardedMac(ctx)
  const stranger = deviceKey()
  assert.equal((await ctx.signedCall(key, 'GET', '/guard/v1/requests')).status, 200)
  assert.equal((await ctx.device('GET', '/guard/v1/requests', { 'x-forwarded-email': OWNER })).status, 401)
  assert.equal((await ctx.device('GET', '/guard/v1/requests', { 'x-forwarded-email': OWNER, 'x-guard-node': MAC })).status, 401)
  assert.equal((await ctx.signedCall(stranger, 'GET', '/guard/v1/requests')).status, 401)
  assert.equal((await ctx.signedCall(stranger, 'GET', '/guard/v1/requests', OTHER_MAC)).status, 401)
  assert.equal((await ctx.signedCall(key, 'GET', '/guard/v1/requests', MAC, '', ctx.seconds() - 61)).status, 401)
  assert.equal((await ctx.signedCall(key, 'GET', '/guard/v1/requests', MAC, '', ctx.seconds() + 61)).status, 401)
  assert.equal((await ctx.signedCall(key, 'GET', '/guard/v1/requests', MAC, '', ctx.seconds() + 50)).status, 200)

  const state = JSON.stringify({ open: false, until: null, version: '1.0.0' })
  const headers = deviceHeaders(key, 'POST', '/guard/v1/state', MAC, state)
  assert.equal((await ctx.device('POST', '/guard/v1/state', headers, JSON.stringify({ open: true, until: ctx.seconds() + 1800, version: '1.0.0' }))).status, 401)
  assert.equal((await ctx.device('POST', '/guard/v1/state', headers, state)).status, 204)
  assert.equal((await ctx.device('POST', '/guard/v1/state', headers, state)).status, 401)

  const queried = deviceHeaders(key, 'GET', '/guard/v1/requests', MAC, '')
  assert.equal((await ctx.device('GET', '/guard/v1/requests?x=1', queried)).status, 404)
  assert.equal((await ctx.device('GET', '/guard/v1/../api/devices', deviceHeaders(key, 'GET', '/guard/v1/../api/devices', MAC, ''))).status, 404)
  assert.equal((await ctx.device('GET', '/guard/v1/%2e%2e/api/devices', deviceHeaders(key, 'GET', '/guard/v1/%2e%2e/api/devices', MAC, ''))).status, 404)
})

test('only the right node decides its own pending request, once', async (t) => {
  const ctx = await setup()
  t.after(ctx.close)
  const key = await guardedMac(ctx)
  const other = deviceKey()
  await ctx.guards.install(OTHER_MAC, other.jwk, OWNER)
  const grant = await signGrant(ctx.passkeys, OWNER, ctx.owner, { scope: 'device', node: MAC, detail: 'notice: Oi' })
  const waiting = (await ctx.call('POST', '/api/devices/mac1/notice', { title: 'Oi', message: 'x', grant, reason: 'teste' })).json!.waiting as { id: string }
  const refuse = JSON.stringify({ decision: 'refused', until: null, user: 'marina' })
  const path = `/guard/v1/requests/${waiting.id}/decision`
  assert.equal((await ctx.signedCall(other, 'POST', path, OTHER_MAC, refuse)).status, 404)
  const approveWithoutEnd = JSON.stringify({ decision: 'approved', until: null, user: 'marina' })
  assert.equal((await ctx.signedCall(key, 'POST', path, MAC, approveWithoutEnd)).status, 400)
  assert.equal((await ctx.signedCall(key, 'POST', path, MAC, refuse, ctx.seconds())).status, 204)
  ctx.advance(1_000)
  assert.equal((await ctx.signedCall(key, 'POST', path, MAC, refuse, ctx.seconds())).status, 204)
  assert.equal((await ctx.signedCall(key, 'POST', path, MAC, JSON.stringify({ decision: 'approved', until: ctx.seconds() + 1800, user: 'marina' }), ctx.seconds())).status, 409)
  assert.equal(ctx.guards.isOpen(MAC), false)
  const view = await ctx.call('GET', `/api/devices/mac1/guard/requests/${waiting.id}`)
  assert.equal((view.json!.request as { status: string; decidedUser: string }).status, 'refused')
  assert.equal((await ctx.call('POST', '/api/devices/mac1/notice', { title: 'Oi', message: 'x', guardRequest: waiting.id })).status, 409)
  assert.ok(listAudit(ctx.store, { deviceId: MAC, deviceName: 'MAC1' }).some((event) => event.action === 'guard refused' && event.actor === 'marina' && event.detail === `device · ${OWNER}`))
})

test('the guard reports its window and version, and the Registro records when it opens and closes', async (t) => {
  const ctx = await setup()
  t.after(ctx.close)
  const key = await guardedMac(ctx)
  assert.equal(ctx.guards.summary(MAC)?.alive, false)
  const until = ctx.seconds() + 1800
  assert.equal((await ctx.signedCall(key, 'POST', '/guard/v1/state', MAC, JSON.stringify({ open: true, until, version: '1.2.0' }), ctx.seconds())).status, 204)
  assert.deepEqual(
    { open: ctx.guards.isOpen(MAC), until: ctx.guards.summary(MAC)?.openUntil, version: ctx.guards.summary(MAC)?.version, alive: ctx.guards.summary(MAC)?.alive },
    { open: true, until, version: '1.2.0', alive: true },
  )
  ctx.advance(1_000)
  assert.equal((await ctx.signedCall(key, 'POST', '/guard/v1/state', MAC, JSON.stringify({ open: true, until, version: '1.2.0' }), ctx.seconds())).status, 204)
  ctx.advance(1_000)
  assert.equal((await ctx.signedCall(key, 'POST', '/guard/v1/state', MAC, JSON.stringify({ open: false, until: null, version: '1.2.0' }), ctx.seconds())).status, 204)
  assert.equal(ctx.guards.isOpen(MAC), false)
  const actions = listAudit(ctx.store, { deviceId: MAC, deviceName: 'MAC1' }).map((event) => event.action)
  assert.deepEqual(actions.filter((action) => action.startsWith('guard window')), ['guard window closed', 'guard window opened'])
  ctx.advance(61_000)
  assert.equal(ctx.guards.summary(MAC)?.alive, false)
})

test('the guard receives every approved operator key with its root approval, and every root-signed revocation', async (t) => {
  const ctx = await setup()
  t.after(ctx.close)
  const key = await guardedMac(ctx)
  const operator = newAuthenticator()
  const leaver = newAuthenticator()
  await enroll(ctx.passkeys, OPERATOR, operator)
  await enroll(ctx.passkeys, OPERATOR, leaver)
  const approve = await signGrant(ctx.passkeys, OWNER, ctx.owner, { scope: 'key', approve: operator.credentialId })
  await ctx.passkeys.approve(OWNER, operator.credentialId, approve)
  const approveLeaver = await signGrant(ctx.passkeys, OWNER, ctx.owner, { scope: 'key', approve: leaver.credentialId })
  await ctx.passkeys.approve(OWNER, leaver.credentialId, approveLeaver)
  const revoke = await signGrant(ctx.passkeys, OWNER, ctx.owner, { scope: 'key', revoke: leaver.credentialId })
  await ctx.passkeys.revoke(OWNER, leaver.credentialId, revoke)

  const body = JSON.parse((await ctx.signedCall(key, 'GET', '/guard/v1/requests')).text) as {
    keys: { credentialId: string; owner: string; jwk: PublicJwk; approvedAt: string; approvedBy: string; approval: SignedGrant }[]
    revoked: SignedGrant[]
  }
  assert.deepEqual(
    body.keys.map((entry) => [entry.credentialId, entry.owner, entry.approvedBy, entry.approval.grant]),
    [[operator.credentialId, OPERATOR, OWNER, approve.grant]],
  )
  assert.deepEqual(Object.keys(body.keys[0]), ['credentialId', 'owner', 'jwk', 'approvedAt', 'approvedBy', 'approval'])
  assert.ok(!Number.isNaN(Date.parse(body.keys[0].approvedAt)))
  assert.equal(body.keys[0].jwk.kty, 'EC')
  assert.equal(body.keys[0].approval.signature, approve.signature)
  assert.deepEqual(
    body.revoked.map((entry) => [entry.grant, entry.signature]),
    [[revoke.grant, revoke.signature]],
  )
})

test('installing the guard is a signed device action: the script carries the package hash and the pinned config, and the key it prints is stored', async (t) => {
  const ctx = await setup()
  t.after(ctx.close)
  ctx.online(MAC, true)
  const wrong = await signGrant(ctx.passkeys, OWNER, ctx.owner, { scope: 'device', node: MAC, detail: 'diagnose' })
  assert.equal((await ctx.call('POST', '/api/devices/mac1/guard/install', { grant: wrong })).status, 403)

  const grant = await signGrant(ctx.passkeys, OWNER, ctx.owner, { scope: 'device', node: MAC, detail: 'guard install' })
  const started = await ctx.call('POST', '/api/devices/mac1/guard/install', { grant })
  assert.equal(started.status, 200)
  const job = await waitForJob(ctx.call, String(started.json!.id))
  assert.equal(job.status, 'done')

  assert.equal(ctx.scripts.length, 1)
  const { script, grant: sent } = ctx.scripts[0]
  assert.equal(sent?.grant, grant.grant)
  assert.ok(script.includes(createHash('sha256').update('the guard package').digest('hex')))
  assert.match(script, new RegExp(`'${ORIGIN}/guard/v1/download/mac/[0-9]+\\.[A-Za-z0-9_-]{43}'`))
  const config = JSON.parse(Buffer.from(/printf '%s' '([A-Za-z0-9+/=]+)'/.exec(script)![1], 'base64').toString('utf8'))
  assert.deepEqual(config, { panel: ORIGIN, node: MAC, origin: ORIGIN, rpId: 'ti.example.com', rootKeys: ROOT_KEYS, windowSeconds: 1800 })

  assert.deepEqual(ctx.guards.publicKey(MAC), ctx.installed.jwk)
  assert.equal(ctx.guards.summary(MAC)?.installedBy, OWNER)
  const actions = listAudit(ctx.store, { deviceId: MAC, deviceName: 'MAC1' }).map((event) => event.action)
  assert.ok(actions.includes('guard installed'))
  assert.equal((await ctx.call('GET', '/api/devices/mac1')).json!.guard !== null, true)
  assert.deepEqual(ctx.moves, [{ id: MAC, system: 'mac', detail: 'guard install' }])
  assert.ok(actions.includes('guard group changed'))
  assert.deepEqual(
    (job as unknown as { steps: { key: string; status: string }[] }).steps.map((step) => [step.key, step.status]),
    [
      ['guard-install', 'done'],
      ['guard-group', 'done'],
    ],
  )
})

test('when the server refuses the group move the guard stays installed and the job says the move failed', async (t) => {
  const ctx = await setup()
  t.after(ctx.close)
  ctx.online(MAC, true)
  ctx.refuseMoves('Refused by the signed gate: the grant was already used')
  const grant = await signGrant(ctx.passkeys, OWNER, ctx.owner, { scope: 'device', node: MAC, detail: 'guard install' })
  const job = (await waitForJob(ctx.call, String((await ctx.call('POST', '/api/devices/mac1/guard/install', { grant })).json!.id))) as unknown as {
    status: string
    steps: { key: string; status: string; output: string }[]
  }
  assert.equal(job.status, 'done')
  assert.equal(ctx.guards.has(MAC), true)
  assert.deepEqual(job.steps.map((step) => [step.key, step.status]), [
    ['guard-install', 'done'],
    ['guard-group', 'failed'],
  ])
  assert.match(job.steps[1].output, /already used/)
  const failed = listAudit(ctx.store, { deviceId: MAC, deviceName: 'MAC1' }).find((event) => event.action === 'guard group change failed')
  assert.match(failed?.detail ?? '', /already used/)
})

test('confirming a new Mac installs the guard in the same signed action', async (t) => {
  const ctx = await setup()
  t.after(ctx.close)
  ctx.addDevice(computer('node//mac3', 'mesh//macs', 'mac', true))
  assert.equal((await ctx.call('GET', '/api/devices/mac3/guard')).json!.installOnConfirm, true)
  const wrong = await signGrant(ctx.passkeys, OWNER, ctx.owner, { scope: 'device', node: 'node//mac3', detail: 'diagnose' })
  assert.equal((await ctx.call('POST', '/api/devices/mac3/confirm', { personId: null, name: 'MacBook novo', grant: wrong })).status, 403)
  assert.equal(ctx.fleet.isRecognized('node//mac3'), false)

  const grant = await signGrant(ctx.passkeys, OWNER, ctx.owner, { scope: 'device', node: 'node//mac3', detail: 'guard install' })
  const confirmed = await ctx.call('POST', '/api/devices/mac3/confirm', { personId: null, name: 'MacBook novo', grant })
  assert.equal(confirmed.status, 200)
  assert.equal(confirmed.json!.recognized, true)
  assert.equal(confirmed.json!.name, 'MacBook novo')
  const job = await waitForJob(ctx.call, String((confirmed.json!.guardInstall as { id: string }).id))
  assert.equal(job.status, 'done')
  assert.deepEqual([ctx.scripts[0].id, ctx.scripts[0].shell, ctx.scripts[0].grant?.grant], ['node//mac3', 'zsh', grant.grant])
  assert.deepEqual(ctx.guards.publicKey('node//mac3'), ctx.installed.jwk)
  assert.equal((await ctx.call('GET', '/api/devices/mac3/guard')).json!.installOnConfirm, false)
})

test('a Mac is not confirmed without the signature, offline or with no guard package, so no new computer stays without the guard', async (t) => {
  const ctx = await setup()
  t.after(ctx.close)
  ctx.addDevice(computer('node//mac3', 'mesh//macs', 'mac', true))
  const plain = await ctx.call('POST', '/api/devices/mac3/confirm', { personId: null, name: 'MacBook novo' })
  assert.equal(plain.status, 403)
  ctx.addDevice(computer('node//mac4', 'mesh//macs', 'mac', false))
  assert.deepEqual(
    [(await ctx.call('GET', '/api/devices/mac4/guard')).json!.installOnConfirm, (await ctx.call('GET', '/api/devices/mac4/guard')).json!.guardRequired],
    [false, true],
  )
  const grant = await signGrant(ctx.passkeys, OWNER, ctx.owner, { scope: 'device', node: 'node//mac4', detail: 'guard install' })
  const offline = await ctx.call('POST', '/api/devices/mac4/confirm', { personId: null, name: 'Outro Mac', grant })
  assert.equal(offline.status, 409)
  await rm(join(ctx.packagesDir, 'guard-macos.tar.gz'), { force: true })
  ctx.online('node//mac4', true)
  const noPackage = await ctx.call('POST', '/api/devices/mac4/confirm', { personId: null, name: 'Outro Mac', grant })
  assert.equal(noPackage.status, 409)
  for (const name of ['mac3', 'mac4']) {
    const { device } = (await ctx.call('GET', `/api/devices/${name}`)).json as { device: { recognized: boolean } }
    assert.equal(device.recognized, false)
  }
  assert.equal(ctx.scripts.length, 0)
})

test('confirming the device an enrollment brought installs the guard with the same signature', async (t) => {
  const ctx = await setup()
  t.after(ctx.close)
  const started = await ctx.enrollments.start({ kind: 'mac', personId: null, displayName: 'MacBook do cadastro' }, OWNER)
  ctx.addDevice(computer('node//mac5', 'mesh//macs', 'mac', true))
  assert.equal((await ctx.enrollments.get(started.id)).status, 'arrived')
  const grant = await signGrant(ctx.passkeys, OWNER, ctx.owner, { scope: 'device', node: 'node//mac5', detail: 'guard install' })
  assert.equal((await ctx.call('POST', `/api/enrollments/${started.id}/confirm`, {})).status, 403)
  const confirmed = await ctx.call('POST', `/api/enrollments/${started.id}/confirm`, { grant })
  assert.equal(confirmed.status, 200)
  assert.equal(confirmed.json!.status, 'claimed')
  const job = await waitForJob(ctx.call, String((confirmed.json!.guardInstall as { id: string }).id))
  assert.equal(job.status, 'done')
  assert.equal(ctx.guards.has('node//mac5'), true)
})

test('a Windows PC is confirmed only with the guard installing through PowerShell, and without it only while the Windows guard is off', async (t) => {
  const off = await setup({ installs: { mac: true, windows: false, linux: true } })
  t.after(off.close)
  off.addDevice(computer('node//pc2', 'mesh//pc', 'pc', true))
  assert.equal((await off.call('GET', '/api/devices/pc2/guard')).json!.installOnConfirm, false)
  const offGrant = await signGrant(off.passkeys, OWNER, off.owner, { scope: 'device', node: 'node//pc2', detail: 'guard install' })
  const plain = await off.call('POST', '/api/devices/pc2/confirm', { personId: null, name: 'PC novo', grant: offGrant })
  assert.deepEqual([plain.status, plain.json!.guardInstall], [200, null])
  assert.equal((await off.call('POST', '/api/devices/pc1/guard/install', { grant: await signGrant(off.passkeys, OWNER, off.owner, { scope: 'device', node: PC, detail: 'guard install' }) })).status, 400)

  const on = await setup({ installs: { mac: true, windows: true, linux: true } })
  t.after(on.close)
  await writeFile(join(on.packagesDir, 'guard-windows.zip'), 'the windows package')
  on.addDevice(computer('node//pc2', 'mesh//pc', 'pc', true))
  const state = (await on.call('GET', '/api/devices/pc2/guard')).json!
  assert.deepEqual([state.installOnConfirm, state.guardRequired, state.system], [true, true, 'windows'])
  assert.equal((await on.call('POST', '/api/devices/pc2/confirm', { personId: null, name: 'PC novo' })).status, 403)
  const grant = await signGrant(on.passkeys, OWNER, on.owner, { scope: 'device', node: 'node//pc2', detail: 'guard install' })
  const confirmed = await on.call('POST', '/api/devices/pc2/confirm', { personId: null, name: 'PC novo', grant })
  const job = await waitForJob(on.call, String((confirmed.json!.guardInstall as { id: string }).id))
  assert.equal(job.status, 'done')
  assert.equal(on.scripts[0].shell, 'powershell')
  assert.ok(on.scripts[0].script.includes(createHash('sha256').update('the windows package').digest('hex')))
  assert.equal(on.guards.has('node//pc2'), true)
})

test('a confirmed Mac or PC without the guard is marked as missing it, and the mark goes away once the guard is in', async (t) => {
  const ctx = await setup()
  t.after(ctx.close)
  const detail = async (segment: string) => (await ctx.call('GET', `/api/devices/${segment}`)).json!.device as { guarded: boolean; guardMissing: boolean }
  assert.deepEqual(await detail('mac1'), { ...(await detail('mac1')), guarded: false, guardMissing: true })
  assert.equal((await detail('pc1')).guardMissing, true)
  ctx.addDevice(computer('node//mac9', 'mesh//macs', 'mac', true))
  assert.equal((await detail('mac9')).guardMissing, false)
  await guardedMac(ctx)
  ctx.fleet.invalidate()
  assert.deepEqual(await detail('mac1'), { ...(await detail('mac1')), guarded: true, guardMissing: false })
  const list = (await ctx.call('GET', '/api/devices')).json as unknown as { id: string; guardMissing: boolean }[]
  assert.deepEqual(list.filter((device) => device.guardMissing).map((device) => device.id).sort(), [OTHER_MAC, PC].sort())
})

test('an install whose output has no key, or two keys, leaves the computer unguarded', async (t) => {
  const ctx = await setup()
  t.after(ctx.close)
  ctx.online(MAC, true)
  ctx.setInstallOutput(`GUARD-KEY ${JSON.stringify(deviceKey().jwk)}\nGUARD-KEY ${JSON.stringify(deviceKey().jwk)}`)
  const grant = await signGrant(ctx.passkeys, OWNER, ctx.owner, { scope: 'device', node: MAC, detail: 'guard install' })
  const job = await waitForJob(ctx.call, String((await ctx.call('POST', '/api/devices/mac1/guard/install', { grant })).json!.id))
  assert.equal(job.status, 'failed')
  assert.equal(ctx.guards.has(MAC), false)
})

test('the install is refused without a package for the system or on a computer the guard does not cover', async (t) => {
  const ctx = await setup()
  t.after(ctx.close)
  const grant = await signGrant(ctx.passkeys, OWNER, ctx.owner, { scope: 'device', node: PC, detail: 'guard install' })
  assert.equal((await ctx.call('POST', '/api/devices/pc1/guard/install', { grant })).status, 409)
  ctx.addDevice(computer('node//phone1', 'mesh//phones', 'phone', true))
  const phone = await signGrant(ctx.passkeys, OWNER, ctx.owner, { scope: 'device', node: 'node//phone1', detail: 'guard install' })
  assert.equal((await ctx.call('POST', '/api/devices/phone1/guard/install', { grant: phone })).status, 400)
  const empty = new GuardPackages(join(tmpdir(), 'no-guard-packages-here'))
  assert.equal(await empty.sha256('mac'), null)
})

async function waitForJob(call: Awaited<ReturnType<typeof setup>>['call'], id: string) {
  for (let attempt = 0; attempt < 50; attempt++) {
    const job = (await call('GET', `/api/jobs/${id}`)).json as { status: string }
    if (job.status === 'done' || job.status === 'failed') return job
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('the job did not finish')
}

test('the package downloads without a login or a device signature, only with a one-hour link for that system', async (t) => {
  const ctx = await setup()
  t.after(ctx.close)
  const link = (system: string) => new URL(guardDownloadUrl(ORIGIN, system as GuardSystem, TEST_LINKS.links)).pathname
  const download = await ctx.device('GET', link('mac'))
  assert.deepEqual([download.status, download.text], [200, 'the guard package'])
  assert.equal((await ctx.device('GET', '/guard/v1/download/mac')).status, 401)
  assert.equal((await ctx.device('GET', link('linux').replace('/linux/', '/mac/'))).status, 404)
  assert.equal((await ctx.device('GET', `/guard/v1/download/mac/${Math.floor(Date.now() / 1000) + 600}.${'A'.repeat(43)}`)).status, 404)
  assert.equal((await ctx.device('GET', link('windows'))).status, 404)
  assert.equal((await ctx.device('GET', link('beos'))).status, 404)
  assert.equal((await ctx.device('POST', link('mac'))).status, 405)
})

test('a request nobody answers expires after its five minutes and the grace, and the Registro says so', async (t) => {
  const ctx = await setup()
  t.after(ctx.close)
  const key = await guardedMac(ctx)
  const grant = await signGrant(ctx.passkeys, OWNER, ctx.owner, { scope: 'device', node: MAC, detail: 'notice: Oi' })
  const waiting = (await ctx.call('POST', '/api/devices/mac1/notice', { title: 'Oi', message: 'x', grant, reason: 'teste' })).json!.waiting as { id: string }
  ctx.advance(330_000)
  assert.equal((await ctx.guards.viewFresh(waiting.id))?.status, 'pending')
  ctx.advance(31_000)
  assert.equal((await ctx.guards.viewFresh(waiting.id))?.status, 'expired')
  const late = JSON.stringify({ decision: 'approved', until: ctx.seconds() + 1800, user: null })
  assert.equal((await ctx.signedCall(key, 'POST', `/guard/v1/requests/${waiting.id}/decision`, MAC, late, ctx.seconds())).status, 409)
  assert.ok(listAudit(ctx.store, { deviceId: MAC, deviceName: 'MAC1' }).some((event) => event.action === 'guard expired' && event.detail === 'device · no answer'))
})

test('the Slack AI asks the person on the computer screen once, tells them in the thread, and goes on after the ok', async (t) => {
  const ctx = await setup()
  t.after(ctx.close)
  const key = await guardedMac(ctx)
  const told: string[] = []
  let online = false
  const gate = waitingAccessGate({
    guards: ctx.guards,
    online: async () => online,
    audit: new Audit(ctx.store, 'slack'),
    holder: 'request:7',
    email: 'marina@example.com',
    ownerEmail: async () => 'marina@example.com',
    text: 'a impressora sumiu',
    reason: 'Impressora sumiu',
    notify: async (name) => {
      told.push(name)
    },
  })
  assert.equal(gate.covers(MAC), true)
  assert.equal(gate.covers(PC), false)
  assert.match(String(await gate.open({ id: MAC, name: 'MacBook da Marina', kind: 'mac' })), /Call this tool again after they click Allow/)
  const [pending] = await ctx.guards.pending(MAC)
  assert.deepEqual(pending!.asker, { type: 'self', channel: 'slack', email: 'marina@example.com', text: 'a impressora sumiu' })
  assert.equal(pending!.kind, 'ai')
  const body = JSON.stringify({ decision: 'approved', until: ctx.seconds() + 1800, user: 'marina' })
  assert.equal((await ctx.signedCall(key, 'POST', `/guard/v1/requests/${pending!.id}/decision`, MAC, body)).status, 204)
  online = true
  assert.equal(await gate.open({ id: MAC, name: 'MacBook da Marina', kind: 'mac' }), true)
  assert.deepEqual(told, ['MacBook da Marina'])
  assert.equal(ctx.guards.openFor(MAC, 'request:7'), true)
  assert.equal(ctx.guards.openFor(MAC, 'request:8'), false)
  assert.equal(ctx.guards.openFor(MAC, OWNER), false)
  assert.ok(listAudit(ctx.store, { deviceId: MAC, deviceName: 'MAC1' }).some((event) => event.source === 'slack' && event.action === 'guard request' && event.actor === 'marina@example.com'))
})

test('on a PC the Slack message asks for the Windows Hello PIN and says where the access icon is, and on a Mac it stays as it was', () => {
  const pc = approveOnComputer('PC da Marina', true)
  assert.match(pc, /PIN do Windows Hello/)
  assert.match(pc, /seta \^ dos ícones ocultos/)
  const mac = approveOnComputer('MacBook da Marina', false)
  assert.doesNotMatch(mac, /PIN|Windows|ícone/)
  assert.match(mac, /Clique em \*Permitir\* lá\. Ela vale por 30 minutos/)
})

test('the AI tools reach a guarded computer only through its gate', async (t) => {
  const ctx = await setup()
  t.after(ctx.close)
  await guardedMac(ctx)
  const asked: string[] = []
  const base = {
    mesh: {} as Mesh,
    audit: new Audit(ctx.store, 'slack'),
    operator: 'U1',
    isRecognized: () => true,
    devices: async () => [computer(MAC, 'mesh//macs', 'mac', false)],
  }
  const allowed = await findDevice({ ...base, guard: { covers: (id) => id === MAC, open: async (device) => (asked.push(device.id), true) } }, 'mac1', 'pc')
  assert.deepEqual(allowed, { id: MAC, name: 'NODE//MAC1', kind: 'mac' })
  const refused = await findDevice({ ...base, guard: { covers: () => true, open: async () => 'The person refused.' } }, 'mac1', 'pc')
  assert.equal(refused, 'The person refused.')
  assert.match(String(await findDevice(base, 'mac1', 'pc')), /off or off the network/)
  assert.deepEqual(asked, [MAC])
})

test('the guard key line must be exactly one valid P-256 public key', () => {
  const key = deviceKey().jwk
  assert.deepEqual(guardKeyFrom(`log line\nGUARD-KEY ${JSON.stringify(key)}\ndone`), key)
  assert.deepEqual(guardKeyFrom(`GUARD-KEY ${JSON.stringify({ ...key, alg: 'ES256', use: 'sig' })}`), key)
  assert.equal(guardKeyFrom('no key here'), null)
  assert.equal(guardKeyFrom(`GUARD-KEY ${JSON.stringify(key)}\nGUARD-KEY ${JSON.stringify(key)}`), null)
  assert.equal(guardKeyFrom(`GUARD-KEY ${JSON.stringify({ ...key, crv: 'P-384' })}`), null)
  assert.equal(guardKeyFrom(`GUARD-KEY ${JSON.stringify({ ...key, y: key.x })}`), null)
  assert.equal(guardKeyFrom('GUARD-KEY {not json'), null)
})

test('every path that decodes to the guard prefix goes to the guard routes, never to the panel API', () => {
  const at = (url: string) => guardPath({ url } as IncomingMessage)
  assert.equal(at('/guard/v1/requests'), '/guard/v1/requests')
  assert.equal(at('/guard/v1/../api/devices'), '/guard/v1/../api/devices')
  assert.equal(at('/guard%2Fv1/../api/devices'), '/guard%2Fv1/../api/devices')
  assert.equal(at('/%67uard/v1/requests'), '/%67uard/v1/requests')
  assert.equal(at('/api/devices'), null)
  assert.equal(at('/api/guard/v1'), null)
})

test('the guard root keys come from the same file as the support server, and a broken file gives none', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'guard-roots-'))
  const good = join(dir, 'root-keys.json')
  const jwk = deviceKey().jwk
  await writeFile(good, JSON.stringify([{ credentialId: 'abc', owner: OWNER, jwk: { y: jwk.y, x: jwk.x, kty: 'EC', crv: 'P-256' } }]))
  assert.deepEqual(await readGuardRootKeys(good), [{ credentialId: 'abc', owner: OWNER, jwk: { crv: 'P-256', kty: 'EC', x: jwk.x, y: jwk.y } }])
  const broken = join(dir, 'broken.json')
  await writeFile(broken, '[]')
  assert.equal(await readGuardRootKeys(broken), null)
  assert.equal(await readGuardRootKeys(join(dir, 'missing.json')), null)
  assert.equal(await readGuardRootKeys(undefined), null)
})

test('the Windows install script downloads into a folder only SYSTEM and Administrators can use, checks the hash, locks the guard folder the same way and writes the config before it runs the guard', () => {
  const script = windowsInstallScript('https://ti.example.com/guard/v1/download/windows', 'cd'.repeat(32), {
    panel: ORIGIN,
    node: PC,
    origin: ORIGIN,
    rpId: 'ti.example.com',
    rootKeys: ROOT_KEYS,
    windowSeconds: 1800,
  })
  const lines = script.split('\n')
  const at = (needle: string) => lines.findIndex((line) => line.includes(needle))
  assert.equal(lines[0], "$ErrorActionPreference = 'Stop'")
  assert.ok(lines[at('Get-FileHash')].includes('cd'.repeat(32)))
  assert.ok(at('Get-FileHash') < at('Expand-Archive'))
  assert.ok(at('SetAccessRuleProtection') < at('config.json'))
  assert.ok(lines[at('$guardTmp = ') + 1].startsWith('[IO.Directory]::CreateDirectory($guardTmp, $adminsOnly)'))
  assert.ok(at('CreateDirectory($guardTmp') < at('Invoke-WebRequest'))
  assert.ok(!script.includes('New-Item -ItemType Directory -Path $guardTmp'))
  assert.ok(at('Expand-Archive') < at('Set-Acl -Path $guardDir') && at('Set-Acl -Path $guardDir') < at('config.json'))
  assert.ok(!script.includes('S-1-5-32-545'))
  assert.ok(at('config.json') < at('guard.exe') && at('guard.exe') < at('$LASTEXITCODE'))
  const config = JSON.parse(Buffer.from(/FromBase64String\('([A-Za-z0-9+/=]+)'\)/.exec(script)![1], 'base64').toString('utf8'))
  assert.equal(config.node, PC)
})

test('the Mac install script checks the hash before it runs anything from the package, and extracts it into a folder only root can write', () => {
  const script = macInstallScript('https://ti.example.com/guard/v1/download/mac', 'ab'.repeat(32), {
    panel: ORIGIN,
    node: MAC,
    origin: ORIGIN,
    rpId: 'ti.example.com',
    rootKeys: ROOT_KEYS,
    windowSeconds: 1800,
  })
  const lines = script.split('\n')
  const check = lines.findIndex((line) => line.includes('shasum -a 256 -c'))
  const folder = lines.indexOf('/usr/bin/install -d -o root -g wheel -m 0700 "$guard_tmp/package"')
  const extract = lines.indexOf('/usr/bin/tar --no-same-owner -xzf "$guard_tmp/guard-macos.tar.gz" -C "$guard_tmp/package"')
  const config = lines.findIndex((line) => line.includes('"$guard_dir/config.json"'))
  const run = lines.findIndex((line) => line === '"$guard_tmp/package/guard" install')
  assert.equal(lines[0], 'set -eu')
  assert.ok(check > 0 && check < folder && folder < extract && extract < config && config < run)
  assert.ok(!script.includes('/bin/mkdir'))
  assert.ok(lines[check].includes('ab'.repeat(32)))
})

test('the Linux install script checks the hash before it runs anything from the package, and works in a folder only root can use', () => {
  const script = linuxInstallScript('https://ti.example.com/guard/v1/download/linux', 'ab'.repeat(32), {
    panel: ORIGIN,
    node: LINUX,
    origin: ORIGIN,
    rpId: 'ti.example.com',
    rootKeys: ROOT_KEYS,
    windowSeconds: 1800,
  })
  const lines = script.split('\n')
  const staging = lines.indexOf('guard_tmp=$(mktemp -d /opt/it-support-guard-install.XXXXXX)')
  const locked = lines.indexOf('chmod 0700 "$guard_tmp"')
  const download = lines.findIndex((line) => line.includes('curl -fsSL') && line.includes('wget -q --https-only'))
  const check = lines.findIndex((line) => line.includes('sha256sum -c -'))
  const extract = lines.indexOf('tar --no-same-owner -xzf "$guard_tmp/guard-linux.tar.gz" -C "$guard_tmp/package"')
  const config = lines.indexOf('install -o root -g root -m 0600 "$guard_tmp/config.json" "$guard_dir/config.json"')
  const run = lines.indexOf('"$guard_tmp/package/$guard_arch/guard" install')
  assert.equal(lines[0], 'set -eu')
  assert.ok(lines.indexOf('umask 077') < staging)
  assert.ok(staging < locked && locked < download && download < check && check < extract && extract < config && config < run)
  assert.ok(lines[check].includes('ab'.repeat(32)))
  assert.ok(!script.includes('/tmp') && !script.includes('/run'))
})

test('the install scripts put the config where the named guard looks for it', () => {
  const config = { panel: ORIGIN, node: MAC, origin: ORIGIN, rpId: 'ti.example.com', rootKeys: ROOT_KEYS, windowSeconds: 1800 }
  const url = 'https://ti.example.com/guard/v1/download/mac'
  const hash = 'ab'.repeat(32)
  assert.ok(macInstallScript(url, hash, config, 'Northwind Guard').includes("guard_dir='/Library/Application Support/Northwind Guard'"))
  const linux = linuxInstallScript(url, hash, config, 'Northwind Guard')
  assert.ok(linux.includes("guard_dir='/var/lib/northwind-guard'") && linux.includes('mktemp -d /opt/northwind-guard-install.XXXXXX'))
  assert.ok(windowsInstallScript(url, hash, config, 'Northwind Guard').includes("Join-Path $env:ProgramData 'Northwind Guard'"))
  assert.equal(guardName(' Northwind Guard '), 'Northwind Guard')
  assert.equal(guardName(''), 'IT Support Guard')
  assert.throws(() => guardName("Guard'; rm -rf /"))
})

test('a Linux computer gets the guard as a signed action, through the Linux shell, and moves to its guarded group', async (t) => {
  const ctx = await setup()
  t.after(ctx.close)
  ctx.addDevice(computer(LINUX, 'mesh//linux', 'linux', true))
  ctx.fleet.confirm(LINUX, null, 'Notebook da Marina', OWNER)
  assert.equal(((await ctx.call('GET', '/api/devices/linux1')).json!.device as { guardMissing: boolean }).guardMissing, true)

  const grant = await signGrant(ctx.passkeys, OWNER, ctx.owner, { scope: 'device', node: LINUX, detail: 'guard install' })
  const started = await ctx.call('POST', '/api/devices/linux1/guard/install', { grant })
  assert.equal(started.status, 200)
  assert.equal((await waitForJob(ctx.call, String(started.json!.id))).status, 'done')

  assert.equal(ctx.scripts.length, 1)
  const { script, shell, grant: sent } = ctx.scripts[0]
  assert.equal(shell, 'linux')
  assert.equal(sent?.grant, grant.grant)
  assert.ok(script.includes(createHash('sha256').update('the Linux guard package').digest('hex')))
  assert.match(script, new RegExp(`'${ORIGIN}/guard/v1/download/linux/[0-9]+\\.[A-Za-z0-9_-]{43}'`))
  assert.deepEqual(ctx.guards.publicKey(LINUX), ctx.installed.jwk)
  assert.deepEqual(ctx.moves, [{ id: LINUX, system: 'linux', detail: 'guard install' }])
})

test('a new Linux computer is only confirmed with its guard installing', async (t) => {
  const ctx = await setup()
  t.after(ctx.close)
  ctx.addDevice(computer(LINUX, 'mesh//linux', 'linux', true))
  const state = (await ctx.call('GET', '/api/devices/linux1/guard')).json!
  assert.equal(state.guardRequired, true)
  assert.equal(state.installOnConfirm, true)
  assert.notEqual((await ctx.call('POST', '/api/devices/linux1/confirm', { personId: null, name: 'Notebook' })).status, 200)
  assert.equal(ctx.fleet.isRecognized(LINUX), false)

  await rm(join(ctx.packagesDir, 'guard-linux.tar.gz'), { force: true })
  const blocked = (await ctx.call('GET', '/api/devices/linux1/guard')).json!
  assert.equal(blocked.guardRequired, true)
  assert.equal(blocked.installOnConfirm, false)
})

test('a guarded Mac online with its guard silent for over 5 minutes goes back to Macs at once, marked, and the operators hear it once', async (t) => {
  const ctx = await setup()
  t.after(ctx.close)
  await guardedMac(ctx)
  ctx.inGroup(MAC, 'mesh//guarded-macs')
  ctx.online(MAC, true)
  await ctx.guards.report(MAC, true, ctx.seconds() + 1800, '0.2.0')
  const { alerts, check } = watchFor(ctx)
  ctx.advance(4 * 60_000)
  await check()
  assert.deepEqual(ctx.moves, [])
  ctx.advance(2 * 60_000)
  await check()
  assert.deepEqual(ctx.moves, [{ id: MAC, system: 'mac', detail: null }])
  assert.deepEqual(alerts, [{ node: MAC, name: 'MacBook da Marina', reason: 'silent', moved: true }])
  assert.equal(ctx.guards.summary(MAC)?.lostReason, 'silent')
  const actions = listAudit(ctx.store, { deviceId: MAC, deviceName: 'MAC1' }).map((event) => [event.action, event.detail])
  assert.ok(actions.some(([action, detail]) => action === 'guard lost' && detail === 'silent'))
  assert.ok(actions.some(([action, detail]) => action === 'guard group changed' && detail === 'out'))
  await check()
  assert.equal(ctx.moves.length, 1)
  assert.equal(alerts.length, 1)
  const card = (await ctx.call('GET', '/api/devices/mac1')).json!.guard as { lostAt: string | null; lostReason: string | null }
  assert.ok(card.lostAt)
  assert.equal(card.lostReason, 'silent')
})

test('a guarded Mac whose agent stays online outside an open window for 90 seconds goes back to Macs, but not right after the install', async (t) => {
  const ctx = await setup()
  t.after(ctx.close)
  await guardedMac(ctx)
  ctx.inGroup(MAC, 'mesh//guarded-macs')
  ctx.online(MAC, true)
  ctx.guards.seen(MAC)
  const { alerts, check } = watchFor(ctx)
  await check()
  ctx.advance(2 * 60_000)
  ctx.guards.seen(MAC)
  await check()
  assert.deepEqual(ctx.moves, [])
  ctx.advance(61_000)
  ctx.guards.seen(MAC)
  await check()
  ctx.advance(60_000)
  ctx.guards.seen(MAC)
  await check()
  assert.deepEqual(ctx.moves, [])
  ctx.advance(31_000)
  ctx.guards.seen(MAC)
  await check()
  assert.deepEqual(ctx.moves, [{ id: MAC, system: 'mac', detail: null }])
  assert.equal(alerts[0].reason, 'outside-window')
  assert.equal(ctx.guards.summary(MAC)?.lostReason, 'outside-window')
})

test('a guarded Mac inside an open window, or offline, is left alone', async (t) => {
  const ctx = await setup()
  t.after(ctx.close)
  await guardedMac(ctx)
  ctx.inGroup(MAC, 'mesh//guarded-macs')
  ctx.online(MAC, true)
  const { alerts, check } = watchFor(ctx)
  ctx.advance(4 * 60_000)
  await ctx.guards.report(MAC, true, ctx.seconds() + 1800, '0.2.0')
  for (let minute = 0; minute < 4; minute++) {
    ctx.advance(60_000)
    ctx.guards.seen(MAC)
    await check()
  }
  await ctx.guards.report(MAC, false, null, '0.2.0')
  ctx.online(MAC, false)
  ctx.advance(10 * 60_000)
  await check()
  assert.deepEqual([ctx.moves, alerts], [[], []])
  assert.equal(ctx.guards.summary(MAC)?.lostAt, null)
})

test('reinstalling the guard clears the mark', async (t) => {
  const ctx = await setup()
  t.after(ctx.close)
  await guardedMac(ctx)
  ctx.inGroup(MAC, 'mesh//guarded-macs')
  ctx.online(MAC, true)
  const { check } = watchFor(ctx)
  ctx.advance(6 * 60_000)
  await check()
  assert.equal(ctx.guards.summary(MAC)?.lostReason, 'silent')
  await guardedMac(ctx)
  assert.deepEqual([ctx.guards.summary(MAC)?.lostAt, ctx.guards.summary(MAC)?.lostReason], [null, null])
})

test('a Mac sent back to Macs while its guard was lost is marked outside, its screen is refused before any passkey, and the team hears it once when the guard is back', async (t) => {
  const ctx = await setup({ guardedGroupNames: new Set(['Guarded Macs', 'Guarded Windows PCs', 'Guarded Linux']) })
  t.after(ctx.close)
  await guardedMac(ctx)
  ctx.inGroup(MAC, 'mesh//guarded-macs')
  ctx.online(MAC, true)
  const outsideOf = async () => ((await ctx.call('GET', '/api/devices/mac1')).json!.device as { guardOutside: boolean }).guardOutside
  assert.equal(await outsideOf(), false)
  const { alerts, outside, check } = watchFor(ctx)
  ctx.advance(6 * 60_000)
  await check()
  assert.deepEqual(alerts.map((alert) => [alert.reason, alert.moved]), [['silent', true]])
  assert.equal(await outsideOf(), true)
  await check()
  assert.deepEqual(outside, [])
  await ctx.guards.report(MAC, false, null, '0.2.0')
  await check()
  await check()
  assert.deepEqual(outside, [{ node: MAC, name: 'MacBook da Marina' }])
  const actions = listAudit(ctx.store, { deviceId: MAC, deviceName: 'MAC1' }).map((event) => [event.action, event.detail])
  assert.equal(actions.filter(([action, detail]) => action === 'guard outside the guarded group' && detail === 'silent').length, 1)
  const refused = await ctx.call('POST', '/api/devices/mac1/screen-ticket', { reason: 'ver a impressora' })
  assert.equal(refused.status, 409)
  assert.equal(refused.json!.error, GUARD_OUTSIDE)
  assert.equal(ctx.store.prepare('SELECT count(*) AS n FROM guard_requests').get()!.n, 0)
  ctx.inGroup(MAC, 'mesh//guarded-macs')
  assert.equal(await outsideOf(), false)
  await check()
  ctx.inGroup(MAC, 'mesh//macs')
  await ctx.guards.report(MAC, false, null, '0.2.0')
  await check()
  assert.equal(outside.length, 2)
})

test('a computer without the guard in an open group is not outside anything, and nobody is alerted', async (t) => {
  const ctx = await setup({ guardedGroupNames: new Set(['Guarded Macs', 'Guarded Windows PCs', 'Guarded Linux']) })
  t.after(ctx.close)
  ctx.online(MAC, true)
  const { outside, check } = watchFor(ctx)
  await check()
  assert.deepEqual(outside, [])
  assert.equal(((await ctx.call('GET', '/api/devices/mac1')).json!.device as { guardOutside: boolean }).guardOutside, false)
})

test('a device in the guarded group with no guard on record goes back too, and a move that keeps failing is reported once', async (t) => {
  const ctx = await setup()
  t.after(ctx.close)
  ctx.inGroup(MAC, 'mesh//guarded-macs')
  ctx.online(MAC, true)
  ctx.refuseMoves('Permission denied')
  const { alerts, check } = watchFor(ctx)
  await check()
  await check()
  assert.deepEqual(alerts, [{ node: MAC, name: 'MacBook da Marina', reason: 'missing', moved: false }])
  const actions = listAudit(ctx.store, { deviceId: MAC, deviceName: 'MAC1' }).map((event) => event.action)
  assert.equal(actions.filter((action) => action === 'guard group change failed').length, 1)
  assert.equal(actions.filter((action) => action === 'guard lost').length, 1)
})

test('the request on the screen carries the email of the Slack account that asked, when it is the owner', async (t) => {
  const ctx = await setup()
  t.after(ctx.close)
  await guardedMac(ctx)
  const gate = waitingAccessGate({
    guards: ctx.guards,
    online: async () => false,
    audit: new Audit(ctx.store, 'slack'),
    holder: 'request:10',
    email: 'Marina@Example.com',
    ownerEmail: async () => 'marina@example.com',
    text: 'meu mac está lento',
    reason: 'Mac lento',
    notify: async () => undefined,
  })
  await gate.open({ id: MAC, name: 'MacBook da Marina', kind: 'mac' })
  const row = ctx.store.prepare('SELECT asker FROM guard_requests').get() as { asker: string }
  assert.equal(JSON.parse(row.asker).email, 'marina@example.com')
})

test('moving a computer to another owner needs the passkey, signed for that very owner', async (t) => {
  const ctx = await setup()
  t.after(ctx.close)
  const marina = createPerson(ctx.store, { name: 'Marina', email: 'marina@example.com' }, OWNER)
  const path = `/api/devices/${encodeURIComponent(PC)}/person`
  assert.equal((await ctx.call('PUT', path, { personId: marina.id })).status, 403)
  const stock = await signGrant(ctx.passkeys, OWNER, ctx.owner, { scope: 'device', node: PC, detail: ownerDetail(null) })
  assert.equal((await ctx.call('PUT', path, { personId: marina.id, grant: stock })).status, 403)
  const other = await signGrant(ctx.passkeys, OWNER, ctx.owner, { scope: 'device', node: MAC, detail: ownerDetail(marina.id) })
  assert.equal((await ctx.call('PUT', path, { personId: marina.id, grant: other })).status, 403)
  const right = await signGrant(ctx.passkeys, OWNER, ctx.owner, { scope: 'device', node: PC, detail: ownerDetail(marina.id) })
  const moved = await ctx.call('PUT', path, { personId: marina.id, grant: right })
  assert.equal(moved.status, 200)
  assert.equal((moved.json?.person as { id: number } | null)?.id, marina.id)
})

test('changing the email or the Slack of a person needs the passkey, and the other fields do not', async (t) => {
  const ctx = await setup()
  t.after(ctx.close)
  const marina = createPerson(ctx.store, { name: 'Marina', email: 'marina@example.com', slackId: 'U0MARINA1' }, OWNER)
  const path = `/api/people/${marina.id}`
  assert.equal((await ctx.call('PUT', path, { name: 'Marina Souza', email: 'marina@example.com', slackId: 'U0MARINA1', area: 'Tecnologia' })).status, 200)
  const swap = { name: 'Marina Souza', email: 'marina@example.com', slackId: 'U0INTRUSO' }
  assert.equal((await ctx.call('PUT', path, swap)).status, 403)
  const wrong = await signGrant(ctx.passkeys, OWNER, ctx.owner, { scope: 'device', node: null, detail: identityDetail(marina.id, 'marina@example.com', 'U0OUTRO1') })
  assert.equal((await ctx.call('PUT', path, { ...swap, grant: wrong })).status, 403)
  const options = await ctx.call('POST', '/api/grants/options', { scope: 'identity', personId: marina.id, email: ' Marina@Example.com ', slackId: 'U0INTRUSO' })
  assert.equal(JSON.parse(String(options.json?.grant)).detail, identityDetail(marina.id, 'marina@example.com', 'U0INTRUSO'))
  const right = await signGrant(ctx.passkeys, OWNER, ctx.owner, { scope: 'device', node: null, detail: identityDetail(marina.id, 'marina@example.com', 'U0INTRUSO') })
  const saved = await ctx.call('PUT', path, { ...swap, grant: right })
  assert.equal(saved.status, 200)
  assert.equal(saved.json?.slackId, 'U0INTRUSO')
})
