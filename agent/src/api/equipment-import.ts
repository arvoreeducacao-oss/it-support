import { z } from 'zod'
import type { Audit } from '../audit.ts'
import { messages } from '../i18n.ts'
import type { Store } from '../store.ts'
import { localDay, localTimeToIso } from '../zone.ts'
import { HttpError } from './http.ts'
import type { HoldingOrigin, Inventory, InventoryItem, ItemKind, ItemState, ReviewReason } from './inventory.ts'
import { parseTag } from './inventory-import.ts'
import { type Person, listAllPeople } from './people.ts'
import { type Band, type Complaint, type Replacement, replacementOf } from './replacement.ts'

const MAX_ROWS = 5000
const PERSONAL = /\b(particular|pessoal)\b/

const cell = z.union([z.string().max(1000), z.number(), z.boolean(), z.null()])
const sheetInput = z.object({
  name: z.string().max(100),
  headers: z.array(z.string().max(200)).max(80),
  rows: z.array(z.object({ line: z.number().int().positive(), cells: z.array(cell).max(80) })).max(MAX_ROWS),
})

export const equipmentInput = z.object({
  fileName: z.string().trim().min(1).max(200),
  sheets: z.array(sheetInput).min(1).max(20),
  decisions: z
    .object({
      personal: z.enum(['skip', 'include']).default('skip'),
      areas: z.record(z.string().max(200), z.enum(['keep', 'sheet'])).default({}),
      leaving: z.record(z.string().max(200), z.enum(['keep', 'sheet'])).default({}),
      returns: z.record(z.string().regex(/^\d+$/), z.number().int().positive()).default({}),
      links: z.record(z.string().regex(/^\d+$/), z.enum(['link', 'new'])).default({}),
    })
    .default({ personal: 'skip', areas: {}, leaving: {}, returns: {}, links: {} }),
})

export type EquipmentInput = z.infer<typeof equipmentInput>
type Sheet = z.infer<typeof sheetInput>
type Cell = z.infer<typeof cell>

export type EquipmentSheet = 'people' | 'notebooks' | 'peripherals' | 'movements'

export type EquipmentNeed =
  | { code: 'area'; key: string; panel: string; sheet: string; choice: 'keep' | 'sheet' | null }
  | { code: 'leaving'; key: string; choice: 'keep' | 'sheet' | null }
  | { code: 'return'; key: string; candidates: { line: number; title: string; holder: string | null }[]; choice: number | null }
  | { code: 'link'; key: string; item: { id: number; title: string; device: string | null }; choice: 'link' | 'new' | null }

export type EquipmentOutcome =
  | { code: 'person_new'; left: boolean; items: number }
  | { code: 'person_existing'; fills: ('area' | 'role')[]; items: number }
  | { code: 'notebook_new' | 'notebook_existing'; holder: string | null; since: string | null; survey: boolean; state: ItemState; replacement: Replacement | null; sheet: { score: number | null; band: Band | null } }
  | { code: 'peripheral_new'; holder: string | null; since: string | null; returnedOn: string | null; survey: boolean }
  | { code: 'movement'; effect: 'start' | 'end' | 'note' | 'left'; item: string | null }
  | { code: 'personal' }
  | { code: 'skipped'; reason: 'unknown_person' | 'no_item' | 'system' | 'duplicate_email' | 'no_name' }

export type EquipmentRow = {
  sheet: EquipmentSheet
  line: number
  title: string
  detail: string | null
  outcome: EquipmentOutcome
  need: EquipmentNeed | null
  review: ReviewReason | null
}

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

export type EquipmentResult = { importId: number; people: number; items: number; holdings: number }

type SheetPerson = {
  line: number
  key: string
  name: string
  email: string | null
  area: string | null
  role: string | null
  left: boolean
  lastDay: string | null
  peripherals: Map<string, number>
  existing: Person | null
}

type Holding = { personKey: string; startedAt: string; endedAt: string | null; origin: HoldingOrigin }

type PlannedItem = {
  key: string
  line: number
  sheet: EquipmentSheet
  kind: ItemKind
  title: string
  tag: string | null
  maker: string | null
  cpu: string | null
  memoryGb: number | null
  storageGb: number | null
  os: string | null
  year: number | null
  complaints: Complaint[]
  review: ReviewReason | null
  state: ItemState
  holderKey: string | null
  holdings: Holding[]
  notes: string[]
  events: string[]
  target: InventoryItem | null
  sheetScore: { score: number | null; band: Band | null }
  survey: boolean
}

type Plan = {
  review: EquipmentReview
  people: SheetPerson[]
  items: PlannedItem[]
  decisions: EquipmentInput['decisions']
}

const COMPLAINT_WORDS: [Complaint, RegExp][] = [
  ['freezes_always', /trava sempre/],
  ['freezes_often', /trava (com )?frequ/],
  ['very_slow', /lentidao forte/],
  ['broken', /defeito fisico/],
  ['software', /problema de software/],
  ['unfit', /nao atende/],
  ['low_grade', /\bnota [12]\b/],
]

const BANDS: Record<string, Band> = { critica: 'critical', alta: 'high', media: 'medium', baixa: 'low' }

const PEOPLE_FIELDS = new Set(['nome', 'e mail', 'email', 'area', 'cargo', 'status', 'data desligamento', 'patrimonio', 'notebook', 'ram', 'prioridade', 'pontuacao'])

