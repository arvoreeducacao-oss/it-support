import { z } from 'zod'

export const COMPLAINTS = ['freezes_always', 'freezes_often', 'very_slow', 'broken', 'software', 'unfit', 'low_grade'] as const
export type Complaint = (typeof COMPLAINTS)[number]

export const COMPLAINT_POINTS: Record<Complaint, number> = {
  freezes_always: 20,
  freezes_often: 12,
  very_slow: 14,
  broken: 14,
  software: 10,
  unfit: 10,
  low_grade: 12,
}

export const complaintsInput = z.object({ complaints: z.array(z.enum(COMPLAINTS)).max(COMPLAINTS.length) })

export type Band = 'critical' | 'high' | 'medium' | 'low'

export type ScorePart =
  | { kind: 'age'; years: number; points: number }
  | { kind: 'memory'; gb: number; points: number }
  | { kind: 'storage'; gb: number; points: number }
  | { kind: 'os'; os: string; points: number }
  | { kind: 'complaint'; complaint: Complaint; points: number }

export type Replacement = { score: number; band: Band; parts: ScorePart[] }

export type ScoreInput = {
  purchasedOn: string | null
  year: number | null
  memoryGb: number | null
  storageGb: number | null
  os: string | null
  complaints: Complaint[]
}

const POINTS_PER_YEAR = 5
const MAX_AGE_YEARS = 6
const OLD_OS = /\bwindows\s*(7|8(\.1)?|10)\b/i

export function bandOf(score: number): Band {
  if (score >= 60) return 'critical'
  if (score >= 42) return 'high'
  if (score >= 25) return 'medium'
  return 'low'
}

function ageYears(input: ScoreInput, today: Date): number | null {
  if (input.purchasedOn) {
    const start = new Date(`${input.purchasedOn}T00:00:00Z`)
    const months = (today.getUTCFullYear() - start.getUTCFullYear()) * 12 + (today.getUTCMonth() - start.getUTCMonth()) - (today.getUTCDate() < start.getUTCDate() ? 1 : 0)
    return Math.max(0, Math.floor(months / 12))
  }
  if (input.year) return Math.max(0, today.getUTCFullYear() - input.year)
  return null
}

export function replacementOf(input: ScoreInput, today = new Date()): Replacement | null {
  const years = ageYears(input, today)
  if (years === null && input.memoryGb === null && input.storageGb === null && input.complaints.length === 0) return null
  const parts: ScorePart[] = []
  if (years !== null) parts.push({ kind: 'age', years, points: Math.min(years, MAX_AGE_YEARS) * POINTS_PER_YEAR })
  if (input.memoryGb !== null) parts.push({ kind: 'memory', gb: input.memoryGb, points: input.memoryGb <= 4 ? 20 : input.memoryGb <= 8 ? 12 : 0 })
  if (input.storageGb !== null) parts.push({ kind: 'storage', gb: input.storageGb, points: input.storageGb <= 128 ? 10 : 0 })
  if (input.os && OLD_OS.test(input.os)) parts.push({ kind: 'os', os: input.os, points: 5 })
  for (const complaint of COMPLAINTS) if (input.complaints.includes(complaint)) parts.push({ kind: 'complaint', complaint, points: COMPLAINT_POINTS[complaint] })
  const score = Math.min(100, parts.reduce((sum, part) => sum + part.points, 0))
  return { score, band: bandOf(score), parts }
}

export function readComplaints(text: string | null): Complaint[] {
  if (!text) return []
  try {
    const parsed = JSON.parse(text) as unknown
    return Array.isArray(parsed) ? COMPLAINTS.filter((complaint) => parsed.includes(complaint)) : []
  } catch {
    return []
  }
}
