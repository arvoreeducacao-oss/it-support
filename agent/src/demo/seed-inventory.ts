import type { ItemInput } from '../api/inventory.ts'
import type { Calendar } from './calendar.ts'
import { emailOf, slackIdOf } from './company.ts'
import { ACCESSORIES, COMPUTERS, type ItemSeed } from './inventory-items.ts'
import { type World, deviceIdOf, itemIdOf, personIdOf } from './world.ts'

const MINUTE_MS = 60_000
const MONTH_DAYS = 30.44

function monthsBack(calendar: Calendar, months: number): string {
  return calendar.day(-Math.round(months * MONTH_DAYS))
}

function monthsAfter(day: string, months: number): string {
  const date = new Date(`${day}T12:00:00Z`)
  date.setUTCMonth(date.getUTCMonth() + months)
  return date.toISOString().slice(0, 10)
}

export function itemInput(world: World, seed: ItemSeed): ItemInput {
  const purchasedOn = seed.bought ? monthsBack(world.calendar, seed.bought.months) : null
  return {
    kind: seed.kind,
    model: seed.model ?? null,
    serial: seed.serial ?? null,
    tag: seed.tag,
    place: seed.place ?? null,
    purchasedOn,
    priceCents: seed.bought?.cents ?? null,
    supplier: seed.bought?.supplier ?? null,
    invoice: seed.bought?.invoice ?? null,
    warrantyUntil: purchasedOn && seed.bought?.warrantyMonths ? monthsAfter(purchasedOn, seed.bought.warrantyMonths) : null,
    costCenter: seed.costCenter ?? null,
    phoneNumber: seed.chip?.number ?? null,
    carrier: seed.chip?.carrier ?? null,
    inItemId: seed.chip ? itemIdOf(world, seed.chip.inTag) : null,
    ...(seed.specs ? { ...seed.specs, year: purchasedOn ? Number(purchasedOn.slice(0, 4)) : null } : {}),
  }
}

export async function createItem(world: World, seed: ItemSeed, by: string): Promise<number> {
  const id = await world.inventory.create({ ...itemInput(world, seed), personId: seed.holder ? personIdOf(world, seed.holder) : null }, by)
  world.items.set(seed.tag, id)
  return id
}

export function acceptTerm(world: World, tag: string, holder: string, at: number): void {
  world.script.at(at, async () => {
    const term = world.terms.forItem(itemIdOf(world, tag)).find((candidate) => candidate.kind === 'delivery' && candidate.status === 'pending')
    if (term) await world.terms.accept(term.id, slackIdOf(holder))
  })
}

export function seedInventory(world: World): void {
  const { calendar, script } = world
  const start = calendar.workday(-46, '09:30')
  const seeds = [...COMPUTERS, ...ACCESSORIES]
  seeds.forEach((seed, index) => {
    const at = start + index * 4 * MINUTE_MS
    script.at(at, () => createItem(world, seed, emailOf(index % 3 === 0 ? 'mateo' : 'tomasz')))
    if (seed.holder && !seed.termPending) acceptTerm(world, seed.tag, seed.holder, at + (25 + ((index * 53) % 340)) * MINUTE_MS)
  })
  script.at(calendar.workday(-45, '15:10'), () =>
    world.inventory.setState(itemIdOf(world, 'NB-0002'), { state: 'disposed', note: 'Swollen battery; sent to the e-waste recycler' }, emailOf('tomasz')),
  )
  script.at(calendar.workday(-44, '11:00'), () =>
    world.inventory.setComplaints(itemIdOf(world, 'NB-0009'), ['very_slow'], emailOf('mateo')),
  )
  script.at(calendar.workday(-14, '14:40'), () =>
    world.inventory.setComplaints(itemIdOf(world, 'NB-0005'), ['freezes_often', 'very_slow'], emailOf('jonas')),
  )
  script.at(calendar.workday(-27, '15:20'), () =>
    world.inventory.setComplaints(itemIdOf(world, 'NB-0020'), ['very_slow'], emailOf('hana')),
  )
  const chloeLeaves = calendar.workday(-9, '16:30')
  script.at(chloeLeaves, () =>
    world.inventory.handOver(itemIdOf(world, 'MN-0106'), { personId: null, kind: 'delivery', place: 'IT room, shelf A', returnCondition: 'ok' }, emailOf('mateo')),
  )
  script.at(chloeLeaves + 8 * MINUTE_MS, () =>
    world.inventory.setState(itemIdOf(world, 'NB-0026'), { state: 'to_collect', note: 'Chloe left without returning it; courier pickup booked' }, emailOf('mateo')),
  )
  script.at(calendar.workday(-12, '10:05'), async () => {
    await world.inventory.handOver(itemIdOf(world, 'OT-0401'), { personId: personIdOf(world, 'lucas'), kind: 'loan', dueOn: calendar.workdayDate(-9) }, emailOf('hana'))
  })
  acceptTerm(world, 'OT-0401', 'lucas', calendar.workday(-12, '10:40'))
  script.at(calendar.workday(-9, '17:20'), () =>
    world.inventory.handOver(itemIdOf(world, 'OT-0401'), { personId: null, kind: 'delivery', place: 'IT room, loaner shelf', returnCondition: 'ok' }, emailOf('hana')),
  )
  script.at(calendar.workday(-1, '17:25'), () =>
    world.inventory.handOver(itemIdOf(world, 'OT-0401'), { personId: personIdOf(world, 'zara'), kind: 'loan', dueOn: calendar.workdayDate(1) }, emailOf('hana')),
  )
  script.at(calendar.workday(-8, '14:30'), () =>
    world.parts.add(
      world.inventory.itemForDevice(deviceIdOf('NW-PH-03'))!.id,
      {
        kind: 'screen',
        removed: 'Cracked display',
        installed: 'Original Samsung display assembly',
        doneOn: calendar.workdayDate(-8),
        doneBy: 'Harbor Repair Center',
        costCents: 12_900,
        warrantyUntil: monthsAfter(calendar.workdayDate(-8), 3),
        oldPart: 'vendor',
      },
      emailOf('hana'),
    ),
  )
  script.at(calendar.workday(-7, '10:36'), () =>
    world.inventory.handOver(itemIdOf(world, 'NB-0012'), { personId: personIdOf(world, 'noah'), kind: 'loan', dueOn: calendar.workdayDate(3) }, emailOf('mateo')),
  )
  script.at(calendar.workday(-7, '10:38'), () =>
    world.inventory.setState(itemIdOf(world, 'NB-0019'), { state: 'in_repair', note: 'Screen replacement at Harbor Repair Center' }, emailOf('mateo')),
  )
  script.at(calendar.workday(-4, '10:36'), () =>
    world.parts.add(
      itemIdOf(world, 'NB-0017'),
      {
        kind: 'keyboard',
        removed: 'Original keyboard, E, R and T keys dead',
        installed: 'Lenovo replacement keyboard, US layout',
        doneOn: calendar.workdayDate(-4),
        doneBy: 'Hana Kobayashi',
        costCents: 0,
        warrantyUntil: calendar.day(85),
        oldPart: 'discarded',
      },
      emailOf('hana'),
    ),
  )
}
