import { z } from 'zod'
import type { Audit } from '../audit.ts'
import type { Store } from '../store.ts'
import { HttpError } from './http.ts'
import { type FillableField, type Inventory, type InventoryItem, type ItemKind, type ItemState, type StateInput, formatPhone, serialKey, valueToday } from './inventory.ts'
import { nameResolver } from './overview.ts'
import { type Person, listPeople } from './people.ts'
import { numberedTag } from '../tags.ts'

export const IMPORT_FIELDS = [
  'item',
  'kind',
  'model',
  'serial',
  'tag',
  'person',
  'state',
  'place',
  'purchasedOn',
  'price',
  'supplier',
  'invoice',
  'warranty',
  'costCenter',
  'note',
  'depreciation',
  'bookValue',
  'phoneNumber',
  'carrier',
  'skip',
] as const
export type ImportField = (typeof IMPORT_FIELDS)[number]

export const IMPORT_BODY_BYTES = 4 * 1024 * 1024
const MAX_ROWS = 5000
const UNDO_DAYS = 7
const JOINED_FIELDS = new Set<ImportField>(['item', 'model', 'note'])
const SOFT_FIELDS = new Set<FillableField>(['model', 'place'])
const PERSON_STATES = new Set<ItemState | null>([null, 'in_use', 'in_repair', 'to_collect', 'lost'])
const LATER_STATES = new Set<ItemState | null>(['in_repair', 'to_collect', 'lost', 'disposed'])

const cell = z.union([z.string().max(1000), z.number(), z.boolean(), z.null()])

const decisionInput = z.object({
  personId: z.number().int().positive().nullable().optional(),
  match: z.union([z.number().int().positive(), z.literal('new')]).optional(),
  priceCents: z.number().int().min(0).max(100_000_000).nullable().optional(),
  blank: z.boolean().optional(),
  keep: z.boolean().optional(),
})

export const columnsInput = z.object({ headers: z.array(z.string().max(200)).max(80) })

export const importInput = z.object({
  fileName: z.string().trim().min(1).max(200),
  sheet: z.string().trim().max(100).default(''),
  headers: z.array(z.string().max(200)).max(80),
  rows: z.array(z.object({ line: z.number().int().positive(), cells: z.array(cell).max(80) })).max(MAX_ROWS),
  mapping: z.array(z.enum(IMPORT_FIELDS).nullable()).max(80),
  decisions: z.record(z.string().regex(/^\d+$/), decisionInput).default({}),
})

export type ImportInput = z.infer<typeof importInput>
type Decision = z.infer<typeof decisionInput>

export type ColumnGuess = { field: ImportField | null; source: 'saved' | 'guessed' | null }

type ItemRef = { id: number; tag: string | null; title: string; device: string | null }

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
  changes: { field: FillableField | 'person'; before: string | number | null; after: string | number }[]
  conflicts: { field: FillableField | 'person'; panel: string | number | null; sheet: string | number }[]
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

export type ImportResult = { importId: number; created: number; updated: number }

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
  people: { created: number; updated: number }
}

type Values = Partial<Record<FillableField, string | number>>

type Parsed = {
  line: number
  itemText: string | null
  kind: ItemKind
  model: string | null
  serial: string | null
  key: string | null
  tag: string | null
  personText: string | null
  state: ItemState | null
  place: string | null
  purchasedOn: string | null
  priceCents: number | null
  supplier: string | null
  invoice: string | null
  warrantyUntil: string | null
  costCenter: string | null
  phoneNumber: string | null
  carrier: string | null
  note: string | null
  depreciationCents: number | null
  bookValueCents: number | null
  bad: ImportProblem[]
}

type Plan = { row: ReviewRow; parsed: Parsed; values: Values; personId: number | null; handTo: number | null; targetId: number | null }

type PersonMatch = { kind: 'none' } | { kind: 'found' | 'left' | 'partial'; person: Person } | { kind: 'unknown' }

