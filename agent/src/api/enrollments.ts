import crypto from 'node:crypto'
import { Readable } from 'node:stream'
import { z } from 'zod'
import type { Audit } from '../audit.ts'
import type { Device, DeviceKind } from '../mesh.ts'
import { parseJsonOutput } from './actions.ts'
import type { PhoneCodes } from './android-provisioning.ts'
import { downloadName } from './downloads.ts'
import { type Fleet, type PanelDevice, identityFromInventory } from './fleet.ts'
import { HttpError } from './http.ts'
import type { DownloadLinks } from './links.ts'
import { findPerson } from './people.ts'
import { findZipEntry } from './zip.ts'

const WINDOW_MS = 60 * 60_000
const INVITE_HOURS = 1
const IDENTIFY_RETRY_MS = 60_000

const INSTALLERS = { x64: 4, x86: 3, arm64: 43, mac: 10005 } as const
const LINUX_AGENTS = { x64: 6, arm64: 26, arm: 25 } as const
const PUBLIC_TARGET = /^(x64|x86|arm64|mac|linux-x64|linux-arm64|linux-arm)$/

export type LinuxArch = keyof typeof LINUX_AGENTS

export type EnrollmentLinks = { panelUrl: string; links: DownloadLinks }

export function installPurpose(enrollmentId: string): string {
  return `install:${enrollmentId}`
}

export function publicInstallLink(panelUrl: string, enrollmentId: string, target: string, token: string): string {
  return `${panelUrl}/install/${enrollmentId}/${target}?t=${token}`
}

export type InstallerArch = keyof typeof INSTALLERS

export const enrollmentInput = z.object({
  kind: z.enum(['pc', 'phone', 'mac', 'linux']),
  test: z.boolean().optional(),
  managed: z.boolean().optional(),
  personId: z.number().int().positive().nullable().optional(),
  displayName: z
    .string()
    .trim()
    .max(80)
    .transform((value) => value || null)
    .nullable()
    .optional(),
})

export type EnrollmentInput = z.infer<typeof enrollmentInput>

export type EnrollmentGroups = { pc: string; phone: string; mac: string; linux: string; test: string }

export type Enrollment = {
  id: string
  kind: DeviceKind
  displayName: string | null
  person: { id: number; name: string } | null
  link: string
  command: string | null
  expiresAt: string
  createdBy: string
  createdAt: string
  status: 'waiting' | 'arrived' | 'claimed' | 'expired'
  managed: boolean
  device: PanelDevice | null
}

type EnrollmentRow = {
  id: string
  kind: DeviceKind
  group_id: string
  display_name: string | null
  person_id: number | null
  known_node_ids: string
  link: string
  expires_at: string
  created_by: string
  created_at: string
  node_id: string | null
  claimed_at: string | null
}

export function pairingLink(publicUrl: string, agentCertHash: string, groupId: string): string {
  const host = new URL(publicUrl).host
  return `mc://${host},${agentCertHash},${groupId.split('/').pop()}`
}

export function installerLink(publicUrl: string, groupId: string, arch: InstallerArch = 'x64'): string {
  const groupShortId = groupId.split('/').pop() ?? ''
  const route = arch === 'mac' ? 'meshosxagent' : 'meshagents'
  return `${publicUrl}/${route}?id=${INSTALLERS[arch]}&meshid=${encodeURIComponent(groupShortId)}&installflags=0`
}

export function linuxAgentLink(meshUrl: string, groupId: string, arch: LinuxArch): string {
  const groupShortId = encodeURIComponent(groupId.split('/').pop() ?? '')
  return `${meshUrl}/meshagents?id=${groupShortId}&installflags=0&meshinstall=${LINUX_AGENTS[arch]}`
}

