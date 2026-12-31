import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Audit, listAudit } from '../audit.ts'
import type { Device, Mesh } from '../mesh.ts'
import { openStore } from '../store.ts'
import { Terms } from '../terms.ts'
import { Fleet } from './fleet.ts'
import { personTimeline } from './history.ts'
import { Inventory } from './inventory.ts'
import { Parts, partInput } from './parts.ts'
import { createPerson } from './people.ts'

const OPERATOR = 'lucas@example.com'

async function setup() {
  const store = openStore(join(await mkdtemp(join(tmpdir(), 'history-test-')), 'panel.db'))
  const devices: Device[] = [{ id: 'node//nb', name: 'NB-DIEGO-02', groupId: 'mesh//pcs', kind: 'pc', owner: '', online: true, system: '', ip: '' }]
  const mesh = {
    listDevices: async () => devices,
    lastConnects: async () => ({}),
    systemInfo: async () => null,
    listGroups: async () => [{ id: 'mesh//pcs', name: 'Windows PCs' }],
  } as unknown as Mesh
  const fleet = new Fleet(mesh, store)
  const audit = new Audit(store, 'panel')
  const inventory = new Inventory(store, fleet, audit)
  const terms = new Terms(store, audit)
  const parts = new Parts(store, audit)
  createPerson(store, { name: 'Heitor Vilela', email: OPERATOR }, OPERATOR)
  const tiago = createPerson(store, { name: 'Davi Ramalho', email: 'tiago@example.com' }, OPERATOR)
  const diego = createPerson(store, { name: 'Otto Quintela', email: 'diego@example.com', area: 'Produto', joinedOn: '2025-03-03' }, OPERATOR)
  fleet.confirm('node//nb', tiago.id, 'NB-DIEGO-02', OPERATOR)
  fleet.saveReading('node//nb', 'facts', { model: 'Latitude 5440', serial: '7XK2L93' })
  await inventory.list()
  const notebook = (await inventory.list()).items[0].id
  return { store, inventory, terms, parts, people: { tiago, diego }, notebook }
}

test('a part swap stays on the item with what left, what came in, who, cost and warranty', async () => {
  const { store, parts, notebook } = await setup()
  assert.equal(partInput.safeParse({ kind: 'memory', doneOn: '2026-08-18' }).success, false)

  const part = await parts.add(
    notebook,
    partInput.parse({
      kind: 'memory',
      removed: '8 GB DDR5',
      installed: '16 GB DDR5 Kingston',
      doneOn: '2026-08-18',
      doneBy: 'Heitor Vilela',
      costCents: 42_000,
      warrantyUntil: '2029-08-18',
      oldPart: 'kept',
    }),
    OPERATOR,
  )

  assert.equal(part.warrantyUntil, '2029-08-18')
  assert.equal(parts.list(notebook).length, 1)
  assert.equal(listAudit(store).find((event) => event.action === 'inventory part swapped')?.detail, 'memory · 8 GB DDR5 → 16 GB DDR5 Kingston')
  await assert.rejects(parts.remove(notebook + 1, part.id, OPERATOR), /part not found/)
  await parts.remove(notebook, part.id, OPERATOR)
  assert.deepEqual(parts.list(notebook), [])
})

test('the person timeline joins what they received and returned, their terms and the part swaps while they had the item', async () => {
  const { store, inventory, terms, parts, notebook, people } = await setup()
  await inventory.handOver(notebook, { personId: people.diego.id, kind: 'delivery', returnCondition: 'ok' }, OPERATOR)
  const loaner = await inventory.create({ kind: 'computer', tag: 'NW-0115', model: 'Lenovo ThinkPad E14' }, OPERATOR)
  await inventory.handOver(loaner, { personId: people.diego.id, kind: 'loan', dueOn: '2026-02-02' }, OPERATOR)
  await inventory.handOver(loaner, { personId: null, kind: 'delivery', returnCondition: 'ok' }, OPERATOR)
  const today = new Date().toISOString().slice(0, 10)
  await parts.add(notebook, partInput.parse({ kind: 'memory', removed: '8 GB', installed: '16 GB', doneOn: today }), OPERATOR)
  await parts.add(notebook, partInput.parse({ kind: 'battery', installed: 'bateria nova', doneOn: '2020-01-01' }), OPERATOR)

  const timeline = await personTimeline(store, inventory, terms, parts, people.diego.id)

  assert.deepEqual(
    timeline.items.map((item) => item.id),
    [notebook],
  )
  assert.deepEqual(timeline.totals, { received: 2, returned: 1 })
  const kinds = timeline.events.map((event) => event.kind)
  assert.deepEqual([...kinds].sort(), ['joined', 'part', 'received', 'received', 'returned'])
  assert.equal(kinds.at(-1), 'joined')
  const received = timeline.events.filter((event) => event.kind === 'received')
  assert.deepEqual(
    received.map((event) => [event.item.id, event.loan, event.previousHolder]),
    [
      [loaner, true, null],
      [notebook, false, 'Davi Ramalho'],
    ],
  )
  const part = timeline.events.find((event) => event.kind === 'part')
  assert.equal(part?.kind === 'part' && part.installed, '16 GB')
  await assert.rejects(personTimeline(store, inventory, terms, parts, 999), /person not found/)
})