const SYNONYMS: [ImportField, RegExp][] = [
  ['depreciation', /deprec|amortiz/],
  ['bookValue', /valor (atual|residual|contabil|liquido)|saldo|book value|current value|net value|residual value/],
  ['purchasedOn', /\b(data|dt)\b.*\b(compra|aquisicao|nf|nota|entrada)\b|^compra$|^aquisicao$|purchase(d)? (date|on)|date (purchased|acquired|bought)|^purchased$|^acquired$|acquisition date/],
  ['warranty', /garantia|warranty/],
  ['serial', /\bserie\b|serial|\bs n\b|\bsn\b|imei|service tag|iccid|numero de serie/],
  ['tag', /patrimonio|plaqueta|etiqueta|^tag$|^pat\b|asset/],
  ['phoneNumber', /^linha|numero da linha|telefone|^numero$|^n linha|phone number|^phone$|line number|mobile number/],
  ['carrier', /operadora|^carrier$/],
  ['costCenter', /centro de custo|centro custo|^cc$|\bc custo\b|cost cent(er|re)/],
  ['person', /responsavel|colaborador|usuario|pessoa|funcionario|portador|com quem|^dono$|^nome$|e ?mail|assigned to|assignee|^user$|^owner$|employee|holder|^name$/],
  ['state', /situacao|status|estado|condicao|condition|^state$/],
  ['place', /^local|localizacao|onde esta|^onde$|^sede$|unidade|^sala$|endereco|location|^office$|^room$|^site$|address/],
  ['price', /valor|preco|custo unit|^custo$|\bvlr\b|r\$|price|^cost$|unit cost|amount/],
  ['supplier', /fornecedor|^loja$|vendedor|revenda|supplier|vendor|seller|^store$/],
  ['invoice', /nota fiscal|^nf\b|^nfe|^nota$|n(o|umero)? (da )?(nf|nota)|invoice/],
  ['note', /^obs|observ|coment|anotac|^notes?$|remark/],
  ['kind', /^tipo|categoria|^classe|^type|category|^class/],
  ['model', /modelo|marca|fabricante|model|brand|^make$|manufacturer/],
  ['item', /equipamento|^item|descricao|produto|^bem$|^ativo$|aparelho|hardware|equipment|description|product|^device/],
]

const KIND_WORDS: [ItemKind, RegExp][] = [
  ['chip', /\b(chip|sim ?card|esim)\b/],
  ['monitor', /\bmonitor/],
  ['phone', /\b(celular|smartphone|iphone|galaxy|moto [a-z0-9]|motorola|xiaomi|redmi|poco|android|telefone movel|phone|mobile|pixel)\b/],
  [
    'computer',
    /\b(notebook|laptop|desktop|computador|pc|macbook|imac|mac mini|ultrabook|chromebook|thinkpad|latitude|inspiron|vostro|ideapad|elitebook|probook|workstation|cpu|optiplex|computer)\b/,
  ],
  ['furniture', /\b(cadeira|mesa|armario|gaveteiro|estante|sofa|poltrona|banqueta|movel|moveis|mobiliario|chair|desk|table|cabinet|drawers?|shelf|shelves|stool|furniture)\b/],
  [
    'peripheral',
    /\b(mouse|teclado|headset|fone|webcam|camera|dock|docking|hub|carregador|fonte|adaptador|cabo|suporte|mousepad|caixa de som|microfone|periferico|impressora|nobreak|roteador|keyboard|headphones?|earphones?|charger|power supply|adapter|cable|stand|mouse pad|speakers?|microphone|peripheral|printer|ups|router)\b/,
  ],
  ['other', /\b(outro|outros|tablet|ipad|other)\b/],
]

const STATE_WORDS: [ItemState, RegExp][] = [
  ['disposed', /baixa|descart|doado|doacao|vendido|sucata|inservivel|disposed|donated|\bsold\b|scrap|written off|retired/],
  ['lost', /perdid|extraviad|roubad|furtad|\blost\b|stolen|missing/],
  ['to_collect', /recolher|devolver|devolucao|aguardando retorno|to collect|to return|pending return|awaiting return/],
  ['in_repair', /conserto|manutencao|assistencia|reparo|\brma\b|repair|maintenance|servicing/],
  ['in_stock', /estoque|disponivel|livre|reserva|guardad|parado|sem uso|stock|available|spare|unused|storage/],
  ['in_use', /uso|ativo|operacao|alocad|emprestad|emprestimo|com (o|a) |in use|\bactive\b|assigned|on loan|loaned/],
]

const MONTHS = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez']
const NO_PERSON = /^(estoque|almoxarifado|ti|nenhum|ninguem|livre|disponivel|n a|na|sem|vago|reserva|stock|storage|it|none|nobody|unassigned|spare|available|-)$/
const NO_SERIAL = /^(sem( serie| numero)?|s n|sn|n a|na|nao tem|nenhum|none|no serial|unknown|-)$/
const NO_VALUE = /^(-|n a|na|sem|nenhum)?$/

function plain(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9$\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function cellText(value: string | number | boolean | null | undefined): string {
  if (value === null || value === undefined) return ''
  return String(value).trim()
}

function isoOf(year: number, month: number, day: number): string | null {
  const date = new Date(Date.UTC(year, month - 1, day))
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null
  if (year < 1990 || year > 2100) return null
  return date.toISOString().slice(0, 10)
}

function excelDate(serial: number): string | null {
  if (serial < 20000 || serial > 80000) return null
  return new Date(Date.UTC(1899, 11, 30) + Math.floor(serial) * 86_400_000).toISOString().slice(0, 10)
}

export function parseDate(value: string | number | boolean | null): string | null | undefined {
  if (typeof value === 'number') return excelDate(value) ?? undefined
  const text = cellText(value)
  if (NO_VALUE.test(plain(text))) return null
  let match = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(text)
  if (match) return isoOf(Number(match[1]), Number(match[2]), Number(match[3])) ?? undefined
  match = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2}|\d{4})$/.exec(text)
  if (match) {
    const year = Number(match[3]) < 100 ? 2000 + Number(match[3]) : Number(match[3])
    return isoOf(year, Number(match[2]), Number(match[1])) ?? undefined
  }
  match = /^(\d{1,2})[/.-](\d{4})$/.exec(text)
  if (match) return isoOf(Number(match[2]), Number(match[1]), 1) ?? undefined
  match = /^([a-z]{3})[a-z]*\s+(?:de\s+)?(\d{2}|\d{4})$/.exec(plain(text))
  if (match && MONTHS.includes(match[1])) {
    const year = Number(match[2]) < 100 ? 2000 + Number(match[2]) : Number(match[2])
    return isoOf(year, MONTHS.indexOf(match[1]) + 1, 1) ?? undefined
  }
  if (/^\d{5}$/.test(text)) return excelDate(Number(text)) ?? undefined
  return undefined
}

