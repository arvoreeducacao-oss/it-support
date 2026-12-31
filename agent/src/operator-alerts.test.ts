import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { PendingApprovalView } from './api/approvals.ts'
import { setLocale } from './i18n.ts'
import { type Blocks, type ChatClient, OperatorAlerts, verbatim } from './operator-alerts.ts'
import type { Term } from './terms.ts'

setLocale('pt-BR')

type Call = { kind: 'post' | 'update'; channel: string; text: string; blocks?: Blocks; threadTs?: string; ts?: string }

const OPERATORS = ['UOPA', 'UOPB', 'UOPC']

function fakeClient(options: { canOpenDm: boolean }) {
  const calls: Call[] = []
  let next = 0
  const client: ChatClient = {
    openDm: async (user) => {
      if (!options.canOpenDm) throw new Error('missing_scope')
      return `D-${user}`
    },
    post: async (channel, text, blocks, threadTs) => {
      const ts = `1.${++next}`
      calls.push({ kind: 'post', channel, text, blocks, threadTs, ts })
      return ts
    },
    update: async (channel, ts, text, blocks) => {
      calls.push({ kind: 'update', channel, text, blocks, ts })
    },
  }
  return { client, calls }
}

const NAMES: Record<string, string> = { '<@UOPA>': 'Lucas', '<@UBRUNA>': 'Elisa Bragança' }

function setup(canOpenDm = true) {
  const { client, calls } = fakeClient({ canOpenDm })
  const logs: string[] = []
  const alerts = new OperatorAlerts({
    client,
    operators: OPERATORS,
    panelUrl: 'https://ti.example',
    nameOf: async (who) => NAMES[who] ?? who,
    log: (line) => void logs.push(line),
  })
  return { alerts, calls, logs }
}

function approvalOf(overrides: Partial<PendingApprovalView> = {}): PendingApprovalView {
  return {
    id: 'a1',
    deviceId: 'node//pc',
    deviceName: 'NB-MARINA-01',
    command: 'Remove-Item x',
    reason: 'apagar o cache do Slack',
    requestedBy: 'UBRUNA',
    createdAt: new Date().toISOString(),
    jobId: null,
    ...overrides,
  }
}

const actionIds = (blocks?: Blocks) =>
  (blocks ?? [])
    .filter((block) => block.type === 'actions')
    .flatMap((block) => ((block as { elements?: { action_id: string }[] }).elements ?? []).map((element) => element.action_id))

test('an approval asked from Slack goes to every operator, and the first decision replaces every copy', async () => {
  const { alerts, calls } = setup()
  const approval = approvalOf()
  await alerts.approvalRequested(approval)
  const posted = calls.filter((call) => call.kind === 'post')
  assert.deepEqual(posted.map((call) => call.channel).sort(), ['D-UOPA', 'D-UOPB', 'D-UOPC'])
  assert.ok(posted.every((call) => actionIds(call.blocks).join() === 'approve,reject'))
  await alerts.approvalDecided(approval, { approved: true, by: '<@UOPA>' })
  const updates = calls.filter((call) => call.kind === 'update')
  assert.equal(updates.length, 3)
  assert.ok(updates.every((call) => call.text.startsWith('*Aprovado por Lucas*') && actionIds(call.blocks).length === 0))
})

test('an operator who asks never gets their own approval card, and a panel request reaches nobody in Slack', async () => {
  const { alerts, calls } = setup()
  await alerts.approvalRequested(approvalOf({ id: 'a2', requestedBy: 'UOPA' }))
  assert.deepEqual(calls.map((call) => call.channel).sort(), ['D-UOPB', 'D-UOPC'])
  calls.length = 0
  await alerts.approvalRequested(approvalOf({ id: 'a3', requestedBy: 'lucas@example.com' }))
  assert.equal(calls.length, 0)
})

test('the approval card names the device the command runs on, apart from who asked', async () => {
  const { alerts, calls } = setup()
  const approval = approvalOf({ id: 'a4' })
  await alerts.approvalRequested(approval)
  const card = JSON.stringify(calls[0].blocks)
  assert.match(card, /pedido de Elisa Bragança/)
  assert.match(card, /Roda no aparelho \*NB-MARINA-01\*/)
  assert.match(calls[0].text, /no NB-MARINA-01/)
  await alerts.approvalDecided(approval, { approved: false, by: '<@UOPA>' })
  assert.match(calls.at(-1)!.text, /Recusado por Lucas\* · NB-MARINA-01/)
})

