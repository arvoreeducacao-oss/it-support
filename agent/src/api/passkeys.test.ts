import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, type KeyObject, randomBytes, sign } from 'node:crypto'
import { mkdtemp } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { isoBase64URL, isoCBOR } from '@simplewebauthn/server/helpers'
import { Audit, listAudit } from '../audit.ts'
import { openStore } from '../store.ts'
import { HttpError, Router } from './http.ts'
import { type KeyGate, type PasskeyConfig, Passkeys, type PublicJwk, type SignedGrant, approvalDetail, canonicalGrant, parseGrant, sessionTokenFrom } from './passkeys.ts'

const ORIGIN = 'https://ti.example.com'
const CONFIG: PasskeyConfig = { origin: ORIGIN, rpId: 'ti.example.com', rpName: 'IT panel', required: true }
const OWNER = 'owner@example.com'
const OPERATOR = 'operator@example.com'

const b64 = (bytes: Uint8Array) => isoBase64URL.fromBuffer(new Uint8Array(bytes))
const sha256 = (data: Uint8Array | string) => new Uint8Array(createHash('sha256').update(data).digest())
const join8 = (...parts: Uint8Array[]) => new Uint8Array(Buffer.concat(parts))

type Authenticator = { credentialId: string; privateKey: KeyObject; cosePublicKey: Uint8Array; counter: number }

function newAuthenticator(kind: 'ec' | 'ed25519' = 'ec'): Authenticator {
  const credentialId = b64(randomBytes(32))
  if (kind === 'ed25519') {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    const jwk = publicKey.export({ format: 'jwk' })
    const cosePublicKey = isoCBOR.encode(
      new Map<number, number | Uint8Array>([
        [1, 1],
        [3, -8],
        [-1, 6],
        [-2, isoBase64URL.toBuffer(jwk.x!)],
      ]),
    )
    return { credentialId, privateKey, cosePublicKey, counter: 0 }
  }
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
  return { credentialId, privateKey, cosePublicKey, counter: 0 }
}

function clientData(type: string, challenge: string, origin = ORIGIN): Uint8Array {
  return new Uint8Array(Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }), 'utf8'))
}

function registrationResponse(auth: Authenticator, challenge: string) {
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
  return {
    id: auth.credentialId,
    rawId: auth.credentialId,
    type: 'public-key' as const,
    clientExtensionResults: {},
    response: { clientDataJSON: b64(clientData('webauthn.create', challenge)), attestationObject: b64(attestationObject), transports: ['internal' as const] },
  }
}

function assertion(auth: Authenticator, challenge: string, options: { origin?: string; flags?: number } = {}) {
  auth.counter += 1
  const counter = new Uint8Array([0, 0, (auth.counter >> 8) & 0xff, auth.counter & 0xff])
  const authenticatorData = join8(sha256(CONFIG.rpId), new Uint8Array([options.flags ?? 0x05]), counter)
  const data = clientData('webauthn.get', challenge, options.origin)
  const signed = join8(authenticatorData, sha256(data))
  const signature = auth.privateKey.asymmetricKeyType === 'ed25519' ? sign(null, signed, auth.privateKey) : sign('sha256', signed, auth.privateKey)
  return { authenticatorData: b64(authenticatorData), clientDataJSON: b64(data), signature: b64(new Uint8Array(signature)) }
}

type GateCall = { op: 'trust'; credentialId: string; owner: string; jwk: PublicJwk; grant: string } | { op: 'distrust'; credentialId: string; grant: string }

function supportServer() {
  const calls: GateCall[] = []
  let refusal: string | null = null
  const gate: KeyGate = {
    async trustKey(key, approval) {
      if (refusal) throw new Error(refusal)
      calls.push({ op: 'trust', ...key, grant: approval.grant })
    },
    async distrustKey(credentialId, revocation) {
      if (refusal) throw new Error(refusal)
      calls.push({ op: 'distrust', credentialId, grant: revocation.grant })
    },
  }
  return { gate, calls, refuse: (reason: string | null) => (refusal = reason) }
}

async function setup() {
  const store = openStore(join(await mkdtemp(join(tmpdir(), 'passkeys-test-')), 'panel.db'))
  let now = Date.parse('2026-10-30T12:00:00Z')
  const server = supportServer()
  const passkeys = new Passkeys(store, new Audit(store, 'panel'), CONFIG, () => new Set([OWNER]), server.gate, () => now)
  return { store, passkeys, server, advance: (ms: number) => (now += ms) }
}

