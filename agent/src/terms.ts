import { z } from 'zod'
import { HttpError } from './api/http.ts'
import type { HandOverEvent } from './api/inventory.ts'
import { nameResolver } from './api/overview.ts'
import type { Audit } from './audit.ts'
import { companyLegalName, companyName, messages } from './i18n.ts'
import { textPdf } from './pdf.ts'
import type { Store } from './store.ts'
import { localDay, timeZone } from './zone.ts'

const REMIND_AFTER_MS = 2 * 24 * 60 * 60_000
const SETTINGS_KEY = 'terms'
const SYSTEM_ACTOR = 'painel'

export const termSettingsInput = z.object({ enabled: z.boolean(), summary: z.string().trim().min(20).max(600), body: z.string().trim().min(20).max(8000) })

export type TermSettings = z.infer<typeof termSettingsInput> & { version: number; draft: boolean; updatedAt: string | null; updatedBy: string | null; updatedByName: string | null }

export function defaultTerms(): TermSettings {
  const { terms } = messages()
  return {
    enabled: false,
    version: 1,
    draft: true,
    summary: terms.summary(companyName()),
    body: terms.body(companyLegalName()).join('\n'),
    updatedAt: null,
    updatedBy: null,
    updatedByName: null,
  }
}

export type TermKind = 'delivery' | 'return'
export type TermStatus = 'not_sent' | 'pending' | 'accepted' | 'problem' | 'sent'

export type Term = {
  id: number
  itemId: number
  holdingId: number
  personId: number
  personName: string
  kind: TermKind
  itemLabel: string
  version: number
  summary: string
  body: string
  givenBy: string
  givenByName: string
  returnCondition: 'ok' | 'damaged' | null
  returnNote: string | null
  status: TermStatus
  slackUser: string | null
  slackChannel: string | null
  slackTs: string | null
  createdAt: string
  remindedAt: string | null
  answeredAt: string | null
}

export type LoanDue = { holdingId: number; itemId: number; itemLabel: string; personId: number; personName: string; dueOn: string }

export type SentMessage = { user: string; channel: string; ts: string }

export type TermNotifier = {
  send(term: Term): Promise<SentMessage | null>
  remind(term: Term): Promise<void>
  answered(term: Term): Promise<void>
  loanDue(loan: LoanDue): Promise<boolean>
  problem(term: Term): Promise<void>
}

type TermRow = {
  id: number
  item_id: number
  holding_id: number
  person_id: number
  person_name: string
  kind: TermKind
  item_label: string
  version: number
  summary: string
  body: string
  given_by: string
  return_condition: 'ok' | 'damaged' | null
  return_note: string | null
  status: TermStatus
  slack_user: string | null
  slack_channel: string | null
  slack_ts: string | null
  created_at: string
  reminded_at: string | null
  answered_at: string | null
}

export function localClock(iso: string): string {
  const { format } = messages()
  return new Intl.DateTimeFormat(format.intl, { timeZone: timeZone(), ...format.clock }).format(new Date(iso))
}

export function localStamp(iso: string): { day: string; time: string } {
  return {
    day: new Intl.DateTimeFormat(messages().format.intl, { timeZone: timeZone(), day: '2-digit', month: '2-digit', year: 'numeric' }).format(new Date(iso)),
    time: localClock(iso),
  }
}

function dayBefore(day: string): string {
  const date = new Date(`${day}T12:00:00Z`)
  date.setUTCDate(date.getUTCDate() - 1)
  return date.toISOString().slice(0, 10)
}

export class Terms {
  notifier: TermNotifier | null = null

  constructor(
    private readonly store: Store,
    private readonly audit: Audit,
    private readonly now: () => Date = () => new Date(),
  ) {}

  settings(): TermSettings {
    const row = this.store.prepare('SELECT value, updated_at, updated_by FROM settings WHERE key = ?').get(SETTINGS_KEY) as
      { value: string; updated_at: string; updated_by: string } | undefined
    const defaults = defaultTerms()
    if (!row) return defaults
    const parsed = termSettingsInput.extend({ version: z.number().int().positive() }).safeParse(JSON.parse(row.value))
    if (!parsed.success) return defaults
    return {
      ...parsed.data,
      draft: parsed.data.summary === defaults.summary && parsed.data.body === defaults.body,
      updatedAt: row.updated_at,
      updatedBy: row.updated_by,
      updatedByName: nameResolver(this.store)(row.updated_by),
    }
  }

