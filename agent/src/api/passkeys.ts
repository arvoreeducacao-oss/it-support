import { createHash, randomBytes } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import {
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
  type WebAuthnCredential,
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server'
import { cose, decodeCredentialPublicKey, isoBase64URL } from '@simplewebauthn/server/helpers'
import { z } from 'zod'
import type { Audit } from '../audit.ts'
import type { Store } from '../store.ts'
import { HttpError } from './http.ts'

export const SESSION_COOKIE = 'it_passkey'
const SESSION_HOURS = 8
const CHALLENGE_MS = 5 * 60_000
const SUPPORTED_ALGORITHMS = [-7, -8, -257]
export const GRANT_LIFETIME_SECONDS = { device: 15 * 60, screen: 2 * 60, key: 5 * 60, enroll: 5 * 60 } as const

export type GrantScope = keyof typeof GRANT_LIFETIME_SECONDS

export type PasskeyConfig = { origin: string; rpId: string; rpName: string; required: boolean }

export function passkeyConfig(env = process.env): PasskeyConfig {
  const origin = (env.PANEL_ORIGIN ?? env.PANEL_URL ?? 'http://localhost:8080').replace(/\/+$/, '')
  return {
    origin,
    rpId: new URL(origin).hostname,
    rpName: env.PANEL_PASSKEY_RP_NAME ?? 'IT panel',
    required: env.PANEL_PASSKEY_REQUIRED !== 'false',
  }
}

export type PublicJwk = { kty: 'EC'; crv: 'P-256'; x: string; y: string } | { kty: 'RSA'; n: string; e: string } | { kty: 'OKP'; crv: 'Ed25519'; x: string }

export type Grant = {
  v: 1
  op: string
  cred: string
  node: string | null
  scope: GrantScope
  detail: string
  exp: number
  nonce: string
}

export const signedGrantInput = z.object({
  grant: z.string().min(2).max(2_000),
  credentialId: z.string().min(1).max(1_400),
  authenticatorData: z.string().min(1).max(4_000),
  clientDataJSON: z.string().min(1).max(4_000),
  signature: z.string().min(1).max(2_000),
})

export type SignedGrant = z.infer<typeof signedGrantInput>

export type TrustedKey = { credentialId: string; owner: string; jwk: PublicJwk }

export type KeyGate = {
  trustKey(key: TrustedKey, approval: SignedGrant): Promise<void>
  distrustKey(credentialId: string, revocation: SignedGrant): Promise<void>
}

export type KeyStatus = 'pending' | 'active' | 'revoked'

export type PasskeySummary = {
  credentialId: string
  operator: string
  label: string
  status: KeyStatus
  root: boolean
  createdAt: string
  approvedBy: string | null
  approvedAt: string | null
  lastUsedAt: string | null
}

type KeyRow = {
  credential_id: string
  operator: string
  label: string
  public_key: string
  jwk: string
  counter: number
  transports: string | null
  status: KeyStatus
  root: number
  created_at: string
  approved_by: string | null
  approved_at: string | null
  last_used_at: string | null
  approval: string | null
  revocation: string | null
}

export type ApprovedKey = TrustedKey & { approvedAt: string; approvedBy: string; approval: SignedGrant }

type Pending = { operator: string; purpose: 'register' | 'login' | 'grant'; expiresAt: number; grant?: string }

export function canonicalGrant(grant: Grant): string {
  return JSON.stringify({
    v: grant.v,
    op: grant.op,
    cred: grant.cred,
    node: grant.node,
    scope: grant.scope,
    detail: grant.detail,
    exp: grant.exp,
    nonce: grant.nonce,
  })
}

export function grantChallenge(grant: string): string {
  return isoBase64URL.fromBuffer(createHash('sha256').update(grant, 'utf8').digest())
}

export function canonicalJwk(jwk: PublicJwk): string {
  if (jwk.kty === 'EC') return JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y })
  if (jwk.kty === 'RSA') return JSON.stringify({ e: jwk.e, kty: jwk.kty, n: jwk.n })
  return JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x })
}

