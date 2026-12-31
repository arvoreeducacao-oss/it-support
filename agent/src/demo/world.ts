import { randomBytes } from 'node:crypto'
import { DeviceActions } from '../api/actions.ts'
import { PhoneCodes } from '../api/android-provisioning.ts'
import { Enrollments } from '../api/enrollments.ts'
import { Fleet } from '../api/fleet.ts'
import { Inventory } from '../api/inventory.ts'
import type { Job } from '../api/jobs.ts'
import { Jobs } from '../api/jobs.ts'
import { DownloadLinks } from '../api/links.ts'
import { Parts } from '../api/parts.ts'
import { Audit } from '../audit.ts'
import type { Store } from '../store.ts'
import { Terms } from '../terms.ts'
import type { Calendar } from './calendar.ts'
import { deviceSpec } from './devices.ts'
import { DEMO_GROUPS, DEMO_MESH_URL, type DemoMesh, nodeIdOf } from './mesh.ts'
import { Script } from './script.ts'

export type World = {
  store: Store
  mesh: DemoMesh
  calendar: Calendar
  script: Script
  panel: Audit
  bot: Audit
  fleet: Fleet
  inventory: Inventory
  terms: Terms
  enrollments: Enrollments
  actions: DeviceActions
  parts: Parts
  people: Map<string, number>
  items: Map<string, number>
}

export function createWorld(store: Store, mesh: DemoMesh, calendar: Calendar): World {
  const panel = new Audit(store, 'panel')
  const fleet = new Fleet(mesh, store, DEMO_GROUPS.test, DEMO_GROUPS.mac)
  const inventory = new Inventory(store, fleet, panel)
  const terms = new Terms(store, panel)
  inventory.onHandOver((event) => terms.handOver(event))
  const slackIds = (personId: number) => (store.prepare('SELECT slack_id FROM people WHERE id = ?').get(personId) as { slack_id: string }).slack_id
  terms.notifier = {
    send: async (term) => ({ user: slackIds(term.personId), channel: `D${slackIds(term.personId).slice(1)}`, ts: (Date.now() / 1000).toFixed(6) }),
    remind: async () => {},
    answered: async () => {},
    loanDue: async () => false,
    problem: async () => {},
  }
  return {
    store,
    mesh,
    calendar,
    script: new Script(calendar.now),
    panel,
    bot: new Audit(store, 'slack'),
    fleet,
    inventory,
    terms,
    enrollments: new Enrollments(fleet, panel, DEMO_GROUPS, DEMO_MESH_URL, { panelUrl: 'http://localhost', links: new DownloadLinks(randomBytes(32)) }, new PhoneCodes(store, 'http://localhost')),
    actions: new DeviceActions(fleet, new Jobs(), panel),
    parts: new Parts(store, panel),
    people: new Map(),
    items: new Map(),
  }
}

export function deviceIdOf(name: string): string {
  return nodeIdOf(deviceSpec(name).host)
}

export function personIdOf(world: World, key: string): number {
  const id = world.people.get(key)
  if (id === undefined) throw new Error(`demo person ${key} is not in the store yet`)
  return id
}

export function itemIdOf(world: World, tag: string): number {
  const id = world.items.get(tag)
  if (id === undefined) throw new Error(`demo item ${tag} is not in the store yet`)
  return id
}

export async function finished(job: Job): Promise<void> {
  while (job.status === 'running' || job.status === 'waiting') await new Promise((resolve) => setImmediate(resolve))
}
