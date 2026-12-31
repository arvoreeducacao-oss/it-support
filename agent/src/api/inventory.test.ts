import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Audit, listAudit } from '../audit.ts'
import type { Device, Mesh } from '../mesh.ts'
import { openStore } from '../store.ts'
import { PC_FACTS_SCRIPT } from './actions.ts'
import { Fleet, serialFromInventory } from './fleet.ts'
import { Inventory, deviceSerial, handOverInput, serialKey, stateInput, valueToday, warrantyOf } from './inventory.ts'
import { createPerson } from './people.ts'

async function setup(devices: Device[]) {
  const store = openStore(join(await mkdtemp(join(tmpdir(), 'inventory-test-')), 'panel.db'))
  const mesh = {
    listDevices: async () => devices,
    lastConnects: async () => ({}),
    systemInfo: async () => null,
    listGroups: async () => [{ id: 'mesh//pcs', name: 'Windows PCs' }, { id: 'mesh//test', name: 'Test devices' }],
  } as unknown as Mesh
  const fleet = new Fleet(mesh, store)
  const audit = new Audit(store, 'panel')
  return { store, fleet, inventory: new Inventory(store, fleet, audit) }
}

const device = (id: string, kind: Device['kind'] = 'pc', groupId = 'mesh//pcs', online = true): Device => ({
  id,
  name: id.replace('node//', '').toUpperCase(),
  groupId,
  kind,
  owner: '',
  online,
  system: '',
  ip: '',
})

test('every recognized device with the app becomes one item, never twice, and test or unconfirmed devices stay out', async () => {
  const devices = [device('node//nb-diego'), device('node//galaxy', 'phone'), device('node//vm', 'pc', 'mesh//test'), device('node//stranger')]
  const { store, fleet, inventory } = await setup(devices)
  const diego = createPerson(store, { name: 'Otto Quintela', email: 'diego@example.com', area: 'Produto' }, 'op@example.com')
  fleet.confirm('node//nb-diego', diego.id, 'NB-DIEGO-02', 'op@example.com')
  fleet.confirm('node//galaxy', null, null, 'op@example.com')
  fleet.confirm('node//vm', null, null, 'op@example.com')
  fleet.saveReading('node//nb-diego', 'facts', { manufacturer: 'Dell Inc.', model: 'Latitude 5440', serial: '7XK2L93' })

  const first = await inventory.list()
  await inventory.list()

  assert.equal(first.items.length, 2)
  const notebook = first.items.find((item) => item.device?.id === 'node//nb-diego')!
  assert.equal(notebook.kind, 'computer')
  assert.equal(notebook.serial, '7XK2L93')
  assert.equal(notebook.model, 'Dell Inc. Latitude 5440')
  assert.equal(notebook.state, 'in_use')
  assert.equal(notebook.person?.name, 'Otto Quintela')
  assert.equal(notebook.missingPurchase, true)
  assert.deepEqual(notebook.link, { reason: 'app', at: notebook.link?.at })
  const phone = first.items.find((item) => item.device?.id === 'node//galaxy')!
  assert.equal(phone.kind, 'phone')
  assert.equal(phone.state, 'in_stock')
  assert.equal(phone.serial, null)
  assert.equal(first.totals.missingPurchase, 2)
  assert.equal(inventory.count(), 2)
  assert.equal(listAudit(store).filter((event) => event.action === 'inventory item created').length, 2)
  assert.deepEqual(inventory.itemForDevice('node//nb-diego'), { id: notebook.id, tag: null })
  assert.equal(inventory.itemForDevice('node//vm'), null)
})

test('the serial arrives after the item and fills it once', async () => {
  const devices = [device('node//nb')]
  const { fleet, inventory } = await setup(devices)
  fleet.confirm('node//nb', null, null, 'op@example.com')
  await inventory.list()
  fleet.saveReading('node//nb', 'identity', { serial: 'PF3KX2QM' })
  const { items } = await inventory.list()
  assert.equal(items.length, 1)
  assert.equal(items[0].serial, 'PF3KX2QM')
})

test('a reinstalled PC keeps its item: the serial moves the link to the new device once the old one is offline', async () => {
  const devices = [device('node//old', 'pc', 'mesh//pcs', false), device('node//new')]
  const { store, fleet, inventory } = await setup(devices)
  fleet.confirm('node//old', null, 'NB-MARINA-01', 'op@example.com')
  fleet.saveReading('node//old', 'facts', { serial: 'pf3-kx2 qm' })
  await inventory.sync(await fleet.list())
  fleet.confirm('node//new', null, 'NB-MARINA-01', 'op@example.com')
  fleet.saveReading('node//new', 'facts', { serial: 'PF3KX2QM' })

  const { items } = await inventory.list()

  assert.equal(items.length, 1)
  assert.equal(items[0].device?.id, 'node//new')
  assert.equal(items[0].link?.reason, 'serial')
  const linked = listAudit(store).find((event) => event.action === 'inventory item linked')
  assert.equal(linked?.detail, 'serial pf3-kx2 qm · before OLD')
})