export function jwkHash(jwk: PublicJwk): string {
  return isoBase64URL.fromBuffer(createHash('sha256').update(canonicalJwk(jwk), 'utf8').digest())
}

export function approvalDetail(credentialId: string, jwk: PublicJwk, owner: string): string {
  return `approve:${credentialId}:${jwkHash(jwk)}:${owner}`
}

export function revokeDetail(credentialId: string): string {
  return `revoke:${credentialId}`
}

export function jwkFromCose(publicKey: Uint8Array<ArrayBuffer>): PublicJwk {
  const key = decodeCredentialPublicKey(publicKey)
  const kty = key.get(cose.COSEKEYS.kty)
  const b64 = (bytes: Uint8Array<ArrayBuffer> | undefined) => {
    if (!bytes) throw new HttpError(400, 'this passkey has an incomplete public key')
    return isoBase64URL.fromBuffer(bytes)
  }
  if (kty === cose.COSEKTY.EC2) {
    const ec = key as cose.COSEPublicKeyEC2
    if (ec.get(cose.COSEKEYS.crv) !== cose.COSECRV.P256) throw new HttpError(400, 'this passkey uses an unsupported curve')
    return { kty: 'EC', crv: 'P-256', x: b64(ec.get(cose.COSEKEYS.x)), y: b64(ec.get(cose.COSEKEYS.y)) }
  }
  if (kty === cose.COSEKTY.RSA) {
    const rsa = key as cose.COSEPublicKeyRSA
    return { kty: 'RSA', n: b64(rsa.get(cose.COSEKEYS.n)), e: b64(rsa.get(cose.COSEKEYS.e)) }
  }
  if (kty === cose.COSEKTY.OKP) {
    const okp = key as cose.COSEPublicKeyOKP
    if (okp.get(cose.COSEKEYS.crv) !== cose.COSECRV.ED25519) throw new HttpError(400, 'this passkey uses an unsupported curve')
    return { kty: 'OKP', crv: 'Ed25519', x: b64(okp.get(cose.COSEKEYS.x)) }
  }
  throw new HttpError(400, 'this passkey uses an unsupported key type')
}

export function parseGrant(raw: string): Grant {
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    throw new HttpError(403, 'the signature does not carry a valid grant')
  }
  const parsed = z
    .object({
      v: z.literal(1),
      op: z.string().min(3).max(200),
      cred: z.string().min(1).max(1_400),
      node: z.string().min(1).max(300).nullable(),
      scope: z.enum(['device', 'screen', 'key', 'enroll']),
      detail: z.string().max(300),
      exp: z.number().int().positive(),
      nonce: z.string().min(16).max(64),
    })
    .safeParse(value)
  if (!parsed.success) throw new HttpError(403, 'the signature does not carry a valid grant')
  if (canonicalGrant(parsed.data) !== raw) throw new HttpError(403, 'the grant is not in canonical form')
  return parsed.data
}

export function sessionTokenFrom(req: IncomingMessage): string | null {
  const header = req.headers.cookie
  if (!header) return null
  for (const part of header.split(';')) {
    const at = part.indexOf('=')
    if (at < 0) continue
    if (part.slice(0, at).trim() === SESSION_COOKIE) return part.slice(at + 1).trim() || null
  }
  return null
}

