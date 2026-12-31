import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Audit, listAudit } from '../audit.ts'
import type { Device, Mesh } from '../mesh.ts'
import { openStore } from '../store.ts'
import { Fleet } from './fleet.ts'
import { Inventory, valueToday } from './inventory.ts'
import { type ImportInput, InventoryImport, guessColumns, parseDate, parseKind, parseMoney, parseState, parseTag, parseWarranty } from './inventory-import.ts'
import { createPerson } from './people.ts'

process.env.ASSET_TAG_PREFIX = 'NW'

const OPERATOR = 'op@example.com'

const device = (id: string, kind: Device['kind'] = 'pc'): Device => ({
  id,
  name: id.replace('node//', '').toUpperCase(),
  groupId: 'mesh//pcs',
  kind,
  owner: '',
  online: true,
  system: '',
  ip: '',
})

async function setup() {
  const store = openStore(join(await mkdtemp(join(tmpdir(), 'inventory-import-test-')), 'panel.db'))
  const mesh = {
    listDevices: async () => [device('node//nb-diego'), device('node//galaxy', 'phone')],
    lastConnects: async () => ({}),
    systemInfo: async () => null,
    listGroups: async () => [{ id: 'mesh//pcs', name: 'Windows PCs' }],
  } as unknown as Mesh
  const fleet = new Fleet(mesh, store)
  const audit = new Audit(store, 'panel')
  const inventory = new Inventory(store, fleet, audit)
  const diego = createPerson(store, { name: 'Otto Quintela', email: 'diego@example.com' }, OPERATOR)
  const beatriz = createPerson(store, { name: 'Maitê Arruda', email: 'beatriz@example.com' }, OPERATOR)
  const marina = createPerson(store, { name: 'Lívia Montserrat', email: 'marina@example.com' }, OPERATOR)
  fleet.confirm('node//nb-diego', diego.id, 'NB-DIEGO-02', OPERATOR)
  fleet.saveReading('node//nb-diego', 'facts', { model: 'Latitude 5440', serial: '7XK2L93' })
  fleet.confirm('node//galaxy', beatriz.id, 'Galaxy A54', OPERATOR)
  const repaired = await inventory.create({ kind: 'computer', tag: 'NW-0097', serial: 'PF3KX2QM', model: 'Lenovo ThinkPad E14' }, OPERATOR)
  return { store, inventory, importer: new InventoryImport(store, inventory, audit), people: { diego, beatriz, marina }, repaired }
}

const HEADERS = ['Equipamento', 'Nº Série', 'Patrimônio', 'Responsável', 'Situação', 'Dt. Compra', 'Valor', 'NF', 'Garantia', 'Deprec. acumulada', 'Obs']

function sheet(rows: (string | number | null)[][], decisions: ImportInput['decisions'] = {}): ImportInput {
  return {
    fileName: 'controle-equipamentos-2026.xlsx',
    sheet: 'Equipamentos',
    headers: HEADERS,
    rows: rows.map((cells, index) => ({ line: index + 2, cells })),
    mapping: guessColumns(HEADERS, {}).map((guess) => guess.field),
    decisions,
  }
}

const ROWS: (string | number | null)[][] = [
  ['Notebook Dell Latitude 5440', '7XK2L93', '0108', 'Otto Quintela', 'Em uso', '10/01/2024', 7890, '48213', '36 meses', '4.339,50', null],
  ['Lenovo ThinkPad E14', 'PF3KX2QM', 'NW-0097', null, 'Conserto', null, 'R$ 4.990,00', '47902', null, null, null],
  ['Monitor LG 29"', '405NTAB2K118', '121', 'diego@example.com', 'Em uso', 45301, '1.290', null, null, null, 'home office'],
  ['Galaxy A54', '356789104474471', '133', 'Maitê Arruda', 'Em uso', '2024-03-02', '2.199,00', null, '12', null, null],
  ['Headset Jabra Evolve2 40', '2311A09K', '144', 'Yara Penteado', 'Em uso', null, null, null, null, null, null],
  ['Dell Latitude 5440', '9QJ4M21', '112', 'Otto Quintela', 'Estoque', null, null, null, null, null, null],
  ['Dell Latitude 5440', '9QJ4M22', 'NW-0112', null, 'Estoque', null, null, null, null, null, null],
  ['Monitor Dell 24"', 'CN0F2X7Q', '207', 'Otto Quintela', 'Em uso', null, 'ver NF', null, null, null, null],
  [null, null, null, null, null, null, 'R$ 368.900,00', null, null, null, null],
  ['Cadeira Flexform', null, '301', 'Lívia M.', 'Em uso', null, null, null, null, null, null],
]

