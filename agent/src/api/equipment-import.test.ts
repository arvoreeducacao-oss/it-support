import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Audit } from '../audit.ts'
import type { Device, Mesh } from '../mesh.ts'
import { openStore } from '../store.ts'
import { type EquipmentInput, EquipmentImport, complaintsFrom, equipmentInput, sheetMoment } from './equipment-import.ts'
import { Fleet } from './fleet.ts'
import { Inventory } from './inventory.ts'
import { InventoryImport } from './inventory-import.ts'
import { createPerson, listAllPeople } from './people.ts'
import { bandOf, replacementOf } from './replacement.ts'

process.env.ASSET_TAG_PREFIX = 'NW'

process.env.SUPPORT_TIMEZONE = 'America/Sao_Paulo'

const OPERATOR = 'op@example.com'

async function setup(devices: Device[] = []) {
  const store = openStore(join(await mkdtemp(join(tmpdir(), 'equipment-import-test-')), 'panel.db'))
  const mesh = {
    listDevices: async () => devices,
    lastConnects: async () => ({}),
    systemInfo: async () => null,
    listGroups: async () => [{ id: 'mesh//pcs', name: 'Windows PCs' }],
  } as unknown as Mesh
  const fleet = new Fleet(mesh, store)
  const audit = new Audit(store, 'panel')
  const inventory = new Inventory(store, fleet, audit)
  return { store, fleet, inventory, importer: new EquipmentImport(store, inventory, audit), undoer: new InventoryImport(store, inventory, audit) }
}

const PEOPLE_HEADERS = ['Nome', 'E-mail', 'Área', 'Cargo', 'Status', 'Data desligamento', 'Patrimônio', 'Notebook', 'RAM', 'Prioridade', 'Pontuação', 'Monitor', 'Fone de ouvido', 'Mouse com fio']
const NOTEBOOK_HEADERS = ['Patrimônio', 'Nº série', 'Fabricante', 'Modelo', 'Processador', 'RAM', 'Armazenamento', 'Sistema', 'Ano', 'Status', 'Responsável', 'Área', 'Prioridade', 'Pontuação', 'Motivos', 'Revisar', 'Observações']
const MOVEMENT_HEADERS = ['Data', 'Tipo', 'Colaborador', 'Item', 'Detalhe', 'Por']

const PEOPLE = [
  ['Celina Brandão', 'renata.souza@example.com', 'Implementação', 'Analista de implementação', 'Ativo', null, null, 'Lenovo IdeaPad 3', '8 GB', 'Crítica', '92', '1', '1', '0'],
  ['Davi Saraiva', 'tiago.campos@example.com', 'Atendimento', 'Supervisor de atendimento', 'Ativo', null, null, 'Dell Latitude 3420', '8 GB', 'Média', '30', '0', '0', '1'],
  ['Ícaro Bellini', 'caio.ferraz@example.com', 'Finanças', 'Jovem aprendiz', 'Ativo', null, null, null, null, null, null, '0', '0', '0'],
  ['Iara Fontoura', 'julia.mendes@example.com', 'Pedagógico', 'Especialista', 'Desligado', '30/09/2026', null, 'Apple MacBook Air (M2)', '8 GB', 'Baixa', '20', '0', '1', '0'],
  ['Noemi Castello', 'paula.nogueira@example.com', 'Comercial', 'Consultora', 'Desligado', '30/09/2026', null, null, null, null, null, '0', '0', '0'],
  ['Lívia Montserrat', 'marina@example.com', 'Tech', 'Especialista pedagógica', 'Ativo', null, null, 'Dell Latitude 3420', '16 GB', 'Baixa', '10', '1', '0', '0'],
]

const NOTEBOOKS = [
  [null, null, 'Lenovo', 'IdeaPad 3 15ITL6 (82MD)', 'Intel Core i5-1135G7', '8 GB', '128 GB', 'Windows 11', '2021', 'Em uso', 'Celina Brandão', 'Implementação', 'Crítica', 92, '5 anos de uso; 8 GB de RAM; 128 GB de disco; trava frequentemente; defeito físico; problema de software', null, 'trava ao abrir o Meet'],
  [null, null, 'Dell', 'Latitude 3420', 'Intel Core i5-1135G7', '8 GB', '256 GB', 'Windows 11 Pro', '2022', 'Em uso', 'Davi Saraiva', 'Atendimento', 'Média', 30, '4 anos de uso; 8 GB de RAM', null, null],
  [null, null, 'Dell', 'Latitude 3420', 'Intel Core i5-1135G7', '16 GB', '256 GB', 'Windows 11 Pro', '2024', 'Em uso', 'Lívia Montserrat', 'Tech', 'Baixa', 10, null, null, null],
  [null, null, 'Apple', 'MacBook Air (M2)', 'Apple M2', '8 GB', '256 GB', 'macOS', '2023', 'Em uso', 'Iara Fontoura', 'Pedagógico', 'Baixa', 20, '8 GB de RAM', null, null],
  ['IT-NOTE-27', null, 'Dell', 'Dell (modelo não identificado)', null, '4 GB', '128 GB', 'Windows 11', '2025', 'Reserva', null, null, null, null, null, 'Sim', null],
  [null, null, 'Notebook Particular', 'Notebook Particular', null, '8 GB', '256 GB', null, '2026', 'Em uso', 'Ícaro Bellini', 'Finanças', 'Baixa', 0, null, null, 'notebook pessoal'],
]