export function linuxTerminalCommand(panelUrl: string, enrollmentId: string, token: string): string {
  const base = panelUrl.replace(/["$`\\]/g, encodeURIComponent)
  return [
    'cd "$(mktemp -d)"',
    'case "$(uname -m)" in aarch64|arm64) a=arm64;; armv7l|armv6l) a=arm;; *) a=x64;; esac',
    `u="${base}/install/${encodeURIComponent(enrollmentId)}/linux-$a?t=${encodeURIComponent(token)}"`,
    '(wget -qO meshagent "$u" || curl -fsSLo meshagent "$u")',
    'chmod +x meshagent',
    'sudo ./meshagent -install',
  ].join(' && ')
}

export function installerArch(kind: DeviceKind, requested: InstallerArch): InstallerArch {
  if (kind === 'mac') return 'mac'
  return requested === 'mac' ? 'x64' : requested
}

export class Enrollments {
  private identifyTriedAt = new Map<string, number>()
  private heldAt = new Set<string>()

  constructor(
    private readonly fleet: Fleet,
    private readonly audit: Audit,
    private readonly groups: EnrollmentGroups,
    private readonly publicUrl: string,
    private readonly download: EnrollmentLinks,
    private readonly phoneCodes: PhoneCodes,
  ) {}

  async start(input: EnrollmentInput, by: string, admin = false): Promise<Enrollment & { code?: string }> {
    if (input.test && !admin) throw new HttpError(403, 'only an admin can send a device to the test group')
    if (input.managed && input.kind !== 'phone') throw new HttpError(400, 'only phones have a managed mode')
    const person = input.personId ? findPerson(this.fleet.store, input.personId) : undefined
    if (input.personId && !person) throw new HttpError(404, 'person not found')
    const invite = await this.fleet.mesh.inviteLink(input.test ? this.groups.test : this.groups[input.kind], INVITE_HOURS)
    this.fleet.invalidate()
    const known = (await this.fleet.meshDevices()).devices.filter((device) => device.groupId === invite.groupId).map((device) => device.id)
    const now = new Date()
    const id = crypto.randomUUID()
    const expiresAt = new Date(now.getTime() + WINDOW_MS)
    const phoneLink = input.kind === 'phone' ? pairingLink(this.publicUrl, await this.fleet.mesh.agentCertificateHash(), invite.groupId) : null
    const link =
      phoneLink === null
        ? publicInstallLink(this.download.panelUrl, id, input.kind === 'mac' ? 'mac' : input.kind === 'linux' ? 'linux-x64' : 'x64', this.installToken(id, expiresAt))
        : ''
    this.fleet.store
      .prepare('UPDATE enrollments SET expires_at = ? WHERE created_by = ? AND group_id = ? AND kind = ? AND node_id IS NULL AND expires_at > ?')
      .run(new Date(now.getTime() - 1).toISOString(), by, invite.groupId, input.kind, now.toISOString())
    this.fleet.store
      .prepare(
        `INSERT INTO enrollments (id, kind, group_id, display_name, person_id, known_node_ids, link, expires_at, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.kind,
        invite.groupId,
        input.displayName ?? null,
        person?.id ?? null,
        JSON.stringify(known),
        link,
        expiresAt.toISOString(),
        by,
        now.toISOString(),
      )
    const code = phoneLink === null ? null : this.phoneCodes.issue(id, phoneLink, expiresAt.toISOString(), by, input.managed === true)
    if (code !== null && !input.managed) this.fleet.store.prepare('UPDATE enrollments SET link = ? WHERE id = ?').run(this.phoneCodes.pairingLink(code), id)
    await this.audit.record({
      operator: by,
      pc: input.displayName ?? '',
      action: `enrollment started: ${input.managed ? 'managed phone' : input.kind}`,
      detail: [person ? `for ${person.name}` : 'to stock', input.test ? 'test group' : null].filter(Boolean).join(', '),
    })
    const enrollment = await this.get(id)
    return input.managed && code !== null ? { ...enrollment, code } : enrollment
  }

  async get(id: string): Promise<Enrollment> {
    await this.claimWaiting()
    const row = this.row(id)
    if (!row) throw new HttpError(404, 'enrollment not found')
    const person = row.person_id ? findPerson(this.fleet.store, row.person_id) : undefined
    const arrived = row.node_id !== null
    const status = arrived ? (this.fleet.isRecognized(row.node_id!) ? 'claimed' : 'arrived') : Date.parse(row.expires_at) < Date.now() ? 'expired' : 'waiting'
    return {
      id: row.id,
      kind: row.kind,
      displayName: row.display_name,
      person: person ? { id: person.id, name: person.name } : null,
      link: row.link,
      command: row.kind === 'linux' ? linuxTerminalCommand(this.download.panelUrl, row.id, this.installToken(row.id, new Date(row.expires_at))) : null,
      expiresAt: row.expires_at,
      createdBy: row.created_by,
      createdAt: row.created_at,
      status,
      managed: this.phoneCodes.isManaged(row.id),
      device: arrived ? await this.fleet.get(row.node_id!).catch(() => null) : null,
    }
  }

  arrivalOf(nodeId: string): { personId: number | null; personName: string | null; displayName: string | null } | null {
    const row = this.fleet.store.prepare('SELECT person_id, display_name FROM enrollments WHERE node_id = ? ORDER BY claimed_at DESC LIMIT 1').get(nodeId) as
      | { person_id: number | null; display_name: string | null }
      | undefined
    if (!row) return null
    const person = row.person_id ? findPerson(this.fleet.store, row.person_id) : undefined
    return { personId: person?.id ?? null, personName: person?.name ?? null, displayName: row.display_name }
  }

  async confirm(id: string, by: string): Promise<Enrollment> {
    const row = this.arrivedRow(id)
    const device = await this.fleet.get(row.node_id!)
    this.fleet.confirm(device.id, row.person_id, row.display_name, by)
    const person = row.person_id ? findPerson(this.fleet.store, row.person_id) : undefined
    await this.audit.record({
      operator: by,
      pc: row.display_name ?? device.meshName,
      deviceId: device.id,
      action: 'device confirmed',
      detail: person ? person.name : 'to stock',
    })
    this.fleet.invalidate()
    return this.get(id)
  }

  async refuse(id: string, by: string): Promise<Enrollment> {
    const row = this.arrivedRow(id)
    const known = [...new Set([...(JSON.parse(row.known_node_ids) as string[]), row.node_id!])]
    this.fleet.store.prepare('UPDATE enrollments SET node_id = NULL, claimed_at = NULL, known_node_ids = ? WHERE id = ?').run(JSON.stringify(known), id)
    const device = await this.fleet.get(row.node_id!).catch(() => null)
    await this.audit.record({ operator: by, pc: device?.meshName ?? '', deviceId: row.node_id!, action: 'device refused at enrollment' })
    return this.get(id)
  }

  async claimWaiting(): Promise<void> {
    const open = this.fleet.store
      .prepare('SELECT * FROM enrollments WHERE node_id IS NULL AND expires_at > ? ORDER BY created_at')
      .all(new Date().toISOString()) as EnrollmentRow[]
    if (open.length === 0) {
      await this.identifyArrived((await this.fleet.meshDevices()).devices)
      return
    }
    this.fleet.invalidate()
    const { devices } = await this.fleet.meshDevices()
    const taken = new Set(
      (
        this.fleet.store
          .prepare('SELECT node_id FROM device_profiles WHERE enrolled_at IS NOT NULL UNION SELECT node_id FROM enrollments WHERE node_id IS NOT NULL')
          .all() as { node_id: string }[]
      ).map((row) => row.node_id),
    )
    const freshIn = (enrollment: EnrollmentRow) => {
      const known = new Set(JSON.parse(enrollment.known_node_ids) as string[])
      return devices.filter((device) => device.groupId === enrollment.group_id && !known.has(device.id) && !taken.has(device.id))
    }
    const crowded = new Set<string>()
    for (const groupId of new Set(open.map((enrollment) => enrollment.group_id))) {
      const waiting = open.filter((enrollment) => enrollment.group_id === groupId)
      const arrivals = new Set(waiting.flatMap((enrollment) => freshIn(enrollment).map((device) => device.id)))
      if (arrivals.size > waiting.length) crowded.add(groupId)
    }
    for (const enrollment of open) {
      if (crowded.has(enrollment.group_id)) {
        await this.holdCrowded(enrollment, freshIn(enrollment))
        continue
      }
      const fresh = freshIn(enrollment)[0]
      if (!fresh) continue
      taken.add(fresh.id)
      this.fleet.store.prepare('UPDATE enrollments SET node_id = ?, claimed_at = ? WHERE id = ?').run(fresh.id, new Date().toISOString(), enrollment.id)
      await this.audit.record({
        operator: enrollment.created_by,
        pc: fresh.name,
        deviceId: fresh.id,
        action: 'device arrived',
        detail: enrollment.display_name ?? undefined,
      })
    }
    await this.identifyArrived(devices)
  }

  private async holdCrowded(enrollment: EnrollmentRow, arrivals: Device[]): Promise<void> {
    const key = `${enrollment.id}:${arrivals.map((device) => device.id).sort().join(',')}`
    if (this.heldAt.has(key)) return
    this.heldAt.add(key)
    await this.audit.record({
      operator: enrollment.created_by,
      pc: arrivals.map((device) => device.name).join(', '),
      action: 'enrollment held: more new devices than open enrollments',
      detail: arrivals.map((device) => `${device.name} ${device.ip}`.trim()).join('; '),
    })
  }

  private async identifyArrived(devices: Device[]): Promise<void> {
    const arrived = this.fleet.store
      .prepare('SELECT node_id, created_by FROM enrollments WHERE node_id IS NOT NULL AND claimed_at > ?')
      .all(new Date(Date.now() - 2 * WINDOW_MS).toISOString()) as { node_id: string; created_by: string }[]
    for (const { node_id: nodeId, created_by: by } of arrived) {
      const device = devices.find((candidate) => candidate.id === nodeId)
      if (!device?.online || this.fleet.isRecognized(nodeId)) continue
      if (this.fleet.readings(nodeId)[device.kind === 'phone' ? 'device' : 'identity']) continue
      if (Date.now() - (this.identifyTriedAt.get(nodeId) ?? 0) < IDENTIFY_RETRY_MS) continue
      this.identifyTriedAt.set(nodeId, Date.now())
      void this.identify(device, by)
    }
  }

  private async identify(device: Device, by: string): Promise<void> {
    try {
      if (device.kind !== 'phone') {
        const identity = identityFromInventory((await this.fleet.mesh.systemInfo(device.id))?.hardware)
        if (identity) this.fleet.saveReading(device.id, 'identity', identity)
        return
      }
      await this.audit.record({ operator: by, pc: device.name, deviceId: device.id, action: 'phone diagnostic: device' })
      const facts = parseJsonOutput(await this.fleet.mesh.runOnPhone(device.id, 'support-device'))
      if (facts) this.fleet.saveReading(device.id, 'device', facts)
    } catch (error) {
      console.error('identifying an arrived device failed', device.id, error instanceof Error ? error.message : error)
    }
  }

  async installer(id: string, requested: InstallerArch, meshUrl: string): Promise<{ body: Readable; filename: string }> {
    const row = this.row(id)
    if (!row || (row.kind !== 'pc' && row.kind !== 'mac')) throw new HttpError(404, 'enrollment not found')
    if (Date.parse(row.expires_at) < Date.now()) throw new HttpError(410, 'this enrollment expired; start a new one')
    const arch = installerArch(row.kind, requested)
    const response = await this.fleet.mesh.download(installerLink(meshUrl, row.group_id, arch))
    if (!response.ok || !response.body) throw new HttpError(502, `the support server did not hand over the installer (${response.status})`)
    const fallback = row.kind === 'mac' ? 'mac' : 'pc'
    const name = (row.display_name ?? fallback).normalize('NFD').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '') || fallback
    if (arch !== 'mac') {
      return { body: Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]), filename: `${downloadName()}-${name}-${arch}.exe` }
    }
    const pkg = findZipEntry(Buffer.from(await response.arrayBuffer()), (entry) => entry.endsWith('.pkg'))
    if (!pkg) throw new HttpError(502, 'the support server sent a Mac installer with no package inside')
    return { body: Readable.from([pkg.data]), filename: `${downloadName()}-${name}.pkg` }
  }

  async publicInstaller(id: string, target: string, token: string | null, meshUrl: string): Promise<{ body: Readable; filename: string }> {
    if (!PUBLIC_TARGET.test(target) || !this.download.links.valid(installPurpose(id), token)) throw new HttpError(404, 'not found')
    if (target.startsWith('linux-')) return this.linuxAgent(id, target.slice('linux-'.length) as LinuxArch, meshUrl)
    return this.installer(id, target as InstallerArch, meshUrl)
  }

  async linuxAgent(id: string, arch: LinuxArch, meshUrl: string): Promise<{ body: Readable; filename: string }> {
    const row = this.row(id)
    if (!row || row.kind !== 'linux') throw new HttpError(404, 'enrollment not found')
    if (Date.parse(row.expires_at) < Date.now()) throw new HttpError(410, 'this enrollment expired; start a new one')
    const response = await this.fleet.mesh.download(linuxAgentLink(meshUrl, row.group_id, arch))
    if (!response.ok || !response.body) throw new HttpError(502, `the support server did not hand over the agent (${response.status})`)
    return { body: Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]), filename: 'meshagent' }
  }

  private installToken(id: string, expiresAt: Date): string {
    return this.download.links.token(installPurpose(id), Math.floor(expiresAt.getTime() / 1000))
  }

  private row(id: string): EnrollmentRow | undefined {
    return this.fleet.store.prepare('SELECT * FROM enrollments WHERE id = ?').get(id) as EnrollmentRow | undefined
  }

  private arrivedRow(id: string): EnrollmentRow {
    const row = this.row(id)
    if (!row) throw new HttpError(404, 'enrollment not found')
    if (row.node_id === null) throw new HttpError(409, 'no device has arrived for this enrollment yet')
    if (this.fleet.isRecognized(row.node_id)) throw new HttpError(409, 'this device is already confirmed')
    return row
  }
}
