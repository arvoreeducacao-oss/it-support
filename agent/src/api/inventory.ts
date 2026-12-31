import { z } from 'zod'
import type { Audit } from '../audit.ts'
import { messages } from '../i18n.ts'
import type { Store } from '../store.ts'
import { localTimeToIso } from '../zone.ts'
import type { DeviceState, Fleet, PanelDevice, Reading } from './fleet.ts'
import { HttpError } from './http.ts'
import { type NamedAuditEvent, nameResolver, namedAudit } from './overview.ts'
import { type Person, type PersonStatus, findPerson } from './people.ts'
import { type Complaint, type Replacement, readComplaints, replacementOf } from './replacement.ts'

export const ITEM_KINDS = ['computer', 'phone', 'monitor', 'peripheral', 'furniture', 'chip', 'other'] as const
export type ItemKind = (typeof ITEM_KINDS)[number]
export type ItemState = DeviceState | 'on_loan' | 'in_repair' | 'disposed'
export type HoldingKind = 'delivery' | 'loan'
export type LinkReason = 'app' | 'serial' | 'enrollment' | 'confirmed'
export type ItemSource = 'app' | 'manual' | 'import'
export type ReviewReason = 'flagged' | 'unknown_model'
export type HoldingOrigin = 'sheet' | 'survey'

const SYSTEM_ACTOR = 'painel'
const WARRANTY_WARN_DAYS = 60
const LIFE_MONTHS: Record<ItemKind, number | null> = {
  computer: 60,
  phone: 60,
  monitor: 60,
  peripheral: 60,
  furniture: 120,
  other: 60,
  chip: null,
}
const JUNK_SERIALS = new Set([
  'TOBEFILLEDBYOEM',
  'DEFAULTSTRING',
  'SYSTEMSERIALNUMBER',
  'CHASSISSERIALNUMBER',
  'BASEBOARDSERIALNUMBER',
  'NONE',
  'NOTSPECIFIED',
  'NOTAPPLICABLE',
  'INVALID',
  'UNKNOWN',
  '123456789',
])
const HOLDER_ACTIONS = ['device enrolled', 'device confirmed', 'device assigned', 'inventory item handed over']
const LIFECYCLE_ACTIONS = new Set([...HOLDER_ACTIONS, 'inventory item created', 'inventory item linked', 'inventory item edited', 'inventory item completed', 'inventory item note', 'inventory item state'])
const INVENTORY_ONLY_STATES = new Set<ItemState>(['on_loan', 'in_repair', 'disposed'])
const IN_USE_STATES = new Set<ItemState>(['in_use', 'on_loan'])
const DEVICE_STATES = new Set<ItemState>(['in_use', 'in_stock', 'lost', 'to_collect'])

const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((value) => value || null)
    .nullable()
    .optional()
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use YYYY-MM-DD')

export function formatPhone(text: string): string {
  const digits = text.replace(/\D/g, '').replace(/^55(?=\d{10,11}$)/, '')
  if (digits.length === 11) return `(${digits.slice(0, 2)}) ${digits.slice(2, 7)}-${digits.slice(7)}`
  if (digits.length === 10) return `(${digits.slice(0, 2)}) ${digits.slice(2, 6)}-${digits.slice(6)}`
  return text.trim()
}

export const itemInput = z.object({
  kind: z.enum(ITEM_KINDS),
  model: optionalText(120),
  serial: optionalText(80),
  tag: optionalText(40),
  place: optionalText(80),
  purchasedOn: isoDate.nullable().optional(),
  priceCents: z.number().int().min(0).max(100_000_000).nullable().optional(),
  supplier: optionalText(120),
  invoice: optionalText(80),
  warrantyUntil: isoDate.nullable().optional(),
  costCenter: optionalText(80),
  phoneNumber: optionalText(30),
  carrier: optionalText(40),
  inItemId: z.number().int().positive().nullable().optional(),
  maker: optionalText(40),
  cpu: optionalText(80),
  memoryGb: z.number().int().min(1).max(4096).nullable().optional(),
  storageGb: z.number().int().min(1).max(65536).nullable().optional(),
  os: optionalText(60),
  year: z.number().int().min(1990).max(2100).nullable().optional(),
})

export const createItemInput = itemInput.extend({ personId: z.number().int().positive().nullable().optional() })

export const handOverInput = z
  .object({
    personId: z.number().int().positive().nullable(),
    kind: z.enum(['delivery', 'loan']).default('delivery'),
    dueOn: isoDate.nullable().optional(),
    place: optionalText(80),
    returnCondition: z.enum(['ok', 'damaged']).nullable().optional(),
    returnNote: optionalText(500),
  })
  .refine((input) => input.kind !== 'loan' || (input.personId !== null && Boolean(input.dueOn)), 'a loan needs a person and a return date')
  .refine((input) => input.returnCondition !== 'damaged' || Boolean(input.returnNote), 'say what is damaged')

export const stateInput = z
  .object({ state: z.enum(['in_repair', 'to_collect', 'lost', 'disposed']), note: optionalText(300) })
  .refine((input) => !(input.state === 'in_repair' || input.state === 'disposed') || Boolean(input.note), 'say where it went or why')