const MOVEMENTS = [
  ['13/10/2026, 15:37:21', 'Entrega', 'Celina Brandão', 'Monitor', null, 'Suporte Ti'],
  ['13/10/2026, 15:37:20', 'Entrega', 'Celina Brandão', 'Fone de ouvido', null, 'Suporte Ti'],
  ['13/10/2026, 15:30:00', 'Entrega', 'Davi Saraiva', 'Mouse com fio', null, 'Suporte Ti'],
  ['13/10/2026, 15:40:00', 'Devolução', 'Davi Saraiva', 'Fone de ouvido', '1 unid.', 'Suporte Ti'],
  ['13/10/2026, 15:10:00', 'Entrega', 'Davi Saraiva', 'Fone de ouvido', null, 'Suporte Ti'],
  ['13/10/2026, 15:00:00', 'Edição', 'Celina Brandão', 'Notebook Lenovo IdeaPad 3 15ITL6 (82MD)', 'antes: Lenovo S145', 'Suporte Ti'],
  ['06/10/2026, 10:00:00', 'Entrega', 'Davi Saraiva', 'Notebook Dell Latitude 3420', 'da reserva', 'Davi'],
  ['06/10/2026, 10:05:00', 'Entrega', 'Lívia Montserrat', 'Notebook Dell Latitude 3420', 'da reserva', 'Davi'],
  ['30/09/2026, 18:00:00', 'Devolução', 'Noemi Castello', 'Notebook Dell Latitude 3420', 'para reserva', 'Davi'],
  ['30/09/2026, 18:01:00', 'Devolução', 'Iara Fontoura', 'Notebook Dell Latitude 3420', 'para reserva', 'Davi'],
  ['30/09/2026, 18:02:00', 'Desligamento', 'Iara Fontoura', 'Colaborador desligado', 'Itens a devolver: Notebook MacBook Air (M2)', 'Davi'],
  ['30/09/2026, 09:00:00', 'Cadastro', null, 'Carga inicial do levantamento', '6 colaboradores e notebooks importados', null],
]

function workbook(decisions: Partial<EquipmentInput['decisions']> = {}): EquipmentInput {
  const sheet = (name: string, headers: string[], rows: (string | number | null)[][]) => ({ name, headers, rows: rows.map((cells, index) => ({ line: index + 2, cells })) })
  return equipmentInput.parse({
    fileName: 'controle-de-equipamentos.xlsx',
    sheets: [sheet('Colaboradores', PEOPLE_HEADERS, PEOPLE), sheet('Notebooks', NOTEBOOK_HEADERS, NOTEBOOKS), sheet('Movimentações', MOVEMENT_HEADERS, MOVEMENTS)],
    decisions,
  })
}

test('the replacement score adds age, memory, disk, an old system and complaints, up to 100', () => {
  const today = new Date('2026-10-28T12:00:00Z')
  const critical = replacementOf({ purchasedOn: null, year: 2021, memoryGb: 8, storageGb: 128, os: 'Windows 11', complaints: ['freezes_often', 'broken', 'software'] }, today)
  assert.equal(critical?.score, 25 + 12 + 10 + 12 + 14 + 10)
  assert.equal(critical?.band, 'critical')
  assert.equal(replacementOf({ purchasedOn: '2024-11-10', year: 2020, memoryGb: 16, storageGb: 512, os: 'Windows 10 Pro', complaints: [] }, today)?.score, 5 + 5)
  assert.equal(replacementOf({ purchasedOn: null, year: 2015, memoryGb: 4, storageGb: 128, os: null, complaints: ['freezes_always', 'very_slow', 'broken', 'software', 'unfit', 'low_grade'] }, today)?.score, 100)
  assert.equal(replacementOf({ purchasedOn: null, year: null, memoryGb: null, storageGb: null, os: null, complaints: [] }, today), null)
  assert.deepEqual([bandOf(24), bandOf(25), bandOf(41), bandOf(42), bandOf(59), bandOf(60)], ['low', 'medium', 'medium', 'high', 'high', 'critical'])
})

