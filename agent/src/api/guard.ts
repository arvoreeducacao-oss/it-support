import { type JsonWebKeyInput, createHash, createPublicKey, randomUUID, verify } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import { z } from 'zod'
import type { Audit } from '../audit.ts'
import type { DeviceKind } from '../mesh.ts'
import type { Store } from '../store.ts'
import type { Fleet, PanelDevice } from './fleet.ts'
import { HttpError, jsonFrom, parse, readBody, requireProxySignature, sendJson } from './http.ts'
import type { Job, Jobs } from './jobs.ts'
import type { DownloadLinks } from './links.ts'
import { type ApprovedKey, type GrantScope, type PublicJwk, type SignedGrant, canonicalJwk, parseGrant } from './passkeys.ts'
import { SECURITY_HEADERS } from './static.ts'

export const GUARD_PREFIX = '/guard/v1/'
export const REQUEST_SECONDS = 300
export const WINDOW_SECONDS = 1800
const CLOCK_SKEW_SECONDS = 60
const DECISION_GRACE_SECONDS = 60
const ALIVE_SECONDS = 60
const SILENT_LIMIT_MS = 5 * 60_000
const OUTSIDE_WINDOW_GRACE_MS = 90_000
const INSTALL_GRACE_MS = 3 * 60_000
const GUARD_BODY_BYTES = 4 * 1024
const REASON_CHARS = 200
const SELF_TEXT_CHARS = 300

export const GUARD_SYSTEMS = ['mac', 'windows', 'linux'] as const
export type GuardSystem = (typeof GUARD_SYSTEMS)[number]
export const GUARD_PACKAGES: Record<GuardSystem, string> = { mac: 'guard-macos.tar.gz', windows: 'guard-windows.zip', linux: 'guard-linux.tar.gz' }
export const GUARD_INSTALLS: Record<GuardSystem, boolean> = { mac: true, windows: true, linux: true }
const GUARD_INSTALL_MS = 180_000

export type GuardKind = 'screen' | 'device' | 'ai'
export type GuardStatus = 'pending' | 'approved' | 'refused' | 'expired'
export type GuardDecision = Exclude<GuardStatus, 'pending'>

export type GuardAsker = { type: 'operator'; name: string; grant: SignedGrant } | { type: 'self'; channel: 'slack'; email: string; text: string }

export type GuardRequest = {
  id: string
  node: string
  kind: GuardKind
  asker: GuardAsker
  reason: string
  createdAt: number
  expiresAt: number
}

export type GuardRequestView = {
  id: string
  node: string
  kind: GuardKind
  status: GuardStatus
  reason: string
  createdAt: number
  expiresAt: number
  decidedAt: number | null
  decidedUser: string | null
  until: number | null
  grantExpiresAt: number | null
}

export type GuardEnded = { id: string; by: string }

export type GuardLostReason = 'silent' | 'outside-window'

export type GuardSummary = {
  installedAt: string
  installedBy: string
  version: string | null
  lastSeenAt: string | null
  alive: boolean
  openUntil: number | null
  lostAt: string | null
  lostReason: GuardLostReason | null
}

type GuardRow = {
  node: string
  public_jwk: string
  version: string | null
  installed_at: string
  installed_by: string
  last_seen_at: string | null
  open_until: number | null
  lost_at: string | null
  lost_reason: GuardLostReason | null
}

type RequestRow = {
  id: string
  node: string
  kind: GuardKind
  asker: string
  reason: string
  status: GuardStatus
  created_at: number
  expires_at: number
  decided_at: number | null
  decided_user: string | null
  until: number | null
  holder: string
  nonce: string | null
  ended_at: number | null
  ended_by: string | null
}

export const GRANT_SCOPE: Record<GuardKind, GrantScope> = { screen: 'screen', device: 'device', ai: 'device' }

const deviceJwkInput = z.object({
  kty: z.literal('EC'),
  crv: z.literal('P-256'),
  x: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  y: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
})

const decisionInput = z.object({
  decision: z.enum(['approved', 'refused', 'expired']),
  until: z.number().int().positive().nullable(),
  user: z.string().trim().max(128).nullable(),
})

const stateInput = z.object({
  open: z.boolean(),
  until: z.number().int().positive().nullable(),
  version: z.string().trim().min(1).max(64),
})

export function bodyHash(body: Buffer): string {
  return createHash('sha256').update(body).digest('base64url')
}

export function signedPayload(method: string, path: string, node: string, time: string, body: Buffer): string {
  return [method, path, node, time, bodyHash(body)].join('\n')
}

export function verifyDeviceSignature(jwk: PublicJwk, payload: string, signature: string): boolean {
  if (!/^[A-Za-z0-9_-]+$/.test(signature)) return false
  try {
    const key = createPublicKey({ key: jwk as JsonWebKeyInput['key'], format: 'jwk' })
    return verify('sha256', Buffer.from(payload, 'utf8'), { key, dsaEncoding: 'der' }, Buffer.from(signature, 'base64url'))
  } catch {
    return false
  }
}