export function parseMoney(value: string | number | boolean | null): number | null | undefined {
  if (typeof value === 'number') return value >= 0 && value <= 1_000_000 ? Math.round(value * 100) : undefined
  const clean = cellText(value).replace(/R\$|\s/gi, '')
  if (NO_VALUE.test(plain(clean))) return null
  let whole: string
  let cents = ''
  if (/^\d{1,3}(\.\d{3})*(,\d{1,2})?$|^\d+(,\d{1,2})?$/.test(clean)) {
    ;[whole, cents = ''] = clean.replace(/\./g, '').split(',')
  } else if (/^\d+\.\d{1,2}$/.test(clean)) {
    ;[whole, cents] = clean.split('.')
  } else if (/^\d{1,3}(,\d{3})+(\.\d{1,2})?$/.test(clean)) {
    ;[whole, cents = ''] = clean.replace(/,/g, '').split('.')
  } else {
    return undefined
  }
  const total = Number(whole) * 100 + Number(cents.padEnd(2, '0'))
  return total <= 100_000_000 ? total : undefined
}

function addMonths(iso: string, months: number): string {
  const [year, month, day] = iso.split('-').map(Number)
  const target = new Date(Date.UTC(year, month - 1 + months, 1))
  const last = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate()
  target.setUTCDate(Math.min(day, last))
  return target.toISOString().slice(0, 10)
}

export function parseWarranty(value: string | number | boolean | null, purchasedOn: string | null): string | null | { months: number } | undefined {
  if (typeof value === 'number') {
    if (value > 0 && value <= 120) return purchasedOn ? addMonths(purchasedOn, value) : { months: value }
    return excelDate(value) ?? undefined
  }
  const text = plain(cellText(value))
  if (NO_VALUE.test(text)) return null
  const date = parseDate(cellText(value))
  if (date) return date
  const match = /^(\d{1,3})\s*(m|mes|meses|a|ano|anos)?$/.exec(text)
  if (!match) return undefined
  const months = Number(match[1]) * (match[2]?.startsWith('a') ? 12 : 1)
  if (months <= 0 || months > 120) return undefined
  return purchasedOn ? addMonths(purchasedOn, months) : { months }
}

export function parseState(value: string): ItemState | null | undefined {
  const text = plain(value)
  if (!value.trim()) return null
  return STATE_WORDS.find(([, words]) => words.test(text))?.[0]
}

export function parseKind(value: string | null): ItemKind | null {
  if (!value) return null
  const text = plain(value)
  let first: { kind: ItemKind; at: number } | null = null
  for (const [kind, words] of KIND_WORDS) {
    const at = text.search(words)
    if (at >= 0 && (!first || at < first.at)) first = { kind, at }
  }
  return first?.kind ?? null
}

export function parseTag(value: string): string | null {
  const text = value.trim().toUpperCase()
  if (!text || NO_VALUE.test(plain(text))) return null
  return numberedTag(text) ?? text.slice(0, 40)
}

function parseSerial(value: string): string | null {
  const text = value.trim()
  if (!text || NO_SERIAL.test(plain(text))) return null
  return text.slice(0, 80)
}

function modelFrom(itemText: string): string {
  return itemText.replace(/^\s*(notebook|laptop|desktop|computador|celular|smartphone)\s+/i, '').slice(0, 120)
}

function kindFromSerial(serial: string | null): ItemKind | null {
  const digits = serial?.replace(/\D/g, '') ?? ''
  if (/^89\d{17,18}$/.test(digits)) return 'chip'
  if (/^\d{15}$/.test(digits)) return 'phone'
  return null
}

export function guessColumns(headers: string[], saved: Record<string, string>): ColumnGuess[] {
  return headers.map((header) => {
    const key = plain(header)
    const remembered = saved[key]
    if (remembered && (IMPORT_FIELDS as readonly string[]).includes(remembered)) return { field: remembered as ImportField, source: 'saved' }
    const guessed = key ? SYNONYMS.find(([, pattern]) => pattern.test(key))?.[0] : undefined
    return guessed ? { field: guessed, source: 'guessed' } : { field: null, source: null }
  })
}