  save(input: z.infer<typeof termSettingsInput>, by: string): TermSettings {
    const current = this.settings()
    const changed = current.summary !== input.summary || current.body !== input.body
    const version = changed ? current.version + 1 : current.version
    this.store
      .prepare(
        'INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by',
      )
      .run(SETTINGS_KEY, JSON.stringify({ ...input, version }), this.now().toISOString(), by)
    return this.settings()
  }

  async handOver(event: HandOverEvent): Promise<void> {
    const settings = this.settings()
    if (!settings.enabled) return
    if (event.returned) {
      const id = this.insert(event, 'return', event.returned, settings)
      await this.send(id, 'sent')
    }
    if (event.given) {
      const id = this.insert(event, 'delivery', event.given, settings)
      await this.send(id, 'pending')
    }
  }

  get(id: number): Term {
    const row = this.store.prepare('SELECT * FROM inventory_terms WHERE id = ?').get(id) as TermRow | undefined
    if (!row) throw new HttpError(404, 'term not found')
    return this.view(row)
  }

  forItem(itemId: number): Term[] {
    return (this.store.prepare('SELECT * FROM inventory_terms WHERE item_id = ? ORDER BY id DESC').all(itemId) as TermRow[]).map((row) => this.view(row))
  }

  pendingItems(): Set<number> {
    const rows = this.store
      .prepare(
        `SELECT t.item_id FROM inventory_terms t JOIN inventory_holdings h ON h.id = t.holding_id
         WHERE t.kind = 'delivery' AND t.status = 'pending' AND h.ended_at IS NULL`,
      )
      .all() as { item_id: number }[]
    return new Set(rows.map((row) => row.item_id))
  }

  async accept(id: number, slackUser: string): Promise<Term> {
    const term = this.answerable(id, slackUser)
    if (term.status !== 'pending') return term
    const at = this.now().toISOString()
    this.store.prepare("UPDATE inventory_terms SET status = 'accepted', answered_at = ? WHERE id = ?").run(at, id)
    await this.audit.record({ operator: `<@${slackUser}>`, pc: term.itemLabel, itemId: term.itemId, action: 'inventory term accepted', detail: `version ${term.version}` })
    return this.answered(id)
  }

  async report(id: number, slackUser: string): Promise<Term> {
    const term = this.answerable(id, slackUser)
    if (term.status !== 'pending') return term
    this.store.prepare("UPDATE inventory_terms SET status = 'problem', answered_at = ? WHERE id = ?").run(this.now().toISOString(), id)
    await this.audit.record({ operator: `<@${slackUser}>`, pc: term.itemLabel, itemId: term.itemId, action: 'inventory term problem', detail: `version ${term.version}` })
    const answered = await this.answered(id)
    await this.notifier?.problem(answered).catch((error: unknown) => console.error('term problem alert failed', id, error))
    return answered
  }

  async tick(): Promise<void> {
    if (!this.notifier || !this.settings().enabled) return
    const now = this.now()
    const due = this.store
      .prepare("SELECT * FROM inventory_terms WHERE kind = 'delivery' AND status = 'pending' AND reminded_at IS NULL AND created_at <= ?")
      .all(new Date(now.getTime() - REMIND_AFTER_MS).toISOString()) as TermRow[]
    for (const row of due) {
      this.store.prepare('UPDATE inventory_terms SET reminded_at = ? WHERE id = ?').run(now.toISOString(), row.id)
      await this.notifier.remind(this.view(row)).catch((error: unknown) => console.error('term reminder failed', row.id, error))
    }
    const today = localDay(now)
    const loans = this.store
      .prepare(
        `SELECT h.id, h.item_id, h.person_id, h.person_name, h.due_on, i.tag, i.model, i.serial
         FROM inventory_holdings h JOIN inventory_items i ON i.id = h.item_id
         WHERE h.kind = 'loan' AND h.ended_at IS NULL AND h.due_on IS NOT NULL AND h.due_reminded_at IS NULL AND h.person_id IS NOT NULL`,
      )
      .all() as { id: number; item_id: number; person_id: number; person_name: string; due_on: string; tag: string | null; model: string | null; serial: string | null }[]
    for (const loan of loans) {
      if (today < dayBefore(loan.due_on) || today > loan.due_on) continue
      this.store.prepare('UPDATE inventory_holdings SET due_reminded_at = ? WHERE id = ?').run(now.toISOString(), loan.id)
      const itemLabel = [loan.tag, loan.model].filter(Boolean).join(' · ') || `item ${loan.item_id}`
      await this.notifier
        .loanDue({ holdingId: loan.id, itemId: loan.item_id, itemLabel, personId: loan.person_id, personName: loan.person_name, dueOn: loan.due_on })
        .catch((error: unknown) => console.error('loan reminder failed', loan.id, error))
    }
  }

