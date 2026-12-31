export const DEFAULT_TIME_ZONE = 'UTC'

const formatters = new Map<string, Intl.DateTimeFormat>()

function formatter(zone: string): Intl.DateTimeFormat {
  let found = formatters.get(zone)
  if (!found) {
    found = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
    formatters.set(zone, found)
  }
  return found
}

export function isTimeZone(value: string): boolean {
  try {
    formatter(value)
    return true
  } catch {
    return false
  }
}

export function timeZone(): string {
  const value = process.env.SUPPORT_TIMEZONE?.trim() || DEFAULT_TIME_ZONE
  if (!isTimeZone(value)) throw new Error(`SUPPORT_TIMEZONE is "${value}", which is not an IANA time zone such as America/Sao_Paulo or Europe/Lisbon`)
  return value
}

export type WallClock = { year: number; month: number; day: number; hour: number; minute: number; second: number }

export function wallClock(at: number, zone = timeZone()): WallClock {
  const parts = Object.fromEntries(
    formatter(zone)
      .formatToParts(at)
      .filter((part) => part.type !== 'literal')
      .map((part) => [part.type, Number(part.value)]),
  )
  return { year: parts.year, month: parts.month, day: parts.day, hour: parts.hour, minute: parts.minute, second: parts.second }
}

export function offsetMs(at: number, zone = timeZone()): number {
  const wall = wallClock(at, zone)
  const asUtc = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second)
  return asUtc - Math.floor(at / 1000) * 1000
}

export function wallToUtc(wall: number, zone = timeZone()): number {
  const guess = wall - offsetMs(wall, zone)
  return wall - offsetMs(guess, zone)
}

export function localDayStart(at: number, zone = timeZone()): number {
  const wall = wallClock(at, zone)
  return Date.UTC(wall.year, wall.month - 1, wall.day)
}

export function localDay(at: Date, zone = timeZone()): string {
  return new Date(localDayStart(at.getTime(), zone)).toISOString().slice(0, 10)
}

export function localTimeToIso(day: string, time = '00:00:00', zone = timeZone()): string {
  return new Date(wallToUtc(Date.parse(`${day}T${time}Z`), zone)).toISOString()
}

timeZone()