function matchesPartial(name: string[], tokens: string[]): boolean {
  if (tokens.length === 0 || name[0] !== tokens[0]) return false
  let at = 1
  for (const token of tokens.slice(1)) {
    while (at < name.length && !name[at].startsWith(token)) at++
    if (at >= name.length) return false
    at++
  }
  return true
}

export function matchPerson(text: string | null, people: Person[]): PersonMatch {
  const raw = (text ?? '').trim().toLowerCase()
  const name = plain(raw)
  if (!name || NO_PERSON.test(name)) return { kind: 'none' }
  const settle = (found: Person[]): PersonMatch => {
    const active = found.filter((person) => person.status !== 'left')
    if (active.length === 1) return { kind: 'found', person: active[0] }
    if (active.length === 0 && found.length === 1) return { kind: 'left', person: found[0] }
    return { kind: 'unknown' }
  }
  if (raw.includes('@')) return settle(people.filter((person) => person.email?.toLowerCase() === raw.replace(/\s/g, '')))
  const exact = people.filter((person) => plain(person.name) === name)
  if (exact.length > 0) return settle(exact)
  const tokens = name.split(' ')
  const partial = people.filter((person) => person.status !== 'left' && matchesPartial(plain(person.name).split(' '), tokens))
  return partial.length === 1 ? { kind: 'partial', person: partial[0] } : { kind: 'unknown' }
}

function modelTokens(text: string | null): Set<string> {
  return new Set(
    plain(text ?? '')
      .split(' ')
      .filter((token) => (token.length >= 2 && /\d/.test(token)) || token.length >= 4),
  )
}

function ref(item: InventoryItem): ItemRef {
  return { id: item.id, tag: item.tag, title: item.model ?? item.device?.name ?? item.tag ?? `#${item.id}`, device: item.device?.name ?? null }
}

function same(field: FillableField, panel: string | number, sheet: string | number): boolean {
  if (typeof panel === 'number' || typeof sheet === 'number') return panel === sheet
  if (field === 'serial') return serialKey(panel) === serialKey(sheet)
  if (field === 'phone_number') return panel.replace(/\D/g, '') === sheet.replace(/\D/g, '')
  if (field === 'invoice' && /\d/.test(panel) && /\d/.test(sheet)) return panel.replace(/\D/g, '').replace(/^0+/, '') === sheet.replace(/\D/g, '').replace(/^0+/, '')
  return plain(panel) === plain(sheet)
}

export class InventoryImport {
  constructor(
    private readonly store: Store,
    private readonly inventory: Inventory,
    private readonly audit: Audit,
  ) {}

  columns(headers: string[]): ColumnGuess[] {
    const saved = Object.fromEntries(
      (this.store.prepare('SELECT header, field FROM inventory_import_columns').all() as { header: string; field: string }[]).map((row) => [row.header, row.field]),
    )
    return guessColumns(headers, saved)
  }

  async review(input: ImportInput): Promise<ImportReview> {
    const { plans, skipped } = await this.plan(input)
    const rows = plans.map((plan) => plan.row)
    const ready = rows.filter((row) => row.ready)
    const valued = rows.filter((row) => row.value)
    return {
      rows,
      totals: {
        rows: rows.length,
        new: ready.filter((row) => row.outcome === 'new').length,
        link: ready.filter((row) => row.outcome === 'link' && !row.unchanged).length,
        update: ready.filter((row) => row.outcome === 'update' && !row.unchanged).length,
        same: ready.filter((row) => row.unchanged).length,
        confirm: rows.filter((row) => !row.ready && row.outcome === 'confirm').length,
        problem: rows.filter((row) => !row.ready && row.outcome !== 'confirm').length,
      },
      skipped,
      value:
        valued.length === 0
          ? null
          : {
              sheetCents: valued.reduce((sum, row) => sum + row.value!.sheetCents, 0),
              panelCents: valued.reduce((sum, row) => sum + row.value!.panelCents, 0),
              differ: valued.filter((row) => row.value!.differs).map((row) => row.line),
            },
    }
  }

