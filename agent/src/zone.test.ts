import assert from 'node:assert/strict'
import { test } from 'node:test'
import { localDay, localTimeToIso, offsetMs, timeZone, wallClock } from './zone.ts'

function withZone(zone: string | undefined, work: () => void): void {
  const saved = process.env.SUPPORT_TIMEZONE
  if (zone === undefined) delete process.env.SUPPORT_TIMEZONE
  else process.env.SUPPORT_TIMEZONE = zone
  try {
    work()
  } finally {
    if (saved === undefined) delete process.env.SUPPORT_TIMEZONE
    else process.env.SUPPORT_TIMEZONE = saved
  }
}

test('without SUPPORT_TIMEZONE the clock is UTC, and a name that is not an IANA zone is refused', () => {
  withZone(undefined, () => assert.equal(timeZone(), 'UTC'))
  withZone(' America/New_York ', () => assert.equal(timeZone(), 'America/New_York'))
  withZone('Brasilia', () => assert.throws(() => timeZone(), /SUPPORT_TIMEZONE is "Brasilia"/))
})

test('across the March change in New York, a local hour lands on the right UTC instant', () => {
  withZone('America/New_York', () => {
    assert.equal(localTimeToIso('2026-03-06', '17:00:00'), '2026-03-06T22:00:00.000Z')
    const monday = new Date(localTimeToIso('2026-03-09', '10:00:00'))
    assert.equal(monday.toISOString(), '2026-03-09T14:00:00.000Z')
    assert.deepEqual([localDay(monday), wallClock(monday.getTime()).hour, wallClock(monday.getTime()).minute], ['2026-03-09', 10, 0])
  })
})

test('across the November change in New York, the offset moves to five hours', () => {
  withZone('America/New_York', () => {
    assert.equal(localTimeToIso('2026-10-30', '17:00:00'), '2026-10-30T21:00:00.000Z')
    const monday = new Date('2026-11-02T14:00:00.000Z')
    assert.equal(wallClock(monday.getTime()).hour, 9)
    assert.equal(offsetMs(monday.getTime()), -5 * 3_600_000)
  })
})

test('São Paulo keeps its fixed three hours behind UTC', () => {
  withZone('America/Sao_Paulo', () => {
    assert.equal(localTimeToIso('2026-10-28', '00:00:00'), '2026-10-28T03:00:00.000Z')
    assert.equal(localDay(new Date('2026-10-29T02:59:00Z')), '2026-10-28')
  })
})
