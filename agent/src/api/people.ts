import { z } from 'zod'
import type { Store } from '../store.ts'
import { HttpError } from './http.ts'

export type PersonStatus = 'active' | 'leaving' | 'left'

export type Person = {
  id: number
  name: string
  email: string | null
  slackId: string | null
  area: string | null
  role: string | null
  status: PersonStatus
  joinedOn: string | null
  lastDay: string | null
}

type PersonRow = {
  id: number
  name: string
  email: string | null
  slack_id: string | null
  area: string | null
  role: string | null
  status: PersonStatus
  joined_on: string | null
  last_day: string | null
}

const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((value) => value || null)
    .nullable()
    .optional()

export const personInput = z.object({
  name: z.string().trim().min(2).max(120),
  email: z
    .string()
    .trim()
    .toLowerCase()
    .max(200)
    .refine((value) => value === '' || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value), 'invalid email')
    .transform((value) => value || null)
    .nullable()
    .optional(),
  slackId: z
    .string()
    .trim()
    .max(20)
    .refine((value) => value === '' || /^[UW][A-Z0-9]{6,}$/.test(value), 'invalid Slack id')
    .transform((value) => value || null)
    .nullable()
    .optional(),
  area: optionalText(80),
  role: optionalText(120),
  joinedOn: optionalText(10),
})

export type PersonInput = z.infer<typeof personInput>

function toPerson(row: PersonRow): Person {
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    slackId: row.slack_id,
    area: row.area,
    role: row.role,
    status: row.status,
    joinedOn: row.joined_on,
    lastDay: row.last_day,
  }
}

export function listPeople(store: Store): Person[] {
  return (store.prepare("SELECT * FROM people WHERE status != 'left' ORDER BY name COLLATE NOCASE").all() as PersonRow[]).map(toPerson)
}

export function listAllPeople(store: Store): Person[] {
  return (store.prepare('SELECT * FROM people ORDER BY name COLLATE NOCASE').all() as PersonRow[]).map(toPerson)
}

export function findPerson(store: Store, id: number): Person | undefined {
  const row = store.prepare('SELECT * FROM people WHERE id = ?').get(id) as PersonRow | undefined
  return row ? toPerson(row) : undefined
}

export function findPersonByEmail(store: Store, email: string): Person | undefined {
  const row = store.prepare('SELECT * FROM people WHERE email = ?').get(email.toLowerCase()) as PersonRow | undefined
  return row ? toPerson(row) : undefined
}

function uniqueViolation(error: unknown): HttpError | unknown {
  const message = error instanceof Error ? error.message : ''
  if (message.includes('people.email')) return new HttpError(409, 'email already used by another person')
  if (message.includes('people.slack_id')) return new HttpError(409, 'Slack id already used by another person')
  return error
}

export function createPerson(store: Store, input: PersonInput, by: string): Person {
  try {
    const { lastInsertRowid } = store
      .prepare('INSERT INTO people (name, email, slack_id, area, role, joined_on, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(input.name, input.email ?? null, input.slackId ?? null, input.area ?? null, input.role ?? null, input.joinedOn ?? null, new Date().toISOString(), by)
    return findPerson(store, Number(lastInsertRowid))!
  } catch (error) {
    throw uniqueViolation(error)
  }
}

export function updatePerson(store: Store, id: number, input: PersonInput): Person {
  const current = findPerson(store, id)
  if (!current) throw new HttpError(404, 'person not found')
  const role = input.role === undefined ? current.role : input.role
  try {
    store
      .prepare('UPDATE people SET name = ?, email = ?, slack_id = ?, area = ?, role = ?, joined_on = ? WHERE id = ?')
      .run(input.name, input.email ?? null, input.slackId ?? null, input.area ?? null, role, input.joinedOn ?? null, id)
  } catch (error) {
    throw uniqueViolation(error)
  }
  return findPerson(store, id)!
}

const EDITABLE = ['name', 'email', 'slackId', 'area', 'role', 'joinedOn'] as const

export function personChanges(before: Person, after: Person): string[] {
  return EDITABLE.filter((field) => (before[field] ?? null) !== (after[field] ?? null)).map(
    (field) => `${field}: ${before[field] ?? '—'} → ${after[field] ?? '—'}`,
  )
}

export function nameFromEmail(email: string): string {
  return email
    .split('@')[0]
    .split(/[._-]+/)
    .filter(Boolean)
    .map((part) => part[0].toUpperCase() + part.slice(1))
    .join(' ')
}

export function displayNameFor(store: Store, email: string): string {
  return findPersonByEmail(store, email)?.name ?? nameFromEmail(email)
}

export function initials(name: string): string {
  const words = name.split(/\s+/).filter(Boolean)
  return ((words[0]?.[0] ?? '') + (words.length > 1 ? words[words.length - 1][0] : (words[0]?.[1] ?? ''))).toUpperCase()
}

const calendarDay = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'use YYYY-MM-DD')
  .refine((value) => new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value, 'this day does not exist')

export const offboardInput = z.object({
  lastDay: calendarDay,
  collect: z.boolean().default(true),
})

export type OffboardInput = z.infer<typeof offboardInput>

export function settleDepartures(store: Store, today: string): void {
  store.prepare("UPDATE people SET status = 'left' WHERE status = 'leaving' AND last_day IS NOT NULL AND last_day < ?").run(today)
}

export function offboardable(store: Store, id: number): Person {
  const current = findPerson(store, id)
  if (!current) throw new HttpError(404, 'person not found')
  if (current.status === 'left') throw new HttpError(409, 'this person already left')
  return current
}

export function offboardPerson(store: Store, id: number, lastDay: string, today: string): Person {
  offboardable(store, id)
  store.prepare('UPDATE people SET status = ?, last_day = ? WHERE id = ?').run(lastDay < today ? 'left' : 'leaving', lastDay, id)
  return findPerson(store, id)!
}

export function reinstatePerson(store: Store, id: number): Person {
  const current = findPerson(store, id)
  if (!current) throw new HttpError(404, 'person not found')
  if (current.status === 'active') throw new HttpError(409, 'this person is not leaving')
  store.prepare("UPDATE people SET status = 'active', last_day = NULL WHERE id = ?").run(id)
  return findPerson(store, id)!
}
