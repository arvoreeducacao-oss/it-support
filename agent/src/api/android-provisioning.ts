import { createHash, randomBytes } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import type { Audit } from '../audit.ts'
import type { Store } from '../store.ts'
import { HttpError, jsonFrom, readBody } from './http.ts'
import { SECURITY_HEADERS } from './static.ts'

export const ANDROID_ENROLL_PATH = '/android/v1/enroll'
export const DEFAULT_ANDROID_APP_ID = 'org.example.itsupport'

export function androidAppId(env = process.env): string {
  const id = env.ANDROID_APP_ID?.trim()
  if (!id) return DEFAULT_ANDROID_APP_ID
  if (!/^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/.test(id)) throw new Error('ANDROID_APP_ID must be an Android package name such as com.example.support')
  return id
}

export function adminComponent(appId: string): string {
  return `${appId}/com.meshcentral.agent.SupportAdminReceiver`
}

export function enrollExtras(appId: string): { url: string; code: string } {
  return { url: `${appId}.ENROLL_URL`, code: `${appId}.ENROLL_CODE` }
}

const CODE_BYTES = 32
const ARRIVAL_GRACE_MS = 15 * 60_000
const BODY_BYTES = 1_024

export type ManagedGroup = 'phone' | 'test'

export function provisioningDetail(group: ManagedGroup): string {
  return `android managed: ${group}`
}

export function signatureChecksum(sha256: string): string {
  const hex = sha256.replace(/[:\s]/g, '')
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) throw new Error('ANDROID_SIGNING_CERT_SHA256 must be the SHA-256 of the app signing certificate, 64 hex digits')
  return Buffer.from(hex, 'hex').toString('base64url')
}

export function provisioningPayload(panelUrl: string, appLink: string, checksum: string, code: string, appId = DEFAULT_ANDROID_APP_ID): string {
  const extras = enrollExtras(appId)
  return JSON.stringify({
    'android.app.extra.PROVISIONING_DEVICE_ADMIN_COMPONENT_NAME': adminComponent(appId),
    'android.app.extra.PROVISIONING_DEVICE_ADMIN_PACKAGE_DOWNLOAD_LOCATION': appLink,
    'android.app.extra.PROVISIONING_DEVICE_ADMIN_SIGNATURE_CHECKSUM': checksum,
    'android.app.extra.PROVISIONING_LEAVE_ALL_SYSTEM_APPS_ENABLED': true,
    'android.app.extra.PROVISIONING_ADMIN_EXTRAS_BUNDLE': {
      [extras.url]: `${panelUrl}${ANDROID_ENROLL_PATH}`,
      [extras.code]: code,
    },
  })
}

function hashCode(code: string): string {
  return createHash('sha256').update(code, 'utf8').digest('hex')
}

function clientAddress(req: IncomingMessage): string {
  const forwarded = req.headers['x-forwarded-for']
  const chain = (Array.isArray(forwarded) ? forwarded.join(', ') : forwarded)?.trim()
  return (chain || req.socket.remoteAddress || 'unknown').slice(0, 160)
}

const redeemInput = z.object({ code: z.string().min(32).max(128) })

type CodeRow = {
  code_hash: string
  enrollment_id: string
  expires_at: string
  redeemed_at: string | null
  link: string | null
  display_name: string | null
  created_by: string
  enrollment_expires_at: string
  node_id: string | null
}

export type ProvisioningConfig = { panelUrl: string; appLink: () => string; signingCertSha256: string | null; appId?: string }

export function phonePairingLink(panelUrl: string, code: string): string {
  return `mc://${new URL(panelUrl).host}/pair/${code}`
}

export class PhoneCodes {
  constructor(
    private readonly store: Store,
    private readonly panelUrl: string,
    private readonly now = () => Date.now(),
  ) {}