export function guardKeyFrom(output: string): PublicJwk | null {
  const lines = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith('GUARD-KEY '))
  if (lines.length !== 1) return null
  try {
    const jwk = deviceJwkInput.parse(JSON.parse(lines[0].slice('GUARD-KEY '.length)))
    const key: PublicJwk = { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y }
    createPublicKey({ key: key as JsonWebKeyInput['key'], format: 'jwk' })
    return key
  } catch {
    return null
  }
}

export function guardSystemOf(kind: string): GuardSystem | null {
  if (kind === 'mac') return 'mac'
  if (kind === 'pc') return 'windows'
  if (kind === 'linux') return 'linux'
  return null
}

export function guardPath(req: IncomingMessage): string | null {
  const raw = (req.url ?? '/').split('?')[0].split('#')[0]
  let decoded: string
  try {
    decoded = decodeURIComponent(raw)
  } catch {
    decoded = raw
  }
  return decoded.startsWith('/guard/') || raw.startsWith('/guard/') ? raw : null
}

export type GuardRootKey = { credentialId: string; owner: string; jwk: PublicJwk }

export type GuardConfig = {
  panel: string
  node: string
  origin: string
  rpId: string
  rootKeys: GuardRootKey[]
  windowSeconds: number
}

const rootKeysInput = z
  .array(
    z.object({
      credentialId: z.string().min(1).max(1_400),
      owner: z.string().min(3).max(200),
      jwk: z.union([
        z.object({ kty: z.literal('EC'), crv: z.literal('P-256'), x: z.string().min(1), y: z.string().min(1) }),
        z.object({ kty: z.literal('RSA'), n: z.string().min(1), e: z.string().min(1) }),
        z.object({ kty: z.literal('OKP'), crv: z.literal('Ed25519'), x: z.string().min(1) }),
      ]),
    }),
  )
  .min(1)

export async function readGuardRootKeys(file: string | undefined): Promise<GuardRootKey[] | null> {
  if (!file) return null
  const text = await readFile(file, 'utf8').catch(() => null)
  if (text === null) return null
  try {
    const parsed = rootKeysInput.safeParse(JSON.parse(text))
    return parsed.success ? parsed.data.map((key) => ({ credentialId: key.credentialId, owner: key.owner, jwk: JSON.parse(canonicalJwk(key.jwk)) as PublicJwk })) : null
  } catch {
    return null
  }
}

export function guardName(value = process.env.GUARD_NAME): string {
  const name = value?.trim() || 'IT Support Guard'
  if (!/^[A-Za-z][A-Za-z0-9]*( [A-Za-z0-9]+)*$/.test(name)) throw new Error('GUARD_NAME takes letters, digits and single spaces')
  return name
}

const guardSlug = (name: string): string => name.toLowerCase().replaceAll(' ', '-')

export function macInstallScript(downloadUrl: string, sha256: string, config: GuardConfig, name = guardName()): string {
  const configB64 = Buffer.from(JSON.stringify(config), 'utf8').toString('base64')
  return [
    'set -eu',
    `guard_dir='/Library/Application Support/${name}'`,
    'guard_tmp=$(/usr/bin/mktemp -d)',
    'trap \'/bin/rm -rf "$guard_tmp"\' EXIT',
    `/usr/bin/curl -fsSL --proto '=https' --max-time 120 -o "$guard_tmp/guard-macos.tar.gz" '${downloadUrl}'`,
    `printf '%s  %s\\n' '${sha256}' "$guard_tmp/guard-macos.tar.gz" | /usr/bin/shasum -a 256 -c - >/dev/null`,
    '/usr/bin/install -d -o root -g wheel -m 0700 "$guard_tmp/package"',
    '/usr/bin/tar --no-same-owner -xzf "$guard_tmp/guard-macos.tar.gz" -C "$guard_tmp/package"',
    '/usr/bin/install -d -o root -g wheel -m 0755 "$guard_dir"',
    `printf '%s' '${configB64}' | /usr/bin/base64 -D > "$guard_tmp/config.json"`,
    '/usr/bin/install -o root -g wheel -m 0644 "$guard_tmp/config.json" "$guard_dir/config.json"',
    '"$guard_tmp/package/guard" install',
  ].join('\n')
}

export function linuxInstallScript(downloadUrl: string, sha256: string, config: GuardConfig, name = guardName()): string {
  const configB64 = Buffer.from(JSON.stringify(config), 'utf8').toString('base64')
  return [
    'set -eu',
    `guard_dir='/var/lib/${guardSlug(name)}'`,
    'case "$(uname -m)" in x86_64) guard_arch=amd64 ;; aarch64|arm64) guard_arch=arm64 ;; *) echo "this computer has no guard package" >&2; exit 1 ;; esac',
    'umask 077',
    `guard_tmp=$(mktemp -d /opt/${guardSlug(name)}-install.XXXXXX)`,
    'trap \'rm -rf "$guard_tmp"\' EXIT',
    'chmod 0700 "$guard_tmp"',
    `if command -v curl >/dev/null 2>&1; then curl -fsSL --proto '=https' --max-time 120 -o "$guard_tmp/guard-linux.tar.gz" '${downloadUrl}'; else wget -q --https-only --timeout=120 -O "$guard_tmp/guard-linux.tar.gz" '${downloadUrl}'; fi`,
    `printf '%s  %s\\n' '${sha256}' "$guard_tmp/guard-linux.tar.gz" | sha256sum -c - >/dev/null`,
    'install -d -o root -g root -m 0700 "$guard_tmp/package"',
    'tar --no-same-owner -xzf "$guard_tmp/guard-linux.tar.gz" -C "$guard_tmp/package"',
    'install -d -o root -g root -m 0700 "$guard_dir"',
    `printf '%s' '${configB64}' | base64 -d > "$guard_tmp/config.json"`,
    'install -o root -g root -m 0600 "$guard_tmp/config.json" "$guard_dir/config.json"',
    '"$guard_tmp/package/$guard_arch/guard" install',
  ].join('\n')
}