  pdf(id: number): { name: string; data: Buffer } {
    const term = this.get(id)
    if (term.kind === 'delivery' && term.status !== 'accepted') throw new HttpError(409, 'the term was not accepted')
    if (term.kind === 'return' && term.status !== 'sent') throw new HttpError(409, 'the receipt was not sent')
    const slug = `${term.itemLabel.split(' · ')[0]}-${term.personName}`
      .normalize('NFD')
      .replace(/\p{M}/gu, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
    const text = messages().terms
    const created = localStamp(term.createdAt)
    const zone = text.zoneLabel(timeZone())
    if (term.kind === 'return') {
      const condition = term.returnCondition === 'damaged' ? text.conditionDamaged(term.returnNote ?? '') : text.conditionOk
      return {
        name: text.receiptFile(slug),
        data: textPdf(text.receiptTitle, [
          text.pdfItem(term.itemLabel),
          text.pdfPerson(term.personName),
          text.pdfReturned(created.day, created.time, zone, term.givenByName, condition),
          text.pdfReleased,
        ]),
      }
    }
    const accepted = localStamp(term.answeredAt!)
    return {
      name: text.termFile(slug),
      data: textPdf(text.title, [
        text.pdfItem(term.itemLabel),
        text.pdfPerson(term.personName),
        text.pdfDelivered(term.givenByName, created.day),
        term.body,
        text.pdfAccepted(term.personName, accepted.day, accepted.time, zone, term.version),
      ]),
    }
  }

  private answerable(id: number, slackUser: string): Term {
    const term = this.get(id)
    if (term.kind !== 'delivery' || term.slackUser !== slackUser) throw new HttpError(403, 'this term is for someone else')
    return term
  }

  private async answered(id: number): Promise<Term> {
    const term = this.get(id)
    await this.notifier?.answered(term).catch((error: unknown) => console.error('term update failed', id, error))
    return term
  }

  private insert(
    event: HandOverEvent,
    kind: TermKind,
    holder: { holdingId: number; personId: number; personName: string; condition?: 'ok' | 'damaged' | null; note?: string | null },
    settings: TermSettings,
  ): number {
    const { lastInsertRowid } = this.store
      .prepare(
        `INSERT INTO inventory_terms (item_id, holding_id, person_id, person_name, kind, item_label, version, summary, body, given_by, return_condition, return_note, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'not_sent', ?)`,
      )
      .run(
        event.itemId,
        holder.holdingId,
        holder.personId,
        holder.personName,
        kind,
        event.label,
        settings.version,
        settings.summary,
        settings.body,
        event.by,
        holder.condition ?? null,
        holder.note ?? null,
        this.now().toISOString(),
      )
    return Number(lastInsertRowid)
  }

  private async send(id: number, status: 'pending' | 'sent'): Promise<void> {
    const message = await this.notifier?.send(this.get(id)).catch((error: unknown) => {
      console.error('term message failed', id, error)
      return null
    })
    if (!message) return
    this.store
      .prepare('UPDATE inventory_terms SET status = ?, slack_user = ?, slack_channel = ?, slack_ts = ? WHERE id = ?')
      .run(status, message.user, message.channel, message.ts, id)
    const term = this.get(id)
    await this.audit.record({
      operator: SYSTEM_ACTOR,
      pc: term.itemLabel,
      itemId: term.itemId,
      action: term.kind === 'delivery' ? 'inventory term sent' : 'inventory receipt sent',
      detail: term.personName,
    })
  }

  private view(row: TermRow): Term {
    return {
      id: row.id,
      itemId: row.item_id,
      holdingId: row.holding_id,
      personId: row.person_id,
      personName: row.person_name,
      kind: row.kind,
      itemLabel: row.item_label,
      version: row.version,
      summary: row.summary,
      body: row.body,
      givenBy: row.given_by,
      givenByName: nameResolver(this.store)(row.given_by) ?? row.given_by,
      returnCondition: row.return_condition,
      returnNote: row.return_note,
      status: row.status,
      slackUser: row.slack_user,
      slackChannel: row.slack_channel,
      slackTs: row.slack_ts,
      createdAt: row.created_at,
      remindedAt: row.reminded_at,
      answeredAt: row.answered_at,
    }
  }
}