export function plain(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function text(value: Cell | undefined): string | null {
  if (value === null || value === undefined) return null
  const result = String(value).trim()
  return result || null
}

function sizeGb(value: Cell | undefined): number | null {
  const raw = plain(text(value) ?? '')
  const match = /^(\d+(?:[.,]\d+)?)\s*(gb|tb|g|t)?/.exec(raw)
  if (!match) return null
  const amount = Number(match[1].replace(',', '.'))
  const gb = match[2]?.startsWith('t') ? amount * 1024 : amount
  return gb > 0 ? Math.round(gb) : null
}

function yearOf(value: Cell | undefined): number | null {
  const match = /\b(19|20)\d{2}\b/.exec(text(value) ?? '')
  return match ? Number(match[0]) : null
}

function moment(day: string, time: string): string | null {
  return Number.isNaN(Date.parse(`${day}T${time}Z`)) ? null : localTimeToIso(day, time)
}

export function sheetMoment(value: Cell | undefined): string | null {
  const raw = text(value)
  if (!raw) return null
  let match = /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:,?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(raw)
  if (match) {
    const [, day, month, year, hour = '12', minute = '00', second = '00'] = match
    return moment(`${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`, `${hour.padStart(2, '0')}:${minute}:${second}`)
  }
  match = /^(\d{4})-(\d{2})-(\d{2})(?:[T\s](\d{2}):(\d{2})(?::(\d{2}))?)?/.exec(raw)
  if (match) {
    const [, year, month, day, hour = '12', minute = '00', second = '00'] = match
    return moment(`${year}-${month}-${day}`, `${hour}:${minute}:${second}`)
  }
  return null
}

function day(iso: string): string {
  return localDay(new Date(iso))
}

function shortDay(iso: string): string {
  const [year, month, date] = day(iso).split('-')
  return messages().format.numericDate(year, month, date)
}

function sheetEvent(kind: 'model_fixed' | 'added' | 'swap' | 'swap_returned', at: string, extra: string): string {
  return [kind, day(at), extra.slice(0, 300)].join(' · ')
}

function titleCase(word: string): string {
  return word.length <= 4 && word === word.toUpperCase() && !/^[A-Z]+$/.test(word) ? word : word.charAt(0).toUpperCase() + word.slice(1).toLowerCase()
}

export function complaintsFrom(reasons: string | null): Complaint[] {
  const words = plain(reasons ?? '')
  return COMPLAINT_WORDS.filter(([, pattern]) => pattern.test(words)).map(([complaint]) => complaint)
}

const GENERIC_WORDS = new Set(['notebook', 'dell', 'lenovo', 'apple', 'avell', 'asus', 'acer', 'samsung', 'positivo', 'modelo', 'nao', 'identificado', 'inc'])

export function modelWords(value: string | null): Set<string> {
  return new Set(
    plain(value ?? '')
      .split(' ')
      .filter((word) => !GENERIC_WORDS.has(word) && (/\d/.test(word) ? word.length >= 2 : word.length >= 3)),
  )
}

function sameModel(a: string | null, b: string | null, strict = false): boolean {
  const left = modelWords(a)
  const right = modelWords(b)
  if (left.size === 0 || right.size === 0) return !strict
  const digits = (words: Set<string>) => [...words].filter((word) => /\d/.test(word))
  const leftDigits = digits(left)
  const rightDigits = digits(right)
  if (leftDigits.length && rightDigits.length) return leftDigits.some((word) => rightDigits.includes(word))
  return [...left].some((word) => right.has(word))
}

function reader(sheet: Sheet) {
  const headers = sheet.headers.map(plain)
  const at = (...names: string[]) => headers.findIndex((header) => names.includes(header))
  return { headers, at, get: (row: Sheet['rows'][number], index: number) => (index >= 0 ? row.cells[index] : null) }
}

export function findSheets(sheets: Sheet[]): { people: Sheet; notebooks: Sheet; movements: Sheet | null } | null {
  const byName = (name: string) => sheets.find((sheet) => plain(sheet.name) === name)
  const people = byName('colaboradores')
  const notebooks = byName('notebooks')
  if (!people || !notebooks) return null
  const ok = (sheet: Sheet, needed: string[]) => needed.every((name) => sheet.headers.map(plain).includes(name))
  if (!ok(people, ['nome', 'e mail']) || !ok(notebooks, ['modelo', 'responsavel', 'status'])) return null
  const movements = byName('movimentacoes')
  return { people, notebooks, movements: movements && ok(movements, ['data', 'tipo', 'colaborador', 'item']) ? movements : null }
}

export class EquipmentImport {
  constructor(
    private readonly store: Store,
    private readonly inventory: Inventory,
    private readonly audit: Audit,
  ) {}

  async review(input: EquipmentInput): Promise<EquipmentReview> {
    return (await this.plan(input)).review
  }

  async commit(input: EquipmentInput, by: string): Promise<EquipmentResult> {
    const plan = await this.plan(input)
    const now = new Date().toISOString()
    const personIds = new Map<string, number>()
    const createdItems: { id: number; item: PlannedItem }[] = []
    let holdingsWritten = 0
    let peopleWritten = 0
    let importId = 0
    this.store.exec('BEGIN')
    try {
      importId = Number(
        this.store
          .prepare('INSERT INTO inventory_imports (file_name, sheet, created_by, created_at) VALUES (?, ?, ?, ?)')
          .run(input.fileName, input.sheets.map((sheet) => sheet.name).join(' · ').slice(0, 100), by, now).lastInsertRowid,
      )
      const personChange = this.store.prepare('INSERT INTO inventory_import_people (import_id, person_id, action, before) VALUES (?, ?, ?, ?)')
      for (const person of plan.people) {
        if (person.existing) {
          personIds.set(person.key, person.existing.id)
          const next = this.personUpdate(person, plan.decisions)
          if (Object.keys(next).length === 0) continue
          const before = Object.fromEntries(Object.keys(next).map((field) => [field, person.existing![field as keyof Person] ?? null]))
          const sets = Object.keys(next).map((field) => `${PERSON_COLUMNS[field as keyof typeof PERSON_COLUMNS]} = ?`)
          this.store.prepare(`UPDATE people SET ${sets.join(', ')} WHERE id = ?`).run(...Object.values(next), person.existing.id)
          personChange.run(importId, person.existing.id, 'updated', JSON.stringify({ before, after: next }))
          peopleWritten++
          continue
        }
        const id = Number(
          this.store
            .prepare('INSERT INTO people (name, email, area, role, status, last_day, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
            .run(person.name, person.email, person.area, person.role, person.left ? 'left' : 'active', person.left ? person.lastDay : null, now, by).lastInsertRowid,
        )
        personIds.set(person.key, id)
        personChange.run(importId, id, 'created', null)
        peopleWritten++
      }

      const itemChange = this.store.prepare('INSERT INTO inventory_import_changes (import_id, item_id, action, label, before) VALUES (?, ?, ?, ?, ?)')
      const holding = this.store.prepare(
        `INSERT INTO inventory_holdings (item_id, person_id, person_name, kind, started_at, ended_at, return_condition, given_by, received_by, origin)
         VALUES (?, ?, ?, 'delivery', ?, ?, ?, ?, ?, ?)`,
      )
      const nameOf = new Map(plan.people.map((person) => [person.key, person.existing?.name ?? person.name]))
      for (const item of plan.items) {
        if (item.target) {
          const values = this.fillValues(item)
          const before = await this.inventory.fillEmpty(item.target.id, values, by)
          const fields = Object.fromEntries(Object.entries(before).map(([field, value]) => [field, [value, values[field as keyof typeof values]]]))
          itemChange.run(importId, item.target.id, 'updated', item.title, JSON.stringify({ fields, handedTo: null }))
          continue
        }
        const holderId = item.holderKey ? (personIds.get(item.holderKey) ?? null) : null
        const id = Number(
          this.store
            .prepare(
              `INSERT INTO inventory_items (kind, tag, model, state, person_id, maker, cpu, memory_gb, storage_gb, os, year, complaints, review, origin_key, source, created_at, created_by, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'import', ?, ?, ?)`,
            )
            .run(
              item.kind,
              item.tag,
              item.title,
              item.state,
              holderId,
              item.maker,
              item.cpu,
              item.memoryGb,
              item.storageGb,
              item.os,
              item.year,
              item.complaints.length ? JSON.stringify(item.complaints) : null,
              item.review,
              item.key,
              now,
              by,
              now,
            ).lastInsertRowid,
        )
        for (const owned of item.holdings) {
          const personId = personIds.get(owned.personKey) ?? null
          holding.run(id, personId, nameOf.get(owned.personKey) ?? '', owned.startedAt, owned.endedAt, owned.endedAt ? 'ok' : null, by, owned.endedAt ? by : null, owned.origin)
          holdingsWritten++
        }
        itemChange.run(importId, id, 'created', item.title, null)
        createdItems.push({ id, item })
      }
      this.store.exec('COMMIT')
    } catch (error) {
      this.store.exec('ROLLBACK')
      throw uniqueViolation(error)
    }
    for (const { id, item } of createdItems) {
      await this.audit.record({ operator: by, pc: item.tag ?? item.title, itemId: id, action: 'inventory item created', detail: 'from the equipment control' })
      for (const note of item.notes) await this.audit.record({ operator: by, pc: item.tag ?? item.title, itemId: id, action: 'inventory item note', detail: note })
      for (const event of item.events) await this.audit.record({ operator: by, pc: item.tag ?? item.title, itemId: id, action: 'inventory item sheet event', detail: event })
    }
    await this.audit.record({
      operator: by,
      pc: input.fileName,
      action: 'inventory imported',
      detail: `${importId} · equipment control · ${peopleWritten} people · ${createdItems.length} new items · ${holdingsWritten} holdings`,
    })
    return { importId, people: peopleWritten, items: createdItems.length, holdings: holdingsWritten }
  }

  private personUpdate(person: SheetPerson, decisions: EquipmentInput['decisions']): Partial<Record<'area' | 'role' | 'status' | 'lastDay', string | null>> {
    const existing = person.existing!
    const next: Partial<Record<'area' | 'role' | 'status' | 'lastDay', string | null>> = {}
    if (person.role && !existing.role) next.role = person.role
    if (person.area && !existing.area) next.area = person.area
    if (person.area && existing.area && plain(person.area) !== plain(existing.area) && decisions.areas[person.key] === 'sheet') next.area = person.area
    if (person.left && existing.status !== 'left' && decisions.leaving[person.key] === 'sheet') {
      next.status = 'left'
      next.lastDay = person.lastDay
    }
    return next
  }

  private fillValues(item: PlannedItem): Partial<Record<'tag' | 'model' | 'maker' | 'cpu' | 'memory_gb' | 'storage_gb' | 'os' | 'year', string | number>> {
    const values: Partial<Record<'tag' | 'model' | 'maker' | 'cpu' | 'memory_gb' | 'storage_gb' | 'os' | 'year', string | number>> = {}
    if (item.tag) values.tag = item.tag
    values.model = item.title
    if (item.maker) values.maker = item.maker
    if (item.cpu) values.cpu = item.cpu
    if (item.memoryGb) values.memory_gb = item.memoryGb
    if (item.storageGb) values.storage_gb = item.storageGb
    if (item.os) values.os = item.os
    if (item.year) values.year = item.year
    return values
  }

  private async plan(input: EquipmentInput): Promise<Plan> {
    const found = findSheets(input.sheets)
    if (!found) throw new HttpError(400, 'this is not the equipment control spreadsheet')
    const rows: EquipmentRow[] = []
    const { items: panelItems } = await this.inventory.list()
    const byTag = new Map(panelItems.flatMap((item) => (item.tag ? [[item.tag.toUpperCase(), item] as const] : [])))
    const byOrigin = this.originKeys()
    const panelPeople = listAllPeople(this.store)
    const byEmail = new Map(panelPeople.flatMap((person) => (person.email ? [[person.email.toLowerCase(), person] as const] : [])))

    const people = this.readPeople(found.people, byEmail, rows, input.decisions)
    const byName = new Map<string, SheetPerson | null>()
    for (const person of people) {
      const name = plain(person.name)
      byName.set(name, byName.has(name) ? null : person)
    }
    const personOf = (value: Cell | undefined) => {
      const name = plain(text(value) ?? '')
      return name ? (byName.get(name) ?? null) : null
    }

    const movements = found.movements ? this.readMovements(found.movements) : []
    for (const move of movements) move.who = personOf(move.whoText)
    const baseline = movements.filter((move) => move.type === 'cadastro' && !move.who).map((move) => move.at)[0] ?? movements.map((move) => move.at).sort()[0] ?? new Date().toISOString()

    const ownLaptops = new Set<string>()
    const notebooks = this.readNotebooks(found.notebooks, personOf, input.decisions.personal, rows, ownLaptops)
    const peripherals = this.readPeripherals(people, movements, baseline)

    for (const notebook of notebooks) {
      const holder = notebook.holderKey
      if (holder) notebook.holdings.push({ personKey: holder, startedAt: baseline, endedAt: null, origin: 'survey' })
    }

    const heldBy = (personKey: string, words: string | null) =>
      notebooks.filter((notebook) => notebook.holderKey === personKey && (words === null || sameModel(words, notebook.title)))
    const usedReturns = new Set<number>()
    const pendingReturns: { move: Movement; candidates: PlannedItem[] }[] = []

    for (const move of movements) {
      const row = (outcome: EquipmentOutcome, need: EquipmentNeed | null = null) =>
        rows.push({ sheet: 'movements', line: move.line, title: `${move.typeText} · ${move.item}`, detail: [move.whoText, shortDay(move.at), move.detail].filter(Boolean).join(' · '), outcome, need, review: null })
      if (!move.who) {
        row(move.whoText ? { code: 'skipped', reason: 'unknown_person' } : { code: 'skipped', reason: 'system' })
        continue
      }
      const person = move.who
      const isNotebook = /^notebook\b/.test(plain(move.item)) || move.type === 'troca'
      if (move.type === 'desligamento') {
        row({ code: 'movement', effect: 'left', item: null })
        continue
      }
      if (!isNotebook) {
        const known = peripherals.some((item) => item.holdings.some((owned) => owned.personKey === person.key) && plain(item.title) === plain(move.item))
        row(known ? { code: 'movement', effect: move.type === 'devolucao' ? 'end' : 'start', item: move.item } : { code: 'skipped', reason: 'no_item' })
        continue
      }
      const words = move.item.replace(/^notebook\s+/i, '').replace(/\([A-Z]+-NOTE-\d+\)/i, '')
      if (move.type === 'entrega') {
        const target = heldBy(person.key, words)[0]
        if (!target) {
          row(ownLaptops.has(person.key) ? { code: 'personal' } : { code: 'skipped', reason: 'no_item' })
          continue
        }
        const open = target.holdings.find((owned) => owned.personKey === person.key && !owned.endedAt)
        if (open) {
          open.startedAt = move.at
          open.origin = 'sheet'
        }
        row({ code: 'movement', effect: 'start', item: target.title })
        continue
      }
      if (move.type === 'edicao' || move.type === 'cadastro') {
        const target = heldBy(person.key, words)[0] ?? heldBy(person.key, null)[0]
        if (!target) {
          row({ code: 'skipped', reason: 'no_item' })
          continue
        }
        const before = /^antes:\s*(.+)$/i.exec(move.detail ?? '')?.[1]
        target.events.push(sheetEvent(move.type === 'edicao' ? 'model_fixed' : 'added', move.at, move.type === 'edicao' ? (before ?? '') : ''))
        row({ code: 'movement', effect: 'note', item: target.title })
        continue
      }
      if (move.type === 'troca') {
        const [from, to] = move.item.split(/\s*(?:→|->)\s*/)
        const fresh = heldBy(person.key, to ?? null)[0]
        const old = notebooks.filter((notebook) => !notebook.holderKey && notebook !== fresh && sameModel(from ?? null, notebook.title, true))
        if (fresh) {
          const open = fresh.holdings.find((owned) => owned.personKey === person.key && !owned.endedAt)
          if (open && open.origin === 'survey') {
            open.startedAt = move.at
            open.origin = 'sheet'
          }
          fresh.events.push(sheetEvent('swap', move.at, [move.item, move.detail].filter(Boolean).join(' · ')))
        }
        if (old.length === 1) {
          old[0].holdings.push({ personKey: person.key, startedAt: baseline, endedAt: move.at, origin: 'survey' })
          old[0].events.push(sheetEvent('swap_returned', move.at, move.detail ?? ''))
        }
        row(fresh || old.length === 1 ? { code: 'movement', effect: 'end', item: old[0]?.title ?? fresh?.title ?? null } : { code: 'skipped', reason: 'no_item' })
        continue
      }
      if (move.type === 'devolucao') {
        const tag = /\b[A-Z]+-NOTE-\d+/i.exec(move.item)?.[0]?.toUpperCase()
        const byOwnTag = tag ? notebooks.filter((notebook) => notebook.tag === tag) : []
        const redelivered = new Set(
          movements
            .filter((other) => other.type === 'entrega' && other.at >= move.at && other.who && other.who !== person && plain(other.detail ?? '').includes('reserva'))
            .flatMap((other) => heldBy(other.who!.key, other.item.replace(/^notebook\s+/i, ''))),
        )
        const candidates = byOwnTag.length
          ? byOwnTag
          : notebooks.filter((notebook) => sameModel(words, notebook.title, true) && (redelivered.has(notebook) || (!notebook.holderKey && notebook.state === 'in_stock')))
        pendingReturns.push({ move, candidates })
        continue
      }
      row({ code: 'skipped', reason: 'no_item' })
    }

    const assigned = new Map<number, PlannedItem>()
    const assign = (line: number, notebook: PlannedItem | undefined) => {
      if (!notebook || usedReturns.has(notebook.line)) return
      usedReturns.add(notebook.line)
      assigned.set(line, notebook)
    }
    for (const { move, candidates } of pendingReturns) {
      const chosen = input.decisions.returns[String(move.line)]
      if (chosen !== undefined) assign(move.line, candidates.find((candidate) => candidate.line === chosen))
    }
    for (const { move, candidates } of pendingReturns) {
      if (assigned.has(move.line)) continue
      const open = candidates.filter((candidate) => !usedReturns.has(candidate.line))
      if (open.length === 1) assign(move.line, open[0])
    }
    for (const { move, candidates } of pendingReturns) {
      const chosen = assigned.get(move.line)
      const holderName = (key: string | null) => (key ? (people.find((person) => person.key === key)?.name ?? null) : null)
      const need: EquipmentNeed | null =
        candidates.length > 1
          ? {
              code: 'return',
              key: String(move.line),
              candidates: candidates.map((candidate) => ({ line: candidate.line, title: candidate.title, holder: holderName(candidate.holderKey) })),
              choice: chosen?.line ?? null,
            }
          : null
      if (chosen) chosen.holdings.push({ personKey: move.who!.key, startedAt: baseline, endedAt: move.at, origin: 'survey' })
      rows.push({
        sheet: 'movements',
        line: move.line,
        title: `${move.typeText} · ${move.item}`,
        detail: [move.whoText, shortDay(move.at), move.detail].filter(Boolean).join(' · '),
        outcome: chosen || candidates.length ? { code: 'movement', effect: 'end', item: chosen?.title ?? null } : { code: 'skipped', reason: 'no_item' },
        need,
        review: null,
      })
    }

    const items = [...notebooks, ...peripherals]
    for (const item of items) {
      item.holdings.sort((a, b) => a.startedAt.localeCompare(b.startedAt))
      const open = item.holdings.find((owned) => !owned.endedAt)
      for (const owned of item.holdings) if (open && owned.endedAt && owned.endedAt > open.startedAt) open.startedAt = owned.endedAt
      const existing = (item.tag ? byTag.get(item.tag) : undefined) ?? byOrigin.get(item.key)
      if (existing) item.target = existing
    }

    for (const notebook of notebooks) {
      const holder = notebook.holderKey ? people.find((person) => person.key === notebook.holderKey) : undefined
      let need: EquipmentNeed | null = null
      if (!notebook.target && holder?.existing) {
        const own = panelItems.filter((item) => item.kind === 'computer' && item.person?.id === holder.existing!.id && item.state !== 'disposed' && sameModel(item.model, notebook.title))
        const choice = input.decisions.links[String(notebook.line)] ?? null
        if (own.length === 1) {
          need = { code: 'link', key: String(notebook.line), item: { id: own[0].id, title: own[0].model ?? own[0].device?.name ?? `#${own[0].id}`, device: own[0].device?.name ?? null }, choice }
          if (choice === 'link') notebook.target = own[0]
        }
      }
      const open = notebook.holdings.find((owned) => !owned.endedAt)
      const replacement = replacementOf({ purchasedOn: null, year: notebook.year, memoryGb: notebook.memoryGb, storageGb: notebook.storageGb, os: notebook.os, complaints: notebook.complaints })
      rows.push({
        sheet: 'notebooks',
        line: notebook.line,
        title: notebook.title,
        detail: [notebook.tag, notebook.cpu, notebook.memoryGb ? `${notebook.memoryGb} GB` : null, notebook.storageGb ? `${notebook.storageGb} GB` : null, notebook.year, holder?.name].filter(Boolean).join(' · '),
        outcome: {
          code: notebook.target ? 'notebook_existing' : 'notebook_new',
          holder: holder?.existing?.name ?? holder?.name ?? null,
          since: open?.startedAt ?? null,
          survey: open?.origin === 'survey',
          state: notebook.state,
          replacement: IN_USE.has(notebook.state) ? replacement : null,
          sheet: notebook.sheetScore,
        },
        need,
        review: notebook.review,
      })
    }

    for (const peripheral of peripherals) {
      const open = peripheral.holdings.find((owned) => !owned.endedAt)
      const last = peripheral.holdings.at(-1)
      const holder = people.find((person) => person.key === (open ?? last)?.personKey)
      rows.push({
        sheet: 'peripherals',
        line: peripheral.line,
        title: peripheral.title,
        detail: holder?.name ?? null,
        outcome: { code: 'peripheral_new', holder: holder?.existing?.name ?? holder?.name ?? null, since: (open ?? last)?.startedAt ?? null, returnedOn: open ? null : (last?.endedAt ?? null), survey: (open ?? last)?.origin === 'survey' },
        need: null,
        review: null,
      })
    }

    for (const person of people) {
      const owned = items.filter((item) => item.holderKey === person.key).length
      const row = rows.find((candidate) => candidate.sheet === 'people' && candidate.line === person.line)
      if (row && (row.outcome.code === 'person_new' || row.outcome.code === 'person_existing')) row.outcome.items = owned
    }

    const compared = rows.flatMap((row) =>
      (row.outcome.code === 'notebook_new' || row.outcome.code === 'notebook_existing') && row.outcome.replacement && row.outcome.sheet.band
        ? [{ line: row.line, title: row.title, sheet: row.outcome.sheet, panel: row.outcome.replacement }]
        : [],
    )
    const changed = compared.filter((entry) => entry.panel.band !== entry.sheet.band)

    const needs = rows.filter((row) => row.need && row.need.choice === null)
    const holdings = items.filter((item) => !item.target).flatMap((item) => item.holdings)
    return {
      people,
      items,
      decisions: input.decisions,
      review: {
        rows: rows.sort((a, b) => SHEET_ORDER.indexOf(a.sheet) - SHEET_ORDER.indexOf(b.sheet) || a.line - b.line),
        totals: {
          people: {
            created: people.filter((person) => !person.existing).length,
            left: people.filter((person) => !person.existing && person.left).length,
            existing: people.filter((person) => person.existing).length,
          },
          items: {
            notebooks: notebooks.filter((item) => !item.target).length,
            peripherals: peripherals.filter((item) => !item.target).length,
            existing: items.filter((item) => item.target).length,
          },
          holdings: { open: holdings.filter((owned) => !owned.endedAt).length, closed: holdings.filter((owned) => owned.endedAt).length },
          notes: items.filter((item) => !item.target).reduce((sum, item) => sum + item.notes.length + item.events.length, 0),
          personal: rows.filter((row) => row.sheet === 'notebooks' && row.outcome.code === 'personal').length,
          review: notebooks.filter((item) => item.review).length,
          need: needs.length,
          skipped: rows.filter((row) => row.outcome.code === 'skipped').length,
        },
        score: { compared: compared.length, same: compared.length - changed.length, changed },
      },
    }
  }

  private originKeys(): Map<string, InventoryItem> {
    const rows = this.store.prepare('SELECT id, origin_key FROM inventory_items WHERE origin_key IS NOT NULL').all() as { id: number; origin_key: string }[]
    return new Map(rows.map((row) => [row.origin_key, { id: row.id } as InventoryItem]))
  }

  private readPeople(sheet: Sheet, byEmail: Map<string, Person>, rows: EquipmentRow[], decisions: EquipmentInput['decisions']): SheetPerson[] {
    const { headers, at, get } = reader(sheet)
    const name = at('nome')
    const email = at('e mail', 'email')
    const area = at('area')
    const role = at('cargo')
    const status = at('status')
    const lastDay = at('data desligamento')
    const kinds = headers.flatMap((header, index) => (PEOPLE_FIELDS.has(header) || !header ? [] : [{ index, label: sheet.headers[index].trim() }]))
    const peripheralColumns = kinds.filter(({ index }) => sheet.rows.every((row) => /^\d{0,2}$/.test(text(row.cells[index]) ?? '')))
    const seen = new Set<string>()
    const people: SheetPerson[] = []
    for (const row of sheet.rows) {
      const fullName = text(get(row, name))
      const mail = text(get(row, email))?.toLowerCase().replace(/\s/g, '') ?? null
      if (!fullName) {
        rows.push({ sheet: 'people', line: row.line, title: mail ?? '—', detail: null, outcome: { code: 'skipped', reason: 'no_name' }, need: null, review: null })
        continue
      }
      const key = mail ?? `line:${row.line}`
      if (seen.has(key)) {
        rows.push({ sheet: 'people', line: row.line, title: fullName, detail: mail, outcome: { code: 'skipped', reason: 'duplicate_email' }, need: null, review: null })
        continue
      }
      seen.add(key)
      const left = /deslig|saiu|inativ/.test(plain(text(get(row, status)) ?? ''))
      const departure = sheetMoment(get(row, lastDay))
      const peripherals = new Map<string, number>()
      for (const { index, label } of peripheralColumns) {
        const count = Number(text(row.cells[index]) ?? 0)
        if (count > 0) peripherals.set(label, count)
      }
      const existing = mail ? (byEmail.get(mail) ?? null) : null
      const person: SheetPerson = {
        line: row.line,
        key,
        name: fullName.slice(0, 120),
        email: mail && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(mail) ? mail.slice(0, 200) : null,
        area: text(get(row, area))?.slice(0, 80) ?? null,
        role: text(get(row, role))?.slice(0, 120) ?? null,
        left,
        lastDay: departure ? day(departure) : null,
        peripherals,
        existing,
      }
      people.push(person)
      let need: EquipmentNeed | null = null
      if (existing && person.area && existing.area && plain(person.area) !== plain(existing.area)) need = { code: 'area', key, panel: existing.area, sheet: person.area, choice: decisions.areas[key] ?? null }
      if (existing && left && existing.status !== 'left') need = { code: 'leaving', key, choice: decisions.leaving[key] ?? null }
      rows.push({
        sheet: 'people',
        line: row.line,
        title: existing?.name ?? person.name,
        detail: [person.role, person.area].filter(Boolean).join(' · ') || null,
        outcome: existing
          ? { code: 'person_existing', fills: [...(person.role && !existing.role ? ['role' as const] : []), ...(person.area && !existing.area ? ['area' as const] : [])], items: 0 }
          : { code: 'person_new', left, items: 0 },
        need,
        review: null,
      })
    }
    return people
  }

  private readNotebooks(
    sheet: Sheet,
    personOf: (value: Cell | undefined) => SheetPerson | null,
    personal: 'skip' | 'include',
    rows: EquipmentRow[],
    ownLaptops: Set<string>,
  ): PlannedItem[] {
    const { at, get } = reader(sheet)
    const columns = {
      tag: at('patrimonio'),
      maker: at('fabricante'),
      model: at('modelo'),
      cpu: at('processador'),
      memory: at('ram', 'memoria'),
      storage: at('armazenamento', 'disco'),
      os: at('sistema'),
      year: at('ano'),
      state: at('status'),
      holder: at('responsavel'),
      band: at('prioridade'),
      score: at('pontuacao'),
      reasons: at('motivos'),
      review: at('revisar'),
      note: at('observacoes', 'observacao', 'obs'),
    }
    const counts = new Map<string, number>()
    const notebooks: PlannedItem[] = []
    for (const row of sheet.rows) {
      const value = (index: number) => text(get(row, index))
      const makerText = value(columns.maker)
      const modelText = value(columns.model)
      if (!makerText && !modelText) continue
      const maker = makerText && !/^notebook\b/i.test(makerText) ? makerText.split(/\s+/).map(titleCase).join(' ') : null
      const model = modelText ?? makerText ?? ''
      const title = (maker && !plain(model).startsWith(plain(maker)) ? `${maker} ${model}` : model).slice(0, 120)
      const note = value(columns.note)
      const holderText = value(columns.holder)
      const holder = personOf(get(row, columns.holder))
      if (PERSONAL.test(plain([makerText, modelText, note].filter(Boolean).join(' '))) && personal === 'skip') {
        if (holder) ownLaptops.add(holder.key)
        rows.push({ sheet: 'notebooks', line: row.line, title, detail: holder?.name ?? holderText, outcome: { code: 'personal' }, need: null, review: null })
        continue
      }
      if (holderText && !holder) {
        rows.push({ sheet: 'notebooks', line: row.line, title, detail: holderText, outcome: { code: 'skipped', reason: 'unknown_person' }, need: null, review: null })
        continue
      }
      const sheetState = plain(value(columns.state) ?? '')
      let state: ItemState = /manut|consert|reparo|assist/.test(sheetState)
        ? 'in_repair'
        : /descart|baixa|doad|vendid/.test(sheetState)
          ? 'disposed'
          : /perdid|roubad|furtad/.test(sheetState)
            ? 'lost'
            : holder
              ? 'in_use'
              : 'in_stock'
      if (state === 'in_use' && holder?.left) state = 'to_collect'
      const tag = parseTag(value(columns.tag) ?? '')
      const base = `controle:notebook:${tag ?? `${holder?.key ?? 'estoque'}:${plain(title)}`}`
      const seen = (counts.get(base) ?? 0) + 1
      counts.set(base, seen)
      const scoreText = value(columns.score)
      notebooks.push({
        key: seen > 1 ? `${base}:${seen}` : base,
        line: row.line,
        sheet: 'notebooks',
        kind: 'computer',
        title,
        tag,
        maker,
        cpu: value(columns.cpu)?.slice(0, 80) ?? null,
        memoryGb: sizeGb(get(row, columns.memory)),
        storageGb: sizeGb(get(row, columns.storage)),
        os: value(columns.os)?.slice(0, 60) ?? null,
        year: yearOf(get(row, columns.year)),
        complaints: complaintsFrom(value(columns.reasons)),
        review: /\bsim\b|^s$|^x$/.test(plain(value(columns.review) ?? '')) ? 'flagged' : /nao identificado/.test(plain(model)) ? 'unknown_model' : null,
        state,
        holderKey: holder && (state === 'in_use' || state === 'to_collect') ? holder.key : null,
        holdings: [],
        notes: note ? [note.slice(0, 400)] : [],
        events: [],
        target: null,
        sheetScore: { score: scoreText !== null && /^\d+$/.test(scoreText) ? Number(scoreText) : null, band: BANDS[plain(value(columns.band) ?? '')] ?? null },
        survey: true,
      })
    }
    return notebooks
  }

  private readPeripherals(people: SheetPerson[], movements: Movement[], baseline: string): PlannedItem[] {
    const items: PlannedItem[] = []
    const kindOf = (label: string): ItemKind => (/monitor/.test(plain(label)) ? 'monitor' : 'peripheral')
    const labels = new Set(people.flatMap((person) => [...person.peripherals.keys()]))
    for (const move of movements) if (move.who && (move.type === 'entrega' || move.type === 'devolucao') && !/^notebook\b/.test(plain(move.item))) labels.add(move.item)
    const byLabel = new Map([...labels].map((label) => [plain(label), label]))
    for (const person of people) {
      for (const [key, label] of byLabel) {
        const moves = movements.filter((move) => move.who === person && plain(move.item) === key && (move.type === 'entrega' || move.type === 'devolucao'))
        const wanted = person.peripherals.get(label) ?? [...person.peripherals].find(([name]) => plain(name) === key)?.[1] ?? 0
        if (moves.length === 0 && wanted === 0) continue
        const holdings: Holding[] = []
        for (const move of moves) {
          if (move.type === 'entrega') holdings.push({ personKey: person.key, startedAt: move.at, endedAt: null, origin: 'sheet' })
          else {
            const open = holdings.find((owned) => !owned.endedAt)
            if (open) open.endedAt = move.at
            else holdings.push({ personKey: person.key, startedAt: baseline, endedAt: move.at, origin: 'survey' })
          }
        }
        while (holdings.filter((owned) => !owned.endedAt).length < wanted) holdings.push({ personKey: person.key, startedAt: baseline, endedAt: null, origin: 'survey' })
        holdings.forEach((owned, index) => {
          const finished = owned.endedAt !== null
          items.push({
            key: `controle:periferico:${person.key}:${key}:${index + 1}`,
            line: person.line,
            sheet: 'peripherals',
            kind: kindOf(label),
            title: label.slice(0, 120),
            tag: null,
            maker: null,
            cpu: null,
            memoryGb: null,
            storageGb: null,
            os: null,
            year: null,
            complaints: [],
            review: null,
            state: finished ? 'in_stock' : person.left ? 'to_collect' : 'in_use',
            holderKey: finished ? null : person.key,
            holdings: [owned],
            notes: [],
            events: [],
            target: null,
            sheetScore: { score: null, band: null },
            survey: owned.origin === 'survey',
          })
        })
      }
    }
    return items
  }

  private readMovements(sheet: Sheet): Movement[] {
    const { at, get } = reader(sheet)
    const columns = { at: at('data'), type: at('tipo'), who: at('colaborador'), item: at('item'), detail: at('detalhe') }
    return sheet.rows
      .flatMap((row) => {
        const when = sheetMoment(get(row, columns.at))
        const typeText = text(get(row, columns.type)) ?? ''
        if (!when || !typeText) return []
        return [
          {
            line: row.line,
            at: when,
            type: plain(typeText).split(' ')[0] as MovementType,
            typeText,
            whoText: text(get(row, columns.who)),
            who: null as SheetPerson | null,
            item: text(get(row, columns.item)) ?? '',
            detail: text(get(row, columns.detail)),
          },
        ]
      })
      .sort((a, b) => a.at.localeCompare(b.at) || a.line - b.line)
  }
}

type MovementType = 'entrega' | 'devolucao' | 'troca' | 'edicao' | 'cadastro' | 'desligamento'

type Movement = { line: number; at: string; type: MovementType; typeText: string; whoText: string | null; who: SheetPerson | null; item: string; detail: string | null }

const IN_USE = new Set<ItemState>(['in_use', 'on_loan', 'to_collect'])
const SHEET_ORDER: EquipmentSheet[] = ['people', 'notebooks', 'peripherals', 'movements']
const PERSON_COLUMNS = { area: 'area', role: 'role', status: 'status', lastDay: 'last_day' } as const

function uniqueViolation(error: unknown): unknown {
  const message = error instanceof Error ? error.message : ''
  if (message.includes('inventory_items.tag')) return new HttpError(409, 'a patrimônio in the spreadsheet is already used by another item')
  if (message.includes('people.email')) return new HttpError(409, 'an email in the spreadsheet is already used by another person')
  return error
}

