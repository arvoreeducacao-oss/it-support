import { messages } from '../i18n.ts'
import type { Device, DeviceKind, Mesh } from '../mesh.ts'
import type { Store } from '../store.ts'
import { DEFAULT_DEVICE_RULES, type DeviceRules, readDeviceRules } from './device-rules.ts'
import { GUARD_INSTALLS, guardSystemOf } from './guard.ts'
import { HttpError } from './http.ts'
import { displayNameFor, findPerson } from './people.ts'

const FRESH_MS = 5_000
const INVENTORY_EVERY_MS = 60 * 60_000

export type DeviceState = 'in_use' | 'in_stock' | 'lost' | 'to_collect'

export function nodeIdFrom(segment: string): string {
  return `node//${segment.replace(/^node\/+/, '')}`
}

export function isRecognizedDevice(store: Store, nodeId: string): boolean {
  return Boolean(store.prepare('SELECT 1 FROM device_profiles WHERE node_id = ? AND enrolled_at IS NOT NULL').get(nodeId))
}

export function ownDevices<T extends { person: { id: number } | null; recognized: boolean; state: DeviceState }>(devices: T[], personId: number | null): T[] {
  if (personId === null) return []
  return devices.filter((device) => device.person?.id === personId && device.recognized && device.state === 'in_use')
}

export function toMeshDevice(device: PanelDevice): Device {
  return {
    id: device.id,
    name: device.name,
    groupId: device.groupId,
    kind: device.kind,
    owner: device.person?.name ?? '',
    online: device.online,
    system: device.system,
    ip: '',
  }
}

export type Health = {
  metric: 'disk' | 'battery'
  percent: number
  level: 'ok' | 'warn' | 'bad'
  charging?: boolean
  at: string
}

export type Reading = { value: Record<string, unknown>; at: string }

export type PanelDevice = {
  id: string
  name: string
  meshName: string
  groupId: string
  kind: DeviceKind
  online: boolean
  system: string
  model: string | null
  serial: string | null
  lastSeen: string | null
  state: DeviceState
  person: { id: number; name: string; area: string | null } | null
  health: Health | null
  enrolledAt: string | null
  enrolledBy: string | null
  enrolledByName: string | null
  managed: boolean | null
  test: boolean
  recognized: boolean
  guarded: boolean
  guardMissing: boolean
  guardOutside: boolean
}

type ProfileRow = {
  node_id: string
  display_name: string | null
  person_id: number | null
  state: DeviceState
  enrolled_at: string | null
  enrolled_by: string | null
}

type Snapshot = { at: number; devices: Device[]; lastConnects: Record<string, number>; groupNames: Map<string, string> }

export class Fleet {
  private snapshot?: Snapshot
  private loading?: Promise<Snapshot>
  private inventoryTriedAt = new Map<string, number>()
  private inventoryDeniedUntil = 0

  constructor(
    readonly mesh: Mesh,
    readonly store: Store,
    private readonly testGroup = 'Test devices',
    private readonly macsGroup = 'Macs',
    private readonly linuxGroup = 'Linux',
    private readonly guardedGroupNames: ReadonlySet<string> = new Set(),
  ) {}

  async meshDevices(): Promise<Snapshot> {
    if (this.snapshot && Date.now() - this.snapshot.at < FRESH_MS) return this.snapshot
    this.loading ??= Promise.all([
      this.mesh.listDevices(),
      this.mesh.lastConnects().catch(() => ({})),
      this.mesh.listGroups().catch(() => []),
    ])
      .then(([devices, lastConnects, groups]) => {
        this.snapshot = { at: Date.now(), devices, lastConnects, groupNames: new Map(groups.map((group) => [group.id, group.name])) }
        return this.snapshot
      })
      .finally(() => {
        this.loading = undefined
      })
    return this.loading
  }

  invalidate(): void {
    this.snapshot = undefined
  }