export const FILLABLE_FIELDS = [
  'tag',
  'serial',
  'model',
  'place',
  'purchased_on',
  'price_cents',
  'supplier',
  'invoice',
  'warranty_until',
  'cost_center',
  'phone_number',
  'carrier',
  'maker',
  'cpu',
  'memory_gb',
  'storage_gb',
  'os',
  'year',
] as const
export type FillableField = (typeof FILLABLE_FIELDS)[number]

export type ItemInput = z.infer<typeof itemInput>
export type CreateItemInput = z.infer<typeof createItemInput>
export type HandOverInput = z.infer<typeof handOverInput>
export type StateInput = z.infer<typeof stateInput>

export type ItemValue = { paidCents: number; todayCents: number; monthlyCents: number; monthsUsed: number; lifeMonths: number }

export type Warranty = { until: string; daysLeft: number; status: 'ok' | 'ending' | 'over' }

export type LinkedDevice = {
  id: string
  name: string
  present: boolean
  online: boolean
  lastSeen: string | null
  system: string | null
  health: PanelDevice['health']
}

export type Specs = { maker: string | null; cpu: string | null; memoryGb: number | null; storageGb: number | null; os: string | null; year: number | null }

export type InventoryItem = {
  id: number
  kind: ItemKind
  tag: string | null
  serial: string | null
  model: string | null
  place: string | null
  state: ItemState
  person: { id: number; name: string; area: string | null; status: PersonStatus } | null
  holding: { kind: HoldingKind; since: string; dueOn: string | null } | null
  device: LinkedDevice | null
  link: { reason: LinkReason; at: string | null } | null
  purchase: { on: string | null; priceCents: number | null; supplier: string | null; invoice: string | null; costCenter: string | null }
  missingPurchase: boolean
  value: ItemValue | null
  warranty: Warranty | null
  source: ItemSource
  createdAt: string
  chip: { number: string | null; carrier: string | null; inItem: { id: number; title: string; tag: string | null } | null } | null
  chips: { id: number; number: string | null; carrier: string | null; tag: string | null }[]
  specs: Specs | null
  complaints: Complaint[]
  review: ReviewReason | null
  replacement: Replacement | null
}

export type InventoryTotals = {
  items: number
  paidCents: number
  todayCents: number
  warrantyEnding: number
  missingPurchase: number
  notebooks: { inUse: number; inStock: number; inRepair: number }
  replace: Record<Replacement['band'], number>
  toCollect: { people: number; items: number }
  review: { flagged: number; noTag: number }
}

export type InventoryList = { items: InventoryItem[]; totals: InventoryTotals; fleetReachable: boolean }

export type Holding = {
  id: number
  personId: number | null
  personName: string
  kind: HoldingKind
  startedAt: string
  dueOn: string | null
  endedAt: string | null
  returnCondition: 'ok' | 'damaged' | null
  returnNote: string | null
  givenByName: string | null
  origin: HoldingOrigin | null
}

export type HandOverEvent = {
  itemId: number
  label: string
  given: { holdingId: number; personId: number; personName: string; kind: HoldingKind; dueOn: string | null } | null
  returned: { holdingId: number; personId: number; personName: string; condition: 'ok' | 'damaged' | null; note: string | null } | null
  by: string
}

export type HandOverListener = (event: HandOverEvent) => Promise<void>

export type InventoryDetail = { item: InventoryItem; holderSince: string | null; holdings: Holding[]; history: NamedAuditEvent[] }

type ItemRow = {
  id: number
  kind: ItemKind
  tag: string | null
  serial: string | null
  serial_key: string | null
  model: string | null
  place: string | null
  state: ItemState
  person_id: number | null
  device_id: string | null
  link_reason: LinkReason | null
  linked_at: string | null
  linked_by: string | null
  purchased_on: string | null
  price_cents: number | null
  supplier: string | null
  invoice: string | null
  warranty_until: string | null
  cost_center: string | null
  phone_number: string | null
  carrier: string | null
  in_item_id: number | null
  maker: string | null
  cpu: string | null
  memory_gb: number | null
  storage_gb: number | null
  os: string | null
  year: number | null
  complaints: string | null
  review: ReviewReason | null
  origin_key: string | null
  source: ItemSource
  created_at: string
  created_by: string
  updated_at: string
}

type ProfileRow = { node_id: string; display_name: string | null; person_id: number | null; state: DeviceState }

type HoldingRow = {
  id: number
  item_id: number
  person_id: number | null
  person_name: string
  kind: HoldingKind
  started_at: string
  due_on: string | null
  ended_at: string | null
  return_condition: 'ok' | 'damaged' | null
  return_note: string | null
  given_by: string
  received_by: string | null
  origin: HoldingOrigin | null
}

function uniqueViolation(error: unknown): unknown {
  const message = error instanceof Error ? error.message : ''
  if (message.includes('inventory_items.tag')) return new HttpError(409, 'patrimônio already used by another item')
  if (message.includes('inventory_items.serial_key')) return new HttpError(409, 'serial already used by another item')
  return error
}

export function serialKey(serial: string | null | undefined): string | null {
  if (!serial) return null
  const key = serial.toUpperCase().replace(/[^A-Z0-9]/g, '')
  if (key.length < 4 || /^0+$/.test(key) || JUNK_SERIALS.has(key)) return null
  return key
}

export function deviceSerial(readings: Record<string, Reading>): string | null {
  for (const reading of [readings.facts, readings.identity]) {
    const serial = reading?.value.serial
    if (typeof serial === 'string' && serialKey(serial)) return serial.trim()
  }
  return null
}

