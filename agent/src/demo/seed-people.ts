import { createPerson } from '../api/people.ts'
import { ADMIN, OPERATORS, PEOPLE, emailOf, person, slackIdOf } from './company.ts'
import type { World } from './world.ts'

const TERM_SUMMARY =
  'I received the item above from Northwind in good condition, to use for my work. I will take care of it, tell IT if it breaks, goes missing or is stolen, and give it back when the company asks or when I leave.'

const TERM_BODY = [
  '1. I received from Northwind Traders the item described in this agreement, in good working order, to use for my work.',
  '2. I will use the item with care and only for work. I will not lend, sell or hand it to anyone else.',
  '3. If the item breaks, goes missing or is stolen, I tell the IT team as soon as I know, through IT Support in Slack.',
  '4. I do not open the item or swap parts myself. Repairs and part swaps are done by IT.',
  '5. I give the item back when the company asks, when it is replaced or when I leave the company, in the condition I received it, apart from normal wear.',
  '6. Accepting in Slack counts as my signature: who accepted, when, and which version of this text are recorded.',
].join('\n')

export function seedPeople(world: World): void {
  const { calendar, script, store, panel } = world
  const admin = emailOf(ADMIN)
  const start = calendar.workday(-48, '09:10')
  PEOPLE.forEach((demo, index) => {
    script.at(start + index * 90_000, async () => {
      const created = createPerson(
        store,
        { name: demo.name, email: emailOf(demo.key), slackId: slackIdOf(demo.key), area: demo.area, role: demo.role, joinedOn: calendar.day(-demo.joinedDaysAgo) },
        admin,
      )
      world.people.set(demo.key, created.id)
      await panel.record({ operator: admin, pc: '', action: 'person added', detail: created.name })
    })
  })
  script.at(start - 60_000, () => {
    const insert = store.prepare('INSERT INTO operators (email, name, role, slack_id, created_at) VALUES (?, ?, ?, ?, ?)')
    for (const operator of OPERATORS) insert.run(emailOf(operator.key), person(operator.key).name, operator.role, slackIdOf(operator.key), new Date().toISOString())
  })
  script.at(calendar.workday(-48, '11:45'), async () => {
    const settings = world.terms.save({ enabled: true, summary: TERM_SUMMARY, body: TERM_BODY }, admin)
    await panel.record({ operator: admin, pc: '', action: 'term settings changed', detail: `on · version ${settings.version}` })
  })
  for (const demo of PEOPLE) {
    if (!demo.leaving) continue
    const { status, lastDayWorkdays } = demo.leaving
    const lastDay = calendar.workdayDate(lastDayWorkdays)
    const when = status === 'left' ? calendar.workday(lastDayWorkdays, '18:30') : calendar.workday(-3, '10:20')
    script.at(when, () => {
      store.prepare('UPDATE people SET status = ?, last_day = ? WHERE id = ?').run(status, lastDay, world.people.get(demo.key)!)
    })
  }
}