export function windowsInstallScript(downloadUrl: string, sha256: string, config: GuardConfig, name = guardName()): string {
  const configB64 = Buffer.from(JSON.stringify(config), 'utf8').toString('base64')
  return [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    `$guardDir = Join-Path $env:ProgramData '${name}'`,
    '$adminsOnly = New-Object Security.AccessControl.DirectorySecurity',
    '$adminsOnly.SetAccessRuleProtection($true, $false)',
    "foreach ($sid in 'S-1-5-18', 'S-1-5-32-544') { $adminsOnly.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule (New-Object Security.Principal.SecurityIdentifier $sid), 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')) }",
    '$guardTmp = Join-Path ([IO.Path]::GetTempPath()) ([Guid]::NewGuid().ToString("N"))',
    '[IO.Directory]::CreateDirectory($guardTmp, $adminsOnly) | Out-Null',
    'try {',
    "  $package = Join-Path $guardTmp 'guard-windows.zip'",
    '  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12',
    `  Invoke-WebRequest -UseBasicParsing -Uri '${downloadUrl}' -OutFile $package`,
    `  if ((Get-FileHash -Algorithm SHA256 -Path $package).Hash -ne '${sha256}') { throw 'the guard package hash does not match' }`,
    "  Expand-Archive -Path $package -DestinationPath (Join-Path $guardTmp 'package')",
    '  if (-not (Test-Path $guardDir)) { New-Item -ItemType Directory -Path $guardDir | Out-Null }',
    '  Set-Acl -Path $guardDir -AclObject $adminsOnly',
    `  [IO.File]::WriteAllText((Join-Path $guardDir 'config.json'), [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${configB64}')))`,
    "  & (Join-Path $guardTmp 'package\\guard.exe') install",
    '  if ($LASTEXITCODE -ne 0) { throw "guard install exited with $LASTEXITCODE" }',
    '} finally {',
    '  Remove-Item -Recurse -Force $guardTmp -ErrorAction SilentlyContinue',
    '}',
  ].join('\n')
}

export function guardDownloadPurpose(system: GuardSystem): string {
  return `guard:${system}`
}

export function guardDownloadUrl(panelUrl: string, system: GuardSystem, links: DownloadLinks): string {
  return `${panelUrl}/guard/v1/download/${system}/${links.token(guardDownloadPurpose(system))}`
}

export type InstallPlan = { system: GuardSystem; sha256: string; rootKeys: GuardRootKey[] }

export type GuardInstallerDeps = {
  fleet: Fleet
  guards: Guards
  packages: GuardPackages
  rootKeys: () => Promise<GuardRootKey[] | null>
  jobs: Jobs
  audit: Audit
  panelUrl: string
  origin: string
  rpId: string
  links: DownloadLinks
  installs?: Record<GuardSystem, boolean>
}

export async function moveGuardGroup(
  fleet: Fleet,
  audit: Audit,
  device: PanelDevice,
  operator: string,
  grant: SignedGrant | null,
  direction: 'in' | 'out',
): Promise<string | null> {
  const system = guardSystemOf(device.kind)
  if (!system) return 'this kind of device has no guarded group'
  if (direction === 'in' && !grant) return 'the device keeps its group: moving it into the guarded group needs a passkey signature for this device'
  try {
    await fleet.mesh.moveGuardGroup(device.id, system, grant)
    fleet.invalidate()
    await audit.record({ operator, pc: device.name, deviceId: device.id, action: 'guard group changed', detail: direction })
    return null
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    await audit.record({ operator, pc: device.name, deviceId: device.id, action: 'guard group change failed', detail: reason })
    return reason
  }
}

export class GuardInstaller {
  constructor(private readonly deps: GuardInstallerDeps) {}

  async plan(device: PanelDevice): Promise<InstallPlan> {
    const system = guardSystemOf(device.kind)
    if (!system || !(this.deps.installs ?? GUARD_INSTALLS)[system]) throw new HttpError(400, 'the access guard does not install on this system yet')
    const sha256 = await this.deps.packages.sha256(system)
    if (!sha256) throw new HttpError(409, 'there is no guard package on the server for this system yet')
    const rootKeys = await this.deps.rootKeys()
    if (!rootKeys?.length) throw new HttpError(503, 'the guard root keys are not set on this server')
    return { system, sha256, rootKeys }
  }

