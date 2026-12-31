import { createHash, randomBytes } from 'node:crypto'
import type WebSocket from 'ws'
import { type Device, type DeviceKind, type Invite, Mesh, type SystemInfo } from '../mesh.ts'
import type { Calendar } from './calendar.ts'
import { ARRIVALS, DEVICES, type DemoGroup, type DeviceSpec } from './devices.ts'
import { macOutput, phoneOutput, windowsOutput } from './outputs.ts'

export const DEMO_MESH_URL = 'https://mesh.northwind.example'

export const DEMO_GROUPS: Record<DemoGroup, string> & { linux: string } = { pc: 'Windows PCs', phone: 'Android phones', mac: 'Macs', linux: 'Linux', test: 'Test devices' }

export const DEMO_GUARDED_GROUPS = { mac: 'Guarded Macs', windows: 'Guarded Windows PCs', linux: 'Guarded Linux' }

const ARRIVAL_DELAY_MS = 20_000
const ENROLLMENT_WINDOW_MS = 60 * 60_000
const MINUTE_MS = 60_000

export type DemoNode = { id: string; groupId: string; spec: DeviceSpec; joinedAt: number; offlineSince: number | null }

function hashed(text: string, length: number): string {
  return createHash('sha256').update(`northwind:${text}`).digest('base64url').slice(0, length)
}

export function groupIdOf(group: DemoGroup): string {
  return `mesh//${hashed(`group:${group}`, 22)}`
}

export function nodeIdOf(host: string): string {
  return `node//${hashed(`node:${host}`, 43)}`
}

function kindOf(group: DemoGroup): DeviceKind {
  return group === 'phone' ? 'phone' : group === 'mac' ? 'mac' : 'pc'
}

export function demoNodes(calendar: Calendar): DemoNode[] {
  return DEVICES.map((spec) => ({
    id: nodeIdOf(spec.host),
    groupId: groupIdOf(spec.group),
    spec,
    joinedAt: spec.enrolled ? enrollmentJoin(calendar, spec) : calendar.minutesAgo(spec.joinedMinutesAgo ?? 0),
    offlineSince: spec.offlineMinutesAgo === undefined ? null : calendar.minutesAgo(spec.offlineMinutesAgo),
  }))
}

export function enrollmentStart(calendar: Calendar, spec: DeviceSpec): number {
  if (!spec.enrolled) throw new Error(`${spec.name} is not enrolled`)
  return calendar.workday(-spec.enrolled.workdaysAgo, spec.enrolled.at)
}

function enrollmentJoin(calendar: Calendar, spec: DeviceSpec): number {
  return enrollmentStart(calendar, spec) + 3 * MINUTE_MS
}

export class DemoMesh extends Mesh {
  latencyMs = 0
  private arrivals = 0

  constructor(
    private readonly panelSite: string,
    private readonly nodes: DemoNode[],
  ) {
    super(DEMO_MESH_URL, 'demo', 'demo', panelSite)
  }

  node(id: string): DemoNode {
    const found = this.nodes.find((candidate) => candidate.id === id)
    if (!found) throw new Error('the demo has no such device')
    return found
  }

  override async listDevices(): Promise<Device[]> {
    const now = Date.now()
    return this.nodes
      .filter((node) => node.joinedAt <= now)
      .map((node) => ({
        id: node.id,
        name: node.spec.host,
        groupId: node.groupId,
        kind: kindOf(node.spec.group),
        owner: '',
        online: this.online(node, now),
        system: node.spec.system,
        ip: node.spec.ip,
      }))
  }

  override async listGroups(): Promise<{ id: string; name: string }[]> {
    return (Object.keys(DEMO_GROUPS) as DemoGroup[]).map((group) => ({ id: groupIdOf(group), name: DEMO_GROUPS[group] }))
  }

