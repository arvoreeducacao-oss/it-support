import type { AuditEvent, Device, Health } from './api.ts'
import { currency, intlLocale, timeZone } from './config.ts'
import { t } from './i18n.ts'

function dayKey(date: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone }).format(date)
}

function clock(date: Date): string {
  return new Intl.DateTimeFormat(intlLocale, { timeZone, ...t.time.clock }).format(date)
}

const MONEY = new Intl.NumberFormat(intlLocale, { style: 'currency', currency })
const MONEY_SHORT = new Intl.NumberFormat(intlLocale, { style: 'currency', currency, notation: 'compact', maximumFractionDigits: 0 })
const MONEY_PARTS = MONEY.formatToParts(1234.5)

export const currencySymbol = MONEY_PARTS.find((part) => part.type === 'currency')?.value ?? currency
export const groupSeparator = MONEY_PARTS.find((part) => part.type === 'group')?.value ?? ','
export const decimalSeparator = MONEY_PARTS.find((part) => part.type === 'decimal')?.value ?? '.'

export function money(cents: number): string {
  return MONEY.format(cents / 100)
}

export function moneyShort(cents: number): string {
  return MONEY_SHORT.format(cents / 100)
}

export function amount(cents: number): string {
  return (cents / 100).toLocaleString(intlLocale, { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

export function sortText(a: string, b: string): number {
  return a.localeCompare(b, intlLocale)
}

export function localDay(date = new Date()): string {
  return dayKey(date)
}

export function localDateTime(iso: string): string {
  return new Date(iso).toLocaleString(intlLocale, { timeZone })
}

export function dayDate(date: string): string {
  const [year, month, day] = date.slice(0, 10).split('-').map(Number)
  return t.time.dayMonthYear(day, t.time.months[month - 1], year)
}

export function monthDate(date: string): string {
  const [year, month] = date.slice(0, 10).split('-').map(Number)
  return t.time.monthYear(t.time.months[month - 1], year)
}

export function shortDate(iso: string): string {
  const date = new Date(iso)
  const [, month, day] = dayKey(date).split('-')
  return t.time.dayMonth(Number(day), t.time.months[Number(month) - 1])
}

export function when(iso: string, withTimeOnOlder = false): string {
  const date = new Date(iso)
  const today = dayKey(new Date())
  const yesterday = dayKey(new Date(Date.now() - 86_400_000))
  if (dayKey(date) === today) return clock(date)
  if (dayKey(date) === yesterday) return `${t.time.yesterday} ${clock(date)}`
  return withTimeOnOlder ? `${shortDate(iso)} ${clock(date)}` : shortDate(iso)
}

export function ago(iso: string): string {
  const minutes = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60_000))
  if (minutes < 1) return t.time.now
  if (minutes < 60) return t.time.minutes(minutes)
  const hours = Math.round(minutes / 60)
  if (hours < 24) return t.time.hours(hours)
  return t.time.days(Math.round(hours / 24))
}

export function connection(device: Device): string {
  if (device.online) return t.time.online
  if (!device.lastSeen) return t.time.never
  return t.time.seenAgo(ago(device.lastSeen))
}

export function localHour(): number {
  return Number(new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', hour12: false }).format(new Date()))
}

export function firstName(name: string): string {
  return name.split(/\s+/)[0] ?? name
}

export function initials(name: string): string {
  const words = name.split(/\s+/).filter(Boolean)
  return ((words[0]?.[0] ?? '') + (words.length > 1 ? words[words.length - 1][0] : (words[0]?.[1] ?? ''))).toUpperCase()
}

export function systemName(device: Device, readings?: Record<string, { value: Record<string, unknown> }>): string {
  if (device.kind === 'phone') {
    const version = readings?.device?.value.androidVersion
    if (version) return `Android ${String(version)}`
    return /^Android \d/i.test(device.system) ? device.system : 'Android'
  }
  const source = String(readings?.facts?.value.os ?? device.system)
  const windows = /Windows\s+(Server\s+\d+|\d+)/i.exec(source)
  return windows ? `Windows ${windows[1]}` : source || (device.kind === 'mac' ? 'macOS' : device.kind === 'linux' ? 'Linux' : 'Windows')
}

export function deviceSubtitle(device: Device): string {
  const parts = [device.kind === 'pc' ? device.model : null, systemName(device)]
  if (device.kind === 'phone' && device.managed !== null) parts.push(device.managed ? t.devices.managed : t.devices.app)
  if (device.test) parts.push(t.devices.test)
  return parts.filter(Boolean).join(' · ')
}

export function healthText(health: Health): string {
  return health.metric === 'disk' ? t.devices.disk(health.percent) : t.devices.battery(health.percent)
}

export function meterWidth(health: Health): number {
  return Math.max(0, Math.min(100, health.percent))
}

const AI_SOURCES = new Set(['slack', 'ai', 'cli'])

function fieldList(detail: string | null): string {
  return (detail ?? '')
    .split(', ')
    .map((field) => t.audit.itemFields[field] ?? field)
    .join(', ')
}

export function importIdOf(event: AuditEvent): number | null {
  if (event.action !== 'inventory imported') return null
  const id = Number((event.detail ?? '').split(' · ')[0])
  return Number.isInteger(id) && id > 0 ? id : null
}

function signedThing(detail: string): string {
  const [scope, ...rest] = detail.split(': ')
  const what = rest.join(': ')
  if (scope === 'screen') return t.audit.signed.screen
  if (what === 'guard install') return t.audit.signed.guardInstall
  if (what === 'guard forget') return t.audit.signed.guardForget
  if (what === 'diagnose') return t.audit.signed.diagnose
  if (what === 'phone: list apps') return t.audit.signed.listApps
  if (what.startsWith('phone: ')) {
    const action = what.slice('phone: '.length)
    const title = t.steps(action, action)
    return title.charAt(0).toLowerCase() + title.slice(1)
  }
  if (what.startsWith('notice: ')) return t.audit.signed.notice(what.slice('notice: '.length))
  if (what.startsWith('ask: ')) return t.audit.signed.ask(what.slice('ask: '.length))
  return what || detail
}

export function auditSentence(event: AuditEvent): string {
  const person = event.actorName ?? t.audit.someone
  const subject = AI_SOURCES.has(event.source) ? t.audit.ai : person
  const approver = event.approverName ?? person
  const action = event.action
  const read = /^(phone )?diagnostic: (\w+)$/.exec(action)
  if (read) return t.audit.read(subject, t.audit.readThing(read[2]))
  switch (action) {
    case 'command run by the AI':
      return t.audit.aiCommand
    case 'phone action run by the AI':
      return t.audit.aiPhoneAction
    case 'command approved':
      return t.audit.commandApproved(approver)
    case 'command rejected':
      return t.audit.commandRejected
    case 'command refused: outside the request':
      return t.audit.commandRefused
    case 'phone action approved': {
      const [command, app] = (event.detail ?? '').split(/\s+/)
      const what = t.audit.phoneActions[command] ?? command
      return t.audit.phoneApproved(approver, app ? `${what} ${app}` : what)
    }
    case 'phone action rejected':
      return t.audit.phoneRejected
    case 'screen notice':
    case 'phone notice':
      return t.audit.notice(subject)
    case 'asked for screen link':
    case 'asked for phone screen link':
    case 'screen session started':
      return t.audit.screen(subject)
    case 'screen control used':
      return t.audit.screenControl(subject)
    case 'guard install started':
      return t.audit.guardInstallStarted(person)
    case 'guard installed':
      return t.audit.guardInstalled(person)
    case 'guard forgotten':
      return t.audit.guardForgotten(person)
    case 'guard request': {
      const [kind, ...reason] = (event.detail ?? '').split(' · ')
      return event.source === 'slack' ? t.audit.guardSelfRequest(person, reason.join(' · ')) : t.audit.guardRequest(person, t.guard.kinds[kind] ?? kind, reason.join(' · '))
    }
    case 'guard approved':
      return t.audit.guardApproved(event.actor, t.guard.kinds[(event.detail ?? '').split(' · ')[0]] ?? '')
    case 'guard refused':
      return t.audit.guardRefused(event.actor)
    case 'guard expired':
      return t.audit.guardExpired
    case 'guard window opened':
      return t.audit.guardOpened(event.detail ? when(event.detail) : '')
    case 'guard window ended':
      return t.audit.guardEnded(person)
    case 'guard window closed':
      return t.audit.guardClosed
    case 'command run by the AI':
      return t.audit.commandRunByAi((event.detail ?? '').split('\n')[0])
    case 'phone action run by the AI':
      return t.audit.phoneActionRunByAi((event.detail ?? '').split('\n')[0])
    case 'passkey signature':
      return t.audit.passkeySignature(person, signedThing(event.detail ?? ''))
    case 'signed in with passkey':
      return t.audit.signedInWithPasskey(person)
    case 'passkey approved':
      return t.audit.passkeyApproved(person, (event.detail ?? '').split(' · ')[0])
    case 'passkey revoked':
      return t.audit.passkeyRevoked(person, (event.detail ?? '').split(' · ')[0])
    case 'deadlines changed':
      return t.audit.deadlinesChanged(person)
    case 'guard lost':
      return t.audit.guardLost(event.detail ?? '')
    case 'guard group changed':
      return t.audit.guardGroupChanged(event.detail ?? '')
    case 'guard group change failed':
      return t.audit.guardGroupChangeFailed(event.detail ?? '')
    case 'screen session ended': {
      const [reason, seconds] = (event.detail ?? '').split(' ')
      return t.audit.screenEnded(person, reason, seconds ? Number(seconds) : null)
    }
    case 'enrollment started: pc':
    case 'enrollment started: phone':
    case 'enrollment started: mac':
    case 'enrollment started: linux':
      return t.audit.enrollmentStarted(person, action.slice('enrollment started: '.length))
    case 'device enrolled':
      return t.audit.enrolled(event.deviceName)
    case 'device arrived':
      return t.audit.arrived(event.deviceName)
    case 'device refused at enrollment':
      return t.audit.refusedAtEnrollment(person)
    case 'device confirmed':
      return t.audit.confirmed(person)
    case 'device assigned':
      return event.detail === 'to stock' ? t.audit.stocked(person) : t.audit.assigned(person, event.detail ?? '')
    case 'device renamed':
      return t.audit.renamed(person, event.detail ?? '')
    case 'person added':
      return t.audit.personAdded(person, event.detail ?? '')
    case 'inventory item created':
      return event.detail === 'by hand'
        ? t.audit.itemCreatedByHand(person)
        : event.detail === 'from import'
          ? t.audit.itemCreatedByImport(person)
          : event.detail === 'from the equipment control'
            ? t.audit.itemCreatedByEquipment(person)
            : t.audit.itemCreated
    case 'inventory item completed':
      return t.audit.itemCompleted(person, fieldList(event.detail))
    case 'inventory item note':
      return t.audit.itemNote(person, event.detail ?? '')
    case 'inventory imported': {
      const counts = (event.detail ?? '').split(' · ')
      if (counts[1] === 'equipment control') {
        const amount = (suffix: string) => Number(counts.find((part) => part.endsWith(suffix))?.split(' ')[0] ?? 0)
        return t.audit.importedEquipment(person, amount(' people'), amount(' new items'))
      }
      const count = (suffix: string) => Number(counts.find((part) => part.endsWith(suffix))?.split(' ')[0] ?? 0)
      return t.audit.imported(person, count(' new'), count(' completed'))
    }
    case 'inventory import undone':
      return t.audit.importUndone(person)
    case 'inventory part swapped':
    case 'inventory part removed': {
      const [kind, swap] = (event.detail ?? '').split(' · ')
      const text = [t.partKind[kind] ?? kind, swap].filter(Boolean).join(', ')
      return action === 'inventory part swapped' ? t.audit.partSwapped(person, text) : t.audit.partRemoved(person, text)
    }
    case 'inventory term sent':
      return t.audit.termSent(event.detail ?? '')
    case 'inventory receipt sent':
      return t.audit.receiptSent(event.detail ?? '')
    case 'inventory term accepted':
      return t.audit.termAccepted(person)
    case 'inventory term problem':
      return t.audit.termProblem(person)
    case 'term settings changed': {
      const [state, version] = (event.detail ?? '').split(' · ')
      return t.audit.termSettings(person, state === 'on', (version ?? '').replace(/^version /, ''))
    }
    case 'inventory item edited':
      return t.audit.itemEdited(person, fieldList(event.detail))
    case 'inventory item handed over': {
      const [to, ...rest] = (event.detail ?? '').split(' · ')
      const loan = rest.find((part) => part.startsWith('loan until '))
      const damaged = rest.find((part) => part.startsWith('returned damaged: '))
      const main = to === 'to stock' ? t.audit.itemStocked(person) : loan ? t.audit.itemLent(person, to, dayDate(loan.slice(11))) : t.audit.itemHandedOver(person, to)
      return damaged ? `${main}; ${t.audit.itemReturnedDamaged(damaged.slice(18))}` : main
    }
    case 'inventory item state': {
      const [state, note] = (event.detail ?? '').split(' · ')
      const label = t.itemState[state as keyof typeof t.itemState] ?? state
      return t.audit.itemState(person, note ? `${label} (${note})` : label)
    }
    case 'inventory item linked':
      if ((event.detail ?? '').startsWith('same person as the enrollment')) return t.audit.itemLinkedEnrollment
      return t.audit.itemLinked((event.detail ?? '').replace(/^serial /, '').split(' · ')[0])
    case 'inventory item complaints': {
      const words = (event.detail ?? '').split(' ')
      const list = (sign: string) =>
        words
          .filter((word) => word.startsWith(sign))
          .map((word) => (t.complaints[word.slice(1)] ?? word.slice(1)).toLowerCase())
          .join(', ')
      return t.audit.itemComplaints(person, list('+'), list('-'))
    }
    case 'inventory item reviewed':
      return t.audit.itemReviewed(person)
    case 'inventory item sheet event': {
      const [kind, day, ...rest] = (event.detail ?? '').split(' · ')
      return t.audit.sheetEvent(kind, day ? dayDate(day) : '', rest.join(' · '))
    }
    case 'person offboarded': {
      const [name, day] = (event.detail ?? '').split(' · ')
      return t.audit.personOffboarded(person, name, day ? dayDate(day) : '')
    }
    case 'person reinstated':
      return t.audit.personReinstated(person, event.detail ?? '')
    case 'device rules changed':
      return t.audit.deviceRulesChanged(person)
    case 'person edited':
      return t.audit.personEdited(person, (event.detail ?? '').split(' · ')[0])
    default:
      return action
  }
}

const AI_CHANGES = new Set(['command run by the AI', 'phone action run by the AI'])

export function isChange(event: AuditEvent): boolean {
  return AI_CHANGES.has(event.action) || event.action.includes('approved') || event.action.includes('rejected')
}

export function isRead(event: AuditEvent): boolean {
  return /diagnostic: /.test(event.action)
}

export function hasCommand(event: AuditEvent): boolean {
  return AI_CHANGES.has(event.action) || event.action === 'command approved' || event.action === 'command rejected' || event.action === 'command refused: outside the request'
}