  async list(): Promise<PanelDevice[]> {
    const { devices, lastConnects, groupNames } = await this.meshDevices()
    const profiles = this.profiles()
    const guarded = this.guardedNodes()
    const list = devices.map((device) => this.describe(device, profiles.get(device.id), lastConnects[device.id], groupNames, guarded))
    for (const device of devices) void this.refreshInventory(device)
    return list.sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name, messages().format.intl))
  }

  async get(id: string): Promise<PanelDevice> {
    const { devices, lastConnects, groupNames } = await this.meshDevices()
    const device = devices.find((candidate) => candidate.id === id)
    if (!device) throw new HttpError(404, 'device not found')
    return this.describe(device, this.profiles().get(id), lastConnects[id], groupNames, this.guardedNodes())
  }

  async meshDevice(id: string): Promise<Device> {
    const device = (await this.meshDevices()).devices.find((candidate) => candidate.id === id)
    if (!device) throw new HttpError(404, 'device not found')
    return device
  }

  readings(id: string): Record<string, Reading> {
    const rows = this.store.prepare('SELECT kind, value, at FROM device_readings WHERE node_id = ?').all(id) as {
      kind: string
      value: string
      at: string
    }[]
    return Object.fromEntries(rows.map((row) => [row.kind, { value: JSON.parse(row.value) as Record<string, unknown>, at: row.at }]))
  }

  saveReading(id: string, kind: string, value: Record<string, unknown>): void {
    this.store
      .prepare('INSERT INTO device_readings (node_id, kind, value, at) VALUES (?, ?, ?, ?) ON CONFLICT (node_id, kind) DO UPDATE SET value = excluded.value, at = excluded.at')
      .run(id, kind, JSON.stringify(value), new Date().toISOString())
  }

  assign(id: string, personId: number | null): void {
    if (personId !== null && !findPerson(this.store, personId)) throw new HttpError(404, 'person not found')
    this.store
      .prepare(
        `INSERT INTO device_profiles (node_id, person_id, state, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (node_id) DO UPDATE SET person_id = excluded.person_id, state = excluded.state, updated_at = excluded.updated_at`,
      )
      .run(id, personId, personId === null ? 'in_stock' : 'in_use', new Date().toISOString())
  }

  setState(id: string, state: DeviceState): void {
    this.store.prepare('UPDATE device_profiles SET state = ?, updated_at = ? WHERE node_id = ?').run(state, new Date().toISOString(), id)
  }

  confirm(id: string, personId: number | null, displayName: string | null, by: string): void {
    if (personId !== null && !findPerson(this.store, personId)) throw new HttpError(404, 'person not found')
    const now = new Date().toISOString()
    this.store
      .prepare(
        `INSERT INTO device_profiles (node_id, display_name, person_id, state, enrolled_at, enrolled_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (node_id) DO UPDATE SET display_name = excluded.display_name, person_id = excluded.person_id, state = excluded.state,
           enrolled_at = excluded.enrolled_at, enrolled_by = excluded.enrolled_by, updated_at = excluded.updated_at`,
      )
      .run(id, displayName, personId, personId === null ? 'in_stock' : 'in_use', now, by, now)
  }

  isRecognized(id: string): boolean {
    return isRecognizedDevice(this.store, id)
  }

  rename(id: string, displayName: string | null): void {
    this.store
      .prepare(
        `INSERT INTO device_profiles (node_id, display_name, person_id, state, updated_at) VALUES (?, ?, NULL, 'in_stock', ?)
         ON CONFLICT (node_id) DO UPDATE SET display_name = excluded.display_name, updated_at = excluded.updated_at`,
      )
      .run(id, displayName, new Date().toISOString())
  }

  private guardedNodes(): Set<string> {
    return new Set((this.store.prepare('SELECT node FROM device_guards').all() as { node: string }[]).map((row) => row.node))
  }

  private profiles(): Map<string, ProfileRow> {
    const rows = this.store.prepare('SELECT * FROM device_profiles').all() as ProfileRow[]
    return new Map(rows.map((row) => [row.node_id, row]))
  }

  private describe(
    device: Device,
    profile: ProfileRow | undefined,
    lastConnect: number | undefined,
    groupNames: Map<string, string>,
    guarded: Set<string>,
  ): PanelDevice {
    const readings = this.readings(device.id)
    const person = profile?.person_id ? findPerson(this.store, profile.person_id) : undefined
    const facts = readings.facts?.value ?? readings.device?.value ?? readings.identity?.value
    const group = groupNames.get(device.groupId)
    const kind: DeviceKind = group === this.macsGroup ? 'mac' : group === this.linuxGroup ? 'linux' : device.kind
    return {
      id: device.id,
      name: profile?.display_name || device.name,
      meshName: device.name,
      groupId: device.groupId,
      kind,
      online: device.online,
      system: systemOf(device, readings),
      model: modelOf(facts),
      serial: serialOf(readings),
      lastSeen: device.online ? new Date().toISOString() : lastConnect ? new Date(lastConnect).toISOString() : null,
      state: profile?.state ?? (person ? 'in_use' : 'in_stock'),
      person: person ? { id: person.id, name: person.name, area: person.area } : null,
      health: healthOf(kind, readings, readDeviceRules(this.store)),
      enrolledAt: profile?.enrolled_at ?? null,
      enrolledBy: profile?.enrolled_by ?? null,
      enrolledByName: profile?.enrolled_by ? displayNameFor(this.store, profile.enrolled_by) : null,
      managed: kind === 'phone' && readings.device ? readings.device.value.supportMode === 'device owner' : null,
      test: groupNames.get(device.groupId) === this.testGroup,
      recognized: Boolean(profile?.enrolled_at),
      guarded: guarded.has(device.id),
      guardMissing: guardMissing(kind, Boolean(profile?.enrolled_at), guarded.has(device.id)),
      guardOutside: guardOutside(kind, guarded.has(device.id), group, this.guardedGroupNames),
    }
  }

  private async refreshInventory(device: Device): Promise<void> {
    if (device.kind !== 'pc' || !device.online || Date.now() < this.inventoryDeniedUntil) return
    const disk = this.readings(device.id).disk
    if (disk && Date.now() - Date.parse(disk.at) < INVENTORY_EVERY_MS) return
    if (Date.now() - (this.inventoryTriedAt.get(device.id) ?? 0) < INVENTORY_EVERY_MS) return
    this.inventoryTriedAt.set(device.id, Date.now())
    try {
      const info = await this.mesh.systemInfo(device.id)
      if (!info) {
        this.inventoryDeniedUntil = Date.now() + INVENTORY_EVERY_MS
        return
      }
      const usage = diskFromInventory(info.hardware)
      if (usage) this.saveReading(device.id, 'disk', usage)
      const identity = identityFromInventory(info.hardware)
      if (identity) this.saveReading(device.id, 'identity', identity)
    } catch {}
  }
}

