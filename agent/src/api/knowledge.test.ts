import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { ToolExecutionOptions } from 'ai'
import { Audit } from '../audit.ts'
import type { Device, Mesh } from '../mesh.ts'
import { openStore } from '../store.ts'
import { Fleet } from './fleet.ts'
import { Inventory } from './inventory.ts'
import { inventoryLookupTool, knowledgeFor } from './knowledge.ts'
import { Parts, partInput } from './parts.ts'
import { createPerson } from './people.ts'

const OPERATOR = 'lucas@example.com'
const options = {} as ToolExecutionOptions

async function setup() {
  const store = openStore(join(await mkdtemp(join(tmpdir(), 'knowledge-test-')), 'panel.db'))
  const devices: Device[] = [
    { id: 'node//nb', name: 'NB-DIEGO-02', groupId: 'mesh//pcs', kind: 'pc', owner: '', online: true, system: 'Windows 11', ip: '' },
    { id: 'node//other', name: 'NB-MARINA-01', groupId: 'mesh//pcs', kind: 'pc', owner: '', online: true, system: 'Windows 11', ip: '' },
  ]
  const mesh = {
    listDevices: async () => devices,
    lastConnects: async () => ({}),
    systemInfo: async () => null,
    listGroups: async () => [{ id: 'mesh//pcs', name: 'Windows PCs' }],
  } as unknown as Mesh
  const fleet = new Fleet(mesh, store)
  const audit = new Audit(store, 'panel')
  const inventory = new Inventory(store, fleet, audit)
  const parts = new Parts(store, audit)
  createPerson(store, { name: 'Heitor Vilela', email: OPERATOR }, OPERATOR)
  const tiago = createPerson(store, { name: 'Davi Ramalho', email: 'tiago@example.com' }, OPERATOR)
  const diego = createPerson(store, { name: 'Otto Quintela', email: 'diego@example.com' }, OPERATOR)
  const marina = createPerson(store, { name: 'Lívia Montserrat', email: 'marina@example.com' }, OPERATOR)
  fleet.confirm('node//nb', tiago.id, 'NB-DIEGO-02', OPERATOR)
  fleet.confirm('node//other', marina.id, 'NB-MARINA-01', OPERATOR)
  fleet.saveReading('node//nb', 'facts', { model: 'Latitude 5440' })
  const notebook = (await inventory.list()).items.find((item) => item.device?.id === 'node//nb')!.id
  await inventory.handOver(notebook, { personId: diego.id, kind: 'delivery', returnCondition: 'ok' }, OPERATOR)
  const webcam = await inventory.create({ kind: 'peripheral', tag: 'NW-0177', model: 'Webcam Logitech C920', personId: diego.id }, OPERATOR)
  await parts.add(notebook, partInput.parse({ kind: 'memory', removed: '8 GB', installed: '16 GB', doneOn: '2026-08-18' }), OPERATOR)
  return { store, inventory, parts, people: { tiago, diego, marina }, notebook, webcam }
}

test('the AI knows only the items of the person who asks, their earlier holders and part swaps', async () => {
  const { store, inventory, parts, people, notebook, webcam } = await setup()

  const knowledge = await knowledgeFor(store, inventory, parts, people.diego.id)

  assert.deepEqual(
    knowledge.items.map((item) => [item.id, item.title, item.device]),
    [
      [notebook, 'Latitude 5440', 'NB-DIEGO-02'],
      [webcam, 'Webcam Logitech C920', null],
    ],
  )
  assert.deepEqual(
    knowledge.owners.map((owner) => [owner.itemId, owner.name]),
    [[notebook, 'Davi Ramalho']],
  )
  assert.deepEqual(
    knowledge.parts.map((part) => [part.itemTitle, part.kind]),
    [['Latitude 5440', 'memory']],
  )
})

test("the inventory tool reads one of the person's items, never someone else's", async () => {
  const { store, inventory, parts, people } = await setup()
  const lookup = inventoryLookupTool(await knowledgeFor(store, inventory, parts, people.diego.id))

  assert.match((await lookup.execute!({ item: 'nw-0177' }, options)) as string, /Webcam Logitech C920/)
  const notebook = (await lookup.execute!({ item: 'NB-DIEGO' }, options)) as string
  assert.match(notebook, /Earlier holders \(1, names withheld, for diagnosis only\)/)
  assert.match(notebook, /Part swaps:\n- Latitude 5440: memory 8 GB → 16 GB/)
  assert.doesNotMatch(notebook, /Davi Ramalho/)
  assert.match((await lookup.execute!({ item: 'NB-MARINA' }, options)) as string, /No item of this person matches/)
})