  requiredOnConfirm(device: PanelDevice): boolean {
    const system = guardSystemOf(device.kind)
    return system !== null && (this.deps.installs ?? GUARD_INSTALLS)[system] && !this.deps.guards.has(device.id)
  }

  async onConfirm(device: PanelDevice): Promise<InstallPlan | null> {
    if (!device.online || this.deps.guards.has(device.id)) return null
    return this.plan(device).catch(() => null)
  }

  start(device: PanelDevice, operator: string, grant: SignedGrant | null, plan: InstallPlan): Job {
    const { fleet, guards, jobs, audit, panelUrl } = this.deps
    const config: GuardConfig = { panel: panelUrl, node: device.id, origin: this.deps.origin, rpId: this.deps.rpId, rootKeys: plan.rootKeys, windowSeconds: WINDOW_SECONDS }
    const downloadUrl = guardDownloadUrl(panelUrl, plan.system, this.deps.links)
    return jobs.start('guard-install', device.id, operator, async (control) => {
      const step = control.step('guard-install', 'Install the access guard')
      await audit.record({ operator, pc: device.name, deviceId: device.id, action: 'guard install started' })
      const options = { timeoutMs: GUARD_INSTALL_MS, grant }
      const output =
        plan.system === 'mac'
          ? await fleet.mesh.runShell(device.id, macInstallScript(downloadUrl, plan.sha256, config), options)
          : plan.system === 'linux'
            ? await fleet.mesh.runLinuxShell(device.id, linuxInstallScript(downloadUrl, plan.sha256, config), options)
            : await fleet.mesh.runPowershell(device.id, windowsInstallScript(downloadUrl, plan.sha256, config), options)
      const key = guardKeyFrom(output)
      if (!key) {
        control.finish(step, output.trim() || '(no output)', true)
        throw new Error('the guard did not report its key')
      }
      await guards.install(device.id, key, operator)
      control.finish(step, output.trim())
      const group = control.step('guard-group', 'Move to the guarded device group')
      const problem = await moveGuardGroup(fleet, audit, device, operator, grant, 'in')
      control.finish(group, problem ?? '', problem !== null)
      return null
    })
  }
}

export type GuardLost = { node: string; name: string; reason: GuardLostReason | 'missing'; moved: boolean }
export type GuardOutside = { node: string; name: string }

export type GuardWatchDeps = {
  fleet: Fleet
  guards: Guards
  audit: Audit
  guardedGroups: Record<GuardSystem, string>
  clock?: () => number
}

export class GuardWatch {
  notifier: ((lost: GuardLost) => Promise<void>) | null = null
  outsideNotifier: ((outside: GuardOutside) => Promise<void>) | null = null
  private outsideSince = new Map<string, number>()
  private reported = new Set<string>()
  private outsideReported = new Set<string>()

  constructor(private readonly deps: GuardWatchDeps) {}

  async check(): Promise<void> {
    const { devices, groupNames } = await this.deps.fleet.meshDevices()
    const systems = new Map(Object.entries(this.deps.guardedGroups).map(([system, name]) => [name, system as GuardSystem]))
    const watched = new Set<string>()
    for (const device of devices) {
      const system = systems.get(groupNames.get(device.groupId) ?? '')
      if (!system) {
        await this.watchOutside(device.id)
        continue
      }
      this.outsideReported.delete(device.id)
      if (!device.online) continue
      watched.add(device.id)
      const reason = this.reasonFor(device.id)
      if (reason) await this.release(device.id, system, reason)
    }
    for (const node of this.outsideSince.keys()) {
      if (!watched.has(node)) this.outsideSince.delete(node)
    }
  }

  private now(): number {
    return (this.deps.clock ?? Date.now)()
  }

  private async watchOutside(node: string): Promise<void> {
    const summary = this.deps.guards.summary(node)
    if (!summary || !summary.alive || this.outsideReported.has(node)) return
    if (this.now() - Date.parse(summary.installedAt) < INSTALL_GRACE_MS) return
    this.outsideReported.add(node)
    const name = await this.deps.fleet
      .get(node)
      .then((device) => device.name)
      .catch(() => node)
    await this.deps.audit.record({ operator: 'guard', pc: name, deviceId: node, action: 'guard outside the guarded group', detail: summary.lostReason ?? undefined })
    await this.outsideNotifier?.({ node, name }).catch((error: unknown) => console.error('guard outside alert failed', error instanceof Error ? error.message : error))
  }

  private reasonFor(node: string): GuardLost['reason'] | null {
    const summary = this.deps.guards.summary(node)
    if (!summary) return 'missing'
    const now = this.now()
    const installed = Date.parse(summary.installedAt)
    const heard = summary.lastSeenAt ? Date.parse(summary.lastSeenAt) : installed
    if (now - heard > SILENT_LIMIT_MS) return 'silent'
    if (summary.openUntil !== null || now - installed < INSTALL_GRACE_MS) {
      this.outsideSince.delete(node)
      return null
    }
    const since = this.outsideSince.get(node) ?? now
    this.outsideSince.set(node, since)
    return now - since >= OUTSIDE_WINDOW_GRACE_MS ? 'outside-window' : null
  }

