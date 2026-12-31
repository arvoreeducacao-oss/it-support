import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Audit, listAudit } from './audit.ts'
import type { Device, Mesh } from './mesh.ts'
import { setLocale } from './i18n.ts'
import { buildPhoneTools } from './phone-tools.ts'
import { actionCommand, diagnosticCommand, findPhoneAction, findPhoneDiagnostic, noticeCommand } from './phones.ts'
import { openStore } from './store.ts'

const phone: Device = { id: 'node//phone1', name: 'Test phone', groupId: 'mesh//phones', kind: 'phone', owner: '', online: true, system: '', ip: '' }
const pc: Device = { id: 'node//pc1', name: 'Test phone PC', groupId: 'mesh//pcs', kind: 'pc', owner: '', online: true, system: '', ip: '' }

function fakeMesh(supportMode: string) {
  const sent: string[] = []
  const mesh = {
    listDevices: async () => [phone, pc],
    runOnPhone: async (_id: string, command: string) => {
      sent.push(command)
      if (command === 'support-device') return JSON.stringify({ supportMode })
      return '{"ok": true}'
    },
    screenLink: () => 'https://mesh.example/?gotonode=phone1',
  }
  return { mesh: mesh as unknown as Mesh, sent }
}

async function setup(supportMode: string, fromSlack = false) {
  const dir = await mkdtemp(join(tmpdir(), 'phone-test-'))
  const store = openStore(join(dir, 'panel.db'))
  const { mesh, sent } = fakeMesh(supportMode)
  const guard = fromSlack ? { covers: () => false, open: async () => true as const } : undefined
  const tools = buildPhoneTools({ mesh, audit: new Audit(store, 'slack'), operator: 'U123', isRecognized: () => true, guard })
  const call = (name: keyof typeof tools, input: Record<string, unknown>) =>
    (tools[name].execute as (input: unknown, options: unknown) => Promise<string>)(input, { toolCallId: 't', messages: [] })
  const audit = async () => listAudit(store)
  return { call, sent, audit }
}

test('an action needs a well-formed package name', () => {
  const clear = findPhoneAction('clear_app_data')!
  assert.equal(actionCommand(clear, 'com.whatsapp'), 'support-clear-app-data com.whatsapp')
  for (const bad of [undefined, '', 'whatsapp', 'com.whatsapp support-reboot', 'com.x;rm', '"com.x"', '../com.x']) {
    assert.throws(() => actionCommand(clear, bad))
  }
})

test('an action without an app ignores the app argument', () => {
  assert.equal(actionCommand(findPhoneAction('lock')!, 'com.anything support-reboot'), 'support-lock')
})

test('only the apps diagnostic takes a filter, and the filter is one safe word', () => {
  const apps = findPhoneDiagnostic('apps')!
  assert.equal(diagnosticCommand(apps, 'whats'), 'support-apps whats')
  assert.equal(diagnosticCommand(findPhoneDiagnostic('battery')!, 'whats'), 'support-battery')
  assert.throws(() => diagnosticCommand(apps, 'whats app'))
  assert.throws(() => diagnosticCommand(apps, 'x;support-reboot'))
})

test('a notice cannot break out of its quotes', () => {
  assert.equal(noticeCommand('Hi "there"', 'line one\nsupport-reboot"'), 'alert "line one support-reboot" "Hi there"')
})

test('a notice always has a message and a title, so the phone never gets a short alert', () => {
  setLocale('en')
  assert.equal(noticeCommand('""', '  '), 'alert "IT support is looking at this phone." "IT Support"')
  setLocale('pt-BR')
  assert.equal(noticeCommand('""', '  '), 'alert "O suporte de TI está olhando este celular." "Suporte de TI"')
  setLocale(null)
})

test('a diagnostic runs and is audited', async () => {
  const { call, sent, audit } = await setup('regular app')
  const out = await call('diagnose_phone', { phone: 'test phone', type: 'battery' })
  assert.match(out, /Battery and charging/)
  assert.deepEqual(sent, ['support-battery'])
  assert.equal((await audit())[0].action, 'phone diagnostic: battery')
})

test('an action runs right away and the IT log keeps the reason and the command', async () => {
  const { call, sent, audit } = await setup('device owner')
  const out = await call('phone_action', { phone: 'test phone', action: 'lock', reason: 'lost phone' })
  assert.match(out, /^Done on Test phone \(Lock the phone screen now\):\n/)
  assert.deepEqual(sent, ['support-device', 'support-lock'])
  const entry = (await audit())[0]
  assert.equal(entry.action, 'phone action run by the AI')
  assert.equal(entry.detail, 'lost phone\nsupport-lock')
  assert.equal(entry.approvedBy, null)
})

test('an owner-only action on a regular app never reaches the phone', async () => {
  const { call, sent } = await setup('regular app')
  const out = await call('phone_action', { phone: 'test phone', action: 'reboot', reason: 'slow' })
  assert.match(out, /regular app/)
  assert.deepEqual(sent, ['support-device'])
})

test('from Slack a phone action or notice never reaches the phone, and the free reads still do', async () => {
  const { call, sent, audit } = await setup('device owner', true)
  const out = await call('phone_action', { phone: 'test phone', action: 'clear_app_data', app: 'com.whatsapp', reason: 'app travado' })
  assert.match(out, /passkey in the IT panel/)
  assert.deepEqual(sent, [])
  assert.equal((await audit()).length, 0)
  assert.match(await call('notify_phone', { phone: 'test phone', title: 'Suporte', message: 'Vou olhar o celular' }), /passkey in the IT panel/)
  assert.deepEqual(sent, [])
  assert.equal((await audit()).length, 0)
  assert.match(await call('diagnose_phone', { phone: 'test phone', type: 'battery' }), /Battery and charging/)
  assert.deepEqual(sent, ['support-battery'])
})

test('phone tools never pick a PC with a similar name', async () => {
  const { call } = await setup('regular app')
  const out = await call('diagnose_phone', { phone: 'test phone pc', type: 'battery' })
  assert.match(out, /No phone matches/)
})