test('the panel guesses the columns of a real spreadsheet and remembers what someone chose', () => {
  assert.deepEqual(
    guessColumns(HEADERS, {}).map((guess) => guess.field),
    ['item', 'serial', 'tag', 'person', 'state', 'purchasedOn', 'price', 'invoice', 'warranty', 'depreciation', 'note'],
  )
  assert.deepEqual(
    guessColumns(['Onde está', 'Fornecedor', 'Centro de custo', 'IMEI', 'E-mail', 'Valor atual', 'Sei lá'], {}).map((guess) => guess.field),
    ['place', 'supplier', 'costCenter', 'serial', 'person', 'bookValue', null],
  )
  assert.deepEqual(guessColumns(['Sei lá'], { 'sei la': 'note' }), [{ field: 'note', source: 'saved' }])
})

test('an English spreadsheet is read the same way', () => {
  assert.deepEqual(
    guessColumns(['Device', 'Serial number', 'Asset tag', 'Assigned to', 'Status', 'Location', 'Purchase date', 'Price', 'Vendor', 'Invoice', 'Warranty', 'Cost center', 'Notes'], {}).map(
      (guess) => guess.field,
    ),
    ['item', 'serial', 'tag', 'person', 'state', 'place', 'purchasedOn', 'price', 'supplier', 'invoice', 'warranty', 'costCenter', 'note'],
  )
  assert.equal(parseKind('Dell Latitude 5440 laptop'), 'computer')
  assert.equal(parseKind('Logitech keyboard'), 'peripheral')
  assert.equal(parseKind('Office chair'), 'furniture')
  assert.equal(parseKind('Pixel 8 phone'), 'phone')
  assert.equal(parseState('In use'), 'in_use')
  assert.equal(parseState('Inactive'), undefined)
  assert.equal(parseState('Spare'), 'in_stock')
  assert.equal(parseState('Stolen'), 'lost')
  assert.equal(parseState('In repair'), 'in_repair')
})

test('dates, money, warranty, patrimônio, kind and state are read the way people write them', () => {
  assert.equal(parseDate('10/01/2024'), '2024-01-10')
  assert.equal(parseDate('10/1/24'), '2024-01-10')
  assert.equal(parseDate(45301), '2024-01-10')
  assert.equal(parseDate('jan/2024'), '2024-01-01')
  assert.equal(parseDate('31/02/2024'), undefined)
  assert.equal(parseDate(''), null)
  assert.equal(parseMoney('R$ 7.890,00'), 789_000)
  assert.equal(parseMoney('7890'), 789_000)
  assert.equal(parseMoney(7890.5), 789_050)
  assert.equal(parseMoney('4.339,50'), 433_950)
  assert.equal(parseMoney('1.290'), 129_000)
  assert.equal(parseMoney('ver NF'), undefined)
  assert.equal(parseWarranty('36 meses', '2024-01-10'), '2027-01-10')
  assert.equal(parseWarranty('1 ano', '2024-01-31'), '2025-01-31')
  assert.equal(parseWarranty(12, '2024-03-02'), '2025-03-02')
  assert.deepEqual(parseWarranty('36 meses', null), { months: 36 })
  assert.equal(parseWarranty('15/03/2027', null), '2027-03-15')
  assert.equal(parseTag('0108'), 'NW-0108')
  assert.equal(parseTag('108'), 'NW-0108')
  assert.equal(parseTag('nw 108'), 'NW-0108')
  assert.equal(parseTag('NB-01'), 'NB-01')
  assert.equal(parseKind('Notebook Dell Latitude 5440'), 'computer')
  assert.equal(parseKind('Carregador do notebook'), 'peripheral')
  assert.equal(parseKind('Galaxy A54'), 'phone')
  assert.equal(parseKind('Cadeira Flexform'), 'furniture')
  assert.equal(parseKind('Grampeador'), null)
  assert.equal(parseState('Em uso'), 'in_use')
  assert.equal(parseState('Sem uso'), 'in_stock')
  assert.equal(parseState('Manutenção'), 'in_repair')
  assert.equal(parseState('Baixado'), 'disposed')
  assert.equal(parseState('???'), undefined)
})