  async commit(input: ImportInput, by: string): Promise<ImportResult> {
    const { plans } = await this.plan(input)
    const ready = plans.filter((plan) => plan.row.ready && !plan.row.unchanged)
    if (ready.length === 0) throw new HttpError(400, 'no row is ready to save')
    const now = new Date().toISOString()
    const importId = Number(
      this.store.prepare('INSERT INTO inventory_imports (file_name, sheet, created_by, created_at) VALUES (?, ?, ?, ?)').run(input.fileName, input.sheet, by, now).lastInsertRowid,
    )
    const change = this.store.prepare('INSERT INTO inventory_import_changes (import_id, item_id, action, label, before) VALUES (?, ?, ?, ?, ?)')
    let created = 0
    let updated = 0
    try {
      for (const plan of ready) {
        const { parsed, values } = plan
        if (plan.targetId === null) {
          const id = await this.inventory.create(
            {
              kind: parsed.kind,
              model: parsed.model,
              serial: parsed.serial,
              tag: parsed.tag,
              place: parsed.place,
              purchasedOn: parsed.purchasedOn,
              priceCents: parsed.priceCents,
              supplier: parsed.supplier,
              invoice: parsed.invoice,
              warrantyUntil: parsed.warrantyUntil,
              costCenter: parsed.costCenter,
              phoneNumber: parsed.phoneNumber,
              carrier: parsed.carrier,
              personId: plan.personId,
            },
            by,
            'import',
          )
          change.run(importId, id, 'created', labelOf(plan.row), null)
          if (LATER_STATES.has(parsed.state)) await this.inventory.setState(id, { state: parsed.state as StateInput['state'], note: parsed.note ?? input.fileName }, by)
          if (parsed.note) await this.inventory.note(id, parsed.note, by)
          created++
          continue
        }
        const before = await this.inventory.fillEmpty(plan.targetId, values, by)
        if (plan.handTo !== null) await this.inventory.handOver(plan.targetId, { personId: plan.handTo, kind: 'delivery' }, by, false)
        const fields = Object.fromEntries(Object.entries(before).map(([field, value]) => [field, [value, values[field as FillableField]]]))
        change.run(importId, plan.targetId, 'updated', labelOf(plan.row), JSON.stringify({ fields, handedTo: plan.handTo }))
        if (parsed.note) await this.inventory.note(plan.targetId, parsed.note, by)
        updated++
      }
    } finally {
      this.remember(input)
      await this.audit.record({
        operator: by,
        pc: input.fileName,
        action: 'inventory imported',
        detail: [String(importId), input.sheet || null, `${created} new`, `${updated} completed`].filter(Boolean).join(' · '),
      })
    }
    return { importId, created, updated }
  }

  detail(id: number): ImportDetail {
    const row = this.importRow(id)
    const resolve = nameResolver(this.store)
    const changes = this.store.prepare('SELECT item_id, action, label FROM inventory_import_changes WHERE import_id = ? ORDER BY id').all(id) as {
      item_id: number
      action: 'created' | 'updated'
      label: string
    }[]
    return {
      id: row.id,
      fileName: row.file_name,
      sheet: row.sheet,
      createdAt: row.created_at,
      createdByName: resolve(row.created_by) ?? row.created_by,
      undoneAt: row.undone_at,
      undoneByName: row.undone_by ? (resolve(row.undone_by) ?? row.undone_by) : null,
      canUndo: this.canUndo(row),
      items: changes.map((change) => ({ id: change.item_id, title: change.label, action: change.action, present: this.inventory.exists(change.item_id) })),
      people: this.store.prepare("SELECT sum(action = 'created') AS created, sum(action = 'updated') AS updated FROM inventory_import_people WHERE import_id = ?").get(id) as {
        created: number
        updated: number
      },
    }
  }

  async undo(id: number, by: string): Promise<void> {
    const row = this.importRow(id)
    if (row.undone_at) throw new HttpError(409, 'this import was already undone')
    if (!this.canUndo(row)) throw new HttpError(409, `an import can be undone for ${UNDO_DAYS} days`)
    const changes = this.store.prepare('SELECT * FROM inventory_import_changes WHERE import_id = ? ORDER BY id DESC').all(id) as {
      item_id: number
      action: 'created' | 'updated'
      before: string | null
    }[]
    let removed = 0
    let restored = 0
    for (const change of changes) {
      if (!this.inventory.exists(change.item_id)) continue
      if (change.action === 'created') {
        this.inventory.remove(change.item_id)
        removed++
        continue
      }
      const { fields, handedTo } = JSON.parse(change.before ?? '{}') as { fields: Record<FillableField, [string | number | null, string | number]>; handedTo: number | null }
      const current = this.inventory.current(change.item_id)
      const back = Object.fromEntries(
        Object.entries(fields)
          .filter(([field, [, after]]) => current[field as FillableField] === after)
          .map(([field, [before]]) => [field, before]),
      )
      this.inventory.restore(change.item_id, back)
      if (handedTo !== null && current.person_id === handedTo) await this.inventory.handOver(change.item_id, { personId: null, kind: 'delivery' }, by, false)
      restored++
    }
    const people = this.undoPeople(id)
    this.store.prepare('UPDATE inventory_imports SET undone_by = ?, undone_at = ? WHERE id = ?').run(by, new Date().toISOString(), id)
    await this.audit.record({
      operator: by,
      pc: row.file_name,
      action: 'inventory import undone',
      detail: [`${id} · ${removed} removed · ${restored} restored`, people.removed || people.restored ? `${people.removed} people removed · ${people.restored} people restored` : null]
        .filter(Boolean)
        .join(' · '),
    })
  }