  issue(enrollmentId: string, link: string, expiresAt: string, by: string, managed: boolean): string {
    const code = randomBytes(CODE_BYTES).toString('base64url')
    this.store
      .prepare('INSERT INTO android_provisioning (code_hash, enrollment_id, link, managed, expires_at, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(hashCode(code), enrollmentId, link, managed ? 1 : 0, expiresAt, by, new Date(this.now()).toISOString())
    return code
  }

  pairingLink(code: string): string {
    return phonePairingLink(this.panelUrl, code)
  }

  isManaged(enrollmentId: string): boolean {
    return this.store.prepare('SELECT 1 FROM android_provisioning WHERE enrollment_id = ? AND managed = 1 LIMIT 1').get(enrollmentId) !== undefined
  }
}

export class AndroidProvisioning {
  private readonly checksum: string | null
  private readonly panelUrl: string
  private readonly appLink: () => string
  private readonly appId: string

  constructor(
    private readonly store: Store,
    private readonly audit: Audit,
    config: ProvisioningConfig,
    private readonly now = () => Date.now(),
  ) {
    this.panelUrl = config.panelUrl.replace(/\/+$/, '')
    this.appLink = config.appLink
    this.appId = config.appId ?? androidAppId()
    this.checksum = config.signingCertSha256 ? signatureChecksum(config.signingCertSha256) : null
  }

  get enabled(): boolean {
    return this.checksum !== null
  }

  managedPayload(code: string): string {
    if (!this.checksum) throw new HttpError(409, 'the managed mode is not configured on this panel')
    return provisioningPayload(this.panelUrl, this.appLink(), this.checksum, code, this.appId)
  }

  async redeem(code: string, from: string): Promise<{ link: string }> {
    const row = this.store
      .prepare(
        `SELECT p.code_hash, p.enrollment_id, p.expires_at, p.redeemed_at, p.link, e.display_name, e.created_by, e.expires_at AS enrollment_expires_at, e.node_id
         FROM android_provisioning p JOIN enrollments e ON e.id = p.enrollment_id
         WHERE p.code_hash = ?`,
      )
      .get(hashCode(code)) as CodeRow | undefined
    if (!row || row.redeemed_at !== null) throw new HttpError(404, 'unknown or already used enrollment code')
    const now = new Date(this.now())
    const at = now.toISOString()
    if (row.link === null || row.expires_at <= at || row.enrollment_expires_at <= at || row.node_id !== null) throw new HttpError(410, 'this enrollment code expired; ask the IT team for a new one')
    const taken = this.store.prepare('UPDATE android_provisioning SET redeemed_at = ? WHERE code_hash = ? AND redeemed_at IS NULL').run(at, row.code_hash)
    if (taken.changes !== 1) throw new HttpError(404, 'unknown or already used enrollment code')
    const arrivalUntil = new Date(now.getTime() + ARRIVAL_GRACE_MS).toISOString()
    this.store.prepare('UPDATE enrollments SET expires_at = ? WHERE id = ? AND expires_at < ?').run(arrivalUntil, row.enrollment_id, arrivalUntil)
    await this.audit.record({
      operator: row.created_by,
      pc: row.display_name ?? '',
      action: 'managed phone used its enrollment code',
      detail: `from ${from}`,
    })
    return { link: row.link! }
  }

  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const headers = { ...SECURITY_HEADERS, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
    try {
      if (req.method !== 'POST') throw new HttpError(405, 'method not allowed')
      const parsed = redeemInput.safeParse(jsonFrom(req, await readBody(req, BODY_BYTES), BODY_BYTES))
      if (!parsed.success) throw new HttpError(400, 'send the enrollment code')
      const answer = await this.redeem(parsed.data.code, clientAddress(req))
      res.writeHead(200, headers).end(JSON.stringify(answer))
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 500
      if (status === 500) console.error('managed phone enrollment failed', error instanceof Error ? error.message : error)
      res.writeHead(status, headers).end(JSON.stringify({ error: error instanceof HttpError ? error.message : 'enrollment failed' }))
    }
  }
}