test('the review sorts every row: links to the app, completes, creates, asks to confirm or holds a problem', async () => {
  const { importer, people } = await setup()

  const review = await importer.review(sheet(ROWS))
  const row = (line: number) => review.rows.find((candidate) => candidate.line === line)!

  assert.deepEqual(review.skipped, [10])
  assert.equal(row(2).outcome, 'link')
  assert.equal(row(2).ready, true)
  assert.equal(row(2).target?.device, 'NB-DIEGO-02')
  assert.deepEqual(
    row(2).changes.map((change) => change.field),
    ['tag', 'model', 'purchased_on', 'price_cents', 'invoice', 'warranty_until'],
  )
  assert.equal(row(3).outcome, 'update')
  assert.deepEqual(row(3).changes, [
    { field: 'price_cents', before: null, after: 499_000 },
    { field: 'invoice', before: null, after: '47902' },
  ])
  assert.equal(row(4).outcome, 'new')
  assert.equal(row(4).person?.id, people.diego.id)
  assert.equal(row(4).kind, 'monitor')
  assert.equal(row(5).outcome, 'confirm')
  assert.equal(row(5).target?.device, 'Galaxy A54')
  assert.equal(row(5).ready, false)
  assert.deepEqual(row(6).problems, [{ code: 'unknown_person', text: 'Yara Penteado', suggestion: null }])
  assert.deepEqual(row(7).problems, [{ code: 'duplicate_tag', lines: [8] }])
  assert.deepEqual(row(8).problems, [{ code: 'duplicate_tag', lines: [7] }])
  assert.deepEqual(row(9).problems, [{ code: 'bad_value', field: 'price', text: 'ver NF' }])
  assert.deepEqual(row(11).problems, [{ code: 'partial_person', text: 'Lívia M.', suggestion: { id: people.marina.id, name: 'Lívia Montserrat' } }])
  assert.deepEqual(review.totals, { rows: 9, new: 1, link: 1, update: 1, same: 0, confirm: 1, problem: 5 })
  assert.equal(review.value?.sheetCents, 355_050)
  assert.equal(review.value?.panelCents, valueToday('computer', 789_000, '2024-01-10')?.todayCents)
})

test('decisions settle the rows that wait for someone', async () => {
  const { importer, people } = await setup()
  const { rows: first } = await importer.review(sheet(ROWS))
  const galaxy = first.find((row) => row.line === 5)!.target!.id

  const review = await importer.review(sheet(ROWS, { '5': { match: galaxy }, '6': { personId: null }, '9': { priceCents: 129_900 }, '11': { personId: people.marina.id } }))
  const row = (line: number) => review.rows.find((candidate) => candidate.line === line)!

  assert.equal(row(5).outcome, 'link')
  assert.equal(row(5).ready, true)
  assert.equal(row(6).ready, true)
  assert.equal(row(6).person, null)
  assert.equal(row(9).ready, true)
  assert.equal(row(11).person?.name, 'Lívia Montserrat')
  assert.deepEqual(review.totals, { rows: 9, new: 4, link: 2, update: 1, same: 0, confirm: 0, problem: 2 })

  const other = await importer.review(sheet(ROWS, { '5': { match: 'new' } }))
  assert.equal(other.rows.find((candidate) => candidate.line === 5)!.outcome, 'new')
})

test('a row never overwrites what the panel already knows: a different value holds it until someone keeps the panel', async () => {
  const { inventory, importer, repaired } = await setup()
  await inventory.edit(repaired, { kind: 'computer', tag: 'NW-0097', serial: 'PF3KX2QM', model: 'Lenovo ThinkPad E14', priceCents: 450_000 }, OPERATOR)

  const held = (await importer.review(sheet([ROWS[1]]))).rows[0]
  assert.deepEqual(held.problems, [{ code: 'conflict' }])
  assert.deepEqual(held.conflicts, [{ field: 'price_cents', panel: 450_000, sheet: 499_000 }])

  const kept = (await importer.review(sheet([ROWS[1]], { '2': { keep: true } }))).rows[0]
  assert.equal(kept.ready, true)
  await importer.commit(sheet([ROWS[1]], { '2': { keep: true } }), OPERATOR)
  const { item } = await inventory.get(repaired)
  assert.equal(item.purchase.priceCents, 450_000)
  assert.equal(item.purchase.invoice, '47902')
})

