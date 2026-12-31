import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { MockLanguageModelV3 } from 'ai/test'
import { respond } from './agent.ts'
import { Fleet } from './api/fleet.ts'
import { createPerson } from './api/people.ts'
import { askerFor, briefFor, describeDevice, scopedContext } from './asker.ts'
import { Audit, listAudit } from './audit.ts'
import type { Device, Mesh } from './mesh.ts'
import { openStore } from './store.ts'
import { buildPhoneTools } from './phone-tools.ts'
import { buildTools, findDevice } from './tools.ts'

const ROSA_SLACK = 'U0ROSATEST1'

const pc = (id: string, online: boolean): Device => ({ id, name: 'runnervmdaln5', groupId: 'mesh//pcs', kind: 'pc', owner: '', online, system: 'Windows', ip: '' })

async function rosaAsInProduction() {
  const store = openStore(join(await mkdtemp(join(tmpdir(), 'asker-test-')), 'panel.db'))
  const ran: string[] = []
  const mesh = {
    listDevices: async () => [pc('node//gh1', false), pc('node//gh2', false), pc('node//gh3', true), pc('node//gh4', true)],
    lastConnects: async () => ({}),
    listGroups: async () => [],
    systemInfo: async () => null,
    notifyOnScreen: async () => undefined,
    runPowershell: async (id: string) => {
      ran.push(id)
      return 'Internet: ok · sites de trabalho respondem'
    },
  } as unknown as Mesh
  const fleet = new Fleet(mesh, store)
  const rosa = createPerson(store, { name: 'Rosa Valadares', slackId: ROSA_SLACK }, 'op@example.com')
  fleet.confirm('node//gh1', null, 'PC-TESTE-GITHUB', 'op@example.com')
  fleet.confirm('node//gh2', null, 'PC-TESTE-GITHUB-2', 'op@example.com')
  fleet.confirm('node//gh3', null, 'PC-TESTE-GITHUB-3', 'op@example.com')
  fleet.confirm('node//gh4', rosa.id, 'PC-TESTE-GITHUB-4', 'op@example.com')
  return { store, fleet, mesh, ran }
}

type Generate = Extract<NonNullable<ConstructorParameters<typeof MockLanguageModelV3>[0]>['doGenerate'], (...args: never[]) => unknown>
type CallOptions = Parameters<Generate>[0]
type Content = Awaited<ReturnType<Generate>>['content']

const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } }

function toolResults(options: CallOptions): string {
  return JSON.stringify(options.prompt.filter((message) => message.role === 'tool'))
}

function modelThatChecksTheInternet() {
  const seen: string[] = []
  let step = 0
  const model = new MockLanguageModelV3({
    doGenerate: async (options) => {
      step += 1
      seen.push(toolResults(options))
      const reply = (content: Content, unified: 'tool-calls' | 'stop') => ({ content, finishReason: { unified, raw: undefined }, usage, warnings: [] })
      if (step === 1) return reply([{ type: 'tool-call', toolCallId: 'c1', toolName: 'list_pcs', input: '{}' }], 'tool-calls')
      if (step === 2) {
        const listed = /- ([A-Z0-9-]+)/.exec(toolResults(options))?.[1] ?? 'none'
        return reply([{ type: 'tool-call', toolCallId: 'c2', toolName: 'diagnose', input: JSON.stringify({ pc: listed, type: 'internet' }) }], 'tool-calls')
      }
      return reply([{ type: 'text', text: 'A internet do PC-TESTE-GITHUB-4 está funcionando.' }], 'stop')
    },
  })
  return { model, seen }
}

