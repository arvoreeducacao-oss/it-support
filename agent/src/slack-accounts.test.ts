import assert from 'node:assert/strict'
import { test } from 'node:test'
import { type Identity, type MemberPage, SlackDirectory, type SlackMember, ownAccounts, slackAccountTools } from './slack-accounts.ts'

const MEMBERS: SlackMember[] = [
  { id: 'U1', real_name: 'Amaya Quintero Delgado da Rocha', profile: { email: 'Amaya.Quintero@northwind-shop.example' }, updated: 1_763_000_000 },
  { id: 'U2', real_name: 'Amaya Quintero', profile: { email: 'amaya.quintero@northwind.example' } },
  { id: 'U3', real_name: 'Amaya Holmberg', profile: { email: 'amaya.holmberg@northwind-shop.example' } },
  { id: 'U4', real_name: 'Lúcia Admin', is_admin: true, profile: { email: 'lucia@northwind.example' } },
  { id: 'U5', real_name: 'Old Owner', is_owner: true, deleted: true, profile: { email: 'old@northwind.example' } },
  { id: 'U6', real_name: 'Amaya Bot', is_bot: true },
  { id: 'U7', real_name: 'Álvaro Peña Ruiz', deleted: true, profile: { email: 'a.pena@gmail.example' } },
  { id: 'U8', real_name: 'Álvaro Peña', profile: { email: 'alvaro@northwind.example' } },
  { id: 'U9', real_name: 'Amaya Castellano', profile: { email: 'amaya.quintero@gmail.example' } },
]

function pages(): { directory: SlackDirectory; calls: (string | undefined)[] } {
  const calls: (string | undefined)[] = []
  const directory = new SlackDirectory(async (cursor): Promise<MemberPage> => {
    calls.push(cursor)
    return cursor ? { members: MEMBERS.slice(4) } : { members: MEMBERS.slice(0, 4), response_metadata: { next_cursor: 'next' } }
  })
  return { directory, calls }
}

const AMAYA: Identity = { slackId: 'U1', emails: ['amaya.quintero@northwind-shop.example'], name: 'Amaya Quintero Delgado da Rocha' }

const lookup = (directory: SlackDirectory, identity: Identity) =>
  (slackAccountTools(directory, identity).find_my_slack_accounts.execute as (input: unknown, options: unknown) => Promise<string>)({}, { toolCallId: 'call', messages: [] })

test('the directory reads every page once, leaves bots out and keeps deactivated accounts', async () => {
  const { directory, calls } = pages()
  const accounts = await directory.accounts()
  await directory.accounts()
  assert.deepEqual(calls, [undefined, 'next'])
  assert.deepEqual(accounts.map((account) => account.id), ['U1', 'U2', 'U3', 'U4', 'U5', 'U7', 'U8', 'U9'])
  assert.equal(accounts.find((account) => account.id === 'U7')?.deactivated, true)
})

test('only the accounts of the person writing come back: the same email name and name under another domain, or the same name', async () => {
  const accounts = await pages().directory.accounts()
  assert.deepEqual(ownAccounts(accounts, AMAYA).map(({ account, by }) => `${account.id}:${by}`), ['U1:self', 'U2:email'])
  const alvaro = ownAccounts(accounts, { slackId: 'U8', emails: [], name: 'Alvaro Pena' })
  assert.deepEqual(alvaro.map(({ account, by }) => `${account.id}:${by}`), ['U7:name', 'U8:self'])
})

test('the lookup marks the account writing, hides the email of a name-only match and names only the active admins', async () => {
  const out = await lookup(pages().directory, AMAYA)
  assert.match(out, /Amaya Quintero Delgado da Rocha \(U1\) · amaya\.quintero@northwind-shop\.example · active · profile last changed 2025-11-13 · this is the account writing to you/)
  assert.match(out, /Amaya Quintero \(U2\) · amaya\.quintero@northwind\.example · active$/m)
  assert.match(out, /Slack admins: Lúcia Admin\.$/)
  assert.doesNotMatch(out, /Old Owner|Holmberg|Castellano|gmail/)
  const alvaro = await lookup(pages().directory, { slackId: 'U8', emails: [], name: 'Álvaro Peña' })
  assert.match(alvaro, /Álvaro Peña Ruiz \(U7\) · same name only, email not shown · DEACTIVATED/)
  assert.doesNotMatch(alvaro, /gmail/)
})

test('a Slack failure comes back as text for the agent instead of breaking the answer', async () => {
  const out = await lookup(new SlackDirectory(async () => Promise.reject(new Error('missing_scope'))), AMAYA)
  assert.equal(out, 'Slack could not be read: missing_scope')
})
