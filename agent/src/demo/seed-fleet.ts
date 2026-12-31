import { emailOf } from './company.ts'
import { DEVICES, type DeviceSpec } from './devices.ts'
import { CHIPS, PHONE_ITEMS } from './inventory-items.ts'
import { enrollmentStart } from './mesh.ts'
import { acceptTerm, createItem, itemInput } from './seed-inventory.ts'
import { type World, deviceIdOf, finished, personIdOf } from './world.ts'

const MINUTE_MS = 60_000

async function syncInventory(world: World): Promise<void> {
  world.fleet.invalidate()
  await world.inventory.sync(await world.fleet.list())
}

function enroll(world: World, spec: DeviceSpec): void {
  const { script, calendar } = world
  const enrolled = spec.enrolled!
  const by = emailOf(enrolled.by)
  const start = enrollmentStart(calendar, spec)
  const deviceId = deviceIdOf(spec.name)
  let enrollmentId = ''
  script.at(start, async () => {
    const kind = spec.group === 'phone' ? 'phone' : spec.group === 'mac' ? 'mac' : 'pc'
    const started = await world.enrollments.start({ kind, personId: spec.owner ? personIdOf(world, spec.owner) : null, displayName: spec.name }, by, enrolled.by === 'jonas')
    enrollmentId = started.id
  })
  script.at(start + 4 * MINUTE_MS, () => world.enrollments.get(enrollmentId))
  script.at(start + 6 * MINUTE_MS, async () => {
    await world.enrollments.confirm(enrollmentId, by)
    await syncInventory(world)
  })
  if (spec.group === 'mac') return
  script.at(start + 9 * MINUTE_MS, async () => finished(await world.actions.diagnose(deviceId, by)))
}

function completePhone(world: World, tag: string): void {
  const seed = PHONE_ITEMS.find((candidate) => candidate.tag === tag)!
  const spec = DEVICES.find((device) => device.name === seed.device)!
  const at = enrollmentStart(world.calendar, spec) + 40 * MINUTE_MS
  world.script.at(at, async () => {
    const item = world.inventory.itemForDevice(deviceIdOf(spec.name))
    if (!item) throw new Error(`the app did not create an item for ${spec.name}`)
    await world.inventory.edit(item.id, itemInput(world, seed), emailOf(spec.enrolled!.by))
    world.items.set(tag, item.id)
  })
}

export function seedFleet(world: World): void {
  for (const spec of DEVICES) if (spec.enrolled) enroll(world, spec)
  for (const seed of PHONE_ITEMS) completePhone(world, seed.tag)
  const chipsAt = world.calendar.workday(-17, '10:30')
  CHIPS.forEach((seed, index) => {
    world.script.at(chipsAt + index * 3 * MINUTE_MS, () => createItem(world, seed, emailOf('mateo')))
    if (seed.holder) acceptTerm(world, seed.tag, seed.holder, chipsAt + (index + 2) * 41 * MINUTE_MS)
  })
  const stranger = DEVICES.find((spec) => !spec.enrolled)!
  world.script.at(world.calendar.minutesAgo((stranger.joinedMinutesAgo ?? 0) - 1), () => world.fleet.list())
}