  private undoPeople(importId: number): { removed: number; restored: number } {
    const changes = this.store.prepare('SELECT person_id, action, before FROM inventory_import_people WHERE import_id = ? ORDER BY id DESC').all(importId) as {
      person_id: number
      action: 'created' | 'updated'
      before: string | null
    }[]
    let removed = 0
    let restored = 0
    for (const change of changes) {
      const current = this.store.prepare('SELECT * FROM people WHERE id = ?').get(change.person_id) as Record<string, string | null> | undefined
      if (!current) continue
      if (change.action === 'created') {
        if (PERSON_REFERENCES.some((query) => this.store.prepare(query).get(change.person_id))) continue
        this.store.prepare('DELETE FROM people WHERE id = ?').run(change.person_id)
        removed++
        continue
      }
      const { before, after } = JSON.parse(change.before ?? '{}') as { before: Record<string, string | null>; after: Record<string, string | null> }
      const back = Object.entries(after ?? {}).filter(([field, value]) => current[PERSON_FIELDS[field as keyof typeof PERSON_FIELDS]] === value)
      if (back.length === 0) continue
      this.store
        .prepare(`UPDATE people SET ${back.map(([field]) => `${PERSON_FIELDS[field as keyof typeof PERSON_FIELDS]} = ?`).join(', ')} WHERE id = ?`)
        .run(...back.map(([field]) => before[field] ?? null), change.person_id)
      restored++
    }
    return { removed, restored }
  }

  private canUndo(row: ImportRow): boolean {
    return !row.undone_at && Date.now() - Date.parse(row.created_at) < UNDO_DAYS * 86_400_000
  }

  private importRow(id: number): ImportRow {
    const row = this.store.prepare('SELECT * FROM inventory_imports WHERE id = ?').get(id) as ImportRow | undefined
    if (!row) throw new HttpError(404, 'import not found')
    return row
  }

  private remember(input: ImportInput): void {
    const save = this.store.prepare(
      'INSERT INTO inventory_import_columns (header, field, updated_at) VALUES (?, ?, ?) ON CONFLICT(header) DO UPDATE SET field = excluded.field, updated_at = excluded.updated_at',
    )
    const now = new Date().toISOString()
    input.headers.forEach((header, index) => {
      const field = input.mapping[index]
      if (field && plain(header)) save.run(plain(header), field, now)
    })
  }

  private parse(input: ImportInput): { parsed: Parsed[]; skipped: number[] } {
    const columns = (field: ImportField) => input.mapping.flatMap((mapped, index) => (mapped === field ? [index] : []))
    const index = Object.fromEntries(IMPORT_FIELDS.map((field) => [field, columns(field)])) as Record<ImportField, number[]>
    const parsed: Parsed[] = []
    const skipped: number[] = []
    for (const { line, cells } of input.rows) {
      const raw = (field: ImportField) => index[field].map((at) => cells[at] ?? null).find((value) => cellText(value) !== '') ?? null
      const text = (field: ImportField) => {
        const values = index[field].map((at) => cellText(cells[at])).filter(Boolean)
        if (values.length === 0) return null
        return JOINED_FIELDS.has(field) ? values.join(field === 'note' ? ' · ' : ' ') : values[0]
      }
      const itemText = text('item')
      const serial = parseSerial(text('serial') ?? '')
      const tag = parseTag(text('tag') ?? '')
      const modelText = text('model')
      if (!itemText && !modelText && !serial && !tag && !text('kind') && !text('phoneNumber')) {
        if (cells.some((value) => cellText(value) !== '')) skipped.push(line)
        continue
      }
      const bad: ImportProblem[] = []
      const purchasedOn = parseDate(raw('purchasedOn'))
      if (purchasedOn === undefined) bad.push({ code: 'bad_value', field: 'purchasedOn', text: text('purchasedOn') ?? '' })
      const priceCents = parseMoney(raw('price'))
      if (priceCents === undefined) bad.push({ code: 'bad_value', field: 'price', text: text('price') ?? '' })
      const warranty = parseWarranty(raw('warranty'), purchasedOn ?? null)
      if (warranty === undefined) bad.push({ code: 'bad_value', field: 'warranty', text: text('warranty') ?? '' })
      if (warranty && typeof warranty === 'object') bad.push({ code: 'warranty_needs_date', text: text('warranty') ?? '' })
      const state = parseState(text('state') ?? '')
      if (state === undefined) bad.push({ code: 'bad_value', field: 'state', text: text('state') ?? '' })
      const phoneNumber = text('phoneNumber') ? formatPhone(text('phoneNumber')!).slice(0, 30) : null
      const carrier = text('carrier')?.slice(0, 40) ?? null
      const depreciation = parseMoney(raw('depreciation'))
      const bookValue = parseMoney(raw('bookValue'))
      parsed.push({
        line,
        itemText,
        kind: parseKind(text('kind')) ?? parseKind(itemText) ?? parseKind(modelText) ?? (phoneNumber || carrier ? 'chip' : null) ?? kindFromSerial(serial) ?? 'other',
        model: modelText?.slice(0, 120) ?? (itemText ? modelFrom(itemText) : null),
        serial,
        key: serialKey(serial),
        tag,
        personText: text('person'),
        state: state ?? null,
        place: text('place')?.slice(0, 80) ?? null,
        purchasedOn: purchasedOn ?? null,
        priceCents: priceCents ?? null,
        supplier: text('supplier')?.slice(0, 120) ?? null,
        invoice: text('invoice')?.slice(0, 80) ?? null,
        warrantyUntil: typeof warranty === 'string' ? warranty : null,
        costCenter: text('costCenter')?.slice(0, 80) ?? null,
        phoneNumber,
        carrier,
        note: text('note')?.slice(0, 500) ?? null,
        depreciationCents: depreciation ?? null,
        bookValueCents: bookValue ?? null,
        bad,
      })
    }
    return { parsed, skipped }
  }

