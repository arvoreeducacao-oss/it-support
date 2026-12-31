import { emailOf } from './company.ts'
import { type World, deviceIdOf, finished, itemIdOf, personIdOf } from './world.ts'

const SECOND_MS = 1_000

function screenSession(world: World, at: number, by: string, device: string, kind: 'pc' | 'phone', end: string, seconds: number | null): void {
  const deviceId = deviceIdOf(device)
  world.script.at(at, () => world.panel.record({ operator: emailOf(by), pc: device, deviceId, action: 'screen session started', detail: kind }))
  world.script.at(at + (seconds ?? 45) * SECOND_MS + 20 * SECOND_MS, () =>
    world.panel.record({ operator: emailOf(by), pc: device, deviceId, action: 'screen session ended', detail: seconds === null ? end : `${end} ${seconds}` }),
  )
}

function diagnose(world: World, at: number, by: string, device: string): void {
  world.script.at(at, async () => finished(await world.actions.diagnose(deviceIdOf(device), emailOf(by))))
}

export function seedActivity(world: World): void {
  const { calendar, script, actions } = world
  screenSession(world, calendar.workday(-4, '14:12'), 'hana', 'NW-PH-05', 'phone', 'device', 95)
  screenSession(world, calendar.workday(-2, '10:20'), 'tomasz', 'NW-LT-005', 'pc', 'refused', null)
  diagnose(world, calendar.workday(-2, '10:26'), 'tomasz', 'NW-LT-005')
  screenSession(world, calendar.workday(-1, '11:05'), 'mateo', 'NW-LT-017', 'pc', 'operator', 412)
  diagnose(world, calendar.workday(-1, '16:40'), 'hana', 'NW-PH-03')
  diagnose(world, calendar.today(95), 'jonas', 'NW-LT-009')
  script.at(calendar.today(70), () =>
    actions.notice(deviceIdOf('NW-LT-005'), emailOf('tomasz'), 'Printer', 'The 2nd floor printer is being checked. Please use the 3rd floor printer for now.'),
  )
  script.at(calendar.today(48), () => actions.notice(deviceIdOf('NW-PH-07'), emailOf('hana'), 'Battery', 'Your battery is at 12%. Please plug in your phone.'))
  script.at(calendar.today(30), () =>
    world.inventory.handOver(itemIdOf(world, 'PR-0210'), { personId: personIdOf(world, 'yuki'), kind: 'delivery', place: 'Engineering, 4th floor' }, emailOf('mateo')),
  )
}
