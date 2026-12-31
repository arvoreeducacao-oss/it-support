import crypto from 'node:crypto'
import type { Store } from '../store.ts'
import { HttpError } from './http.ts'
import type { Job } from './jobs.ts'

export type ApprovalRequest = { pc: string; deviceId: string; command: string; reason: string }

export type Decision = { approved: boolean; by?: string }

export type ApprovalOrigin = { source: 'panel' | 'slack'; job?: Job }

export type PendingApprovalView = {
  id: string
  deviceId: string | null
  deviceName: string
  command: string
  reason: string
  requestedBy: string
  createdAt: string
  jobId: string | null
}

type ApprovalRow = {
  id: string
  device_id: string | null
  device_name: string
  command: string
  reason: string
  requested_by: string
  created_at: string
}

type Waiter = { resolve: (decision: Decision) => void; job?: Job }

export type ApprovalListener = {
  requested?: (approval: PendingApprovalView) => void | Promise<void>
  decided?: (approval: PendingApprovalView, decision: Required<Decision>) => void | Promise<void>
}

const SLACK_MENTION = /^<@([A-Z0-9]+)>$/
const SLACK_ID = /^[UW][A-Z0-9]+$/

export class Approvals {
  private waiting = new Map<string, Waiter>()
  private listeners: ApprovalListener[] = []

  constructor(
    private readonly store: Store,
    private readonly forbidSelfApproval = process.env.APPROVAL_FORBID_SELF === 'true',
  ) {
    store.prepare("UPDATE approvals SET status = 'expired' WHERE status = 'pending'").run()
  }

  listen(listener: ApprovalListener): void {
    this.listeners.push(listener)
  }

  request(request: ApprovalRequest, requestedBy: string, origin: ApprovalOrigin): Promise<Decision> {
    const id = crypto.randomUUID()
    const createdAt = new Date().toISOString()
    this.store
      .prepare(
        "INSERT INTO approvals (id, source, device_id, device_name, command, reason, requested_by, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)",
      )
      .run(id, origin.source, request.deviceId, request.pc, request.command, request.reason, requestedBy, createdAt)
    if (origin.job) {
      origin.job.approval = { id, deviceId: request.deviceId, deviceName: request.pc, command: request.command, reason: request.reason, requestedAt: createdAt }
      origin.job.status = 'waiting'
    }
    const decision = new Promise<Decision>((resolve) => this.waiting.set(id, { resolve, job: origin.job }))
    const view = this.view(id)
    if (view) this.emit((listener) => listener.requested?.(view))
    return decision
  }

  decide(id: string, approved: boolean, by: string): PendingApprovalView {
    const waiter = this.waiting.get(id)
    const view = this.view(id)
    if (!waiter || !view) throw new HttpError(409, 'this request is already closed')
    if (approved && this.forbidSelfApproval && this.sameActor(view.requestedBy, by)) throw new HttpError(403, 'whoever asked for this command cannot approve it')
    this.waiting.delete(id)
    this.store
      .prepare("UPDATE approvals SET status = ?, decided_by = ?, decided_at = ? WHERE id = ? AND status = 'pending'")
      .run(approved ? 'approved' : 'rejected', by, new Date().toISOString(), id)
    if (waiter.job) {
      waiter.job.approval = null
      waiter.job.status = 'running'
    }
    waiter.resolve({ approved, by })
    this.emit((listener) => listener.decided?.(view, { approved, by }))
    return view
  }

  pending(): PendingApprovalView[] {
    const rows = this.store.prepare("SELECT * FROM approvals WHERE status = 'pending' ORDER BY created_at").all() as ApprovalRow[]
    return rows.filter((row) => this.waiting.has(row.id)).map((row) => this.toView(row))
  }

  sameActor(a: string, b: string): boolean {
    const mine = this.identities(a)
    return [...this.identities(b)].some((identity) => mine.has(identity))
  }

  private identities(who: string): Set<string> {
    const raw = who.trim()
    const slackId = SLACK_MENTION.exec(raw)?.[1] ?? (SLACK_ID.test(raw) ? raw : null)
    const email = raw.includes('@') && !slackId ? raw.toLowerCase() : null
    const found = new Set<string>([slackId, email].filter((value): value is string => Boolean(value)))
    if (slackId) {
      const person = this.store.prepare('SELECT email FROM people WHERE slack_id = ?').get(slackId) as { email: string | null } | undefined
      if (person?.email) found.add(person.email.toLowerCase())
    }
    if (email) {
      const person = this.store.prepare('SELECT slack_id FROM people WHERE lower(email) = ?').get(email) as { slack_id: string | null } | undefined
      if (person?.slack_id) found.add(person.slack_id)
    }
    return found
  }

  private view(id: string): PendingApprovalView | undefined {
    const row = this.store.prepare('SELECT * FROM approvals WHERE id = ?').get(id) as ApprovalRow | undefined
    return row ? this.toView(row) : undefined
  }

  private toView(row: ApprovalRow): PendingApprovalView {
    return {
      id: row.id,
      deviceId: row.device_id,
      deviceName: row.device_name,
      command: row.command,
      reason: row.reason,
      requestedBy: row.requested_by,
      createdAt: row.created_at,
      jobId: this.waiting.get(row.id)?.job?.id ?? null,
    }
  }

  private emit(call: (listener: ApprovalListener) => void | Promise<void>): void {
    for (const listener of this.listeners) {
      void Promise.resolve()
        .then(() => call(listener))
        .catch((error: unknown) => console.error('approval listener failed', error))
    }
  }
}