async function enroll(passkeys: Passkeys, operator: string, auth: Authenticator, label = 'phone') {
  const options = await passkeys.registrationOptions(operator)
  return passkeys.register(operator, registrationResponse(auth, options.challenge), label)
}

async function signIn(passkeys: Passkeys, operator: string, auth: Authenticator) {
  const options = await passkeys.loginOptions(operator)
  return passkeys.login(operator, { id: auth.credentialId, rawId: auth.credentialId, type: 'public-key', clientExtensionResults: {}, response: assertion(auth, options.challenge) })
}

async function signGrant(passkeys: Passkeys, operator: string, auth: Authenticator, request: Parameters<Passkeys['grantOptions']>[2], options: { origin?: string; flags?: number } = {}): Promise<SignedGrant> {
  const { options: requestOptions, grant } = await passkeys.grantOptions(operator, auth.credentialId, request)
  return { grant, credentialId: auth.credentialId, ...assertion(auth, requestOptions.challenge, options) }
}

const rejects = (promise: Promise<unknown>, status: number) => assert.rejects(promise, (error: unknown) => error instanceof HttpError && error.status === status)

test('the owner first passkey is the root and needs no approval, any other passkey waits', async () => {
  const { passkeys } = await setup()
  const owner = await enroll(passkeys, OWNER, newAuthenticator())
  assert.equal(owner.status, 'active')
  assert.equal(owner.root, true)
  const second = await enroll(passkeys, OWNER, newAuthenticator(), 'laptop')
  assert.equal(second.status, 'pending')
  const operator = await enroll(passkeys, OPERATOR, newAuthenticator())
  assert.equal(operator.status, 'pending')
  assert.equal(operator.root, false)
})

test('an operator who is not the owner never becomes root, even when no root exists', async () => {
  const { passkeys } = await setup()
  const key = await enroll(passkeys, OPERATOR, newAuthenticator())
  assert.equal(key.status, 'pending')
  await rejects(passkeys.loginOptions(OPERATOR), 409)
})

test('signing in with the passkey opens an 8 hour session tied to that operator', async () => {
  const { passkeys, advance } = await setup()
  const auth = newAuthenticator()
  await enroll(passkeys, OWNER, auth)
  const token = await signIn(passkeys, OWNER, auth)
  assert.deepEqual(passkeys.session(OWNER, token), { credentialId: auth.credentialId })
  assert.equal(passkeys.session(OPERATOR, token), null)
  assert.equal(passkeys.session(OWNER, 'forged'), null)
  advance(8 * 3600_000 + 1)
  assert.equal(passkeys.session(OWNER, token), null)
})

test('a login challenge works once and only for whoever asked for it', async () => {
  const { passkeys } = await setup()
  const auth = newAuthenticator()
  await enroll(passkeys, OWNER, auth)
  const options = await passkeys.loginOptions(OWNER)
  const response = { id: auth.credentialId, rawId: auth.credentialId, type: 'public-key' as const, clientExtensionResults: {}, response: assertion(auth, options.challenge) }
  await passkeys.login(OWNER, response)
  await rejects(passkeys.login(OWNER, { ...response, response: assertion(auth, options.challenge) }), 401)
})

test('the owner approves a pending passkey with a signature, and only then the operator can sign in', async () => {
  const { store, passkeys } = await setup()
  const owner = newAuthenticator()
  await enroll(passkeys, OWNER, owner)
  const operator = newAuthenticator('ed25519')
  await enroll(passkeys, OPERATOR, operator)
  const signed = await signGrant(passkeys, OWNER, owner, { scope: 'key', approve: operator.credentialId })
  const grant = parseGrant(signed.grant)
  assert.equal(grant.scope, 'key')
  assert.equal(grant.node, null)
  assert.match(grant.detail, new RegExp(`^approve:${operator.credentialId}:[A-Za-z0-9_-]{43}:${OPERATOR}$`))
  const approved = await passkeys.approve(OWNER, operator.credentialId, signed)
  assert.equal(approved.status, 'active')
  assert.equal(approved.approvedBy, OWNER)
  const token = await signIn(passkeys, OPERATOR, operator)
  assert.ok(passkeys.session(OPERATOR, token))
  assert.ok(listAudit(store).some((event) => event.action === 'passkey approved'))
})