  private async release(node: string, system: GuardSystem, reason: GuardLost['reason']): Promise<void> {
    const { fleet, guards, audit } = this.deps
    const name = await fleet
      .get(node)
      .then((device) => device.name)
      .catch(() => node)
    const first = reason === 'missing' ? !this.reported.has(node) : guards.markLost(node, reason)
    if (reason === 'missing') this.reported.add(node)
    if (first) await audit.record({ operator: 'guard', pc: name, deviceId: node, action: 'guard lost', detail: reason })
    let moved = false
    try {
      await fleet.mesh.moveGuardGroup(node, system, null)
      fleet.invalidate()
      moved = true
      this.outsideSince.delete(node)
      await audit.record({ operator: 'guard', pc: name, deviceId: node, action: 'guard group changed', detail: 'out' })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (first) await audit.record({ operator: 'guard', pc: name, deviceId: node, action: 'guard group change failed', detail: message })
      else console.error('guard group change failed', node, message)
    }
    if (first) await this.notifier?.({ node, name, reason, moved }).catch((error: unknown) => console.error('guard lost alert failed', error instanceof Error ? error.message : error))
  }
}

export class GuardPackages {
  private hashes = new Map<string, { at: number; size: number; sha256: string }>()

  constructor(private readonly dir: string) {}

  path(system: GuardSystem): string {
    return join(this.dir, GUARD_PACKAGES[system])
  }

  async sha256(system: GuardSystem): Promise<string | null> {
    const file = this.path(system)
    const found = await stat(file).catch(() => null)
    if (!found?.isFile()) return null
    const cached = this.hashes.get(file)
    if (cached && cached.at === found.mtimeMs && cached.size === found.size) return cached.sha256
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer)
    const sha256 = hash.digest('hex')
    this.hashes.set(file, { at: found.mtimeMs, size: found.size, sha256 })
    return sha256
  }

  async send(system: GuardSystem, res: ServerResponse, headOnly: boolean): Promise<void> {
    const file = this.path(system)
    const found = await stat(file).catch(() => null)
    if (!found?.isFile()) {
      res.writeHead(404, { ...SECURITY_HEADERS, 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }).end('no guard package for this system')
      return
    }
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'content-type': 'application/octet-stream',
      'content-disposition': `attachment; filename="${GUARD_PACKAGES[system]}"`,
      'content-length': String(found.size),
      'cache-control': 'no-cache',
    })
    if (headOnly) {
      res.end()
      return
    }
    createReadStream(file).pipe(res)
  }
}

export type NewRequest = {
  node: string
  kind: GuardKind
  asker: GuardAsker
  reason: string
  holder: string
}

export class Guards {
  constructor(
    private readonly store: Store,
    private readonly audit: Audit,
    private readonly nameOf: (node: string) => Promise<string>,
    private readonly now = () => Date.now(),
  ) {}

  private seconds(): number {
    return Math.floor(this.now() / 1000)
  }

  has(node: string): boolean {
    return this.row(node) !== undefined
  }

  guarded(): Set<string> {
    return new Set((this.store.prepare('SELECT node FROM device_guards').all() as { node: string }[]).map((row) => row.node))
  }

  publicKey(node: string): PublicJwk | null {
    const row = this.row(node)
    return row ? (JSON.parse(row.public_jwk) as PublicJwk) : null
  }

  summary(node: string): GuardSummary | null {
    const row = this.row(node)
    if (!row) return null
    const seen = row.last_seen_at ? Date.parse(row.last_seen_at) : null
    return {
      installedAt: row.installed_at,
      installedBy: row.installed_by,
      version: row.version,
      lastSeenAt: row.last_seen_at,
      alive: seen !== null && this.now() - seen <= ALIVE_SECONDS * 1000,
      openUntil: row.open_until !== null && row.open_until > this.seconds() ? row.open_until : null,
      lostAt: row.lost_at,
      lostReason: row.lost_reason,
    }
  }

  markLost(node: string, reason: GuardLostReason): boolean {
    const changed = this.store
      .prepare('UPDATE device_guards SET lost_at = ?, lost_reason = ? WHERE node = ? AND lost_at IS NULL')
      .run(new Date(this.now()).toISOString(), reason, node)
    return Number(changed.changes) > 0
  }

  isOpen(node: string): boolean {
    const row = this.row(node)
    return row?.open_until != null && row.open_until > this.seconds()
  }

  openUntilFor(node: string, holder: string): number | null {
    const row = this.row(node)
    if (row?.open_until == null || row.open_until <= this.seconds()) return null
    const own = this.store
      .prepare("SELECT MAX(until) AS until FROM guard_requests WHERE node = ? AND holder = ? AND status = 'approved' AND until > ? AND ended_at IS NULL")
      .get(node, holder, this.seconds()) as { until: number | null }
    return own.until === null ? null : Math.min(own.until, row.open_until)
  }

  openFor(node: string, holder: string): boolean {
    return this.openUntilFor(node, holder) !== null
  }