test('a factory placeholder is not a serial, so two PCs with it stay two items', async () => {
  assert.equal(serialKey('To be filled by O.E.M.'), null)
  assert.equal(serialKey('Default string'), null)
  assert.equal(serialKey('0000000'), null)
  assert.equal(serialKey(' 7xk-2l93 '), '7XK2L93')
  assert.equal(serialKey('0000-0015-2888-3805-4684-6742-24'), '00000015288838054684674224')
  assert.equal(deviceSerial({ facts: { value: { serial: 'Default string' }, at: '' }, identity: { value: { serial: 'ABC123' }, at: '' } }), 'ABC123')

  const devices = [device('node//a'), device('node//b')]
  const { fleet, inventory } = await setup(devices)
  for (const id of ['node//a', 'node//b']) {
    fleet.confirm(id, null, null, 'op@example.com')
    fleet.saveReading(id, 'facts', { serial: 'To be filled by O.E.M.' })
  }
  assert.equal((await inventory.list()).items.length, 2)
})

test('the value today falls in a straight line over the life of the kind, and the warranty warns 60 days ahead', () => {
  const today = new Date('2026-10-28T15:00:00Z')
  assert.deepEqual(valueToday('computer', 789_000, '2024-01-10', today), {
    paidCents: 789_000,
    todayCents: 355_050,
    monthlyCents: 13_150,
    monthsUsed: 33,
    lifeMonths: 60,
  })
  assert.equal(valueToday('computer', 789_000, '2020-01-10', today)?.todayCents, 0)
  assert.equal(valueToday('furniture', 120_000, '2025-10-28', today)?.todayCents, 108_000)
  assert.equal(valueToday('chip', 3_000, '2024-01-15', today), null)
  assert.equal(valueToday('computer', null, '2024-01-10', today), null)
  assert.equal(warrantyOf('2026-11-10', today)?.status, 'ending')
  assert.equal(warrantyOf('2027-01-10', today)?.status, 'ok')
  assert.equal(warrantyOf('2026-05-01', today)?.status, 'over')
  assert.equal(warrantyOf(null, today), null)
})

test('the PC summary and the server inventory both carry the BIOS serial', () => {
  assert.match(PC_FACTS_SCRIPT, /serial = \$bios\.SerialNumber/)
  assert.equal(serialFromInventory({ identifiers: { bios_serial: ' 7XK2L93 ' } }), '7XK2L93')
  assert.equal(serialFromInventory({}), null)
})

test('an item page shows since when the person has it and only the events of its life', async () => {
  const devices = [device('node//nb')]
  const { store, fleet, inventory } = await setup(devices)
  const audit = new Audit(store, 'panel')
  const caio = createPerson(store, { name: 'Ícaro Bellini', email: 'caio@example.com' }, 'op@example.com')
  fleet.confirm('node//nb', null, null, 'op@example.com')
  await audit.record({ operator: 'op@example.com', pc: 'NB', deviceId: 'node//nb', action: 'device confirmed', detail: 'to stock' })
  fleet.assign('node//nb', caio.id)
  await audit.record({ operator: 'op@example.com', pc: 'NB', deviceId: 'node//nb', action: 'device assigned', detail: 'Ícaro Bellini' })
  await audit.record({ operator: 'op@example.com', pc: 'NB', deviceId: 'node//nb', action: 'diagnostic: disk' })
  const { items } = await inventory.list()

  const detail = await inventory.get(items[0].id)

  assert.equal(detail.item.person?.name, 'Ícaro Bellini')
  assert.deepEqual(
    detail.history.map((event) => event.action),
    ['inventory item created', 'device assigned', 'device confirmed'],
  )
  assert.equal(detail.holderSince, detail.history[1].at)
  await assert.rejects(inventory.get(999), /item not found/)
})