test('an approval signature cannot be replayed or reused for another passkey', async () => {
  const { passkeys } = await setup()
  const owner = newAuthenticator()
  await enroll(passkeys, OWNER, owner)
  const first = newAuthenticator()
  const second = newAuthenticator()
  await enroll(passkeys, OPERATOR, first)
  await enroll(passkeys, OPERATOR, second, 'laptop')
  const signed = await signGrant(passkeys, OWNER, owner, { scope: 'key', approve: first.credentialId })
  await rejects(passkeys.approve(OWNER, second.credentialId, signed), 403)
  await passkeys.approve(OWNER, first.credentialId, signed)
  await rejects(passkeys.approve(OWNER, first.credentialId, signed), 404)
})

test('only the root passkey of the owner approves passkeys', async () => {
  const { passkeys } = await setup()
  const owner = newAuthenticator()
  await enroll(passkeys, OWNER, owner)
  const operator = newAuthenticator()
  await enroll(passkeys, OPERATOR, operator)
  await passkeys.approve(OWNER, operator.credentialId, await signGrant(passkeys, OWNER, owner, { scope: 'key', approve: operator.credentialId }))
  const another = newAuthenticator()
  await enroll(passkeys, 'third@example.com', another)
  await rejects(passkeys.grantOptions(OPERATOR, operator.credentialId, { scope: 'key', approve: another.credentialId }), 403)
})

test('a device grant is checked for signer, node, scope, origin, user verification and lifetime', async () => {
  const { passkeys, advance } = await setup()
  const owner = newAuthenticator()
  await enroll(passkeys, OWNER, owner)
  const request = { scope: 'device' as const, node: 'node//pc1', detail: 'diagnose' }
  const good = await signGrant(passkeys, OWNER, owner, request)
  const grant = await passkeys.verifyGrant(OWNER, good, { scope: 'device', node: 'node//pc1' })
  assert.equal(grant.detail, 'diagnose')
  await rejects(passkeys.verifyGrant(OWNER, good, { scope: 'device', node: 'node//pc2' }), 403)
  await rejects(passkeys.verifyGrant(OWNER, good, { scope: 'screen', node: 'node//pc1' }), 403)
  await rejects(passkeys.verifyGrant(OPERATOR, good, { scope: 'device', node: 'node//pc1' }), 403)
  await rejects(passkeys.verifyGrant(OWNER, await signGrant(passkeys, OWNER, owner, request, { origin: 'https://evil.example.com' }), { scope: 'device', node: 'node//pc1' }), 403)
  await rejects(passkeys.verifyGrant(OWNER, await signGrant(passkeys, OWNER, owner, request, { flags: 0x01 }), { scope: 'device', node: 'node//pc1' }), 403)
  const tampered = { ...good, grant: good.grant.replace('node//pc1', 'node//pc2') }
  await rejects(passkeys.verifyGrant(OWNER, tampered, { scope: 'device', node: 'node//pc2' }), 403)
  advance(15 * 60_000 + 1000)
  await rejects(passkeys.verifyGrant(OWNER, good, { scope: 'device', node: 'node//pc1' }), 403)
})

test('a grant that claims a longer life than its scope allows is refused', async () => {
  const { passkeys } = await setup()
  const owner = newAuthenticator()
  await enroll(passkeys, OWNER, owner)
  const long = canonicalGrant({ v: 1, op: OWNER, cred: owner.credentialId, node: 'node//pc1', scope: 'screen', detail: 'screen', exp: Math.floor(Date.parse('2026-10-30T12:00:00Z') / 1000) + 3600, nonce: b64(randomBytes(16)) })
  const challenge = b64(sha256(long))
  await rejects(passkeys.verifyGrant(OWNER, { grant: long, credentialId: owner.credentialId, ...assertion(owner, challenge) }, { scope: 'screen', node: 'node//pc1' }), 403)
})

test('revoking a passkey ends its sessions and its signatures stop working', async () => {
  const { passkeys } = await setup()
  const owner = newAuthenticator()
  await enroll(passkeys, OWNER, owner)
  const operator = newAuthenticator()
  await enroll(passkeys, OPERATOR, operator)
  await passkeys.approve(OWNER, operator.credentialId, await signGrant(passkeys, OWNER, owner, { scope: 'key', approve: operator.credentialId }))
  const token = await signIn(passkeys, OPERATOR, operator)
  const grant = await signGrant(passkeys, OPERATOR, operator, { scope: 'device', node: 'node//pc1', detail: 'diagnose' })
  await passkeys.revoke(OWNER, operator.credentialId, await signGrant(passkeys, OWNER, owner, { scope: 'key', revoke: operator.credentialId }))
  assert.equal(passkeys.session(OPERATOR, token), null)
  await rejects(passkeys.verifyGrant(OPERATOR, grant, { scope: 'device', node: 'node//pc1' }), 403)
})