  async install(node: string, jwk: PublicJwk, operator: string): Promise<void> {
    const at = new Date(this.now()).toISOString()
    this.store
      .prepare(
        `INSERT INTO device_guards (node, public_jwk, version, installed_at, installed_by, last_seen_at, open_until) VALUES (?, ?, NULL, ?, ?, NULL, NULL)
         ON CONFLICT (node) DO UPDATE SET public_jwk = excluded.public_jwk, version = NULL, installed_at = excluded.installed_at,
           installed_by = excluded.installed_by, last_seen_at = NULL, open_until = NULL, lost_at = NULL, lost_reason = NULL`,
      )
      .run(node, canonicalJwk(jwk), at, operator)
    this.store.prepare("UPDATE guard_requests SET status = 'expired', decided_at = ? WHERE node = ? AND status = 'pending'").run(this.seconds(), node)
    await this.audit.record({ operator, pc: await this.nameOf(node), deviceId: node, action: 'guard installed' })
  }

  async forget(node: string, operator: string, audit: Audit): Promise<void> {
    if (!this.has(node)) throw new HttpError(404, 'this device has no access guard')
    this.store.prepare("UPDATE guard_requests SET status = 'expired', decided_at = ? WHERE node = ? AND status = 'pending'").run(this.seconds(), node)
    this.store.prepare('DELETE FROM device_guards WHERE node = ?').run(node)
    await audit.record({ operator, pc: await this.nameOf(node), deviceId: node, action: 'guard forgotten' })
  }

  async request(input: NewRequest, audit: Audit, actor: string): Promise<GuardRequestView> {
    if (!input.holder) throw new HttpError(400, 'an access request needs who it is for')
    const nonce = input.asker.type === 'operator' ? parseGrant(input.asker.grant.grant).nonce : null
    if (nonce) {
      const same = this.store.prepare('SELECT * FROM guard_requests WHERE nonce = ?').get(nonce) as RequestRow | undefined
      if (same) {
        if (same.node !== input.node || same.kind !== input.kind || same.holder !== input.holder) throw new HttpError(403, 'this signature is for a different action')
        return this.viewOf(same)
      }
    }
    await this.sweep()
    if (input.asker.type === 'self') {
      const waiting = this.store
        .prepare("SELECT * FROM guard_requests WHERE node = ? AND status = 'pending' AND holder = ? ORDER BY created_at DESC LIMIT 1")
        .get(input.node, input.holder) as RequestRow | undefined
      if (waiting) return this.viewOf(waiting)
    }
    const createdAt = this.seconds()
    const asker: GuardAsker =
      input.asker.type === 'self' ? { ...input.asker, text: input.asker.text.slice(0, SELF_TEXT_CHARS) } : { ...input.asker, name: input.asker.name.slice(0, 120) }
    const reason = input.reason.trim().slice(0, REASON_CHARS)
    const id = randomUUID()
    this.store
      .prepare(
        `INSERT INTO guard_requests (id, node, kind, asker, reason, status, created_at, expires_at, holder, nonce)
         VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`,
      )
      .run(id, input.node, input.kind, JSON.stringify(asker), reason, createdAt, createdAt + REQUEST_SECONDS, input.holder, nonce)
    await audit.record({ operator: actor, pc: await this.nameOf(input.node), deviceId: input.node, action: 'guard request', detail: `${input.kind} · ${reason}` })
    return this.view(id)!
  }

  async latestFor(node: string, holder: string): Promise<GuardRequestView | null> {
    await this.sweep()
    const row = this.store
      .prepare('SELECT * FROM guard_requests WHERE node = ? AND holder = ? ORDER BY created_at DESC LIMIT 1')
      .get(node, holder) as RequestRow | undefined
    return row ? this.viewOf(row) : null
  }

  askedBy(id: string, holder: string): boolean {
    return this.requestRow(id)?.holder === holder
  }

  view(id: string): GuardRequestView | null {
    const row = this.requestRow(id)
    return row ? this.viewOf(row) : null
  }

  async viewFresh(id: string): Promise<GuardRequestView | null> {
    await this.sweep()
    return this.view(id)
  }

  approvedGrant(id: string, operator: string, node: string, kind: GuardKind, detail?: string): SignedGrant {
    const row = this.requestRow(id)
    if (!row || row.node !== node || row.holder !== operator) throw new HttpError(404, 'access request not found')
    if (row.status !== 'approved') throw new HttpError(409, 'the person has not allowed this access')
    const asker = JSON.parse(row.asker) as GuardAsker
    if (asker.type !== 'operator') throw new HttpError(404, 'access request not found')
    const grant = parseGrant(asker.grant.grant)
    if (row.kind !== kind || grant.scope !== GRANT_SCOPE[kind]) throw new HttpError(403, 'this approval is for a different action')
    if (detail !== undefined && grant.detail !== detail) throw new HttpError(403, 'this signature is for a different action')
    if (grant.exp <= this.seconds()) throw new HttpError(403, 'this signature expired, confirm again')
    return asker.grant
  }

  async pending(node: string): Promise<GuardRequest[]> {
    await this.sweep()
    const rows = this.store
      .prepare("SELECT * FROM guard_requests WHERE node = ? AND status = 'pending' AND expires_at > ? ORDER BY created_at")
      .all(node, this.seconds()) as RequestRow[]
    return rows.map((row) => ({
      id: row.id,
      node: row.node,
      kind: row.kind,
      asker: JSON.parse(row.asker) as GuardAsker,
      reason: row.reason,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
    }))
  }