export function monthsUsed(purchasedOn: string, today: Date): number {
  const start = new Date(`${purchasedOn}T00:00:00Z`)
  const months = (today.getUTCFullYear() - start.getUTCFullYear()) * 12 + (today.getUTCMonth() - start.getUTCMonth())
  return Math.max(0, today.getUTCDate() < start.getUTCDate() ? months - 1 : months)
}

export function valueToday(kind: ItemKind, priceCents: number | null, purchasedOn: string | null, today = new Date()): ItemValue | null {
  const life = LIFE_MONTHS[kind]
  if (priceCents === null || !purchasedOn || life === null) return null
  const used = Math.min(monthsUsed(purchasedOn, today), life)
  const monthly = priceCents / life
  return { paidCents: priceCents, todayCents: Math.round(priceCents - monthly * used), monthlyCents: Math.round(monthly), monthsUsed: used, lifeMonths: life }
}

export function warrantyOf(until: string | null, today = new Date()): Warranty | null {
  if (!until) return null
  const daysLeft = Math.floor((Date.parse(localTimeToIso(until, '23:59:59')) - today.getTime()) / 86_400_000)
  return { until, daysLeft, status: daysLeft < 0 ? 'over' : daysLeft <= WARRANTY_WARN_DAYS ? 'ending' : 'ok' }
}

function specsOf(input: ItemInput): [string | null, string | null, number | null, number | null, string | null, number | null] {
  if (input.kind !== 'computer') return [null, null, null, null, null, null]
  return [input.maker ?? null, input.cpu ?? null, input.memoryGb ?? null, input.storageGb ?? null, input.os ?? null, input.year ?? null]
}

function specFields(input: ItemInput, row: ItemRow): Pick<ItemRow, 'maker' | 'cpu' | 'memory_gb' | 'storage_gb' | 'os' | 'year'> {
  const keep = (value: string | number | null | undefined, current: string | number | null) => (value === undefined ? current : value)
  if (input.kind !== 'computer') return { maker: null, cpu: null, memory_gb: null, storage_gb: null, os: null, year: null }
  return {
    maker: keep(input.maker, row.maker) as string | null,
    cpu: keep(input.cpu, row.cpu) as string | null,
    memory_gb: keep(input.memoryGb, row.memory_gb) as number | null,
    storage_gb: keep(input.storageGb, row.storage_gb) as number | null,
    os: keep(input.os, row.os) as string | null,
    year: keep(input.year, row.year) as number | null,
  }
}

function modelWords(text: string | null | undefined): Set<string> {
  return new Set(
    (text ?? '')
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((word) => /\d/.test(word) && word.length >= 2),
  )
}

function kindOf(device: PanelDevice): ItemKind {
  return device.kind === 'phone' ? 'phone' : 'computer'
}

export class Inventory {
  private readonly listeners: HandOverListener[] = []

  constructor(
    private readonly store: Store,
    private readonly fleet: Fleet,
    private readonly audit: Audit,
  ) {}

  async sync(devices: PanelDevice[]): Promise<void> {
    const present = new Map(devices.map((device) => [device.id, device]))
    for (const device of devices) {
      if (!device.recognized || device.test) continue
      const serial = deviceSerial(this.fleet.readings(device.id))
      const key = serialKey(serial)
      const own = this.byDevice(device.id)
      if (own) {
        if (key && !own.serial_key && !this.bySerial(key)) this.fillSerial(own.id, serial!, key)
        continue
      }
      const match = key ? this.bySerial(key) : undefined
      if (!match) {
        const imported = this.importedComputerOf(device)
        if (imported) await this.linkImported(imported, device, serial, key)
        else await this.createFromApp(device, serial, key)
        continue
      }
      const holder = match.device_id ? present.get(match.device_id) : undefined
      if (!holder || (!holder.online && device.online)) await this.linkBySerial(match, device, holder)
    }
  }

  count(): number {
    return (this.store.prepare("SELECT count(*) AS n FROM inventory_items WHERE state != 'disposed'").get() as { n: number }).n
  }

  async list(): Promise<InventoryList> {
    const devices = await this.fleet.list().catch(() => null)
    if (devices) await this.sync(devices)
    const present = new Map((devices ?? []).map((device) => [device.id, device]))
    const view = this.viewer(present)
    const items = (this.store.prepare('SELECT * FROM inventory_items ORDER BY id').all() as ItemRow[]).map(view)
    const counted = items.filter((item) => item.state !== 'disposed')
    const computers = counted.filter((item) => item.kind === 'computer')
    const working = computers.filter((item) => IN_USE_STATES.has(item.state))
    const band = (wanted: Replacement['band']) => working.filter((item) => item.replacement?.band === wanted).length
    return {
      items,
      totals: {
        items: counted.length,
        paidCents: counted.reduce((sum, item) => sum + (item.value?.paidCents ?? 0), 0),
        todayCents: counted.reduce((sum, item) => sum + (item.value?.todayCents ?? 0), 0),
        warrantyEnding: counted.filter((item) => item.warranty?.status === 'ending').length,
        missingPurchase: counted.filter((item) => item.missingPurchase).length,
        notebooks: {
          inUse: working.length,
          inStock: computers.filter((item) => item.state === 'in_stock').length,
          inRepair: computers.filter((item) => item.state === 'in_repair').length,
        },
        replace: { critical: band('critical'), high: band('high'), medium: band('medium'), low: band('low') },
        toCollect: {
          people: new Set(counted.flatMap((item) => (item.person?.status === 'left' ? [item.person.id] : []))).size,
          items: counted.filter((item) => item.state === 'to_collect' || item.person?.status === 'left').length,
        },
        review: { flagged: computers.filter((item) => item.review !== null).length, noTag: computers.filter((item) => !item.tag).length },
      },
      fleetReachable: devices !== null,
    }
  }