test('complaints come out of the reasons the spreadsheet wrote, and dates keep their Brasília hour', () => {
  assert.deepEqual(complaintsFrom('5 anos de uso; 4 GB de RAM; trava sempre; lentidão forte; nota 2; defeito físico; não atende a função'), [
    'freezes_always',
    'very_slow',
    'broken',
    'unfit',
    'low_grade',
  ])
  assert.deepEqual(complaintsFrom('8 GB de RAM; 128 GB de disco'), [])
  assert.equal(sheetMoment('13/10/2026, 15:37:21'), '2026-10-13T18:37:21.000Z')
  assert.equal(sheetMoment('30/09/2026'), '2026-09-30T15:00:00.000Z')
  assert.equal(sheetMoment('2026-09-30'), '2026-09-30T15:00:00.000Z')
})

test('the preview reads the three sheets, keeps personal laptops out and asks which notebook a leaver gave back', async () => {
  const { importer, inventory } = await setup()
  const review = await importer.review(workbook())
  assert.deepEqual(review.totals.people, { created: 6, left: 2, existing: 0 })
  assert.deepEqual(review.totals.items, { notebooks: 5, peripherals: 6, existing: 0 })
  assert.equal(review.totals.personal, 1)
  assert.equal(review.totals.review, 1)
  const returns = review.rows.filter((row) => row.need?.code === 'return')
  assert.equal(returns.length, 2)
  assert.equal(review.totals.need, 2)
  const renata = review.rows.find((row) => row.sheet === 'notebooks' && row.line === 2)!
  assert.equal(renata.outcome.code, 'notebook_new')
  if (renata.outcome.code === 'notebook_new') {
    assert.equal(renata.outcome.replacement?.band, 'critical')
    assert.deepEqual(renata.outcome.sheet, { score: 92, band: 'critical' })
    assert.equal(renata.outcome.survey, true)
  }
  const tiago = review.rows.find((row) => row.sheet === 'notebooks' && row.line === 3)!
  if (tiago.outcome.code === 'notebook_new') {
    assert.equal(tiago.outcome.since, '2026-10-06T13:00:00.000Z')
    assert.equal(tiago.outcome.survey, false)
  }
  const julia = review.rows.find((row) => row.sheet === 'notebooks' && row.line === 5)!
  if (julia.outcome.code === 'notebook_new') assert.equal(julia.outcome.state, 'to_collect')
  assert.equal((await inventory.list()).items.length, 0)
})

test('saving writes people, items and holdings with the original dates, then undo takes everything back', async () => {
  const { importer, inventory, store, undoer } = await setup()
  const first = (await importer.review(workbook())).rows.find((row) => row.need?.code === 'return')!
  const choice = first.need!.code === 'return' ? first.need!.candidates[0].line : 0
  const input = workbook({ returns: { [String(first.line)]: choice } })
  const preview = await importer.review(input)
  assert.equal(preview.totals.need, 0)

  const result = await importer.commit(input, OPERATOR)
  assert.equal(result.items, 11)
  const { items, totals } = await inventory.list()
  assert.deepEqual(totals.notebooks, { inUse: 3, inStock: 1, inRepair: 0 })
  assert.deepEqual(totals.toCollect, { people: 1, items: 2 })
  assert.equal(totals.replace.critical, 1)
  assert.deepEqual(totals.review, { flagged: 1, noTag: 4 })

  const people = listAllPeople(store)
  assert.equal(people.find((person) => person.email === 'julia.mendes@example.com')?.status, 'left')
  assert.equal(people.find((person) => person.email === 'julia.mendes@example.com')?.lastDay, '2026-09-30')
  assert.equal(people.find((person) => person.email === 'renata.souza@example.com')?.role, 'Analista de implementação')

  const lenovo = items.find((item) => item.model === 'Lenovo IdeaPad 3 15ITL6 (82MD)')!
  assert.deepEqual(lenovo.complaints, ['freezes_often', 'broken', 'software'])
  assert.equal(lenovo.specs?.memoryGb, 8)
  assert.equal(lenovo.specs?.storageGb, 128)
  const detail = await inventory.get(lenovo.id)
  assert.ok(detail.history.some((event) => event.action === 'inventory item sheet event' && event.detail === 'model_fixed · 2026-10-13 · Lenovo S145'))
  assert.ok(detail.history.some((event) => event.detail === 'trava ao abrir o Meet'))

  const fones = items.filter((item) => item.model === 'Fone de ouvido')
  assert.equal(fones.length, 3)
  assert.equal(fones.filter((item) => item.state === 'in_stock').length, 1)
  const returnedFone = store.prepare("SELECT started_at, ended_at, origin FROM inventory_holdings WHERE ended_at IS NOT NULL AND person_name = 'Davi Saraiva'").all() as {
    started_at: string
    ended_at: string
  }[]
  assert.deepEqual(
    returnedFone.map((row) => [row.started_at, row.ended_at]),
    [['2026-10-13T18:10:00.000Z', '2026-10-13T18:40:00.000Z']],
  )
  const leavers = store.prepare("SELECT count(*) AS n FROM inventory_holdings WHERE ended_at = '2026-09-30T21:00:00.000Z' OR ended_at = '2026-09-30T21:01:00.000Z'").get() as { n: number }
  assert.equal(leavers.n, 2)

  const again = await importer.review(input)
  assert.deepEqual(again.totals.items, { notebooks: 0, peripherals: 0, existing: 11 })
  assert.equal(again.totals.people.created, 0)

  await undoer.undo(result.importId, OPERATOR)
  assert.equal((await inventory.list()).items.length, 0)
  assert.equal(listAllPeople(store).length, 0)
})