  async end(node: string, operator: string, audit: Audit): Promise<void> {
    const now = this.seconds()
    const changed = this.store
      .prepare("UPDATE guard_requests SET ended_at = ?, ended_by = ? WHERE node = ? AND holder = ? AND status = 'approved' AND until > ? AND ended_at IS NULL")
      .run(now, operator, node, operator, now)
    if (Number(changed.changes) > 0) await audit.record({ operator, pc: await this.nameOf(node), deviceId: node, action: 'guard window ended' })
  }

  ended(node: string): GuardEnded[] {
    const rows = this.store
      .prepare('SELECT id, ended_by FROM guard_requests WHERE node = ? AND ended_by IS NOT NULL AND until + ? > ?')
      .all(node, CLOCK_SKEW_SECONDS, this.seconds()) as { id: string; ended_by: string }[]
    return rows.map((row) => ({ id: row.id, by: row.ended_by }))
  }

  seen(node: string): void {
    this.store.prepare('UPDATE device_guards SET last_seen_at = ? WHERE node = ?').run(new Date(this.now()).toISOString(), node)
  }

  async decide(node: string, id: string, decision: GuardDecision, until: number | null, user: string): Promise<void> {
    const row = this.requestRow(id)
    if (!row || row.node !== node) throw new HttpError(404, 'access request not found')
    if (row.status === decision) return
    if (row.status !== 'pending') throw new HttpError(409, 'this access request was already decided')
    if (row.expires_at + DECISION_GRACE_SECONDS <= this.seconds()) throw new HttpError(409, 'this access request expired')
    if (decision === 'approved' && (until === null || until <= this.seconds())) throw new HttpError(400, 'an approval needs the end of the window')
    const kept = decision === 'approved' ? Math.min(until!, this.seconds() + WINDOW_SECONDS + CLOCK_SKEW_SECONDS) : null
    this.store
      .prepare("UPDATE guard_requests SET status = ?, decided_at = ?, decided_user = ?, until = ? WHERE id = ? AND status = 'pending'")
      .run(decision, this.seconds(), user || null, kept, id)
    const name = await this.nameOf(node)
    const asker = JSON.parse(row.asker) as GuardAsker
    const who = asker.type === 'operator' ? row.holder : asker.email
    await this.audit.record({
      operator: user || 'guard',
      pc: name,
      deviceId: node,
      action: `guard ${decision}`,
      detail: `${row.kind} · ${who}`,
      approvedBy: decision === 'approved' ? user || undefined : undefined,
    })
    if (decision === 'approved') await this.openWindow(node, kept!, name)
  }

  async report(node: string, open: boolean, until: number | null, version: string): Promise<void> {
    const row = this.row(node)
    if (!row) throw new HttpError(401, 'unknown device')
    const was = row.open_until !== null && row.open_until > this.seconds()
    const next = open && until !== null && until > this.seconds() ? Math.min(until, this.seconds() + WINDOW_SECONDS + CLOCK_SKEW_SECONDS) : null
    this.store
      .prepare('UPDATE device_guards SET version = ?, last_seen_at = ?, open_until = ? WHERE node = ?')
      .run(version, new Date(this.now()).toISOString(), next, node)
    if (!open) {
      const now = this.seconds()
      this.store.prepare("UPDATE guard_requests SET ended_at = ? WHERE node = ? AND status = 'approved' AND until > ? AND ended_at IS NULL").run(now, node, now)
    }
    if (!was && next !== null) await this.audit.record({ operator: 'guard', pc: await this.nameOf(node), deviceId: node, action: 'guard window opened', detail: new Date(next * 1000).toISOString() })
    if (was && next === null) await this.audit.record({ operator: 'guard', pc: await this.nameOf(node), deviceId: node, action: 'guard window closed' })
  }

  private async openWindow(node: string, until: number, name: string): Promise<void> {
    const row = this.row(node)
    if (!row) return
    const was = row.open_until !== null && row.open_until > this.seconds()
    this.store.prepare('UPDATE device_guards SET open_until = ? WHERE node = ?').run(Math.max(until, row.open_until ?? 0), node)
    if (!was) await this.audit.record({ operator: 'guard', pc: name, deviceId: node, action: 'guard window opened', detail: new Date(until * 1000).toISOString() })
  }

  private async sweep(): Promise<void> {
    const stale = this.store
      .prepare("SELECT * FROM guard_requests WHERE status = 'pending' AND expires_at + ? <= ?")
      .all(DECISION_GRACE_SECONDS, this.seconds()) as RequestRow[]
    for (const row of stale) {
      const changed = this.store.prepare("UPDATE guard_requests SET status = 'expired', decided_at = ? WHERE id = ? AND status = 'pending'").run(this.seconds(), row.id)
      if (Number(changed.changes) === 0) continue
      await this.audit.record({ operator: 'guard', pc: await this.nameOf(row.node), deviceId: row.node, action: 'guard expired', detail: `${row.kind} · no answer` })
    }
  }