test('an approved passkey reaches the support server with the owner signature, and a refusal there keeps it pending', async () => {
  const { passkeys, server } = await setup()
  const owner = newAuthenticator()
  await enroll(passkeys, OWNER, owner)
  const operator = newAuthenticator('ed25519')
  await enroll(passkeys, OPERATOR, operator)
  server.refuse('the support server did not answer within 20 s')
  await rejects(passkeys.approve(OWNER, operator.credentialId, await signGrant(passkeys, OWNER, owner, { scope: 'key', approve: operator.credentialId })), 502)
  assert.equal(passkeys.list(OWNER, true).find((key) => key.credentialId === operator.credentialId)?.status, 'pending')
  server.refuse(null)
  const signed = await signGrant(passkeys, OWNER, owner, { scope: 'key', approve: operator.credentialId })
  await passkeys.approve(OWNER, operator.credentialId, signed)
  const [call] = server.calls
  assert.ok(call?.op === 'trust')
  assert.deepEqual([server.calls.length, call.credentialId, call.owner, call.grant], [1, operator.credentialId, OPERATOR, signed.grant])
  assert.equal(parseGrant(signed.grant).detail, approvalDetail(call.credentialId, call.jwk, call.owner))
})

test('revoking an active passkey drops it from the support server first, and refusing a pending one never reaches it', async () => {
  const { passkeys, server } = await setup()
  const owner = newAuthenticator()
  await enroll(passkeys, OWNER, owner)
  const operator = newAuthenticator()
  await enroll(passkeys, OPERATOR, operator)
  await passkeys.approve(OWNER, operator.credentialId, await signGrant(passkeys, OWNER, owner, { scope: 'key', approve: operator.credentialId }))
  const waiting = newAuthenticator()
  await enroll(passkeys, 'third@example.com', waiting)
  server.refuse('the support server did not drop the passkey (refused)')
  await rejects(passkeys.revoke(OWNER, operator.credentialId, await signGrant(passkeys, OWNER, owner, { scope: 'key', revoke: operator.credentialId })), 502)
  assert.equal(passkeys.list(OWNER, true).find((key) => key.credentialId === operator.credentialId)?.status, 'active')
  server.refuse(null)
  const revocation = await signGrant(passkeys, OWNER, owner, { scope: 'key', revoke: operator.credentialId })
  await passkeys.revoke(OWNER, operator.credentialId, revocation)
  await passkeys.revoke(OWNER, waiting.credentialId, await signGrant(passkeys, OWNER, owner, { scope: 'key', revoke: waiting.credentialId }))
  assert.deepEqual(
    server.calls.filter((call) => call.op === 'distrust'),
    [{ op: 'distrust', credentialId: operator.credentialId, grant: revocation.grant }],
  )
})

test('the approval detail binds the passkey id, its public key and its owner', async () => {
  const jwk = { kty: 'EC' as const, crv: 'P-256' as const, x: 'x', y: 'y' }
  assert.notEqual(approvalDetail('id', jwk, OPERATOR), approvalDetail('id', { ...jwk, y: 'z' }, OPERATOR))
  assert.notEqual(approvalDetail('id', jwk, OPERATOR), approvalDetail('id', jwk, OWNER))
})

test('without a passkey session the panel answers 401, except on open routes', async () => {
  const { passkeys } = await setup()
  const router = new Router({ find: (req, operator) => passkeys.session(operator.email, sessionTokenFrom(req)), required: true })
    .on('GET', '/api/me', () => ({ ok: true }), 'open')
    .on('GET', '/api/devices', () => ({ ok: true }))
  const call = async (path: string, cookie?: string) => {
    let status = 0
    const res = {
      headersSent: false,
      writeHead(code: number) {
        status = code
        return { end() {} }
      },
      setHeader() {},
    } as unknown as ServerResponse
    const req = { method: 'GET', url: path, headers: { 'x-forwarded-email': OWNER, ...(cookie ? { cookie } : {}) }, headersDistinct: {}, [Symbol.asyncIterator]: async function* () {} } as unknown as IncomingMessage
    await router.handle(req, res, new URL(path, 'http://local'))
    return status
  }
  assert.equal(await call('/api/me'), 200)
  assert.equal(await call('/api/devices'), 401)
  const auth = newAuthenticator()
  await enroll(passkeys, OWNER, auth)
  const token = await signIn(passkeys, OWNER, auth)
  assert.equal(await call('/api/devices', `other=1; it_passkey=${token}`), 200)
})