export function guardOutside(kind: DeviceKind, guarded: boolean, group: string | undefined, guardedGroupNames: ReadonlySet<string>): boolean {
  return guarded && guardSystemOf(kind) !== null && guardedGroupNames.size > 0 && !guardedGroupNames.has(group ?? '')
}

export function guardMissing(kind: DeviceKind, recognized: boolean, guarded: boolean): boolean {
  const system = guardSystemOf(kind)
  return recognized && !guarded && system !== null && GUARD_INSTALLS[system]
}

function systemOf(device: Device, readings: Record<string, Reading>): string {
  const android = readings.device?.value.androidVersion
  if (device.kind === 'phone' && android) return `Android ${String(android)}`
  const windows = readings.facts?.value.os
  return typeof windows === 'string' && windows ? windows : device.system
}

function modelOf(facts: Record<string, unknown> | undefined): string | null {
  if (!facts) return null
  const model = [facts.manufacturer, facts.model].filter((part) => typeof part === 'string' && part.trim()).join(' ')
  return model || null
}

function level(percent: number, warn: number, bad: number, higherIsWorse: boolean): Health['level'] {
  if (higherIsWorse) return percent >= bad ? 'bad' : percent >= warn ? 'warn' : 'ok'
  return percent <= bad ? 'bad' : percent <= warn ? 'warn' : 'ok'
}

export function healthOf(kind: DeviceKind, readings: Record<string, Reading>, rules: DeviceRules = DEFAULT_DEVICE_RULES): Health | null {
  if (kind === 'pc') {
    const disk = readings.disk
    const used = Number(disk?.value.usedPercent)
    if (!disk || !Number.isFinite(used)) return null
    return { metric: 'disk', percent: Math.round(used), level: level(used, rules.diskWarn, rules.diskBad, true), at: disk.at }
  }
  const battery = readings.battery
  const percent = Number(battery?.value.percent)
  if (!battery || !Number.isFinite(percent) || percent < 0) return null
  const charging = battery.value.status === 'charging' || battery.value.status === 'full'
  return {
    metric: 'battery',
    percent: Math.round(percent),
    level: charging ? 'ok' : level(percent, rules.batteryWarn, rules.batteryBad, false),
    charging,
    at: battery.at,
  }
}

export function serialFromInventory(hardware: Record<string, unknown> | undefined): string | null {
  const identifiers = hardware?.identifiers as { bios_serial?: unknown } | undefined
  return typeof identifiers?.bios_serial === 'string' && identifiers.bios_serial.trim() ? identifiers.bios_serial.trim() : null
}

export function identityFromInventory(hardware: Record<string, unknown> | undefined): Record<string, string> | null {
  const identifiers = (hardware?.identifiers ?? {}) as Record<string, unknown>
  const text = (...keys: string[]) => {
    for (const key of keys) {
      const value = identifiers[key]
      if (typeof value === 'string' && value.trim()) return value.trim()
    }
    return null
  }
  const identity = {
    serial: serialFromInventory(hardware) ?? text('board_serial'),
    manufacturer: text('chassis_manufacturer', 'board_vendor'),
    model: text('product_name', 'board_name'),
  }
  const known = Object.entries(identity).filter((entry): entry is [string, string] => entry[1] !== null)
  return known.length ? Object.fromEntries(known) : null
}

function serialOf(readings: Record<string, Reading>): string | null {
  for (const reading of [readings.facts, readings.identity]) {
    const serial = reading?.value.serial
    if (typeof serial === 'string' && serial.trim()) return serial.trim()
  }
  return null
}

type Volume = { name?: string; size?: number; sizeremaining?: number }

export function diskFromInventory(hardware: Record<string, unknown> | undefined): Record<string, unknown> | null {
  const windows = hardware?.windows as { volumes?: Record<string, Volume> } | undefined
  const volumes = Object.entries(windows?.volumes ?? {}).filter(([, volume]) => Number(volume.size) > 0)
  if (volumes.length === 0) return null
  const [letter, volume] = volumes.find(([name]) => name.toUpperCase().startsWith('C')) ?? volumes[0]
  const total = Number(volume.size)
  const free = Number(volume.sizeremaining ?? 0)
  return {
    drive: `${letter.replace(/:$/, '')}:`,
    totalGB: Math.round((total / 1024 ** 3) * 10) / 10,
    freeGB: Math.round((free / 1024 ** 3) * 10) / 10,
    usedPercent: Math.round(((total - free) / total) * 1000) / 10,
  }
}