  private viewOf(row: RequestRow): GuardRequestView {
    const asker = JSON.parse(row.asker) as GuardAsker
    return {
      id: row.id,
      node: row.node,
      kind: row.kind,
      status: row.status,
      reason: row.reason,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      decidedAt: row.decided_at,
      decidedUser: row.decided_user,
      until: row.until,
      grantExpiresAt: asker.type === 'operator' ? parseGrant(asker.grant.grant).exp : null,
    }
  }

  private row(node: string): GuardRow | undefined {
    return this.store.prepare('SELECT * FROM device_guards WHERE node = ?').get(node) as GuardRow | undefined
  }

  private requestRow(id: string): RequestRow | undefined {
    return this.store.prepare('SELECT * FROM guard_requests WHERE id = ?').get(id) as RequestRow | undefined
  }
}

export type GuardGate = {
  covers: (deviceId: string) => boolean
  open: (device: { id: string; name: string; kind: DeviceKind }) => Promise<true | string>
}

export type GuardTrust = { keys: () => ApprovedKey[]; revoked: () => SignedGrant[] }

const REQUEST_ID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
const DECISION_PATH = new RegExp(`^/guard/v1/requests/(${REQUEST_ID})/decision$`)
const DOWNLOAD_PATH = /^\/guard\/v1\/download\/([a-z]+)\/([0-9]+\.[A-Za-z0-9_-]+)$/

export class GuardApi {
  private readonly used = new Map<string, number>()

  constructor(
    private readonly guards: Guards,
    private readonly trust: GuardTrust,
    private readonly packages: GuardPackages,
    private readonly links: DownloadLinks,
    private readonly now = () => Date.now(),
  ) {}

  async handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value)
    try {
      const path = guardPath(req)
      if (path === null || path !== url.pathname || url.search) throw new HttpError(404, 'not found')
      const method = req.method ?? 'GET'
      const download = DOWNLOAD_PATH.exec(path)
      if (download) {
        if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'method not allowed')
        requireProxySignature(req, Buffer.alloc(0))
        const system = download[1] as GuardSystem
        if (!GUARD_SYSTEMS.includes(system) || !this.links.valid(guardDownloadPurpose(system), download[2])) throw new HttpError(404, 'not found')
        await this.packages.send(system, res, method === 'HEAD')
        return
      }
      const raw = await readBody(req, GUARD_BODY_BYTES)
      requireProxySignature(req, raw)
      const node = this.authenticate(req, method, path, raw)
      if (method === 'GET' && path === '/guard/v1/requests') {
        this.guards.seen(node)
        sendJson(res, 200, { requests: await this.guards.pending(node), keys: this.trust.keys(), revoked: this.trust.revoked(), ended: this.guards.ended(node) })
        return
      }
      const decision = DECISION_PATH.exec(path)
      if (method === 'POST' && decision) {
        const body = parse(decisionInput, jsonFrom(req, raw, GUARD_BODY_BYTES))
        this.guards.seen(node)
        await this.guards.decide(node, decision[1], body.decision, body.until, body.user ?? '')
        res.writeHead(204, { 'cache-control': 'no-store' }).end()
        return
      }
      if (method === 'POST' && path === '/guard/v1/state') {
        const body = parse(stateInput, jsonFrom(req, raw, GUARD_BODY_BYTES))
        await this.guards.report(node, body.open, body.until, body.version)
        res.writeHead(204, { 'cache-control': 'no-store' }).end()
        return
      }
      throw new HttpError(404, 'not found')
    } catch (error) {
      if (res.headersSent) return
      if (error instanceof HttpError) {
        sendJson(res, error.status, { error: error.message })
        return
      }
      console.error(error)
      sendJson(res, 500, { error: 'unexpected error' })
    }
  }

  private authenticate(req: IncomingMessage, method: string, path: string, body: Buffer): string {
    const header = (name: string) => {
      const value = req.headers[name]
      return typeof value === 'string' ? value : ''
    }
    const node = header('x-guard-node')
    const time = header('x-guard-time')
    const signature = header('x-guard-signature')
    if (!/^node\/\/[A-Za-z0-9@$_-]{1,200}$/.test(node) || !/^\d{1,12}$/.test(time) || !signature) throw new HttpError(401, 'unsigned guard call')
    const nowSeconds = Math.floor(this.now() / 1000)
    if (Math.abs(nowSeconds - Number(time)) > CLOCK_SKEW_SECONDS) throw new HttpError(401, 'the guard clock is off')
    const jwk = this.guards.publicKey(node)
    const payload = signedPayload(method, path, node, time, body)
    if (!jwk || !verifyDeviceSignature(jwk, payload, signature)) throw new HttpError(401, 'the guard signature did not match')
    if (method !== 'GET') this.once(payload, nowSeconds)
    return node
  }

  private once(payload: string, nowSeconds: number): void {
    for (const [seen, at] of this.used) if (at < nowSeconds - 2 * CLOCK_SKEW_SECONDS) this.used.delete(seen)
    if (this.used.has(payload)) throw new HttpError(401, 'this guard call was already used')
    this.used.set(payload, nowSeconds)
  }
}