test('Rosa asks "a minha internet tá funcionando?" and the bot checks PC-TESTE-GITHUB-4 by itself, by its panel name', async () => {
  const { store, fleet, mesh, ran } = await rosaAsInProduction()
  const asker = await askerFor(store, fleet, ROSA_SLACK)
  assert.deepEqual(
    asker.devices.map((device) => device.name),
    ['PC-TESTE-GITHUB-4'],
  )
  assert.match(briefFor(asker), /PC-TESTE-GITHUB-4/)
  assert.doesNotMatch(briefFor(asker), /runnervmdaln5|PC-TESTE-GITHUB-2|PC-TESTE-GITHUB-3/)

  const audit = new Audit(store, 'slack')
  const ctx = scopedContext({ mesh, audit, operator: ROSA_SLACK, isRecognized: () => true }, asker.devices)
  const { model, seen } = modelThatChecksTheInternet()
  const answer = await respond(ctx, 'a minha internet tá funcionando?', undefined, { brief: briefFor(asker), model })

  assert.equal(answer, 'A internet do PC-TESTE-GITHUB-4 está funcionando.')
  assert.deepEqual(ran, ['node//gh4'])
  const everything = seen.join('\n')
  assert.match(everything, /PC-TESTE-GITHUB-4/)
  assert.doesNotMatch(everything, /runnervmdaln5|PC-TESTE-GITHUB-2|PC-TESTE-GITHUB-3/)
  assert.equal(listAudit(store)[0].deviceName, 'PC-TESTE-GITHUB-4')
})

test('before this change the bot listed the MeshCentral names with no owner, which is what Rosa saw', async () => {
  const { store, mesh } = await rosaAsInProduction()
  const unscoped = { mesh, audit: new Audit(store, 'slack'), operator: ROSA_SLACK, isRecognized: () => true }
  const listed = String(await buildTools(unscoped).list_pcs.execute!({}, { toolCallId: 't', messages: [] }))
  assert.equal(listed.match(/runnervmdaln5/g)?.length, 4)
  assert.doesNotMatch(listed, /PC-TESTE-GITHUB-4|Rosa/)
})

test('the AI is told not to offer lock, restart or clear data on a phone that is not managed by the company', () => {
  const phone = { id: 'node//p', name: 'Android Teste', kind: 'phone', online: true, managed: false } as Parameters<typeof describeDevice>[0]
  assert.match(describeDevice(phone), /never offer to lock it, restart it or clear an app's data/)
  assert.match(describeDevice({ ...phone, managed: null }), /never offer/)
  assert.doesNotMatch(describeDevice({ ...phone, managed: true }), /never offer/)
  assert.match(describeDevice({ ...phone, name: 'Mac-mini', kind: 'mac' }), /^Mac-mini \(Mac, online: diagnostics and commands run on it in zsh, as root\)$/)
  assert.match(describeDevice({ ...phone, name: 'ubuntu-caio', kind: 'linux' }), /^ubuntu-caio \(Linux computer, online: diagnostics and commands run on it in bash, or sh where it has no bash, as root\)$/)
})

test('a question about another device finds nothing, and someone with no device gets no device at all', async () => {
  const { store, fleet, mesh } = await rosaAsInProduction()
  const asker = await askerFor(store, fleet, ROSA_SLACK)
  const ctx = scopedContext({ mesh, audit: new Audit(store, 'slack'), operator: ROSA_SLACK, isRecognized: () => true }, asker.devices)
  for (const other of ['PC-TESTE-GITHUB-2', 'PC-TESTE-GITHUB-3', 'runnervmdaln5']) {
    assert.match(String(await findDevice(ctx, other, 'pc')), /No PC matches/)
  }
  assert.deepEqual((await askerFor(store, fleet, 'U0SOMEONE')).devices, [])
})

test('with no phone linked to him, the bot says it found no phone registered to Rosa, not that no phone is paired', async () => {
  const { store, fleet, mesh } = await rosaAsInProduction()
  const asker = await askerFor(store, fleet, ROSA_SLACK)
  const ctx = scopedContext({ mesh, audit: new Audit(store, 'slack'), operator: ROSA_SLACK, isRecognized: () => true }, asker.devices)
  const listed = String(await buildPhoneTools(ctx).list_phones.execute!({}, { toolCallId: 't', messages: [] }))
  assert.match(listed, /No phone is registered to this person/)
  assert.doesNotMatch(listed, /paired|Connect/)
  const found = String(await findDevice(ctx, 'Android Teste', 'phone'))
  assert.match(found, /No phone is registered to this person/)
  assert.doesNotMatch(found, /Connect/)
  const unscoped = { mesh, audit: new Audit(store, 'slack'), operator: ROSA_SLACK, isRecognized: () => true }
  assert.match(String(await buildPhoneTools(unscoped).list_phones.execute!({}, { toolCallId: 't', messages: [] })), /No phone has the support app paired yet/)
})