  private async plan(input: ImportInput): Promise<{ plans: Plan[]; skipped: number[] }> {
    if (input.mapping.length !== input.headers.length) throw new HttpError(400, 'one choice per column')
    const { parsed, skipped } = this.parse(input)
    const people = listPeople(this.store)
    const peopleById = new Map(people.map((person) => [person.id, person]))
    const { items } = await this.inventory.list()
    const byId = new Map(items.map((item) => [item.id, item]))
    const byKey = new Map(items.flatMap((item) => (serialKey(item.serial) ? [[serialKey(item.serial)!, item] as const] : [])))
    const byTag = new Map(items.flatMap((item) => (item.tag ? [[item.tag.toUpperCase(), item] as const] : [])))
    const lines = (pick: (row: Parsed) => string | null) => {
      const seen = new Map<string, number[]>()
      for (const row of parsed) {
        const value = pick(row)
        if (value) seen.set(value, [...(seen.get(value) ?? []), row.line])
      }
      return seen
    }
    const tagLines = lines((row) => row.tag)
    const keyLines = lines((row) => row.key)
    const claimed = new Set<number>()
    for (const row of parsed) {
      const found = (row.key ? byKey.get(row.key) : undefined) ?? (row.tag ? byTag.get(row.tag) : undefined)
      if (found) claimed.add(found.id)
    }

    const plans = parsed.map((row) => {
      const decision: Decision = input.decisions[String(row.line)] ?? {}
      const problems: ImportProblem[] = []
      const twinTags = row.tag ? (tagLines.get(row.tag) ?? []).filter((line) => line !== row.line) : []
      if (twinTags.length) problems.push({ code: 'duplicate_tag', lines: twinTags })
      const twinKeys = row.key ? (keyLines.get(row.key) ?? []).filter((line) => line !== row.line) : []
      if (twinKeys.length) problems.push({ code: 'duplicate_serial', lines: twinKeys })
      for (const bad of row.bad) {
        if (bad.code === 'bad_value' && bad.field === 'price' && decision.priceCents !== undefined) row.priceCents = decision.priceCents
        else if (!decision.blank) problems.push(bad)
      }

      const bySerial = row.key ? byKey.get(row.key) : undefined
      const byOwnTag = row.tag ? byTag.get(row.tag) : undefined
      if (bySerial && byOwnTag && bySerial.id !== byOwnTag.id) problems.push({ code: 'taken_tag', item: ref(byOwnTag) })
      if (!bySerial && byOwnTag && row.key && serialKey(byOwnTag.serial) && serialKey(byOwnTag.serial) !== row.key) problems.push({ code: 'other_serial', item: ref(byOwnTag) })
      let target = bySerial ?? byOwnTag
      let outcome: ReviewRow['outcome'] = target ? (bySerial?.device ? 'link' : 'update') : 'new'

      let match: PersonMatch =
        decision.personId !== undefined
          ? decision.personId === null
            ? { kind: 'none' }
            : peopleById.has(decision.personId)
              ? { kind: 'found', person: peopleById.get(decision.personId)! }
              : { kind: 'unknown' }
          : matchPerson(row.personText, people)

      if (!target && decision.match !== 'new') {
        const chosen = typeof decision.match === 'number' ? byId.get(decision.match) : undefined
        const suggestion = chosen ?? (match.kind === 'found' || match.kind === 'partial' ? this.suggest(row, match.person.id, items, claimed) : undefined)
        if (suggestion) {
          claimed.add(suggestion.id)
          target = suggestion
          outcome = chosen ? (chosen.device ? 'link' : 'update') : 'confirm'
          if (chosen && match.kind === 'partial') match = { kind: 'found', person: match.person }
        }
      }

      if (target && byOwnTag && byOwnTag.id !== target.id && !problems.some((problem) => problem.code === 'taken_tag')) problems.push({ code: 'taken_tag', item: ref(byOwnTag) })
      const wantsPerson = PERSON_STATES.has(row.state)
      if (wantsPerson && (match.kind === 'unknown' || match.kind === 'left' || (match.kind === 'partial' && outcome !== 'confirm'))) {
        problems.push({
          code: match.kind === 'unknown' ? 'unknown_person' : match.kind === 'left' ? 'left_person' : 'partial_person',
          text: row.personText ?? '',
          suggestion: match.kind === 'unknown' ? null : { id: match.person.id, name: match.person.name },
        })
      }
      const person = wantsPerson && (match.kind === 'found' || match.kind === 'partial') ? match.person : null

      const values: Values = {}
      const changes: ReviewRow['changes'] = []
      const conflicts: ReviewRow['conflicts'] = []
      let handTo: number | null = null
      const sheet: Record<FillableField, string | number | null> = {
        tag: row.tag,
        serial: row.serial,
        model: row.model,
        place: row.place,
        purchased_on: row.purchasedOn,
        price_cents: row.priceCents,
        supplier: row.supplier,
        invoice: row.invoice,
        warranty_until: row.warrantyUntil,
        cost_center: row.costCenter,
        phone_number: row.kind === 'chip' ? row.phoneNumber : null,
        carrier: row.kind === 'chip' ? row.carrier : null,
        maker: null,
        cpu: null,
        memory_gb: null,
        storage_gb: null,
        os: null,
        year: null,
      }
      if (target) {
        const current = this.inventory.current(target.id)
        for (const [field, value] of Object.entries(sheet) as [FillableField, string | number | null][]) {
          if (value === null) continue
          const panel = current[field] ?? null
          if (panel === null) {
            values[field] = value
            changes.push({ field, before: null, after: value })
          } else if (!same(field, panel, value) && !SOFT_FIELDS.has(field)) {
            conflicts.push({ field, panel, sheet: value })
          }
        }
        if (person && current.person_id === null) {
          handTo = person.id
          changes.push({ field: 'person', before: null, after: person.name })
        } else if (person && current.person_id !== null && current.person_id !== person.id) {
          conflicts.push({ field: 'person', panel: peopleById.get(current.person_id)?.name ?? null, sheet: person.name })
        }
        if (conflicts.length && !decision.keep) problems.push({ code: 'conflict' })
      }

      const personId = person?.id ?? null
      const panelValue = row.priceCents !== null && row.purchasedOn ? valueToday(row.kind, row.priceCents, row.purchasedOn) : null
      const sheetValue = row.bookValueCents ?? (row.priceCents !== null && row.depreciationCents !== null ? row.priceCents - row.depreciationCents : null)
      const value =
        panelValue && sheetValue !== null
          ? {
              sheetCents: sheetValue,
              panelCents: panelValue.todayCents,
              differs: Math.abs(sheetValue - panelValue.todayCents) > Math.max(500, Math.round(panelValue.paidCents * 0.01)),
            }
          : null

      const view: ReviewRow = {
        line: row.line,
        title: row.model ?? row.itemText ?? (row.phoneNumber ? `Chip ${row.phoneNumber}` : null),
        kind: row.kind,
        serial: row.serial,
        tag: row.tag,
        personText: row.personText,
        person: person ? { id: person.id, name: person.name } : null,
        outcome,
        ready: problems.length === 0 && outcome !== 'confirm',
        unchanged: Boolean(target) && changes.length === 0,
        target: target ? ref(target) : null,
        changes,
        conflicts,
        problems,
        state: row.state,
        place: row.place,
        value,
      }
      return { row: view, parsed: row, values, personId, handTo, targetId: target?.id ?? null }
    })
    return { plans, skipped }
  }