  override async lastConnects(): Promise<Record<string, number>> {
    const now = Date.now()
    return Object.fromEntries(this.nodes.filter((node) => node.joinedAt <= now).map((node) => [node.id, this.online(node, now) ? now : node.offlineSince!]))
  }

  override async systemInfo(deviceId: string): Promise<SystemInfo | null> {
    const { spec } = this.node(deviceId)
    const computer = spec.computer
    if (!computer) return null
    const identifiers = { bios_serial: computer.serial, chassis_manufacturer: computer.manufacturer, product_name: computer.productName, cpu_name: computer.cpu }
    if (spec.group === 'mac') return { hardware: { identifiers } }
    const size = Math.round(computer.diskGB * 1024 ** 3)
    const volumes = { C: { name: 'C', size, sizeremaining: Math.round(size * (1 - computer.diskUsedPercent / 100)), type: 'NTFS' } }
    return { hardware: { identifiers, windows: { volumes } } }
  }

  override async inviteLink(groupName: string, _hours: number): Promise<Invite> {
    const group = (Object.keys(DEMO_GROUPS) as DemoGroup[]).find((candidate) => DEMO_GROUPS[candidate] === groupName)
    if (!group) throw new Error(`the demo has no group named ${groupName}`)
    const groupId = groupIdOf(group)
    const now = Date.now()
    const coming = this.nodes.some((node) => node.groupId === groupId && node.joinedAt > now && node.joinedAt <= now + ENROLLMENT_WINDOW_MS)
    if (!coming) this.arrive(group, now + ARRIVAL_DELAY_MS)
    return { groupId, url: `${DEMO_MESH_URL}/agentinvite?c=${randomBytes(18).toString('base64url')}` }
  }

  override async agentCertificateHash(): Promise<string> {
    return hashed('agent-certificate', 64)
  }

  override async runPowershell(pcId: string, script: string): Promise<string> {
    await this.pause()
    return windowsOutput(this.node(pcId).spec, script)
  }

  override async runShell(macId: string, script: string): Promise<string> {
    await this.pause()
    return macOutput(this.node(macId).spec, script)
  }

  override async runLinuxShell(linuxId: string, script: string): Promise<string> {
    await this.pause()
    return macOutput(this.node(linuxId).spec, script)
  }

  override async trustKey(): Promise<void> {}

  override async distrustKey(): Promise<void> {}

  override async moveGuardGroup(): Promise<void> {}

  override async runOnPhone(phoneId: string, command: string): Promise<string> {
    await this.pause()
    return phoneOutput(this.node(phoneId).spec, command)
  }

  override async notifyOnScreen(): Promise<void> {
    await this.pause()
  }

  override async relayCookie(): Promise<string> {
    throw new Error('the demo has no screen relay')
  }

  override async requestDesktop(): Promise<void> {
    throw new Error('the demo has no screen relay')
  }

  override openDesktopRelay(): WebSocket {
    throw new Error('the demo has no screen relay')
  }

  override screenLink(pcId: string): string {
    return `${this.panelSite}/devices/${encodeURIComponent(pcId.split('/').pop() ?? pcId)}/screen`
  }

  override close(): void {}

  private online(node: DemoNode, now: number): boolean {
    return node.offlineSince === null || now < node.offlineSince
  }

  private arrive(group: DemoGroup, at: number): void {
    this.arrivals += 1
    const template = ARRIVALS[group]
    const suffix = this.arrivals > 1 ? `-${this.arrivals}` : ''
    const host = `${template.host}${suffix}`
    const computer = template.computer ? { ...template.computer, serial: `${template.computer.serial}${suffix}` } : undefined
    const spec: DeviceSpec = { ...template, name: host, host, computer }
    this.nodes.push({ id: nodeIdOf(host), groupId: groupIdOf(group), spec, joinedAt: at, offlineSince: null })
  }

  private async pause(): Promise<void> {
    if (this.latencyMs > 0) await new Promise((resolve) => setTimeout(resolve, this.latencyMs))
  }
}