test('an item made by hand gets its person, and a repeated patrimônio or serial is refused', async () => {
  const { store, inventory } = await setup([])
  const caio = createPerson(store, { name: 'Ícaro Bellini', email: 'caio@example.com' }, 'op@example.com')

  const id = await inventory.create({ kind: 'monitor', model: 'Monitor LG 29"', tag: 'nw-0121', serial: '405NTAB2K118', personId: caio.id }, 'op@example.com')

  const { item, holdings, history } = await inventory.get(id)
  assert.equal(item.tag, 'NW-0121')
  assert.equal(item.state, 'in_use')
  assert.equal(item.person?.name, 'Ícaro Bellini')
  assert.equal(item.holding?.kind, 'delivery')
  assert.deepEqual(
    holdings.map((holding) => [holding.personName, holding.endedAt]),
    [['Ícaro Bellini', null]],
  )
  assert.deepEqual(
    history.map((event) => event.action),
    ['inventory item handed over', 'inventory item created'],
  )
  await assert.rejects(inventory.create({ kind: 'monitor', tag: 'NW-0121' }, 'op@example.com'), /patrimônio already used/)
  await assert.rejects(inventory.create({ kind: 'monitor', serial: '405-NTAB-2K118' }, 'op@example.com'), new RegExp(`serial already in item ${id}`))
  assert.equal(inventory.lookupSerial('405ntab2k118')?.id, id)
  assert.equal(inventory.lookupSerial('nada'), null)
})

test('handing over a device with the app moves it in Aparelhos too, and the earlier person stays in the history', async () => {
  const devices = [device('node//nb-diego')]
  const { store, fleet, inventory } = await setup(devices)
  const diego = createPerson(store, { name: 'Otto Quintela', email: 'diego@example.com' }, 'op@example.com')
  const caio = createPerson(store, { name: 'Ícaro Bellini', email: 'caio@example.com' }, 'op@example.com')
  fleet.confirm('node//nb-diego', diego.id, 'NB-DIEGO-02', 'op@example.com')
  const [{ id }] = (await inventory.list()).items

  await inventory.handOver(id, handOverInput.parse({ personId: caio.id, returnCondition: 'ok' }), 'op@example.com')

  const detail = await inventory.get(id)
  assert.equal(detail.item.person?.name, 'Ícaro Bellini')
  assert.equal((await fleet.get('node//nb-diego')).person?.name, 'Ícaro Bellini')
  assert.deepEqual(
    detail.holdings.map((holding) => [holding.personName, holding.endedAt === null, holding.returnCondition]),
    [
      ['Ícaro Bellini', true, null],
      ['Otto Quintela', false, 'ok'],
    ],
  )

  await inventory.handOver(id, handOverInput.parse({ personId: null, returnCondition: 'damaged', returnNote: 'tela riscada' }), 'op@example.com')
  const stocked = await inventory.get(id)
  assert.equal(stocked.item.state, 'in_stock')
  assert.equal(stocked.item.person, null)
  assert.equal((await fleet.get('node//nb-diego')).state, 'in_stock')
  assert.equal(stocked.holdings[0].returnNote, 'tela riscada')
  assert.match(stocked.history[0].detail ?? '', /returned damaged: tela riscada/)
})

test('a loan has a return date, and a damaged return needs a note', async () => {
  const { store, inventory } = await setup([])
  const marina = createPerson(store, { name: 'Lívia Montserrat', email: 'marina@example.com' }, 'op@example.com')
  const id = await inventory.create({ kind: 'peripheral', model: 'Headset Jabra Evolve2 40' }, 'op@example.com')

  assert.equal(handOverInput.safeParse({ personId: marina.id, kind: 'loan' }).success, false)
  assert.equal(handOverInput.safeParse({ personId: null, returnCondition: 'damaged' }).success, false)
  await inventory.handOver(id, handOverInput.parse({ personId: marina.id, kind: 'loan', dueOn: '2026-11-07' }), 'op@example.com')

  const { item } = await inventory.get(id)
  assert.equal(item.state, 'on_loan')
  assert.deepEqual(item.holding && { kind: item.holding.kind, dueOn: item.holding.dueOn }, { kind: 'loan', dueOn: '2026-11-07' })
})

test('repair and disposal say why; a device in repair keeps its state in Aparelhos, a lost one changes there too', async () => {
  const devices = [device('node//nb')]
  const { store, fleet, inventory } = await setup(devices)
  const diego = createPerson(store, { name: 'Otto Quintela', email: 'diego@example.com' }, 'op@example.com')
  fleet.confirm('node//nb', diego.id, 'NB-DIEGO-02', 'op@example.com')
  const [{ id }] = (await inventory.list()).items

  assert.equal(stateInput.safeParse({ state: 'in_repair' }).success, false)
  await inventory.setState(id, stateInput.parse({ state: 'in_repair', note: 'Assistência Ponto Info' }), 'op@example.com')
  assert.equal((await inventory.get(id)).item.state, 'in_repair')
  assert.equal((await fleet.get('node//nb')).state, 'in_use')

  await inventory.setState(id, stateInput.parse({ state: 'lost' }), 'op@example.com')
  assert.equal((await inventory.get(id)).item.state, 'lost')
  assert.equal((await fleet.get('node//nb')).state, 'lost')
})

