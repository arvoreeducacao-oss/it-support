import assert from 'node:assert/strict'
import { test } from 'node:test'
import pkg from '@slack/bolt'
import { answerTopLevelDirectMessages, belongsToWorkspace, describeMessage, isTopLevelDirectMessage, logIncomingMessages } from './slack-handlers.ts'

const { App, Assistant, LogLevel } = pkg

type Call = { method: string; options: Record<string, unknown> }

function testApp() {
  const app = new App({
    receiver: { init: () => {}, start: async () => {}, stop: async () => {} } as never,
    authorize: async () => ({ botToken: 'xoxb-test', botUserId: 'UBOT', botId: 'BBOT' }),
    logLevel: LogLevel.ERROR,
  })
  const calls: Call[] = []
  const client = Object.getPrototypeOf(app.client) as { apiCall: (method: string, options?: Record<string, unknown>) => Promise<unknown> }
  client.apiCall = async (method, options = {}) => {
    calls.push({ method, options })
    return { ok: true }
  }
  const handledByAssistant: string[] = []
  app.assistant(
    new Assistant({
      threadStarted: async () => {},
      userMessage: async ({ message }) => {
        handledByAssistant.push((message as { text?: string }).text ?? '')
      },
    }),
  )
  return { app, calls, handledByAssistant }
}

function dm(extra: Record<string, unknown>) {
  return {
    body: {
      type: 'event_callback',
      team_id: 'T1',
      api_app_id: 'A1',
      event_id: `Ev${Math.random()}`,
      event_time: 1,
      event: { type: 'message', channel: 'D123', channel_type: 'im', user: 'U1', text: 'a minha internet ta funcionando?', ts: '1700000000.000100', ...extra },
    },
    ack: async () => {},
  }
}

test('a new message at the top of the DM never reaches the Assistant, which only takes thread messages', async () => {
  const { app, calls, handledByAssistant } = testApp()
  await app.processEvent(dm({}) as never)
  assert.deepEqual(handledByAssistant, [])
  assert.equal(calls.filter((call) => call.method === 'chat.postMessage').length, 0)
})

test('a new message at the top of the DM is answered in a thread of that message', async () => {
  const { app, calls, handledByAssistant } = testApp()
  const asked: string[] = []
  answerTopLevelDirectMessages(app, async ({ text, threadTs }) => {
    asked.push(`${text} @ ${threadTs}`)
    return 'Sua internet está ok.'
  })
  await app.processEvent(dm({}) as never)
  assert.deepEqual(asked, ['a minha internet ta funcionando? @ 1700000000.000100'])
  assert.deepEqual(handledByAssistant, [])
  const post = calls.find((call) => call.method === 'chat.postMessage')
  assert.deepEqual(
    { channel: post?.options.channel, thread_ts: post?.options.thread_ts, text: post?.options.text },
    { channel: 'D123', thread_ts: '1700000000.000100', text: 'Sua internet está ok.' },
  )
})

test('a message inside a DM thread stays with the Assistant and is not answered twice', async () => {
  const { app, calls, handledByAssistant } = testApp()
  answerTopLevelDirectMessages(app, async () => 'resposta')
  await app.processEvent(dm({ thread_ts: '1699999999.000100' }) as never)
  assert.deepEqual(handledByAssistant, ['a minha internet ta funcionando?'])
  assert.equal(calls.filter((call) => call.method === 'chat.postMessage').length, 0)
})

test('only plain or file messages from a person at the top of a DM count', () => {
  const base = { type: 'message', channel: 'D1', channel_type: 'im', user: 'U1', ts: '1.1' }
  assert.equal(isTopLevelDirectMessage(base), true)
  assert.equal(isTopLevelDirectMessage({ ...base, subtype: 'file_share' }), true)
  assert.equal(isTopLevelDirectMessage({ ...base, subtype: 'message_changed' }), false)
  assert.equal(isTopLevelDirectMessage({ ...base, bot_id: 'B1' }), false)
  assert.equal(isTopLevelDirectMessage({ ...base, channel_type: 'channel' }), false)
  assert.equal(isTopLevelDirectMessage({ ...base, thread_ts: '1.0' }), false)
})

test('every received message is logged with channel, user and thread, never the text', async () => {
  const { app } = testApp()
  const lines: string[] = []
  logIncomingMessages(app, (line) => lines.push(line))
  await app.processEvent(dm({}) as never)
  assert.deepEqual(lines, ['slack message channel=D123 user=U1 thread=no'])
  assert.equal(describeMessage({ channel: 'D1', user: 'U1', thread_ts: '1.0', text: 'segredo' }), 'slack message channel=D1 user=U1 thread=yes')
})

test('only a full member of the company workspace may ask the bot; guests, other companies, bots and removed accounts may not', () => {
  const workspace = { teamId: 'TNORTHWIND', enterpriseId: null }
  assert.equal(belongsToWorkspace({ team_id: 'TNORTHWIND' }, workspace), true)
  assert.equal(belongsToWorkspace({ team_id: 'TNORTHWIND', is_restricted: true }, workspace), false)
  assert.equal(belongsToWorkspace({ team_id: 'TNORTHWIND', is_ultra_restricted: true }, workspace), false)
  assert.equal(belongsToWorkspace({ team_id: 'TOUTRA' }, workspace), false)
  assert.equal(belongsToWorkspace({ team_id: 'TNORTHWIND', is_stranger: true }, workspace), false)
  assert.equal(belongsToWorkspace({ team_id: 'TNORTHWIND', is_bot: true }, workspace), false)
  assert.equal(belongsToWorkspace({ team_id: 'TNORTHWIND', deleted: true }, workspace), false)
  assert.equal(belongsToWorkspace(null, workspace), false)
  const grid = { teamId: 'TNORTHWIND', enterpriseId: 'ENORTHWIND' }
  assert.equal(belongsToWorkspace({ team_id: 'TOUTRO', enterprise_user: { enterprise_id: 'ENORTHWIND' } }, grid), true)
  assert.equal(belongsToWorkspace({ team_id: 'TOUTRO', enterprise_user: { enterprise_id: 'EFORA' } }, grid), false)
})