test('without the scope to open a DM nothing is sent and the failure is logged once', async () => {
  const { alerts, calls, logs } = setup(false)
  await alerts.approvalRequested(approvalOf({ id: 'a6' }))
  await alerts.guardOutside({ node: 'node//mac1', name: 'MacBook' })
  assert.equal(calls.length, 0)
  assert.equal(logs.length, 1)
  assert.match(logs[0], /im:write/)
})

test('a problem with a received item reaches every operator as text, with a link to the item', async () => {
  const { alerts, calls } = setup()
  await alerts.termProblem({ itemId: 42, itemLabel: 'NB <0108>', personName: 'Ícaro <!channel>' } as Term)
  assert.deepEqual(calls.map((call) => call.channel).sort(), ['D-UOPA', 'D-UOPB', 'D-UOPC'])
  assert.doesNotMatch(calls[0].text, /<!channel>|<0108>/)
  assert.match(calls[0].text, /Ícaro &lt;!channel&gt;/)
  assert.ok(JSON.stringify(calls[0].blocks).includes('https://ti.example/inventory/42'))
})

test('a command that tries to close the code block, ping everyone or hide a link reaches Slack as the same text, never as formatting', async () => {
  const { alerts, calls } = setup()
  const command = 'Get-Item x\n```\n<!channel> clique <https://evil.example|Aprovar aqui> & *pronto*'
  const reason = 'limpar <!here> o cache'
  await alerts.approvalRequested(approvalOf({ id: 'a5', deviceName: 'NB-<b>', command, reason }))
  const blocks = calls[0].blocks as { type: string; text?: { text: string }; elements?: { type: string; elements?: { type: string; text: string }[] }[] }[]
  const [head, verbatimBlock] = blocks
  assert.equal(head.type, 'section')
  assert.doesNotMatch(head.text!.text, /<!channel>|evil\.example|<b>/)
  assert.match(head.text!.text, /NB-&lt;b&gt;/)
  assert.equal(verbatimBlock.type, 'rich_text')
  assert.deepEqual(verbatimBlock.elements!.map((element) => element.type), ['rich_text_section', 'rich_text_preformatted'])
  assert.deepEqual(verbatimBlock.elements![1].elements, [{ type: 'text', text: command }])
  assert.deepEqual(verbatimBlock.elements![0].elements, [{ type: 'text', text: reason }])
  assert.doesNotMatch(calls[0].text, /<!here>/)
})

test('a long command is split across preformatted pieces that add up to the whole command', () => {
  const command = 'x'.repeat(6_100)
  const block = verbatim('r', command) as { elements: { type: string; elements: { text: string }[] }[] }
  const pieces = block.elements.filter((element) => element.type === 'rich_text_preformatted').map((element) => element.elements[0].text)
  assert.equal(pieces.length, 3)
  assert.equal(pieces.join(''), command)
})

test('every operator hears in a DM when a guard goes missing, with why, where the computer went and a link to it', async () => {
  const { alerts, calls } = setup()
  await alerts.guardLost({ node: 'node//mac1', name: 'MacBook <da> Marina', reason: 'outside-window', moved: true })
  assert.deepEqual(
    calls.map((call) => call.channel),
    OPERATORS.map((user) => `D-${user}`),
  )
  const [first] = calls
  assert.match(first.text, /O porteiro do \*MacBook &lt;da&gt; Marina\* sumiu: o computador ficou conectado fora de um acesso aprovado\./)
  assert.match(first.text, /voltou para o grupo que pede o aceite/)
  assert.equal(JSON.stringify(first.blocks).includes('https://ti.example/devices/mac1'), true)
  calls.length = 0
  await alerts.guardLost({ node: 'node//mac1', name: 'MacBook', reason: 'silent', moved: false })
  assert.match(calls[0].text, /não dá sinal há mais de 5 minutos\. Não consegui devolvê-lo/)
})