test('editing records which fields changed and keeps the serial unique', async () => {
  const { store, inventory } = await setup([])
  const first = await inventory.create({ kind: 'computer', serial: 'PF3KX2QM' }, 'op@example.com')
  const second = await inventory.create({ kind: 'computer' }, 'op@example.com')

  await inventory.edit(second, { kind: 'computer', model: 'Dell Latitude 5440', priceCents: 789_000, purchasedOn: '2024-01-10' }, 'op@example.com')

  const { item, history } = await inventory.get(second)
  assert.equal(item.value?.todayCents !== undefined, true)
  assert.equal(history[0].action, 'inventory item edited')
  assert.equal(history[0].detail, 'model, purchased_on, price_cents')
  await assert.rejects(inventory.edit(second, { kind: 'computer', serial: 'pf3kx2qm' }, 'op@example.com'), new RegExp(`serial already in item ${first}`))
  assert.equal(listAudit(store).filter((event) => event.action === 'inventory item edited').length, 1)
})

test('a chip keeps its number, carrier and the phone it is in, and has no purchase to miss', async () => {
  const { inventory } = await setup([])
  const phone = await inventory.create({ kind: 'phone', tag: 'NW-0133', model: 'Galaxy A54' }, 'op@example.com')
  const monitor = await inventory.create({ kind: 'monitor', tag: 'NW-0121' }, 'op@example.com')
  const chip = await inventory.create({ kind: 'chip', tag: 'NW-0152', serial: '8955101234567890123', phoneNumber: '+55 11 97420-0193', carrier: 'Vivo', inItemId: phone }, 'op@example.com')

  const { item } = await inventory.get(chip)
  assert.deepEqual(item.chip, { number: '(11) 97420-0193', carrier: 'Vivo', inItem: { id: phone, title: 'Galaxy A54', tag: 'NW-0133' } })
  assert.equal(item.missingPurchase, false)
  assert.equal(item.value, null)
  assert.deepEqual((await inventory.get(phone)).item.chips, [{ id: chip, number: '(11) 97420-0193', carrier: 'Vivo', tag: 'NW-0152' }])

  await assert.rejects(inventory.edit(chip, { kind: 'chip', tag: 'NW-0152', phoneNumber: '11974200193', inItemId: monitor }, 'op@example.com'), /goes in a phone/)
  await inventory.edit(chip, { kind: 'chip', tag: 'NW-0152', phoneNumber: '1137420193', carrier: 'Claro', inItemId: null }, 'op@example.com')
  assert.deepEqual((await inventory.get(chip)).item.chip, { number: '(11) 3742-0193', carrier: 'Claro', inItem: null })
  assert.deepEqual((await inventory.get(phone)).item.chips, [])

  await inventory.edit(monitor, { kind: 'monitor', tag: 'NW-0121', phoneNumber: '11974200193', carrier: 'Vivo' }, 'op@example.com')
  assert.equal((await inventory.get(monitor)).item.chip, null)
})

test('a discarded chip leaves the phone it was in', async () => {
  const { inventory } = await setup([])
  const phone = await inventory.create({ kind: 'phone', tag: 'NW-0133', model: 'Galaxy A54' }, 'op@example.com')
  const chip = await inventory.create({ kind: 'chip', tag: 'NW-0152', phoneNumber: '11974200193', carrier: 'Vivo', inItemId: phone }, 'op@example.com')

  await inventory.setState(chip, { state: 'disposed', note: 'linha cancelada' }, 'op@example.com')

  assert.deepEqual((await inventory.get(phone)).item.chips, [])
})

test('an item whose device left the support app shows its last known name, never the internal id', async () => {
  const devices = [device('node//gone$abc')]
  const { store, fleet, inventory } = await setup(devices)
  fleet.confirm('node//gone$abc', null, null, 'op@example.com')
  await inventory.sync(await fleet.list())
  await new Promise((done) => setTimeout(done, 5))
  new Audit(store, 'panel').record({ operator: 'op@example.com', pc: 'Mac-mini.local', deviceId: 'node//gone$abc', action: 'diagnostic' })
  store.prepare('UPDATE device_profiles SET display_name = NULL').run()
  devices.length = 0
  fleet.invalidate()

  const { items } = await inventory.list()

  assert.equal(items[0].device?.present, false)
  assert.equal(items[0].device?.name, 'Mac-mini.local')
})