  holdingsLog(): { itemId: number; personId: number | null; personName: string; kind: HoldingKind; startedAt: string; endedAt: string | null; origin: HoldingOrigin | null }[] {
    return (this.store.prepare('SELECT * FROM inventory_holdings ORDER BY started_at, id').all() as HoldingRow[]).map((row) => ({
      itemId: row.item_id,
      personId: row.person_id,
      personName: row.person_name,
      kind: row.kind,
      startedAt: row.started_at,
      endedAt: row.ended_at,
      origin: row.origin,
    }))
  }

  async get(id: number): Promise<InventoryDetail> {
    const row = this.row(id)
    const devices = await this.fleet.list().catch(() => [] as PanelDevice[])
    const item = this.viewer(new Map(devices.map((device) => [device.id, device])))(row)
    const deviceEvents = row.device_id
      ? namedAudit(this.store, { deviceId: row.device_id, deviceName: item.device?.name ?? '', limit: 200 }).filter((event) => LIFECYCLE_ACTIONS.has(event.action))
      : []
    const itemEvents = namedAudit(this.store, { itemId: row.id, limit: 200 })
    const seen = new Set<number>()
    const history = [...deviceEvents, ...itemEvents]
      .filter((event) => !seen.has(event.id) && Boolean(seen.add(event.id)))
      .sort((a, b) => b.id - a.id)
    return {
      item,
      holderSince: item.holding?.since ?? history.find((event) => HOLDER_ACTIONS.includes(event.action))?.at ?? null,
      holdings: this.holdings(row.id),
      history,
    }
  }

  lookupSerial(serial: string): { id: number; title: string; source: ItemSource; missingPurchase: boolean } | null {
    const key = serialKey(serial)
    const row = key ? this.bySerial(key) : undefined
    if (!row) return null
    return { id: row.id, title: this.label(row), source: row.source, missingPurchase: row.price_cents === null || row.purchased_on === null }
  }