export function sessionCookie(token: string, maxAgeSeconds = SESSION_HOURS * 3600): string {
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAgeSeconds}`
}

function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex')
}

function transportsOf(row: KeyRow): string[] | undefined {
  return row.transports ? (JSON.parse(row.transports) as string[]) : undefined
}

function allowed(row: KeyRow): { id: string; transports?: string[] } {
  return { id: row.credential_id, transports: transportsOf(row) }
}

function summary(row: KeyRow): PasskeySummary {
  return {
    credentialId: row.credential_id,
    operator: row.operator,
    label: row.label,
    status: row.status,
    root: row.root === 1,
    createdAt: row.created_at,
    approvedBy: row.approved_by,
    approvedAt: row.approved_at,
    lastUsedAt: row.last_used_at,
  }
}

export type GrantRequest =
  | { scope: 'device' | 'screen'; node: string | null; detail: string }
  | { scope: 'enroll'; detail: string }
  | { scope: 'key'; approve: string }
  | { scope: 'key'; revoke: string }

export class Passkeys {
  private pending = new Map<string, Pending>()

  constructor(
    private readonly store: Store,
    private readonly audit: Audit,
    readonly config: PasskeyConfig,
    private readonly admins: () => Set<string>,
    private readonly gate: KeyGate,
    private readonly now = () => Date.now(),
  ) {}

  state(operator: string, token: string | null) {
    const keys = this.keysOf(operator)
    return {
      required: this.config.required,
      rpId: this.config.rpId,
      signedIn: this.session(operator, token) !== null,
      active: keys.filter((key) => key.status === 'active').length,
      pending: keys.filter((key) => key.status === 'pending').length,
    }
  }

  async registrationOptions(operator: string) {
    const existing = this.keysOf(operator).filter((key) => key.status !== 'revoked')
    const options = await generateRegistrationOptions({
      rpName: this.config.rpName,
      rpID: this.config.rpId,
      userName: operator,
      userDisplayName: operator,
      attestationType: 'none',
      excludeCredentials: existing.map(allowed),
      authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' },
      supportedAlgorithmIDs: SUPPORTED_ALGORITHMS,
    })
    this.remember(options.challenge, { operator, purpose: 'register' })
    return options
  }

  async register(operator: string, response: RegistrationResponseJSON, label: string): Promise<PasskeySummary> {
    const verification = await verifyRegistrationResponse({
      response,
      expectedChallenge: (challenge) => this.take(challenge, operator, 'register') !== null,
      expectedOrigin: this.config.origin,
      expectedRPID: this.config.rpId,
      requireUserVerification: true,
      supportedAlgorithmIDs: SUPPORTED_ALGORITHMS,
    }).catch(() => null)
    if (!verification?.verified) throw new HttpError(400, 'the passkey could not be registered, try again')
    const { credential } = verification.registrationInfo
    const jwk = jwkFromCose(credential.publicKey)
    const at = new Date(this.now()).toISOString()
    const genesis = this.admins().has(operator) && !this.hasRootKey()
    this.store
      .prepare(
        `INSERT INTO passkeys (credential_id, operator, label, public_key, jwk, counter, transports, status, root, created_at, approved_by, approved_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        credential.id,
        operator,
        label,
        isoBase64URL.fromBuffer(credential.publicKey),
        canonicalJwk(jwk),
        credential.counter,
        credential.transports ? JSON.stringify(credential.transports) : null,
        genesis ? 'active' : 'pending',
        genesis ? 1 : 0,
        at,
        genesis ? operator : null,
        genesis ? at : null,
      )
    await this.audit.record({ operator, pc: 'painel', action: genesis ? 'root passkey registered' : 'passkey registered', detail: label })
    return summary(this.row(credential.id)!)
  }

  async loginOptions(operator: string) {
    const keys = this.keysOf(operator).filter((key) => key.status === 'active')
    if (keys.length === 0) throw new HttpError(409, 'you have no approved passkey yet')
    const options = await generateAuthenticationOptions({
      rpID: this.config.rpId,
      userVerification: 'required',
      allowCredentials: keys.map(allowed),
    })
    this.remember(options.challenge, { operator, purpose: 'login' })
    return options
  }

  async login(operator: string, response: AuthenticationResponseJSON): Promise<string> {
    const key = this.activeKey(operator, response.id)
    const verification = await verifyAuthenticationResponse({
      response,
      expectedChallenge: (challenge) => this.take(challenge, operator, 'login') !== null,
      expectedOrigin: this.config.origin,
      expectedRPID: this.config.rpId,
      credential: this.credential(key),
      requireUserVerification: true,
    }).catch(() => null)
    if (!verification?.verified) throw new HttpError(401, 'the passkey did not confirm, try again')
    this.touch(key.credential_id, verification.authenticationInfo.newCounter)
    const token = randomBytes(32).toString('base64url')
    const created = new Date(this.now())
    const expires = new Date(created.getTime() + SESSION_HOURS * 3600_000)
    this.store
      .prepare('INSERT INTO panel_sessions (token_hash, operator, credential_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?)')
      .run(hashToken(token), operator, key.credential_id, created.toISOString(), expires.toISOString())
    this.store.prepare('DELETE FROM panel_sessions WHERE expires_at < ?').run(created.toISOString())
    await this.audit.record({ operator, pc: 'painel', action: 'signed in with passkey', detail: key.label })
    return token
  }

  session(operator: string, token: string | null): { credentialId: string } | null {
    if (!token) return null
    const row = this.store
      .prepare(
        `SELECT s.credential_id AS credentialId FROM panel_sessions s
         JOIN passkeys k ON k.credential_id = s.credential_id
         WHERE s.token_hash = ? AND s.operator = ? AND s.expires_at > ? AND k.status = 'active'`,
      )
      .get(hashToken(token), operator, new Date(this.now()).toISOString()) as { credentialId: string } | undefined
    return row ? { credentialId: row.credentialId } : null
  }

  logout(token: string | null): void {
    if (token) this.store.prepare('DELETE FROM panel_sessions WHERE token_hash = ?').run(hashToken(token))
  }

  list(operator: string, admin: boolean): PasskeySummary[] {
    const rows = admin
      ? (this.store.prepare("SELECT * FROM passkeys WHERE status <> 'revoked' ORDER BY operator, created_at").all() as KeyRow[])
      : this.keysOf(operator).filter((key) => key.status !== 'revoked')
    return rows.map(summary)
  }

  rootKeys(): TrustedKey[] {
    const rows = this.store.prepare("SELECT * FROM passkeys WHERE root = 1 AND status = 'active' ORDER BY created_at").all() as KeyRow[]
    return rows.map((row) => ({ credentialId: row.credential_id, owner: row.operator, jwk: JSON.parse(row.jwk) as PublicJwk }))
  }

  approvedKeys(): ApprovedKey[] {
    const rows = this.store
      .prepare("SELECT * FROM passkeys WHERE root = 0 AND status = 'active' AND approval IS NOT NULL AND approved_at IS NOT NULL AND approved_by IS NOT NULL ORDER BY created_at")
      .all() as KeyRow[]
    return rows.map((row) => ({
      credentialId: row.credential_id,
      owner: row.operator,
      jwk: JSON.parse(row.jwk) as PublicJwk,
      approvedAt: row.approved_at!,
      approvedBy: row.approved_by!,
      approval: JSON.parse(row.approval!) as SignedGrant,
    }))
  }

  revocations(): SignedGrant[] {
    const rows = this.store.prepare("SELECT revocation FROM passkeys WHERE status = 'revoked' AND revocation IS NOT NULL ORDER BY revoked_at").all() as { revocation: string }[]
    return rows.map((row) => JSON.parse(row.revocation) as SignedGrant)
  }

  requireActive(operator: string, credentialId: string): void {
    this.activeKey(operator, credentialId)
  }

  async grantOptions(operator: string, credentialId: string, request: GrantRequest) {
    const key = this.activeKey(operator, credentialId)
    let node: string | null = null
    let detail: string
    if (request.scope === 'key') {
      if (!this.admins().has(operator) || key.root !== 1) throw new HttpError(403, 'only the panel owner can approve or revoke passkeys')
      const target = this.row('approve' in request ? request.approve : request.revoke)
      if (!target) throw new HttpError(404, 'passkey not found')
      detail = 'approve' in request ? approvalDetail(target.credential_id, JSON.parse(target.jwk) as PublicJwk, target.operator) : revokeDetail(target.credential_id)
    } else if (request.scope === 'enroll') {
      detail = request.detail.slice(0, 300)
    } else {
      node = request.node
      detail = request.detail.slice(0, 300)
    }
    const grant = canonicalGrant({
      v: 1,
      op: operator,
      cred: key.credential_id,
      node,
      scope: request.scope,
      detail,
      exp: Math.floor(this.now() / 1000) + GRANT_LIFETIME_SECONDS[request.scope],
      nonce: randomBytes(16).toString('base64url'),
    })
    const options = await generateAuthenticationOptions({
      rpID: this.config.rpId,
      userVerification: 'required',
      challenge: createHash('sha256').update(grant, 'utf8').digest(),
      allowCredentials: [allowed(key)],
    })
    this.remember(options.challenge, { operator, purpose: 'grant', grant })
    return { options, grant }
  }

  async verifyGrant(operator: string, signed: SignedGrant, expected: { scope: GrantScope; node: string | null; detail?: string }): Promise<Grant> {
    const grant = parseGrant(signed.grant)
    if (grant.op !== operator || grant.cred !== signed.credentialId) throw new HttpError(403, 'this signature belongs to someone else')
    if (grant.scope !== expected.scope || grant.node !== expected.node) throw new HttpError(403, 'this signature is for a different action')
    if (expected.detail !== undefined && grant.detail !== expected.detail) throw new HttpError(403, 'this signature is for a different action')
    const nowSeconds = Math.floor(this.now() / 1000)
    if (grant.exp <= nowSeconds) throw new HttpError(403, 'this signature expired, confirm again')
    if (grant.exp - nowSeconds > GRANT_LIFETIME_SECONDS[grant.scope]) throw new HttpError(403, 'this signature lasts longer than allowed')
    const key = this.activeKey(operator, signed.credentialId)
    const verification = await verifyAuthenticationResponse({
      response: {
        id: signed.credentialId,
        rawId: signed.credentialId,
        type: 'public-key',
        clientExtensionResults: {},
        response: { authenticatorData: signed.authenticatorData, clientDataJSON: signed.clientDataJSON, signature: signed.signature },
      },
      expectedChallenge: grantChallenge(signed.grant),
      expectedOrigin: this.config.origin,
      expectedRPID: this.config.rpId,
      credential: this.credential(key),
      requireUserVerification: true,
    }).catch(() => null)
    if (!verification?.verified) throw new HttpError(403, 'the passkey signature did not match')
    this.touch(key.credential_id, verification.authenticationInfo.newCounter)
    return grant
  }

  async verifyOnce(operator: string, signed: SignedGrant, expected: { scope: GrantScope; node: string | null; detail: string }): Promise<Grant> {
    const grant = await this.verifyGrant(operator, signed, expected)
    if (!this.take(grantChallenge(signed.grant), operator, 'grant')) throw new HttpError(403, 'this signature was already used or expired')
    return grant
  }

  async approve(admin: string, credentialId: string, signed: SignedGrant): Promise<PasskeySummary> {
    const target = this.pendingKey(credentialId)
    const jwk = JSON.parse(target.jwk) as PublicJwk
    const grant = await this.verifyRootGrant(admin, signed, approvalDetail(target.credential_id, jwk, target.operator))
    await this.tellSupportServer(() => this.gate.trustKey({ credentialId: target.credential_id, owner: target.operator, jwk }, signed))
    const at = new Date(this.now()).toISOString()
    this.store
      .prepare("UPDATE passkeys SET status = 'active', approved_by = ?, approved_at = ?, approval = ? WHERE credential_id = ? AND status = 'pending'")
      .run(admin, at, JSON.stringify({ ...signed, grant: canonicalGrant(grant) }), credentialId)
    await this.audit.record({ operator: admin, pc: 'painel', action: 'passkey approved', detail: `${target.operator} · ${target.label}` })
    return summary(this.row(credentialId)!)
  }

  async revoke(admin: string, credentialId: string, signed: SignedGrant): Promise<void> {
    const target = this.row(credentialId)
    if (!target || target.status === 'revoked') throw new HttpError(404, 'passkey not found')
    const grant = await this.verifyRootGrant(admin, signed, revokeDetail(credentialId))
    if (target.status === 'active') await this.tellSupportServer(() => this.gate.distrustKey(credentialId, signed))
    this.store
      .prepare("UPDATE passkeys SET status = 'revoked', revoked_by = ?, revoked_at = ?, revocation = ? WHERE credential_id = ?")
      .run(admin, new Date(this.now()).toISOString(), JSON.stringify({ ...signed, grant: canonicalGrant(grant) }), credentialId)
    this.store.prepare('DELETE FROM panel_sessions WHERE credential_id = ?').run(credentialId)
    await this.audit.record({ operator: admin, pc: 'painel', action: 'passkey revoked', detail: `${target.operator} · ${target.label}` })
  }

  private async verifyRootGrant(admin: string, signed: SignedGrant, detail: string): Promise<Grant> {
    if (!this.admins().has(admin)) throw new HttpError(403, 'only the panel owner can approve or revoke passkeys')
    if (this.activeKey(admin, signed.credentialId).root !== 1) throw new HttpError(403, 'only the panel owner can approve or revoke passkeys')
    const grant = await this.verifyGrant(admin, signed, { scope: 'key', node: null, detail })
    if (!this.take(grantChallenge(signed.grant), admin, 'grant')) throw new HttpError(403, 'this signature was already used or expired')
    return grant
  }

  private async tellSupportServer(change: () => Promise<void>): Promise<void> {
    try {
      await change()
    } catch (error) {
      throw new HttpError(502, (error as Error).message)
    }
  }

  private keysOf(operator: string): KeyRow[] {
    return this.store.prepare('SELECT * FROM passkeys WHERE operator = ? ORDER BY created_at').all(operator) as KeyRow[]
  }

  private row(credentialId: string): KeyRow | undefined {
    return this.store.prepare('SELECT * FROM passkeys WHERE credential_id = ?').get(credentialId) as KeyRow | undefined
  }

  private pendingKey(credentialId: string): KeyRow {
    const row = this.row(credentialId)
    if (!row || row.status !== 'pending') throw new HttpError(404, 'there is no pending passkey with this id')
    return row
  }

  private activeKey(operator: string, credentialId: string): KeyRow {
    const row = this.row(credentialId)
    if (!row || row.operator !== operator || row.status !== 'active') throw new HttpError(403, 'this passkey is not approved for you')
    return row
  }

  private hasRootKey(): boolean {
    return this.store.prepare("SELECT 1 FROM passkeys WHERE root = 1 AND status = 'active' LIMIT 1").get() !== undefined
  }

  private credential(row: KeyRow): WebAuthnCredential {
    return {
      id: row.credential_id,
      publicKey: isoBase64URL.toBuffer(row.public_key),
      counter: row.counter,
      transports: transportsOf(row),
    }
  }

  private touch(credentialId: string, counter: number): void {
    this.store.prepare('UPDATE passkeys SET counter = MAX(counter, ?), last_used_at = ? WHERE credential_id = ?').run(counter, new Date(this.now()).toISOString(), credentialId)
  }

  private remember(challenge: string, pending: Omit<Pending, 'expiresAt'>): void {
    const now = this.now()
    for (const [key, value] of this.pending) if (value.expiresAt < now) this.pending.delete(key)
    this.pending.set(challenge, { ...pending, expiresAt: now + CHALLENGE_MS })
  }

  private take(challenge: string, operator: string, purpose: Pending['purpose']): Pending | null {
    const found = this.pending.get(challenge)
    if (!found || found.operator !== operator || found.purpose !== purpose || found.expiresAt < this.now()) return null
    this.pending.delete(challenge)
    return found
  }
}
