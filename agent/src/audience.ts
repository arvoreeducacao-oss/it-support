import type { Store } from './store.ts'

function idList(value: string | undefined): Set<string> {
  return new Set(
    (value ?? '')
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean),
  )
}

export const OPERATORS = idList(process.env.SUPPORT_OPERATORS)
export const REQUESTERS = idList(process.env.SUPPORT_REQUESTERS)

export function isOperator(userId?: string): boolean {
  return !!userId && OPERATORS.has(userId)
}

export function canAsk(userId?: string): boolean {
  return !!userId && (isOperator(userId) || REQUESTERS.has('*') || REQUESTERS.has(userId))
}

export function botReaches(store: Store): number[] {
  if (!process.env.SLACK_BOT_TOKEN) return []
  const people = store.prepare("SELECT id, slack_id FROM people WHERE slack_id IS NOT NULL AND status != 'left'").all() as { id: number; slack_id: string }[]
  return people.filter((person) => canAsk(person.slack_id)).map((person) => person.id)
}
