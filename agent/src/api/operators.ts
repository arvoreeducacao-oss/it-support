import { readFileSync } from 'node:fs'
import type { Store } from '../store.ts'
import { panelAdmins } from './http.ts'
import { displayNameFor, findPersonByEmail } from './people.ts'

export type OperatorEntry = {
  email: string
  name: string
  admin: boolean
  passkeys: number
  lastSeen: string | null
  alerts: boolean
}

export type OperatorRoster = {
  operators: OperatorEntry[]
  fromFile: boolean
}

type RosterSources = {
  slackOperators: string[]
  file?: string
  admins?: Set<string>
}

function readOperatorFile(path: string): string[] | null {
  try {
    return readFileSync(path, 'utf8')
      .split('\n')
      .map((line) => line.trim().toLowerCase())
      .filter((line) => line && !line.startsWith('#'))
  } catch {
    return null
  }
}

export function operatorRoster(store: Store, sources: RosterSources): OperatorRoster {
  const admins = sources.admins ?? panelAdmins()
  const fromFile = readOperatorFile(sources.file ?? process.env.PANEL_OPERATORS_FILE ?? '/etc/panel/operators.txt')
  const fromTable = (store.prepare('SELECT email FROM operators').all() as { email: string }[]).map((row) => row.email.toLowerCase())
  const emails = [...new Set([...(fromFile ?? []), ...fromTable, ...admins])]
  const passkeys = store.prepare("SELECT COUNT(*) AS n FROM passkeys WHERE operator = ? AND status = 'active'")
  const lastSeen = store.prepare('SELECT MAX(at) AS at FROM audit_events WHERE actor = ?')
  const operators = emails
    .map((email) => {
      const slackId = findPersonByEmail(store, email)?.slackId ?? null
      return {
        email,
        name: displayNameFor(store, email),
        admin: admins.has(email),
        passkeys: (passkeys.get(email) as { n: number }).n,
        lastSeen: (lastSeen.get(email) as { at: string | null }).at,
        alerts: Boolean(slackId && sources.slackOperators.includes(slackId)),
      }
    })
    .sort((a, b) => Number(b.admin) - Number(a.admin) || a.name.localeCompare(b.name))
  return { operators, fromFile: fromFile !== null }
}
