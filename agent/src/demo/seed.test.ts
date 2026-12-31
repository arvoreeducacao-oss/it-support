import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { passkeyConfig } from '../api/passkeys.ts'
import { startPanel } from '../server.ts'
import { openStore } from '../store.ts'
import { timeZone } from '../zone.ts'
import { Calendar, DEMO_WORKDAYS } from './calendar.ts'
import { ADMIN, emailOf } from './company.ts'
import { DEMO_GROUPS, DEMO_GUARDED_GROUPS, DEMO_MESH_URL, DemoMesh, demoNodes } from './mesh.ts'
import { seed } from './seed.ts'

type Row = Record<string, unknown>

test('the demo seed fills an empty store and every main panel list has data', async () => {
  process.env.SUPPORT_TIMEZONE = 'America/New_York'
  process.env.PANEL_DEV_OPERATOR = emailOf(ADMIN)
  const store = openStore(join(await mkdtemp(join(tmpdir(), 'demo-test-')), 'demo.db'))
  const calendar = new Calendar(Date.now(), DEMO_WORKDAYS, timeZone())
  const mesh = new DemoMesh('http://localhost', demoNodes(calendar))
  await seed(store, mesh, calendar)
  assert.ok(Math.abs(new Date().getTime() - Date.now()) < 1_000)

  const { server } = startPanel({
    store,
    mesh,
    screenMesh: null,
    meshUrl: DEMO_MESH_URL,
    meshPublicUrl: DEMO_MESH_URL,
    panelUrl: 'http://127.0.0.1',
    guardedGroups: DEMO_GUARDED_GROUPS,
    guardPackages: join(tmpdir(), 'no-such-guard'),
    linkKeyFile: join(tmpdir(), `demo-links-${process.pid}.key`),
    passkeys: passkeyConfig({ PANEL_ORIGIN: 'http://127.0.0.1', PANEL_PASSKEY_REQUIRED: 'false' }),
    groups: DEMO_GROUPS,
    androidApp: join(tmpdir(), 'no-such-demo.apk'),
    panelDist: join(tmpdir(), 'no-such-panel'),
    settings: {},
    aiRunsCommands: false,
    port: 0,
    host: '127.0.0.1',
  })
  await new Promise((resolve) => server.once('listening', resolve))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const get = async <T = Row>(path: string): Promise<T> => {
    const response = await fetch(`${base}${path}`)
    assert.equal(response.status, 200, path)
    return (await response.json()) as T
  }

  try {
    const devices = await get<Row[]>('/api/devices')
    assert.equal(devices.length, 18)
    assert.equal(devices.filter((device) => !device.recognized).length, 1)
    assert.ok(devices.some((device) => !device.online))
    const bad = devices.filter((device) => (device.health as Row | null)?.level === 'bad').map((device) => (device.health as Row).metric)
    assert.deepEqual(bad.sort(), ['battery', 'disk'])

    const inventory = await get<{ items: Row[]; totals: Row }>('/api/inventory')
    assert.ok(inventory.items.length >= 50)
    assert.ok(inventory.items.some((item) => (item.holding as Row | null)?.kind === 'loan'))
    assert.ok(inventory.items.some((item) => item.chip && (item.chip as Row).inItem))
    const replace = inventory.totals.replace as Record<string, number>
    assert.ok(replace.critical > 0 && replace.high > 0 && replace.low > 0)
    const keyboard = inventory.items.find((item) => item.tag === 'NB-0017')!
    assert.equal((await get<{ parts: Row[] }>(`/api/inventory/${keyboard.id}`)).parts.length, 1)

    const people = await get<Row[]>('/api/people?all=1')
    assert.equal(people.length, 25)
    assert.deepEqual(people.filter((person) => person.status !== 'active').map((person) => person.status).sort(), ['leaving', 'left'])

    const audit = await get<Row[]>('/api/audit?limit=200')
    assert.equal(audit.length, 200)
    assert.ok(new Set(audit.map((event) => String(event.at).slice(0, 10))).size >= 3)

    const overview = await get<{ needsYou: Row[]; today: Row[] }>('/api/overview')
    assert.ok(overview.needsYou.length >= 3)
    assert.ok(overview.today.length > 0)
    const tickets = await fetch(`${base}/api/tickets`)
    assert.equal(tickets.status, 404)
  } finally {
    server.close()
  }
})