test('saving writes only the ready rows, and undo takes the whole import back without touching later edits', async () => {
  const { store, inventory, importer, people } = await setup()

  const result = await importer.commit(sheet(ROWS), OPERATOR)

  assert.deepEqual(result, { importId: result.importId, created: 1, updated: 2 })
  const { items } = await inventory.list()
  const monitor = items.find((item) => item.tag === 'NW-0121')!
  assert.equal(monitor.source, 'import')
  assert.equal(monitor.person?.id, people.diego.id)
  assert.equal(monitor.purchase.on, '2024-01-10')
  const notebook = items.find((item) => item.device?.name === 'NB-DIEGO-02')!
  assert.equal(notebook.tag, 'NW-0108')
  assert.equal(notebook.warranty?.until, '2027-01-10')
  assert.equal(
    items.find((item) => item.tag === 'NW-0144'),
    undefined,
  )
  assert.equal(
    (await inventory.get(monitor.id)).history.some((event) => event.action === 'inventory item note' && event.detail === 'home office'),
    true,
  )
  assert.equal(importer.columns(['Responsável'])[0].source, 'saved')
  assert.equal(listAudit(store).find((event) => event.action === 'inventory imported')?.detail, `${result.importId} · Equipamentos · 1 new · 2 completed`)

  await inventory.edit(
    notebook.id,
    {
      kind: 'computer',
      tag: 'NW-0108',
      serial: '7XK2L93',
      model: 'Dell Latitude 5440',
      priceCents: 800_000,
      purchasedOn: '2024-01-10',
      invoice: '48213',
      warrantyUntil: '2027-01-10',
    },
    OPERATOR,
  )
  await importer.undo(result.importId, OPERATOR)

  const after = await inventory.list()
  assert.equal(
    after.items.some((item) => item.tag === 'NW-0121'),
    false,
  )
  const back = after.items.find((item) => item.device?.name === 'NB-DIEGO-02')!
  assert.equal(back.tag, null)
  assert.equal(back.purchase.priceCents, 800_000)
  assert.equal(back.person?.id, people.diego.id)
  const detail = importer.detail(result.importId)
  assert.equal(detail.canUndo, false)
  assert.equal(detail.items.length, 3)
  await assert.rejects(importer.undo(result.importId, OPERATOR), /already undone/)
})

test('an item with nobody gets the person from the sheet, and undo puts it back in stock', async () => {
  const { inventory, importer, people, repaired } = await setup()
  const rows = [['Lenovo ThinkPad E14', 'PF3KX2QM', 'NW-0097', 'Lívia Montserrat', 'Em uso', null, null, null, null, null, null]]

  const { importId } = await importer.commit(sheet(rows), OPERATOR)
  assert.equal((await inventory.get(repaired)).item.person?.id, people.marina.id)

  await importer.undo(importId, OPERATOR)
  const { item } = await inventory.get(repaired)
  assert.equal(item.person, null)
  assert.equal(item.state, 'in_stock')
})

test('a sheet of chips comes in as chips, with the line written the same way every time', async () => {
  const { inventory, importer } = await setup()
  const headers = ['Linha', 'Operadora', 'ICCID', 'Patrimônio', 'Responsável', 'Situação']
  const input: ImportInput = {
    fileName: 'controle-equipamentos-2026.xlsx',
    sheet: 'Chips',
    headers,
    rows: [
      { line: 2, cells: ['11 90000-0001', 'Vivo', '8955101234567890123', 160, 'Maitê Arruda', 'Em uso'] },
      { line: 3, cells: ['(11) 90000-0002', 'Claro', '8955051234567890124', 161, null, 'Estoque'] },
    ],
    mapping: guessColumns(headers, {}).map((guess) => guess.field),
    decisions: {},
  }
  assert.deepEqual(input.mapping, ['phoneNumber', 'carrier', 'serial', 'tag', 'person', 'state'])

  const review = await importer.review(input)
  assert.deepEqual(
    review.rows.map((row) => [row.kind, row.title, row.outcome, row.ready]),
    [
      ['chip', 'Chip (11) 90000-0001', 'new', true],
      ['chip', 'Chip (11) 90000-0002', 'new', true],
    ],
  )
  await importer.commit(input, OPERATOR)
  const chips = (await inventory.list()).items.filter((item) => item.kind === 'chip')
  assert.deepEqual(
    chips.map((item) => [item.tag, item.chip?.number, item.chip?.carrier, item.person?.name ?? null]),
    [
      ['NW-0160', '(11) 90000-0001', 'Vivo', 'Maitê Arruda'],
      ['NW-0161', '(11) 90000-0002', 'Claro', null],
    ],
  )
})