  private suggest(row: Parsed, personId: number, items: InventoryItem[], claimed: Set<number>): InventoryItem | undefined {
    if (row.kind !== 'computer' && row.kind !== 'phone') return undefined
    const wanted = modelTokens(row.model)
    const candidates = items
      .filter((item) => item.device && item.kind === row.kind && item.person?.id === personId && !claimed.has(item.id))
      .filter((item) => !(row.key && serialKey(item.serial) && serialKey(item.serial) !== row.key))
      .map((item) => {
        const tokens = modelTokens(item.model)
        return { item, score: [...wanted].filter((token) => tokens.has(token)).length, known: tokens.size > 0 && wanted.size > 0 }
      })
      .filter((candidate) => candidate.score > 0 || !candidate.known)
      .sort((a, b) => b.score - a.score)
    if (candidates.length === 0) return undefined
    if (candidates.length > 1 && candidates[0].score === candidates[1].score) return undefined
    return candidates[0].item
  }
}

function labelOf(row: ReviewRow): string {
  return [row.tag ?? row.target?.tag, row.title ?? row.target?.title ?? row.serial].filter(Boolean).join(' · ')
}

const PERSON_FIELDS = { area: 'area', role: 'role', status: 'status', lastDay: 'last_day' } as const

const PERSON_REFERENCES = [
  'SELECT 1 FROM inventory_items WHERE person_id = ?',
  'SELECT 1 FROM inventory_holdings WHERE person_id = ?',
  'SELECT 1 FROM inventory_terms WHERE person_id = ?',
  'SELECT 1 FROM device_profiles WHERE person_id = ?',
  'SELECT 1 FROM enrollments WHERE person_id = ?',
  'SELECT 1 FROM tickets WHERE requester_person_id = ?',
]

type ImportRow = { id: number; file_name: string; sheet: string; created_by: string; created_at: string; undone_by: string | null; undone_at: string | null }
