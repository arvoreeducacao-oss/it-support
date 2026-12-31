import { localDay as zoneDay, wallToUtc } from '../zone.ts'

const DAY_MS = 24 * 60 * 60_000
const MINUTE_MS = 60_000
const TODAY_WINDOW_MINUTES = 240

function shift(day: string, days: number): string {
  return new Date(Date.parse(`${day}T12:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10)
}

export const DEMO_WORKDAYS = [1, 2, 3, 4, 5]

export class Calendar {
  constructor(
    readonly now: number,
    readonly workdays: readonly number[],
    private readonly zone: string,
  ) {}

  day(offset = 0): string {
    return shift(this.localDay(this.now), offset)
  }

  at(day: string, time: string): number {
    return wallToUtc(Date.parse(`${day}T${time}:00Z`), this.zone)
  }

  minutesAgo(minutes: number): number {
    return this.now - minutes * MINUTE_MS
  }

  workday(offset: number, time: string): number {
    return this.at(this.workdayFrom(this.localDay(this.now), offset), time)
  }

  workdayDate(offset: number): string {
    return this.workdayFrom(this.localDay(this.now), offset)
  }

  workdaysAfter(from: number, count: number, time: string): number {
    return this.at(this.workdayFrom(this.localDay(from), count), time)
  }

  today(minutesAgo: number): number {
    const start = this.at(this.day(), '00:00')
    const room = Math.max(0, (this.now - start) / MINUTE_MS - 1)
    return this.now - minutesAgo * MINUTE_MS * Math.min(1, room / TODAY_WINDOW_MINUTES)
  }

  thisMorning(time: string, minutesAgo: number): number {
    return Math.min(this.at(this.day(), time), this.today(minutesAgo))
  }

  private localDay(at: number): string {
    return zoneDay(new Date(at), this.zone)
  }

  private workdayFrom(day: string, count: number): string {
    const step = count < 0 ? -1 : 1
    let current = day
    for (let left = Math.abs(count); left > 0; ) {
      current = shift(current, step)
      if (this.workdays.includes(new Date(`${current}T12:00:00Z`).getUTCDay())) left--
    }
    return current
  }
}
