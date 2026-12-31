import { useCallback, useEffect, useRef, useState } from 'react'
import { t } from './i18n.ts'

export type DeviceKind = 'pc' | 'phone' | 'mac' | 'linux'
export type DeviceState = 'in_use' | 'in_stock' | 'lost' | 'to_collect'

export type Health = { metric: 'disk' | 'battery'; percent: number; level: 'ok' | 'warn' | 'bad'; charging?: boolean; at: string }

export type Device = {
  id: string
  name: string
  meshName: string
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

export type GuardSummary = {
  installedAt: string
  installedBy: string
  version: string | null
  lastSeenAt: string | null
  alive: boolean
  openUntil: number | null
  yoursUntil: number | null
  lostAt: string | null
  lostReason: 'silent' | 'outside-window' | null
}

export type GuardKind = 'screen' | 'device' | 'ai'

export type GuardRequest = {
  id: string
  node: string
  kind: GuardKind
  status: 'pending' | 'approved' | 'refused' | 'expired'
  reason: string
  createdAt: number
  expiresAt: number
  decidedAt: number | null
  decidedUser: string | null
  until: number | null
  grantExpiresAt: number | null
}

export type GuardWaiting = { waiting: GuardRequest }

export function isWaiting(value: unknown): value is GuardWaiting {
  return typeof value === 'object' && value !== null && 'waiting' in value
}

export type GuardState = { guard: GuardSummary | null; online: boolean; name: string; person: string | null; installOnConfirm: boolean; guardRequired: boolean; system: 'mac' | 'windows' | null }

export type Reading = { value: Record<string, unknown>; at: string }

export type AuditEvent = {
  id: number
  at: string
  source: string
  actor: string
  deviceId: string | null
  deviceName: string
  action: string
  detail: string | null
  approvedBy: string | null
  actorName: string | null
  approverName: string | null
}

export type Step = { key: string; title: string; status: 'running' | 'done' | 'failed'; output?: string }

export type Job = {
  id: string
  kind: 'diagnose' | 'phone-action' | 'ai' | 'guard-install'
  deviceId: string
  status: 'running' | 'waiting' | 'done' | 'failed'
  steps: Step[]
  approval: { id: string; deviceId: string; deviceName: string; command: string; reason: string; requestedAt: string } | null
  answer: string | null
  error: string | null
}

export type DeviceDetail = {
  device: Device
  readings: Record<string, Reading>
  history: AuditEvent[]
  job: Job | null
  item: { id: number; tag: string | null } | null
  guard: GuardSummary | null
  arrival: { personId: number | null; personName: string | null; displayName: string | null } | null
}

export type ItemKind = 'computer' | 'phone' | 'monitor' | 'peripheral' | 'furniture' | 'chip' | 'other'
export type ItemState = DeviceState | 'on_loan' | 'in_repair' | 'disposed'

export type Complaint = 'freezes_always' | 'freezes_often' | 'very_slow' | 'broken' | 'software' | 'unfit' | 'low_grade'
export type Band = 'critical' | 'high' | 'medium' | 'low'
export type ScorePart =
  | { kind: 'age'; years: number; points: number }
  | { kind: 'memory'; gb: number; points: number }
  | { kind: 'storage'; gb: number; points: number }
  | { kind: 'os'; os: string; points: number }
  | { kind: 'complaint'; complaint: Complaint; points: number }
export type Replacement = { score: number; band: Band; parts: ScorePart[] }
export type Specs = { maker: string | null; cpu: string | null; memoryGb: number | null; storageGb: number | null; os: string | null; year: number | null }
export type ReviewReason = 'flagged' | 'unknown_model'

export type InventoryItem = {
  id: number
  kind: ItemKind
  tag: string | null
  serial: string | null
  model: string | null
  place: string | null
  state: ItemState
  person: { id: number; name: string; area: string | null; status: 'active' | 'leaving' | 'left' } | null
  holding: { kind: 'delivery' | 'loan'; since: string; dueOn: string | null } | null
  device: { id: string; name: string; present: boolean; online: boolean; lastSeen: string | null; system: string | null; health: Health | null } | null
  link: { reason: 'app' | 'serial' | 'enrollment' | 'confirmed'; at: string | null } | null
  purchase: { on: string | null; priceCents: number | null; supplier: string | null; invoice: string | null; costCenter: string | null }
  missingPurchase: boolean
  value: { paidCents: number; todayCents: number; monthlyCents: number; monthsUsed: number; lifeMonths: number } | null
  warranty: { until: string; daysLeft: number; status: 'ok' | 'ending' | 'over' } | null
  source: 'app' | 'manual' | 'import'
  termPending?: boolean
  chip: { number: string | null; carrier: string | null; inItem: { id: number; title: string; tag: string | null } | null } | null
  chips: { id: number; number: string | null; carrier: string | null; tag: string | null }[]
  createdAt: string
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
  replace: Record<Band, number>
  toCollect: { people: number; items: number }
  review: { flagged: number; noTag: number }
}

export type InventoryList = {
  items: InventoryItem[]
  totals: InventoryTotals
  fleetReachable: boolean
}

export type HoldingLog = { itemId: number; personId: number | null; personName: string; kind: 'delivery' | 'loan'; startedAt: string; endedAt: string | null; origin: 'sheet' | 'survey' | null }

export type Holding = {
  id: number
  personId: number | null
  personName: string
  kind: 'delivery' | 'loan'
  startedAt: string
  dueOn: string | null
  endedAt: string | null
  returnCondition: 'ok' | 'damaged' | null
  returnNote: string | null
  givenByName: string | null
  origin: 'sheet' | 'survey' | null
}

export type InventoryDetail = { item: InventoryItem; holderSince: string | null; holdings: Holding[]; history: AuditEvent[]; terms: Term[]; parts: Part[] }

export type PartKind = 'storage' | 'memory' | 'battery' | 'keyboard' | 'screen' | 'charger' | 'other'

export type Part = {
  id: number
  itemId: number
  kind: PartKind
  removed: string | null
  installed: string | null
  doneOn: string
  doneBy: string | null
  costCents: number | null
  warrantyUntil: string | null
  oldPart: 'kept' | 'discarded' | 'vendor' | null
  createdAt: string
  createdByName: string
}

export type TimelineItem = { id: number; kind: ItemKind; tag: string | null; title: string | null }

export type TimelineEvent =
  | { kind: 'received'; at: string; item: TimelineItem; loan: boolean; dueOn: string | null; givenByName: string | null; term: Term['status'] | null; previousHolder: string | null }
  | { kind: 'returned'; at: string; item: TimelineItem; condition: 'ok' | 'damaged' | null; note: string | null }
  | { kind: 'part'; at: string; item: TimelineItem; part: PartKind; removed: string | null; installed: string | null }
  | { kind: 'joined'; at: string; area: string | null; byName: string | null }

export type PersonTimeline = {
  person: Person
  items: (InventoryItem & { term: Term['status'] | null })[]
  totals: { received: number; returned: number }
  events: TimelineEvent[]
}

export type TermSettings = {
  enabled: boolean
  summary: string
  body: string
  version: number
  draft: boolean
  updatedAt: string | null
  updatedBy: string | null
  updatedByName: string | null
  reachable: number[]
}

export type Term = {
  id: number
  itemId: number
  holdingId: number
  personId: number
  personName: string
  kind: 'delivery' | 'return'
  version: number
  status: 'not_sent' | 'pending' | 'accepted' | 'problem' | 'sent'
  createdAt: string
  remindedAt: string | null
  answeredAt: string | null
}

export type ImportField =
  | 'item'
  | 'kind'
  | 'model'
  | 'serial'
  | 'tag'
  | 'person'
  | 'state'
  | 'place'
  | 'purchasedOn'
  | 'price'
  | 'supplier'
  | 'invoice'
  | 'warranty'
  | 'costCenter'
  | 'note'
  | 'depreciation'
  | 'bookValue'
  | 'phoneNumber'
  | 'carrier'
  | 'skip'

export type ColumnGuess = { field: ImportField | null; source: 'saved' | 'guessed' | null }

export type ImportDecision = { personId?: number | null; match?: number | 'new'; priceCents?: number | null; blank?: boolean; keep?: boolean }

export type ItemRef = { id: number; tag: string | null; title: string; device: string | null }

export type ImportProblem =
  | { code: 'duplicate_tag' | 'duplicate_serial'; lines: number[] }
  | { code: 'taken_tag' | 'other_serial'; item: ItemRef }
  | { code: 'bad_value'; field: 'price' | 'purchasedOn' | 'warranty' | 'state'; text: string }
  | { code: 'warranty_needs_date'; text: string }
  | { code: 'unknown_person' | 'left_person' | 'partial_person'; text: string; suggestion: { id: number; name: string } | null }
  | { code: 'conflict' }

export type ReviewRow = {
  line: number
  title: string | null
  kind: ItemKind
  serial: string | null
  tag: string | null
  personText: string | null
  person: { id: number; name: string } | null
  outcome: 'new' | 'link' | 'update' | 'confirm'
  ready: boolean
  unchanged: boolean
  target: ItemRef | null
  changes: { field: string; before: string | number | null; after: string | number }[]
  conflicts: { field: string; panel: string | number | null; sheet: string | number }[]
  problems: ImportProblem[]
  state: ItemState | null
  place: string | null
  value: { sheetCents: number; panelCents: number; differs: boolean } | null
}

export type ImportReview = {
  rows: ReviewRow[]
  totals: { rows: number; new: number; link: number; update: number; same: number; confirm: number; problem: number }
  skipped: number[]
  value: { sheetCents: number; panelCents: number; differ: number[] } | null
}

export type ImportDetail = {
  id: number
  fileName: string
  sheet: string
  createdAt: string
  createdByName: string
  undoneAt: string | null
  undoneByName: string | null
  canUndo: boolean
  items: { id: number; title: string; action: 'created' | 'updated'; present: boolean }[]
  people: { created: number | null; updated: number | null }
}

export type ItemFields = {
  kind: ItemKind
  model: string | null
  serial: string | null
  tag: string | null
  place: string | null
  purchasedOn: string | null
  priceCents: number | null
  supplier: string | null
  invoice: string | null
  warrantyUntil: string | null
  costCenter: string | null
  phoneNumber: string | null
  carrier: string | null
  inItemId: number | null
  maker?: string | null
  cpu?: string | null
  memoryGb?: number | null
  storageGb?: number | null
  os?: string | null
  year?: number | null
}

export type Person = {
  id: number
  name: string
  email: string | null
  slackId: string | null
  area: string | null
  role: string | null
  status: 'active' | 'leaving' | 'left'
  joinedOn: string | null
  lastDay: string | null
  devices: { id: string; name: string; kind: DeviceKind; online: boolean; state: DeviceState }[]
  notebook: { id: number; title: string; specs: Specs | null; app: boolean; replacement: Replacement | null } | null
  peripherals: string[]
  holding: number
}

export type EquipmentNeed =
  | { code: 'area'; key: string; panel: string; sheet: string; choice: 'keep' | 'sheet' | null }
  | { code: 'leaving'; key: string; choice: 'keep' | 'sheet' | null }
  | { code: 'return'; key: string; candidates: { line: number; title: string; holder: string | null }[]; choice: number | null }
  | { code: 'link'; key: string; item: { id: number; title: string; device: string | null }; choice: 'link' | 'new' | null }

export type EquipmentOutcome =
  | { code: 'person_new'; left: boolean; items: number }
  | { code: 'person_existing'; fills: ('area' | 'role')[]; items: number }
  | {
      code: 'notebook_new' | 'notebook_existing'
      holder: string | null
      since: string | null
      survey: boolean
      state: ItemState
      replacement: Replacement | null
      sheet: { score: number | null; band: Band | null }
    }
  | { code: 'peripheral_new'; holder: string | null; since: string | null; returnedOn: string | null; survey: boolean }
  | { code: 'movement'; effect: 'start' | 'end' | 'note' | 'left'; item: string | null }
  | { code: 'personal' }
  | { code: 'skipped'; reason: 'unknown_person' | 'no_item' | 'system' | 'duplicate_email' | 'no_name' }

export type EquipmentSheet = 'people' | 'notebooks' | 'peripherals' | 'movements'

export type EquipmentRow = { sheet: EquipmentSheet; line: number; title: string; detail: string | null; outcome: EquipmentOutcome; need: EquipmentNeed | null; review: ReviewReason | null }

export type EquipmentReview = {
  rows: EquipmentRow[]
  totals: {
    people: { created: number; left: number; existing: number }
    items: { notebooks: number; peripherals: number; existing: number }
    holdings: { open: number; closed: number }
    notes: number
    personal: number
    review: number
    need: number
    skipped: number
  }
  score: { compared: number; same: number; changed: { line: number; title: string; sheet: { score: number | null; band: Band | null }; panel: Replacement }[] }
}

export type EquipmentDecisions = {
  personal: 'skip' | 'include'
  areas: Record<string, 'keep' | 'sheet'>
  leaving: Record<string, 'keep' | 'sheet'>
  returns: Record<string, number>
  links: Record<string, 'link' | 'new'>
}

export type PasskeyState = { required: boolean; rpId: string; signedIn: boolean; active: number; pending: number }

export type Me = { email: string; name: string; initials: string; admin: boolean; passkey: PasskeyState }

export type PasskeySummary = {
  credentialId: string
  operator: string
  label: string
  status: 'pending' | 'active' | 'revoked'
  root: boolean
  createdAt: string
  approvedBy: string | null
  approvedAt: string | null
  lastUsedAt: string | null
}

export type Approval = {
  type: 'approval'
  id: string
  deviceId: string | null
  deviceName: string
  command: string
  reason: string
  requestedBy: string
  requestedByName: string | null
  createdAt: string
  jobId: string | null
}

export type Overview = {
  fleetReachable: boolean
  devices: { total: number; online: number; pcs: number; phones: number }
  needsYou: (Approval | { type: 'health' | 'unrecognized'; device: Device })[]
  today: AuditEvent[]
}

export type Enrollment = {
  id: string
  kind: DeviceKind
  displayName: string | null
  person: { id: number; name: string } | null
  link: string
  command: string | null
  expiresAt: string
  status: 'waiting' | 'arrived' | 'claimed' | 'expired'
  device: Device | null
  guardInstall?: Job | null
  managed?: boolean
  provisioning?: string
}

export function deviceSegment(id: string): string {
  return encodeURIComponent(id.replace(/^node\/+/, ''))
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

export const PASSKEY_REQUIRED_EVENT = 'panel:passkey-required'

const SIGN_IN_AGAIN_KEY = 'panel.signInAgainAt'
const SIGN_IN_AGAIN_PAUSE_MS = 60_000

function sessionEnded(response: Response): boolean {
  if (response.status === 401) return true
  if (response.status >= 500) return false
  return !(response.headers.get('content-type') ?? '').includes('application/json')
}

async function passkeyRequired(response: Response): Promise<boolean> {
  if (response.status !== 401 || !(response.headers.get('content-type') ?? '').includes('application/json')) return false
  const data = (await response.clone().json().catch(() => ({}))) as { error?: string }
  return data.error === 'passkey required'
}

function lastSignInAgain(): number {
  try {
    return Number(sessionStorage.getItem(SIGN_IN_AGAIN_KEY) ?? 0)
  } catch {
    return 0
  }
}

function signInAgain(): Promise<never> {
  if (Date.now() - lastSignInAgain() < SIGN_IN_AGAIN_PAUSE_MS) throw new ApiError(401, t.common.signedOut)
  try {
    sessionStorage.setItem(SIGN_IN_AGAIN_KEY, String(Date.now()))
  } catch {}
  window.location.reload()
  return new Promise<never>(() => {})
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(path, {
    method,
    credentials: 'same-origin',
    headers: method === 'GET' ? {} : { 'content-type': 'application/json', 'x-requested-with': 'panel' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  if (response.status === 204) return undefined as T
  if (await passkeyRequired(response)) {
    window.dispatchEvent(new Event(PASSKEY_REQUIRED_EVENT))
    throw new ApiError(401, t.passkey.required)
  }
  if (sessionEnded(response)) return signInAgain()
  if (response.status === 404) throw new ApiError(404, t.common.notFound)
  const data = await response.json().catch(() => ({}))
  if (!response.ok) throw new ApiError(response.status, (data as { error?: string }).error || response.statusText || `HTTP ${response.status}`)
  return data as T
}

export const api = {
  get: <T>(path: string) => request<T>('GET', path),
  post: <T>(path: string, body: unknown = {}) => request<T>('POST', path, body),
  put: <T>(path: string, body: unknown) => request<T>('PUT', path, body),
  delete: <T>(path: string) => request<T>('DELETE', path),
}

export function useApi<T>(path: string | null, refreshMs?: number) {
  const [data, setData] = useState<T | undefined>(undefined)
  const [error, setError] = useState<string | null>(null)
  const current = useRef(path)
  current.current = path

  const load = useCallback(async () => {
    if (!path) return
    try {
      const result = await api.get<T>(path)
      if (current.current !== path) return
      setData(result)
      setError(null)
    } catch (failure) {
      if (current.current === path) setError(failure instanceof Error ? failure.message : String(failure))
    }
  }, [path])

  useEffect(() => {
    setData(undefined)
    void load()
    if (!refreshMs) return
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void load()
    }, refreshMs)
    return () => clearInterval(timer)
  }, [load, refreshMs])

  return { data, error, reload: load, setData }
}

export type DeviceRules = { diskWarn: number; diskBad: number; batteryWarn: number; batteryBad: number }

export type OperatorRoster = {
  operators: { email: string; name: string; admin: boolean; passkeys: number; lastSeen: string | null; alerts: boolean }[]
  fromFile: boolean
}