  async create(input: CreateItemInput, by: string, source: 'manual' | 'import' = 'manual'): Promise<number> {
    const key = serialKey(input.serial)
    const taken = key ? this.bySerial(key) : undefined
    if (taken) throw new HttpError(409, `serial already in item ${taken.id}`)
    const now = new Date().toISOString()
    let id: number
    try {
      const { lastInsertRowid } = this.store
        .prepare(
          `INSERT INTO inventory_items (kind, tag, serial, serial_key, model, place, state, purchased_on, price_cents, supplier, invoice, warranty_until, cost_center,
             maker, cpu, memory_gb, storage_gb, os, year, source, created_at, created_by, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 'in_stock', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.kind,
          input.tag?.toUpperCase() ?? null,
          input.serial ?? null,
          key,
          input.model ?? null,
          input.place ?? null,
          input.purchasedOn ?? null,
          input.priceCents ?? null,
          input.supplier ?? null,
          input.invoice ?? null,
          input.warrantyUntil ?? null,
          input.costCenter ?? null,
          ...specsOf(input),
          source,
          now,
          by,
          now,
        )
      id = Number(lastInsertRowid)
    } catch (error) {
      throw uniqueViolation(error)
    }
    const chip = this.chipFields(input, id)
    this.store.prepare('UPDATE inventory_items SET phone_number = ?, carrier = ?, in_item_id = ? WHERE id = ?').run(chip.phone_number, chip.carrier, chip.in_item_id, id)
    const row = this.row(id)
    await this.audit.record({ operator: by, pc: this.label(row), itemId: id, action: 'inventory item created', detail: source === 'import' ? 'from import' : 'by hand' })
    if (input.personId) await this.handOver(id, { personId: input.personId, kind: 'delivery' }, by, source !== 'import')
    return id
  }

  async edit(id: number, input: ItemInput, by: string): Promise<void> {
    const row = this.row(id)
    const key = serialKey(input.serial)
    const taken = key ? this.bySerial(key) : undefined
    if (taken && taken.id !== id) throw new HttpError(409, `serial already in item ${taken.id}`)
    const next = {
      kind: input.kind,
      tag: input.tag?.toUpperCase() ?? null,
      serial: input.serial ?? null,
      model: input.model ?? null,
      place: input.place ?? null,
      purchased_on: input.purchasedOn ?? null,
      price_cents: input.priceCents ?? null,
      supplier: input.supplier ?? null,
      invoice: input.invoice ?? null,
      warranty_until: input.warrantyUntil ?? null,
      cost_center: input.costCenter ?? null,
      ...this.chipFields(input, id),
      ...specFields(input, row),
    }
    const changed = (Object.keys(next) as (keyof typeof next)[]).filter((field) => row[field] !== next[field])
    if (changed.length === 0) return
    try {
      this.store
        .prepare(
          `UPDATE inventory_items SET kind = ?, tag = ?, serial = ?, serial_key = ?, model = ?, place = ?, purchased_on = ?, price_cents = ?, supplier = ?,
             invoice = ?, warranty_until = ?, cost_center = ?, phone_number = ?, carrier = ?, in_item_id = ?, maker = ?, cpu = ?, memory_gb = ?, storage_gb = ?,
             os = ?, year = ?, updated_at = ? WHERE id = ?`,
        )
        .run(
          next.kind,
          next.tag,
          next.serial,
          key,
          next.model,
          next.place,
          next.purchased_on,
          next.price_cents,
          next.supplier,
          next.invoice,
          next.warranty_until,
          next.cost_center,
          next.phone_number,
          next.carrier,
          next.in_item_id,
          next.maker,
          next.cpu,
          next.memory_gb,
          next.storage_gb,
          next.os,
          next.year,
          new Date().toISOString(),
          id,
        )
    } catch (error) {
      throw uniqueViolation(error)
    }
    await this.audit.record({
      operator: by,
      pc: this.label(this.row(id)),
      deviceId: row.device_id ?? undefined,
      itemId: id,
      action: 'inventory item edited',
      detail: changed.join(', '),
    })
  }

  async fillEmpty(id: number, values: Partial<Record<FillableField, string | number>>, by: string): Promise<Partial<Record<FillableField, string | number | null>>> {
    const row = this.row(id)
    const before: Partial<Record<FillableField, string | number | null>> = {}
    for (const field of FILLABLE_FIELDS) {
      const value = values[field]
      if (value === undefined || value === null || value === '' || row[field] !== null) continue
      before[field] = row[field]
    }
    const fields = Object.keys(before) as FillableField[]
    if (fields.length === 0) return before
    const sets = fields.map((field) => `${field} = ?`)
    const params = fields.map((field) => values[field]!)
    if (fields.includes('serial')) {
      sets.push('serial_key = ?')
      params.push(serialKey(String(values.serial)) ?? '')
    }
    try {
      this.store.prepare(`UPDATE inventory_items SET ${sets.join(', ')}, updated_at = ? WHERE id = ?`).run(...params, new Date().toISOString(), id)
    } catch (error) {
      throw uniqueViolation(error)
    }
    await this.audit.record({
      operator: by,
      pc: this.label(this.row(id)),
      deviceId: row.device_id ?? undefined,
      itemId: id,
      action: 'inventory item completed',
      detail: fields.join(', '),
    })
    return before
  }

  restore(id: number, before: Partial<Record<FillableField, string | number | null>>): void {
    const fields = (Object.keys(before) as FillableField[]).filter((field) => FILLABLE_FIELDS.includes(field))
    if (fields.length === 0) return
    const sets = fields.map((field) => `${field} = ?`)
    const params: (string | number | null)[] = fields.map((field) => before[field] ?? null)
    if (fields.includes('serial')) {
      sets.push('serial_key = ?')
      params.push(serialKey(before.serial === null || before.serial === undefined ? null : String(before.serial)))
    }
    this.store.prepare(`UPDATE inventory_items SET ${sets.join(', ')}, updated_at = ? WHERE id = ?`).run(...params, new Date().toISOString(), id)
  }

  remove(id: number): void {
    this.store.prepare('DELETE FROM inventory_holdings WHERE item_id = ?').run(id)
    this.store.prepare('DELETE FROM inventory_items WHERE id = ?').run(id)
  }

  exists(id: number): boolean {
    return Boolean(this.store.prepare('SELECT 1 FROM inventory_items WHERE id = ?').get(id))
  }

  current(id: number): Partial<Record<FillableField, string | number | null>> & { person_id: number | null } {
    const row = this.row(id)
    const profile = row.device_id ? this.profile(row.device_id) : undefined
    return { ...Object.fromEntries(FILLABLE_FIELDS.map((field) => [field, row[field]])), person_id: profile ? profile.person_id : row.person_id }
  }

  async note(id: number, text: string, by: string): Promise<void> {
    const row = this.row(id)
    await this.audit.record({ operator: by, pc: this.label(row), deviceId: row.device_id ?? undefined, itemId: id, action: 'inventory item note', detail: text })
  }

  onHandOver(listener: HandOverListener): void {
    this.listeners.push(listener)
  }

  async handOver(id: number, input: HandOverInput, by: string, notify = true): Promise<void> {
    const row = this.row(id)
    const person = input.personId !== null ? findPerson(this.store, input.personId) : null
    if (input.personId !== null && !person) throw new HttpError(404, 'person not found')
    if (person?.status === 'left') throw new HttpError(409, 'this person already left')
    const profile = row.device_id ? this.profile(row.device_id) : undefined
    const holderId = profile ? profile.person_id : row.person_id
    const now = new Date().toISOString()
    const open = this.store.prepare('SELECT * FROM inventory_holdings WHERE item_id = ? AND ended_at IS NULL').get(id) as HoldingRow | undefined
    let returned: HandOverEvent['returned'] = null
    if (open) {
      this.store
        .prepare('UPDATE inventory_holdings SET ended_at = ?, return_condition = ?, return_note = ?, received_by = ? WHERE id = ?')
        .run(now, input.returnCondition ?? null, input.returnNote ?? null, by, open.id)
      if (open.person_id !== null) returned = { holdingId: open.id, personId: open.person_id, personName: open.person_name, condition: input.returnCondition ?? null, note: input.returnNote ?? null }
    } else if (holderId !== null) {
      const holder = findPerson(this.store, holderId)
      const since = row.device_id
        ? (namedAudit(this.store, { deviceId: row.device_id, limit: 200 }).find((event) => HOLDER_ACTIONS.includes(event.action))?.at ?? row.created_at)
        : row.created_at
      const { lastInsertRowid } = this.store
        .prepare(
          `INSERT INTO inventory_holdings (item_id, person_id, person_name, kind, started_at, ended_at, return_condition, return_note, given_by, received_by)
           VALUES (?, ?, ?, 'delivery', ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, holderId, holder?.name ?? '', since, now, input.returnCondition ?? null, input.returnNote ?? null, row.created_by, by)
      returned = { holdingId: Number(lastInsertRowid), personId: holderId, personName: holder?.name ?? '', condition: input.returnCondition ?? null, note: input.returnNote ?? null }
    }
    let given: HandOverEvent['given'] = null
    if (person) {
      const dueOn = input.kind === 'loan' ? (input.dueOn ?? null) : null
      const { lastInsertRowid } = this.store
        .prepare('INSERT INTO inventory_holdings (item_id, person_id, person_name, kind, started_at, due_on, given_by) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(id, person.id, person.name, input.kind, now, dueOn, by)
      given = { holdingId: Number(lastInsertRowid), personId: person.id, personName: person.name, kind: input.kind, dueOn }
    }
    const state: ItemState = person ? (input.kind === 'loan' ? 'on_loan' : 'in_use') : 'in_stock'
    this.store
      .prepare('UPDATE inventory_items SET person_id = ?, state = ?, place = COALESCE(?, place), updated_at = ? WHERE id = ?')
      .run(person?.id ?? null, state, input.place ?? null, now, id)
    if (row.device_id) {
      this.fleet.assign(row.device_id, person?.id ?? null)
      this.fleet.invalidate()
    }
    const parts = [person ? person.name : 'to stock', input.kind === 'loan' && input.dueOn ? `loan until ${input.dueOn}` : null]
    if (holderId !== null) parts.push(input.returnCondition === 'damaged' ? `returned damaged: ${input.returnNote}` : 'returned ok')
    await this.audit.record({
      operator: by,
      pc: this.label(row),
      deviceId: row.device_id ?? undefined,
      itemId: id,
      action: 'inventory item handed over',
      detail: parts.filter(Boolean).join(' · '),
    })
    if (!notify || (!given && !returned)) return
    const event: HandOverEvent = { itemId: id, label: this.describe(this.row(id)), given, returned, by }
    for (const listener of this.listeners) await listener(event).catch((error: unknown) => console.error('hand-over listener failed', error))
  }

  describe(row: { id: number; tag: string | null; model: string | null; serial: string | null; device_id: string | null }): string {
    const model = row.model ?? (row.device_id ? (this.fleet.readings(row.device_id).facts?.value.model as string | undefined) : undefined) ?? null
    return [row.tag, model, row.serial ? messages().inventory.serial(row.serial) : null].filter(Boolean).join(' · ') || this.label(row as ItemRow)
  }

  async setState(id: number, input: StateInput, by: string): Promise<void> {
    const row = this.row(id)
    if (row.device_id && DEVICE_STATES.has(input.state)) this.fleet.setState(row.device_id, input.state as DeviceState)
    this.store.prepare('UPDATE inventory_items SET state = ?, updated_at = ? WHERE id = ?').run(input.state, new Date().toISOString(), id)
    this.fleet.invalidate()
    await this.audit.record({
      operator: by,
      pc: this.label(row),
      deviceId: row.device_id ?? undefined,
      itemId: id,
      action: 'inventory item state',
      detail: input.note ? `${input.state} · ${input.note}` : input.state,
    })
  }

  async setComplaints(id: number, complaints: Complaint[], by: string): Promise<void> {
    const row = this.row(id)
    if (row.kind !== 'computer') throw new HttpError(400, 'only a computer has complaints')
    const before = readComplaints(row.complaints)
    const next = [...new Set(complaints)]
    const added = next.filter((complaint) => !before.includes(complaint))
    const removed = before.filter((complaint) => !next.includes(complaint))
    if (added.length === 0 && removed.length === 0) return
    this.store.prepare('UPDATE inventory_items SET complaints = ?, updated_at = ? WHERE id = ?').run(next.length ? JSON.stringify(next) : null, new Date().toISOString(), id)
    await this.audit.record({
      operator: by,
      pc: this.label(row),
      deviceId: row.device_id ?? undefined,
      itemId: id,
      action: 'inventory item complaints',
      detail: [...added.map((complaint) => `+${complaint}`), ...removed.map((complaint) => `-${complaint}`)].join(' '),
    })
  }

  async clearReview(id: number, by: string): Promise<void> {
    const row = this.row(id)
    if (!row.review) return
    this.store.prepare('UPDATE inventory_items SET review = NULL, updated_at = ? WHERE id = ?').run(new Date().toISOString(), id)
    await this.audit.record({ operator: by, pc: this.label(row), deviceId: row.device_id ?? undefined, itemId: id, action: 'inventory item reviewed', detail: row.review })
  }

  itemForDevice(deviceId: string): { id: number; tag: string | null } | null {
    const row = this.byDevice(deviceId)
    return row ? { id: row.id, tag: row.tag } : null
  }

  private chipFields(input: ItemInput, id: number): { phone_number: string | null; carrier: string | null; in_item_id: number | null } {
    if (input.kind !== 'chip') return { phone_number: null, carrier: null, in_item_id: null }
    const inItemId = input.inItemId ?? null
    if (inItemId !== null) {
      const phone = this.store.prepare('SELECT kind FROM inventory_items WHERE id = ?').get(inItemId) as { kind: ItemKind } | undefined
      if (!phone || phone.kind !== 'phone' || inItemId === id) throw new HttpError(400, 'a chip goes in a phone of the inventory')
    }
    return { phone_number: input.phoneNumber ? formatPhone(input.phoneNumber) : null, carrier: input.carrier ?? null, in_item_id: inItemId }
  }

  private viewer(present: Map<string, PanelDevice>): (row: ItemRow) => InventoryItem {
    const profiles = new Map((this.store.prepare('SELECT node_id, display_name, person_id, state FROM device_profiles').all() as ProfileRow[]).map((row) => [row.node_id, row]))
    const open = new Map((this.store.prepare('SELECT * FROM inventory_holdings WHERE ended_at IS NULL').all() as HoldingRow[]).map((row) => [row.item_id, row]))
    const lastNames = new Map(
      (
        this.store
          .prepare("SELECT device_id, device_name, MAX(at) AS at FROM audit_events WHERE device_id IS NOT NULL AND device_name <> '' AND device_name <> device_id GROUP BY device_id")
          .all() as { device_id: string; device_name: string }[]
      ).map((row) => [row.device_id, row.device_name]),
    )
    const people = new Map<number, Person | undefined>()
    const person = (id: number | null) => {
      if (id === null) return null
      if (!people.has(id)) people.set(id, findPerson(this.store, id))
      const found = people.get(id)
      return found ? { id: found.id, name: found.name, area: found.area, status: found.status } : null
    }
    const all = this.store.prepare('SELECT id, kind, state, tag, model, device_id, phone_number, carrier, in_item_id FROM inventory_items').all() as Pick<
      ItemRow,
      'id' | 'kind' | 'state' | 'tag' | 'model' | 'device_id' | 'phone_number' | 'carrier' | 'in_item_id'
    >[]
    const titleOf = new Map(
      all.map((other) => {
        const device = other.device_id ? present.get(other.device_id) : undefined
        return [other.id, other.model ?? device?.model ?? device?.name ?? (other.device_id ? (profiles.get(other.device_id)?.display_name ?? lastNames.get(other.device_id)) : null) ?? other.tag ?? `#${other.id}`]
      }),
    )
    const tagOf = new Map(all.map((other) => [other.id, other.tag]))
    const chipsIn = new Map<number, InventoryItem['chips']>()
    for (const other of all) {
      if (other.kind !== 'chip' || other.in_item_id === null || other.state === 'disposed') continue
      chipsIn.set(other.in_item_id, [...(chipsIn.get(other.in_item_id) ?? []), { id: other.id, number: other.phone_number, carrier: other.carrier, tag: other.tag }])
    }
    const today = new Date()
    return (row) => {
      const profile = row.device_id ? profiles.get(row.device_id) : undefined
      const device = row.device_id ? present.get(row.device_id) : undefined
      return {
        id: row.id,
        kind: row.kind,
        tag: row.tag,
        serial: row.serial,
        model: row.model ?? device?.model ?? null,
        place: row.place,
        state: INVENTORY_ONLY_STATES.has(row.state) ? row.state : (profile?.state ?? row.state),
        person: person(profile ? profile.person_id : row.person_id),
        holding: open.has(row.id) ? { kind: open.get(row.id)!.kind, since: open.get(row.id)!.started_at, dueOn: open.get(row.id)!.due_on } : null,
        device: row.device_id
          ? {
              id: row.device_id,
              name: device?.name ?? profile?.display_name ?? lastNames.get(row.device_id) ?? row.device_id,
              present: Boolean(device),
              online: device?.online ?? false,
              lastSeen: device?.lastSeen ?? null,
              system: device?.system ?? null,
              health: device?.health ?? null,
            }
          : null,
        link: row.link_reason ? { reason: row.link_reason, at: row.linked_at } : null,
        purchase: { on: row.purchased_on, priceCents: row.price_cents, supplier: row.supplier, invoice: row.invoice, costCenter: row.cost_center },
        missingPurchase: row.kind !== 'chip' && (row.price_cents === null || row.purchased_on === null),
        value: valueToday(row.kind, row.price_cents, row.purchased_on, today),
        warranty: warrantyOf(row.warranty_until, today),
        source: row.source,
        createdAt: row.created_at,
        chip:
          row.kind === 'chip'
            ? {
                number: row.phone_number,
                carrier: row.carrier,
                inItem: row.in_item_id !== null && titleOf.has(row.in_item_id) ? { id: row.in_item_id, title: titleOf.get(row.in_item_id)!, tag: tagOf.get(row.in_item_id) ?? null } : null,
              }
            : null,
        chips: chipsIn.get(row.id) ?? [],
        ...this.computerView(row, device, today),
      }
    }
  }

  private computerView(row: ItemRow, device: PanelDevice | undefined, today: Date): Pick<InventoryItem, 'specs' | 'complaints' | 'review' | 'replacement'> {
    if (row.kind !== 'computer') return { specs: null, complaints: [], review: row.review, replacement: null }
    const complaints = readComplaints(row.complaints)
    const specs: Specs = { maker: row.maker, cpu: row.cpu, memoryGb: row.memory_gb, storageGb: row.storage_gb, os: row.os ?? device?.system ?? null, year: row.year }
    return {
      specs,
      complaints,
      review: row.review,
      replacement: replacementOf({ purchasedOn: row.purchased_on, year: row.year, memoryGb: row.memory_gb, storageGb: row.storage_gb, os: specs.os, complaints }, today),
    }
  }

  private row(id: number): ItemRow {
    const row = this.store.prepare('SELECT * FROM inventory_items WHERE id = ?').get(id) as ItemRow | undefined
    if (!row) throw new HttpError(404, 'item not found')
    return row
  }

  private profile(deviceId: string): ProfileRow | undefined {
    return this.store.prepare('SELECT node_id, display_name, person_id, state FROM device_profiles WHERE node_id = ?').get(deviceId) as ProfileRow | undefined
  }

  private label(row: ItemRow): string {
    if (!row.tag && !row.model && row.kind === 'chip' && row.phone_number) return `Chip ${row.phone_number}`
    return row.tag ?? row.model ?? (row.device_id ? (this.profile(row.device_id)?.display_name ?? row.device_id) : `item ${row.id}`)
  }

  private holdings(itemId: number): Holding[] {
    const resolve = nameResolver(this.store)
    return (this.store.prepare('SELECT * FROM inventory_holdings WHERE item_id = ? ORDER BY started_at DESC, id DESC').all(itemId) as HoldingRow[]).map((row) => ({
      id: row.id,
      personId: row.person_id,
      personName: row.person_name,
      kind: row.kind,
      startedAt: row.started_at,
      dueOn: row.due_on,
      endedAt: row.ended_at,
      returnCondition: row.return_condition,
      returnNote: row.return_note,
      givenByName: resolve(row.given_by),
      origin: row.origin,
    }))
  }

  private byDevice(deviceId: string): ItemRow | undefined {
    return this.store.prepare('SELECT * FROM inventory_items WHERE device_id = ?').get(deviceId) as ItemRow | undefined
  }

  private bySerial(key: string): ItemRow | undefined {
    return this.store.prepare('SELECT * FROM inventory_items WHERE serial_key = ?').get(key) as ItemRow | undefined
  }

  private fillSerial(id: number, serial: string, key: string): void {
    this.store.prepare('UPDATE inventory_items SET serial = ?, serial_key = ?, updated_at = ? WHERE id = ?').run(serial, key, new Date().toISOString(), id)
  }

  private importedComputerOf(device: PanelDevice): ItemRow | undefined {
    if (kindOf(device) !== 'computer' || !device.person) return undefined
    const candidates = this.store
      .prepare("SELECT * FROM inventory_items WHERE kind = 'computer' AND source = 'import' AND device_id IS NULL AND serial_key IS NULL AND person_id = ? AND state != 'disposed'")
      .all(device.person.id) as ItemRow[]
    if (candidates.length !== 1) return undefined
    const wanted = modelWords(device.model)
    const own = modelWords(candidates[0].model)
    if (wanted.size > 0 && own.size > 0 && ![...wanted].some((word) => own.has(word))) return undefined
    return candidates[0]
  }

  private async linkImported(item: ItemRow, device: PanelDevice, serial: string | null, key: string | null): Promise<void> {
    const now = new Date().toISOString()
    this.store
      .prepare("UPDATE inventory_items SET device_id = ?, serial = ?, serial_key = ?, link_reason = 'enrollment', linked_at = ?, linked_by = ?, updated_at = ? WHERE id = ?")
      .run(device.id, serial, key, now, SYSTEM_ACTOR, now, item.id)
    await this.audit.record({
      operator: SYSTEM_ACTOR,
      pc: device.name,
      deviceId: device.id,
      itemId: item.id,
      action: 'inventory item linked',
      detail: `same person as the enrollment · ${device.person?.name ?? ''}`,
    })
  }

  private async createFromApp(device: PanelDevice, serial: string | null, key: string | null): Promise<void> {
    const now = new Date().toISOString()
    const { changes } = this.store
      .prepare(
        `INSERT OR IGNORE INTO inventory_items (kind, serial, serial_key, device_id, link_reason, linked_at, linked_by, source, created_at, created_by, updated_at)
         VALUES (?, ?, ?, ?, 'app', ?, ?, 'app', ?, ?, ?)`,
      )
      .run(kindOf(device), serial, key, device.id, now, SYSTEM_ACTOR, now, SYSTEM_ACTOR, now)
    if (!changes) return
    await this.audit.record({ operator: SYSTEM_ACTOR, pc: device.name, deviceId: device.id, action: 'inventory item created', detail: 'from the app' })
  }

  private async linkBySerial(item: ItemRow, device: PanelDevice, previous: PanelDevice | undefined): Promise<void> {
    const now = new Date().toISOString()
    this.store
      .prepare("UPDATE inventory_items SET device_id = ?, link_reason = 'serial', linked_at = ?, linked_by = ?, updated_at = ? WHERE id = ?")
      .run(device.id, now, SYSTEM_ACTOR, now, item.id)
    await this.audit.record({
      operator: SYSTEM_ACTOR,
      pc: device.name,
      deviceId: device.id,
      action: 'inventory item linked',
      detail: previous ? `serial ${item.serial} · before ${previous.meshName}` : `serial ${item.serial}`,
    })
  }
}
