import assert from 'node:assert/strict'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { openStore } from '../store.ts'
import { DEFAULT_DEVICE_RULES, deviceRulesInput, readDeviceRules, saveDeviceRules } from './device-rules.ts'
import { healthOf } from './fleet.ts'
import { operatorRoster } from './operators.ts'
import { createPerson, findPerson, offboardPerson, reinstatePerson, settleDepartures } from './people.ts'

async function tempDir() {
  return mkdtemp(join(tmpdir(), 'offboarding-test-'))
}

async function store() {
  return openStore(join(await tempDir(), 'panel.db'))
}

test('offboarding sets leaving for a future last day and left for a past one', async () => {
  const db = await store()
  const ana = createPerson(db, { name: 'Ana Lima', email: 'ana@example.org' }, 'op@example.org')
  const bo = createPerson(db, { name: 'Bo Chen', email: 'bo@example.org' }, 'op@example.org')
  assert.equal(offboardPerson(db, ana.id, '2026-12-20', '2026-12-06').status, 'leaving')
  assert.equal(offboardPerson(db, bo.id, '2026-12-01', '2026-12-06').status, 'left')
  assert.throws(() => offboardPerson(db, bo.id, '2026-12-01', '2026-12-06'), /already left/)
})

test('a leaving person becomes left after the last day and can come back', async () => {
  const db = await store()
  const ana = createPerson(db, { name: 'Ana Lima', email: 'ana@example.org' }, 'op@example.org')
  offboardPerson(db, ana.id, '2026-12-10', '2026-12-06')
  settleDepartures(db, '2026-12-10')
  assert.equal(findPerson(db, ana.id)?.status, 'leaving')
  settleDepartures(db, '2026-12-11')
  assert.equal(findPerson(db, ana.id)?.status, 'left')
  const back = reinstatePerson(db, ana.id)
  assert.equal(back.status, 'active')
  assert.equal(back.lastDay, null)
  assert.throws(() => reinstatePerson(db, ana.id), /not leaving/)
})

test('device rules change the health levels and refuse limits in the wrong order', async () => {
  const db = await store()
  assert.deepEqual(readDeviceRules(db), DEFAULT_DEVICE_RULES)
  const at = new Date().toISOString()
  const disk = { disk: { value: { usedPercent: 80 }, at } }
  assert.equal(healthOf('pc', disk, readDeviceRules(db))?.level, 'warn')
  saveDeviceRules(db, { diskWarn: 85, diskBad: 95, batteryWarn: 30, batteryBad: 15 }, 'op@example.org')
  assert.equal(healthOf('pc', disk, readDeviceRules(db))?.level, 'ok')
  assert.equal(deviceRulesInput.safeParse({ diskWarn: 95, diskBad: 85, batteryWarn: 30, batteryBad: 15 }).success, false)
  assert.equal(deviceRulesInput.safeParse({ diskWarn: 75, diskBad: 90, batteryWarn: 10, batteryBad: 20 }).success, false)
})

test('the operator roster joins the login list, admins, passkeys and alerts', async () => {
  const dir = await tempDir()
  const db = openStore(join(dir, 'panel.db'))
  const file = join(dir, 'operators.txt')
  await writeFile(file, 'Ana@example.org\n# comment\nbo@example.org\n')
  createPerson(db, { name: 'Ana Lima', email: 'ana@example.org', slackId: 'UANA0001' }, 'op@example.org')
  createPerson(db, { name: 'Bo Chen', email: 'bo@example.org', slackId: 'UBOC0001' }, 'op@example.org')
  const roster = operatorRoster(db, { slackOperators: ['UANA0001'], file, admins: new Set(['ana@example.org']) })
  assert.equal(roster.fromFile, true)
  assert.deepEqual(
    roster.operators.map((operator) => [operator.email, operator.admin, operator.alerts]),
    [
      ['ana@example.org', true, true],
      ['bo@example.org', false, false],
    ],
  )
  assert.equal(operatorRoster(db, { slackOperators: [], file: join(dir, 'missing.txt'), admins: new Set() }).fromFile, false)
})

test('offboarding refuses a day that is not on the calendar and unreadable rules fall back to the defaults', async () => {
  const { offboardInput } = await import('./people.ts')
  assert.equal(offboardInput.safeParse({ lastDay: '2026-02-31' }).success, false)
  assert.equal(offboardInput.safeParse({ lastDay: '2026-02-28' }).success, true)
  const db = await store()
  db.prepare("INSERT INTO settings (key, value, updated_at, updated_by) VALUES ('device_rules', 'not json', ?, 'op')").run(new Date().toISOString())
  assert.deepEqual(readDeviceRules(db), DEFAULT_DEVICE_RULES)
})