test('a person already in the panel joins by email, keeps a different area unless asked, and gains the role', async () => {
  const { importer, store, undoer } = await setup()
  const marina = createPerson(store, { name: 'Lívia Montserrat', email: 'marina@example.com', area: 'Tecnologia' }, OPERATOR)
  const review = await importer.review(workbook())
  const row = review.rows.find((candidate) => candidate.sheet === 'people' && candidate.title === 'Lívia Montserrat')!
  assert.equal(row.outcome.code, 'person_existing')
  assert.deepEqual(row.need, { code: 'area', key: 'marina@example.com', panel: 'Tecnologia', sheet: 'Tech', choice: null })

  const chosen = await importer.review(workbook({ areas: { 'marina@example.com': 'sheet' } }))
  assert.equal(chosen.rows.find((candidate) => candidate.need?.code === 'area')?.need?.choice, 'sheet')
  assert.equal(chosen.totals.need, 2)

  const kept = await importer.commit(workbook(), OPERATOR)
  const after = listAllPeople(store).find((person) => person.id === marina.id)!
  assert.equal(after.area, 'Tecnologia')
  assert.equal(after.role, 'Especialista pedagógica')
  await undoer.undo(kept.importId, OPERATOR)
  assert.equal(listAllPeople(store).find((person) => person.id === marina.id)?.role, null)

  await importer.commit(workbook({ areas: { 'marina@example.com': 'sheet' } }), OPERATOR)
  assert.equal(listAllPeople(store).find((person) => person.id === marina.id)?.area, 'Tech')
})

test('when the support app is installed on an imported notebook, the panel links it instead of creating a second item', async () => {
  const pc: Device = { id: 'node//nb-renata', name: 'NB-RENATA-01', groupId: 'mesh//pcs', kind: 'pc', owner: '', online: true, system: '', ip: '' }
  const { importer, inventory, fleet, store } = await setup([pc])
  await importer.commit(workbook({ returns: { '10': 3 } }), OPERATOR)
  const renata = listAllPeople(store).find((person) => person.email === 'renata.souza@example.com')!
  fleet.confirm(pc.id, renata.id, 'NB-RENATA-01', OPERATOR)
  fleet.saveReading(pc.id, 'facts', { manufacturer: 'LENOVO', model: '82MD', serial: 'PF2ABC12' })
  fleet.invalidate()
  const { items } = await inventory.list()
  const computers = items.filter((item) => item.kind === 'computer' && item.person?.id === renata.id)
  assert.equal(computers.length, 1)
  assert.equal(computers[0].device?.id, pc.id)
  assert.equal(computers[0].serial, 'PF2ABC12')
  assert.equal(computers[0].link?.reason, 'enrollment')
})

test('complaints are edited on the notebook, recalculate the score and land in its history', async () => {
  const { inventory } = await setup()
  const id = await inventory.create({ kind: 'computer', model: 'Dell Vostro 3401', memoryGb: 4, storageGb: 128, year: 2022 }, OPERATOR)
  const before = (await inventory.get(id)).item.replacement!
  await inventory.setComplaints(id, ['very_slow', 'low_grade'], OPERATOR)
  const after = await inventory.get(id)
  assert.equal(after.item.replacement!.score, before.score + 14 + 12)
  assert.ok(after.history.some((event) => event.action === 'inventory item complaints' && event.detail === '+very_slow +low_grade'))
  const monitor = await inventory.create({ kind: 'monitor', model: 'Monitor' }, OPERATOR)
  await assert.rejects(inventory.setComplaints(monitor, ['broken'], OPERATOR), /only a computer/)
})
