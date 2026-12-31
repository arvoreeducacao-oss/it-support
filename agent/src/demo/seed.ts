import type { Store } from '../store.ts'
import type { Calendar } from './calendar.ts'
import type { DemoMesh } from './mesh.ts'
import { seedActivity } from './seed-activity.ts'
import { seedFleet } from './seed-fleet.ts'
import { seedInventory } from './seed-inventory.ts'
import { seedPeople } from './seed-people.ts'
import { createWorld } from './world.ts'

export async function seed(store: Store, mesh: DemoMesh, calendar: Calendar): Promise<void> {
  const world = createWorld(store, mesh, calendar)
  seedPeople(world)
  seedInventory(world)
  seedFleet(world)
  seedActivity(world)
  await world.script.play()
}
