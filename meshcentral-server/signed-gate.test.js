'use strict'

const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { test } = require('node:test')
const { createGate, settingsFromEnvironment, guardGroupsFileFrom, canonicalGrant, approvalDetail, revokeDetail, jwkHash } = require('./signed-gate.js')
const bootstrap = require('./bootstrap.js')
const { patchMeshCentral, requiredModulesPinnedTo } = require('./patch-meshcentral.js')

const ORIGIN = 'https://it.example.com'
const RP_ID = 'it.example.com'
const NOW_MS = Date.UTC(2026, 9, 30, 12, 0, 0)
const NOW = NOW_MS / 1000
const PC = 'node//pc-one'
const MAC = 'node//mac-one'
const MACS = { _id: 'mesh//macs', name: 'Macs', mtype: 2 }
const GUARDED_MACS = { _id: 'mesh//guarded-macs', name: 'Guarded Macs', mtype: 2 }
const TEST_DEVICES = { _id: 'mesh//test', name: 'Test devices', mtype: 2 }
const WINDOWS_PCS = { _id: 'mesh//pc', name: 'Windows PCs', mtype: 2 }
const GUARDED_PCS = { _id: 'mesh//guarded-pc', name: 'Guarded Windows PCs', mtype: 2 }
const LINUX_GROUP = { _id: 'mesh//linux', name: 'Linux', mtype: 2 }
const GUARDED_LINUX = { _id: 'mesh//guarded-linux', name: 'Guarded Linux', mtype: 2 }
const PINS = { linux: { open: LINUX_GROUP._id, guarded: GUARDED_LINUX._id }, mac: { open: MACS._id, guarded: GUARDED_MACS._id }, windows: { open: WINDOWS_PCS._id, guarded: GUARDED_PCS._id } }
const OTHER_PC = 'node//pc-two'
const ROOT_OWNER = 'rosa@example.com'
const OPERATOR = 'operator@example.com'
const SCRIPT = 'Get-Process | Select-Object -First 1'

const sha256 = (data) => crypto.createHash('sha256').update(data).digest()

function keyPair(kind, owner) {
  const pair =
    kind === 'ES256'
      ? crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' })
      : kind === 'RS256'
        ? crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
        : crypto.generateKeyPairSync('ed25519')
  return { kind, owner, credentialId: crypto.randomBytes(16).toString('base64url'), privateKey: pair.privateKey, jwk: pair.publicKey.export({ format: 'jwk' }) }
}

const root = keyPair('ES256', ROOT_OWNER)
const operatorEs = keyPair('ES256', OPERATOR)
const operatorRsa = keyPair('RS256', OPERATOR)
const operatorEd = keyPair('EdDSA', OPERATOR)

const publicEntry = (key) => ({ credentialId: key.credentialId, owner: key.owner, jwk: key.jwk })

function sign(key, fields = {}, tamper = {}) {
  const grant = canonicalGrant({
    v: 1,
    op: key.owner,
    cred: key.credentialId,
    node: PC,
    scope: 'device',
    detail: 'diagnose',
    exp: NOW + 60,
    nonce: crypto.randomBytes(16).toString('base64url'),
    ...fields,
  })
  const clientDataJSON = Buffer.from(
    JSON.stringify({ type: tamper.type || 'webauthn.get', challenge: sha256(grant).toString('base64url'), origin: tamper.origin || ORIGIN, crossOrigin: false }),
  )
  const authenticatorData = Buffer.concat([sha256(tamper.rpId || RP_ID), Buffer.from([tamper.flags ?? 0x05]), Buffer.from([0, 0, 0, 7])])
  const signed = Buffer.concat([authenticatorData, sha256(clientDataJSON)])
  const signature =
    key.kind === 'ES256'
      ? crypto.sign('sha256', signed, { key: key.privateKey, dsaEncoding: 'der' })
      : key.kind === 'RS256'
        ? crypto.sign('sha256', signed, key.privateKey)
        : crypto.sign(null, signed, key.privateKey)
  return {
    grant,
    credentialId: key.credentialId,
    authenticatorData: authenticatorData.toString('base64url'),
    clientDataJSON: clientDataJSON.toString('base64url'),
    signature: signature.toString('base64url'),
  }
}

function temporaryKeysFile() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'signed-gate-')), 'gate', 'keys.json')
}

function pinGroups(keysFile, pairs) {
  fs.mkdirSync(path.dirname(keysFile), { recursive: true })
  fs.writeFileSync(path.join(path.dirname(keysFile), 'guard-groups.json'), JSON.stringify({ v: 1, pairs }))
}

function harness({ mode = 'enforce', rootKeys = [root], keysFile = temporaryKeysFile(), pins = PINS } = {}) {
  if (pins) pinGroups(keysFile, pins)
  const lines = []
  const clock = { now: NOW_MS }
  const gate = createGate({
    mode,
    origin: ORIGIN,
    rpId: RP_ID,
    rootKeys: rootKeys.map(publicEntry),
    keysFile,
    clock: () => clock.now,
    write: (line) => lines.push(line),
  })
  const ws = {
    replies: [],
    send(data) {
      this.replies.push(JSON.parse(data))
    },
  }
  return {
    gate,
    ws,
    clock,
    keysFile,
    lines,
    run: (command) => gate.userCommand(command, { _id: 'user//bot' }, ws),
    decisions: () => lines.map((line) => JSON.parse(line.slice('[signed-gate] '.length))),
    lastReply: () => ws.replies.at(-1),
  }
}

function runCommands(grant, nodeids = [PC]) {
  return { action: 'runcommands', nodeids, type: 2, cmds: SCRIPT, runAsUser: 0, reply: true, responseid: 'support-1', grant }
}

function screenRequest(grant, protocol = 2, nodeid = PC) {
  return { action: 'msg', type: 'tunnel', nodeid, value: `*/meshrelay.ashx?p=${protocol}&nodeid=${nodeid}&id=abc&rauth=cookie`, usage: protocol, responseid: 'support-2', grant }
}

function approve(h, signer, key, fields = {}) {
  const grant = sign(signer, { scope: 'key', node: null, detail: approvalDetail(publicEntry(key)), exp: NOW + 120, ...fields })
  h.run({ action: 'signedgate', op: 'addkey', key: publicEntry(key), grant, responseid: 'add' })
  return { grant, reply: h.lastReply() }
}

function revoke(h, signer, key) {
  const grant = sign(signer, { scope: 'key', node: null, detail: revokeDetail(key.credentialId), exp: NOW + 120 })
  h.run({ action: 'signedgate', op: 'revoke', credentialId: key.credentialId, grant, responseid: 'revoke' })
  return h.lastReply()
}

function guardMove(grant, { nodeid = MAC, system = 'mac', responseid = 'move' } = {}) {
  return { action: 'signedgate', op: 'guard', nodeid, system, grant, responseid, tag: responseid }
}

function guardGrant(signer, detail, fields = {}) {
  return sign(signer, { node: MAC, detail, ...fields })
}

function assertRefused(h, command, reason) {
  assert.equal(h.run(command), false)
  assert.match(h.lastReply().result, new RegExp(`^Refused by the signed gate: .*${reason}`))
  assert.equal(h.lastReply().responseid, command.responseid)
  assert.equal(h.decisions().at(-1).verdict, 'refused')
}

for (const [name, key] of [
  ['ES256', root],
  ['RS256', operatorRsa],
  ['EdDSA', operatorEd],
]) {
  test(`a valid ${name} device grant lets runcommands through and is removed before the agent sees it`, () => {
    const h = harness({ rootKeys: [root, operatorRsa, operatorEd] })
    const command = runCommands(sign(key))
    assert.equal(h.run(command), true)
    assert.equal(command.grant, undefined)
    assert.equal(h.ws.replies.length, 0)
    const decision = h.decisions().at(-1)
    assert.equal(decision.verdict, 'allowed')
    assert.equal(decision.operator, key.owner)
    assert.equal(decision.payloadSha256, sha256(SCRIPT).toString('hex'))
    assert.ok(!h.lines.at(-1).includes(SCRIPT))
    assert.ok(!h.lines.at(-1).includes(command.cmds))
  })
}

test('a grant signed from another origin is refused', () => {
  assertRefused(harness(), runCommands(sign(root, {}, { origin: 'https://evil.example' })), 'another origin')
})

test('a grant for another relying party is refused', () => {
  assertRefused(harness(), runCommands(sign(root, {}, { rpId: 'evil.example' })), 'another relying party')
})

test('a grant without user verification is refused', () => {
  assertRefused(harness(), runCommands(sign(root, {}, { flags: 0x01 })), 'did not verify the user')
})

test('a grant without user presence is refused', () => {
  assertRefused(harness(), runCommands(sign(root, {}, { flags: 0x04 })), 'user present')
})

test('a grant that is not a WebAuthn get assertion is refused', () => {
  assertRefused(harness(), runCommands(sign(root, {}, { type: 'webauthn.create' })), 'not a WebAuthn get')
})

test('an expired grant is refused', () => {
  assertRefused(harness(), runCommands(sign(root, { exp: NOW })), 'expired')
})

test('a grant that lives longer than its scope allows is refused', () => {
  assertRefused(harness(), runCommands(sign(root, { exp: NOW + 15 * 60 + 1 })), 'longer than its scope')
  assertRefused(harness(), screenRequest(sign(root, { scope: 'screen', exp: NOW + 2 * 60 + 1 })), 'longer than its scope')
})

test('a device grant lasts its whole window for that node', () => {
  const h = harness()
  const grant = sign(root, { exp: NOW + 15 * 60 })
  assert.equal(h.run(runCommands({ ...grant })), true)
  h.clock.now += 14 * 60 * 1000
  assert.equal(h.run({ action: 'toast', nodeids: [PC], title: 'TI', msg: 'hello', grant: { ...grant } }), true)
  h.clock.now += 61 * 1000
  assertRefused(h, runCommands({ ...grant }), 'expired')
})

test('a grant for another node is refused, including when one of several targets is another node', () => {
  assertRefused(harness(), runCommands(sign(root, { node: OTHER_PC })), 'another device')
  assertRefused(harness(), runCommands(sign(root), [PC, OTHER_PC]), 'another device')
  assertRefused(harness(), runCommands(sign(root), []), 'another device')
  assertRefused(harness(), { action: 'toast', nodeids: ['pc-one'], title: 'TI', msg: 'hi', grant: sign(root) }, 'another device')
})

test('a grant whose scope does not match the action is refused', () => {
  assertRefused(harness(), runCommands(sign(root, { scope: 'screen' })), 'scope does not cover')
  assertRefused(harness(), screenRequest(sign(root)), 'scope does not cover')
  assertRefused(harness(), runCommands(sign(root, { scope: 'key', node: null })), 'scope does not cover')
})

test('a screen grant opens the desktop and nothing else', () => {
  const h = harness()
  assert.equal(h.run(screenRequest(sign(root, { scope: 'screen', exp: NOW + 120 }))), true)
  assertRefused(h, screenRequest(sign(root, { scope: 'screen' }), 1), 'only the remote screen')
  assertRefused(h, { ...screenRequest(sign(root, { scope: 'screen' })), tcpport: 3389 }, 'port forwarding')
  assert.deepEqual(h.gate.tunnelOptions(), { usages: [2] })
})

test('a key that is neither root nor approved is refused', () => {
  assertRefused(harness(), runCommands(sign(operatorEs)), 'not trusted')
})

test('a grant whose operator is not the key owner is refused', () => {
  assertRefused(harness(), runCommands(sign(root, { op: OPERATOR })), 'belongs to someone else')
})

test('a grant whose credential field does not match the signing credential is refused', () => {
  const grant = sign(root)
  assertRefused(harness(), runCommands({ ...grant, credentialId: operatorEs.credentialId }), 'credential does not match')
})

test('a tampered grant or signature is refused', () => {
  const grant = sign(root)
  const otherNode = grant.grant.replace(PC, OTHER_PC)
  assertRefused(harness(), runCommands({ ...grant, grant: otherNode }, [OTHER_PC]), 'challenge does not match')
  const signature = Buffer.from(grant.signature, 'base64url')
  signature[signature.length - 1] ^= 0xff
  assertRefused(harness(), runCommands({ ...grant, signature: signature.toString('base64url') }), 'signature does not verify')
})

test('a grant that is not in canonical form is refused', () => {
  const grant = sign(root)
  const spaced = grant.grant.replace('"v":1,', '"v": 1,')
  assertRefused(harness(), runCommands({ ...grant, grant: spaced }), 'not canonical')
  const parsed = JSON.parse(grant.grant)
  const reordered = JSON.stringify({ op: parsed.op, v: parsed.v, cred: parsed.cred, node: parsed.node, scope: parsed.scope, detail: parsed.detail, exp: parsed.exp, nonce: parsed.nonce })
  assertRefused(harness(), runCommands({ ...grant, grant: reordered }), 'not canonical')
})

test('every device action without a grant is refused in enforce mode, read-only and admin actions pass untouched', () => {
  const h = harness()
  for (const command of [
    runCommands(undefined),
    screenRequest(undefined),
    { action: 'msg', type: 'console', nodeid: PC, value: 'support-lock' },
    { action: 'toast', nodeids: [PC], title: 'TI', msg: 'hi' },
    { action: 'poweraction', nodeids: [PC], actiontype: 3 },
    { action: 'wakedevices', nodeids: [PC] },
    { action: 'uninstallagent', nodeids: [PC] },
    { action: 'uploadagentcore', nodeids: [PC], type: 'custom' },
    { action: 'getClip', nodeid: PC },
    { action: 'meshmessenger', nodeid: PC },
    { action: 'meshamtpolicy', meshid: 'mesh//group', amtpolicy: { type: 0 } },
    { action: 'serverupdate' },
    { action: 'somethingnew', nodeid: PC },
  ]) {
    assert.equal(h.run(command), false, command.action)
  }
  const before = h.lines.length
  for (const command of [
    { action: 'nodes' },
    { action: 'meshes' },
    { action: 'lastconnects' },
    { action: 'getsysinfo', nodeid: PC },
    { action: 'authcookie' },
    { action: 'createInviteLink', meshname: 'Macs', expire: 1, flags: 0 },
    { action: 'createmesh', meshname: 'Macs', meshtype: 2 },
    { action: 'editmesh', meshid: 'mesh//group', consent: 127 },
    { action: 'addmeshuser', meshid: 'mesh//group', userid: 'user//bot', meshadmin: 8 },
    { action: 'users' },
    { action: 'edituser', id: 'user//bot', siteadmin: 64 },
    { action: 'meshmessenger', userid: 'user//someone' },
  ]) {
    assert.equal(h.run(command), true, command.action)
  }
  assert.equal(h.lines.length, before)
})

test('phone reads pass without a grant in enforce mode, phone actions still need one', () => {
  const h = harness()
  for (const value of ['support-device', 'support-battery', 'support-storage', 'support-memory', 'support-network', 'support-apps', 'support-apps com.whatsapp']) {
    assert.equal(h.run({ action: 'msg', type: 'console', nodeid: PC, value }), true, value)
    assert.equal(h.decisions().at(-1).verdict, 'allowed-read')
  }
  for (const value of ['support-lock', 'support-reboot', 'support-clear-app-data com.whatsapp', 'alert "hi" "TI"', 'support-battery ', 'support-apps what$app', `support-apps ${'a'.repeat(81)}`, 'support-apps a b']) {
    assertRefused(h, { action: 'msg', type: 'console', nodeid: PC, value, responseid: 'phone' }, 'no grant')
  }
  assert.equal(h.run({ action: 'msg', type: 'console', nodeid: PC, value: 'support-lock', grant: sign(root, { detail: 'phone: lock' }) }), true)
})

test('log mode never blocks and writes one line per decision', () => {
  const h = harness({ mode: 'log' })
  assert.equal(h.run(runCommands(undefined)), true)
  assert.equal(h.run(runCommands(sign(root, { node: OTHER_PC }))), true)
  assert.equal(h.run(screenRequest(sign(operatorEs, { scope: 'screen' }))), true)
  assert.equal(h.run({ action: 'somethingnew' }), true)
  assert.equal(h.ws.replies.length, 0)
  assert.deepEqual(
    h.decisions().map((decision) => decision.verdict),
    ['would-refuse', 'would-refuse', 'would-refuse', 'would-refuse'],
  )
  assert.equal(h.decisions()[0].reason, 'no grant')
  assert.equal(h.decisions()[0].node, PC)
  assert.equal(h.decisions()[0].user, 'user//bot')
  assert.deepEqual(h.gate.tunnelOptions(), {})
  assert.equal(h.gate.directTunnel('meshrelay', { nodeid: PC }, 'user//bot'), true)
})

test('off mode checks nothing', () => {
  const h = harness({ mode: 'off' })
  assert.equal(h.run(runCommands(undefined)), true)
  assert.equal(h.lines.length, 0)
})

test('a root key approves an operator key, which then signs device grants', () => {
  const h = harness()
  const { reply } = approve(h, root, operatorEs)
  assert.equal(reply.result, 'ok')
  assert.equal(reply.responseid, 'add')
  assert.equal(h.run(runCommands(sign(operatorEs))), true)
  h.run({ action: 'signedgate', op: 'keys', responseid: 'list' })
  const listed = h.lastReply().keys.find((key) => key.credentialId === operatorEs.credentialId)
  assert.deepEqual(listed, { credentialId: operatorEs.credentialId, owner: OPERATOR, root: false, approvedAt: new Date(NOW_MS).toISOString(), approvedBy: ROOT_OWNER })
  assert.equal(h.lastReply().mode, 'enforce')
})

test('an approved key survives a restart, a tampered stored key is dropped', () => {
  const keysFile = temporaryKeysFile()
  const first = harness({ keysFile })
  approve(first, root, operatorEs)
  approve(first, root, operatorEd)
  const stored = JSON.parse(fs.readFileSync(keysFile, 'utf8'))
  stored.keys[1].jwk = operatorRsa.jwk
  fs.writeFileSync(keysFile, JSON.stringify(stored))
  const second = harness({ keysFile })
  assert.equal(second.run(runCommands(sign(operatorEs))), true)
  assertRefused(second, runCommands(sign(operatorEd)), 'not trusted')
  assert.equal(second.decisions()[0].event, 'stored key dropped')
  const withoutRoot = harness({ keysFile, rootKeys: [] })
  assertRefused(withoutRoot, runCommands(sign(operatorEs)), 'not trusted')
})

test('a key approved by a non-root key is refused', () => {
  const h = harness()
  approve(h, root, operatorEs)
  const { reply } = approve(h, operatorEs, operatorEd)
  assert.equal(reply.result, 'only a root key can approve or revoke keys')
  assertRefused(h, runCommands(sign(operatorEd)), 'not trusted')
})

test('an approval for another key or with the wrong scope does not add the key', () => {
  const h = harness()
  assert.equal(approve(h, root, operatorEs, { detail: `approve:${operatorEs.credentialId}:${jwkHash(operatorRsa.jwk)}:${OPERATOR}` }).reply.result, 'the grant approves something else')
  assert.equal(approve(h, root, operatorEs, { scope: 'device', node: PC }).reply.result, 'the grant is not a key grant')
  assert.equal(approve(h, root, operatorEs, { exp: NOW + 5 * 60 + 1 }).reply.result, 'the grant lives longer than its scope allows')
  assertRefused(h, runCommands(sign(operatorEs)), 'not trusted')
})

test('a revoked key stops working, and a root key cannot be revoked', () => {
  const h = harness()
  approve(h, root, operatorEs)
  assert.equal(revoke(h, root, operatorEs).result, 'ok')
  assertRefused(h, runCommands(sign(operatorEs)), 'not trusted')
  assert.equal(revoke(h, root, root).result, 'root keys change only through GATE_ROOT_KEYS')
  assert.ok(!JSON.parse(fs.readFileSync(h.keysFile, 'utf8')).keys.some((key) => key.credentialId === operatorEs.credentialId))
})

test('a key grant works once, even after the key it approved was revoked or the server restarted', () => {
  const keysFile = temporaryKeysFile()
  const h = harness({ keysFile })
  const { grant } = approve(h, root, operatorEs)
  revoke(h, root, operatorEs)
  h.run({ action: 'signedgate', op: 'addkey', key: publicEntry(operatorEs), grant, responseid: 'again' })
  assert.equal(h.lastReply().result, 'the grant was already used')
  const restarted = harness({ keysFile })
  restarted.run({ action: 'signedgate', op: 'addkey', key: publicEntry(operatorEs), grant, responseid: 'again' })
  assert.equal(restarted.lastReply().result, 'the grant was already used')
  assert.equal(h.decisions().at(-1).verdict, 'refused')
})

test('a guard install grant becomes a move from Macs to Guarded Macs, checked again inside the move', () => {
  const h = harness()
  const grant = guardGrant(root, 'guard install')
  const command = guardMove(grant)
  assert.equal(h.run(command), true)
  assert.deepEqual({ ...command }, { responseid: 'move', tag: 'move', action: 'changeDeviceMesh', nodeids: [MAC], meshid: 'mesh//guarded-macs' })
  assert.equal(h.gate.guardMoveTo(command, MACS), false)
  assert.equal(h.gate.guardMoveTo(command, GUARDED_MACS), true)
  assert.equal(h.gate.guardMoveFrom(command, MACS), true)
  assert.equal(h.gate.guardMoveFrom(command, MACS), false)
  const [asked, moved] = h.decisions().filter((decision) => !decision.event)
  assert.deepEqual(
    { verdict: asked.verdict, from: asked.from, to: asked.to, operator: asked.operator, detail: asked.detail, node: asked.node },
    { verdict: 'allowed', from: 'mesh//macs', to: 'mesh//guarded-macs', operator: ROOT_OWNER, detail: 'guard install', node: MAC },
  )
  assert.deepEqual({ action: moved.action, verdict: moved.verdict, from: moved.from, to: moved.to }, { action: 'changeDeviceMesh', verdict: 'allowed', from: 'mesh//macs', to: 'mesh//guarded-macs' })
  assert.ok(!h.lines.join('\n').includes(grant.signature))
})

function installGuard(h, signer = root, nodeid = MAC) {
  const command = guardMove(guardGrant(signer, 'guard install', { node: nodeid }), { nodeid })
  assert.equal(h.run(command), true)
  assert.equal(h.gate.guardMoveTo(command, GUARDED_MACS), true)
  assert.equal(h.gate.guardMoveFrom(command, MACS), true)
  return command
}

test('in enforce a command without a grant reaches only a device the gate itself moved into its guarded group', () => {
  const h = harness()
  installGuard(h)
  assert.deepEqual(h.gate.guardedDevices(), [MAC])
  const unsigned = runCommands(undefined, [MAC])
  assert.equal(h.run(unsigned), true)
  assert.equal(h.decisions().at(-1).verdict, 'allowed-guarded')
  assert.equal(h.decisions().at(-1).node, MAC)
  assertRefused(h, runCommands(undefined, [PC]), 'no grant')
  assertRefused(h, runCommands(undefined, [MAC, PC]), 'no grant')
  assertRefused(h, screenRequest(undefined, 2, MAC), 'no grant')
  assertRefused(h, runCommands(sign(root, { node: PC }), [MAC]), 'another device')
})

test('in log mode the gate tells a command to a guarded device apart from one it would refuse', () => {
  const h = harness({ mode: 'log' })
  installGuard(h)
  assert.equal(h.run(runCommands(undefined, [MAC])), true)
  assert.equal(h.run(runCommands(undefined, [PC])), true)
  assert.deepEqual(
    h.decisions().slice(-2).map((decision) => [decision.node, decision.verdict]),
    [
      [MAC, 'allowed-guarded'],
      [PC, 'would-refuse'],
    ],
  )
})

test('a plain move, a removal, a forget or a release by anyone takes the device out of the guarded list', () => {
  for (const takeOut of [
    (h) => h.run({ action: 'changeDeviceMesh', nodeids: [MAC], meshid: 'mesh//macs', responseid: 'admin-move' }),
    (h) => h.run({ action: 'removedevices', nodeids: [MAC], responseid: 'remove' }),
    (h) => h.run(guardMove(guardGrant(root, 'guard forget'))),
    (h) => h.run(guardMove(undefined)),
  ]) {
    const h = harness()
    installGuard(h)
    takeOut(h)
    assert.deepEqual(h.gate.guardedDevices(), [])
    assertRefused(h, runCommands(undefined, [MAC]), 'no grant')
  }
})

test('an install move that MeshCentral does not carry out leaves the device out of the guarded list', () => {
  const h = harness()
  const command = guardMove(guardGrant(root, 'guard install'))
  assert.equal(h.run(command), true)
  assert.equal(h.gate.guardMoveTo(command, GUARDED_MACS), true)
  assert.equal(h.gate.guardMoveFrom(command, TEST_DEVICES), false)
  assert.deepEqual(h.gate.guardedDevices(), [])
  assert.equal(h.decisions().at(-2).event, 'guarded device forgotten')
})

test('the guarded list survives a restart only with the operator signature that moved each device', () => {
  const keysFile = temporaryKeysFile()
  const first = harness({ keysFile })
  installGuard(first)
  assert.deepEqual(harness({ keysFile }).gate.guardedDevices(), [MAC])
  const stored = JSON.parse(fs.readFileSync(keysFile, 'utf8'))
  stored.guardedNodes[PC] = { grant: stored.guardedNodes[MAC].grant, at: 'now' }
  stored.guardedNodes['node//forged'] = { grant: sign(root, { node: 'node//forged', detail: 'diagnose' }), at: 'now' }
  fs.writeFileSync(keysFile, JSON.stringify(stored))
  const restarted = harness({ keysFile })
  assert.deepEqual(restarted.gate.guardedDevices(), [MAC])
  assert.deepEqual(
    restarted.decisions().filter((decision) => decision.event === 'stored guarded device dropped').map((decision) => decision.node),
    [PC, 'node//forged'],
  )
})

test('revoking the key that moved a device takes the device out of the guarded list', () => {
  const h = harness()
  approve(h, root, operatorEs)
  installGuard(h, operatorEs)
  assert.deepEqual(h.gate.guardedDevices(), [MAC])
  revoke(h, root, operatorEs)
  assert.deepEqual(h.gate.guardedDevices(), [])
  assertRefused(h, runCommands(undefined, [MAC]), 'no grant')
})

test('a guard forget grant moves a Mac only from Guarded Macs back to Macs', () => {
  const h = harness()
  const command = guardMove(guardGrant(root, 'guard forget'))
  assert.equal(h.run(command), true)
  assert.equal(command.meshid, 'mesh//macs')
  assert.equal(h.gate.guardMoveTo(command, MACS), true)
  assert.equal(h.gate.guardMoveFrom(command, GUARDED_MACS), true)
})

test('a Windows PC moves between Windows PCs and Guarded Windows PCs', () => {
  const h = harness()
  const command = guardMove(guardGrant(root, 'guard install', { node: PC }), { nodeid: PC, system: 'windows' })
  assert.equal(h.run(command), true)
  assert.equal(command.meshid, 'mesh//guarded-pc')
  assert.equal(h.gate.guardMoveTo(command, GUARDED_PCS), true)
  assert.equal(h.gate.guardMoveFrom(command, WINDOWS_PCS), true)
})

test('a Linux computer moves between Linux and Guarded Linux', () => {
  const h = harness()
  const command = guardMove(guardGrant(root, 'guard install', { node: PC }), { nodeid: PC, system: 'linux' })
  assert.equal(h.run(command), true)
  assert.equal(command.meshid, 'mesh//guarded-linux')
  assert.equal(h.gate.guardMoveTo(command, GUARDED_LINUX), true)
  assert.equal(h.gate.guardMoveFrom(command, LINUX_GROUP), true)
})

test('an approved operator key can sign a guard move', () => {
  const h = harness()
  approve(h, root, operatorEs)
  const command = guardMove(guardGrant(operatorEs, 'guard install'))
  assert.equal(h.run(command), true)
  assert.equal(h.decisions().at(-1).operator, OPERATOR)
})

test('a guard move never leaves its pair: other groups, other group types and the wrong starting group are refused', () => {
  const h = harness()
  const install = guardMove(guardGrant(root, 'guard install'))
  assert.equal(h.run(install), true)
  assert.equal(h.gate.guardMoveTo(install, TEST_DEVICES), false)
  assert.equal(h.gate.guardMoveTo(install, { ...GUARDED_MACS, mtype: 1 }), false)
  assert.equal(h.gate.guardMoveTo(install, null), false)
  assert.equal(h.gate.guardMoveFrom(install, TEST_DEVICES), false)
  assert.deepEqual(
    { verdict: h.decisions().at(-1).verdict, reason: h.decisions().at(-1).reason, from: h.decisions().at(-1).from },
    { verdict: 'refused', reason: 'the device is not in the group this move starts from', from: 'mesh//test' },
  )
  const wrongSystem = guardMove(guardGrant(root, 'guard install'), { system: 'windows' })
  assert.equal(h.run(wrongSystem), true)
  assert.equal(h.gate.guardMoveFrom(wrongSystem, MACS), false)
  const forget = guardMove(guardGrant(root, 'guard forget'))
  assert.equal(h.run(forget), true)
  assert.equal(h.gate.guardMoveFrom(forget, MACS), false)
})

test('a move the gate did not authorize gets no help inside MeshCentral', () => {
  const h = harness()
  const plain = { action: 'changeDeviceMesh', nodeids: [MAC], meshname: 'Guarded Macs', responseid: 'admin-move' }
  assert.equal(h.run(plain), true)
  assert.equal(h.gate.guardMoveTo(plain, GUARDED_MACS), false)
  assert.equal(h.gate.guardMoveFrom(plain, MACS), false)
  assert.equal(h.decisions().length, 0)
})

for (const mode of ['enforce', 'log', 'off']) {
  test(`in ${mode} mode a guard move without a valid grant is refused and moves nothing`, () => {
    const h = harness({ mode })
    const cases = [
      [guardMove(guardGrant(root, 'guard install', { node: PC })), 'another device'],
      [guardMove(guardGrant(root, 'guard install', { scope: 'screen' })), 'scope does not cover'],
      [guardMove(guardGrant(root, 'diagnose')), 'approves something else'],
      [guardMove(guardGrant(root, 'guard install'), { system: 'beos' }), 'no known system'],
      [guardMove(guardGrant(root, 'guard install'), { nodeid: 'mesh//macs' }), 'no valid device'],
      [guardMove(guardGrant(operatorEs, 'guard install')), 'not trusted'],
      [guardMove(guardGrant(root, 'guard install', { exp: NOW - 1 })), 'expired'],
      [guardMove(guardGrant(root, 'guard install', { exp: NOW + 16 * 60 })), 'longer than its scope'],
      [guardMove(sign(root, { node: MAC, detail: 'guard install' }, { flags: 0x01 })), 'did not verify the user'],
    ]
    for (const [command, reason] of cases) {
      assert.equal(h.run(command), false, reason)
      assert.equal(command.action, 'signedgate', reason)
      assert.match(h.lastReply().result, new RegExp(`^Refused by the signed gate: .*${reason}`))
      assert.deepEqual({ action: h.lastReply().action, op: h.lastReply().op, responseid: h.lastReply().responseid }, { action: 'signedgate', op: 'guard', responseid: 'move' })
      assert.equal(h.decisions().at(-1).verdict, 'refused', reason)
      assert.equal(h.gate.guardMoveTo(command, GUARDED_MACS), false, reason)
    }
  })
}

for (const mode of ['enforce', 'log', 'off']) {
  test(`in ${mode} mode a move without a grant only gives a device back to the group that asks`, () => {
    const h = harness({ mode })
    const release = guardMove(undefined)
    assert.equal(h.run(release), true)
    assert.equal(release.meshid, 'mesh//macs')
    assert.equal(h.gate.guardMoveTo(release, GUARDED_MACS), false)
    assert.equal(h.gate.guardMoveTo(release, MACS), true)
    assert.equal(h.gate.guardMoveFrom(release, GUARDED_MACS), true)
    assert.deepEqual(
      { signed: h.decisions()[0].signed, from: h.decisions()[0].from, to: h.decisions()[0].to, operator: h.decisions()[0].operator },
      { signed: false, from: 'mesh//guarded-macs', to: 'mesh//macs', operator: undefined },
    )
    const fromElsewhere = guardMove(undefined, { responseid: 'elsewhere' })
    assert.equal(h.run(fromElsewhere), true)
    assert.equal(h.gate.guardMoveFrom(fromElsewhere, TEST_DEVICES), false)
    const windows = guardMove(undefined, { nodeid: PC, system: 'windows' })
    assert.equal(h.run(windows), true)
    assert.equal(windows.meshid, 'mesh//pc')
    assert.equal(h.run(guardMove(undefined, { system: 'beos' })), false)
    assert.match(h.lastReply().result, /no known system/)
    assert.equal(h.run(guardMove(null, { nodeid: 'mesh//macs' })), false)
    assert.match(h.lastReply().result, /no valid device/)
  })
}

test('a grant that is present but wrong is refused, never treated as a move without a grant', () => {
  const h = harness()
  const command = guardMove(guardGrant(operatorEs, 'guard forget'))
  assert.equal(h.run(command), false)
  assert.equal(command.action, 'signedgate')
  assert.match(h.lastReply().result, /not trusted/)
})

test('the move holds to the pinned group ids: a group with the same name and another id is neither a start nor an end', () => {
  const h = harness()
  const install = guardMove(guardGrant(root, 'guard install'))
  assert.equal(h.run(install), true)
  assert.equal(h.gate.guardMoveTo(install, { ...GUARDED_MACS, _id: 'mesh//admin-copy' }), false)
  assert.equal(h.gate.guardMoveFrom(install, { ...MACS, _id: 'mesh//admin-copy-of-macs' }), false)
  const release = guardMove(undefined, { responseid: 'release' })
  assert.equal(h.run(release), true)
  assert.equal(h.gate.guardMoveTo(release, { _id: 'mesh//bot-sees-this', name: 'Macs', mtype: 2 }), false)
  assert.equal(h.gate.guardMoveFrom(release, { _id: 'mesh//admin-only-copy', name: 'Guarded Macs', mtype: 2 }), false)
  assert.deepEqual(
    { verdict: h.decisions().at(-1).verdict, from: h.decisions().at(-1).from, fromName: h.decisions().at(-1).fromName },
    { verdict: 'refused', from: 'mesh//admin-only-copy', fromName: 'Guarded Macs' },
  )
})

for (const mode of ['enforce', 'log', 'off']) {
  test(`in ${mode} mode a move fails closed while the guard groups are not pinned, without spending the grant`, () => {
    const keysFile = temporaryKeysFile()
    const h = harness({ mode, keysFile, pins: null })
    const grant = guardGrant(root, 'guard install')
    assert.equal(h.run(guardMove(grant)), false)
    assert.match(h.lastReply().result, /not pinned yet/)
    assert.equal(h.run(guardMove(undefined, { responseid: 'release' })), false)
    assert.match(h.lastReply().result, /not pinned yet/)
    pinGroups(keysFile, { mac: PINS.mac })
    assert.equal(h.run(guardMove(guardGrant(root, 'guard install', { node: PC }), { nodeid: PC, system: 'windows' })), false)
    assert.match(h.lastReply().result, /groups for this system are not pinned/)
    assert.equal(h.run(guardMove(grant, { responseid: 'after-pin' })), true)
  })
}

test('a guard groups file that is not valid stops every move', () => {
  const keysFile = temporaryKeysFile()
  const h = harness({ keysFile, pins: null })
  const pinsFile = path.join(path.dirname(keysFile), 'guard-groups.json')
  fs.mkdirSync(path.dirname(keysFile), { recursive: true })
  for (const text of ['{', JSON.stringify({ v: 2, pairs: PINS }), JSON.stringify({ v: 1, pairs: { mac: { open: 'mesh//macs', guarded: 'mesh//macs' } } }), JSON.stringify({ v: 1, pairs: { beos: PINS.mac } }), JSON.stringify({ v: 1, pairs: { mac: { open: 'Macs', guarded: 'mesh//guarded-macs' } } })]) {
    fs.writeFileSync(pinsFile, text)
    assert.equal(h.run(guardMove(undefined)), false, text)
    assert.match(h.lastReply().result, /guard groups file/, text)
  }
})

test('the bootstrap pins each pair to one group per name, keeps a pin while its group exists, and the gate reads the same file', () => {
  const groups = [MACS, GUARDED_MACS, WINDOWS_PCS, TEST_DEVICES]
  assert.deepEqual(bootstrap.guardPins(groups, {}), { pins: { mac: PINS.mac }, problems: [] })
  assert.deepEqual(bootstrap.guardPins([...groups, GUARDED_PCS, LINUX_GROUP, GUARDED_LINUX], {}), { pins: PINS, problems: [] })
  const copy = { ...GUARDED_MACS, _id: 'mesh//admin-copy' }
  const twice = bootstrap.guardPins([...groups, copy], {})
  assert.deepEqual(twice.pins, {})
  assert.match(twice.problems[0], /mac guard pair stays unpinned/)
  assert.deepEqual(bootstrap.guardPins([...groups, copy], { mac: PINS.mac }).pins, { mac: PINS.mac })
  const recreated = { ...GUARDED_MACS, _id: 'mesh//guarded-macs-2' }
  assert.deepEqual(bootstrap.guardPins([MACS, recreated], { mac: PINS.mac }).pins, { mac: { open: MACS._id, guarded: recreated._id } })
  for (const env of [{}, { MESH_DATA_DIR: '/srv' }, { GATE_KEYS_FILE: '/data/signed-gate/keys.json' }, { GATE_GUARD_GROUPS_FILE: '/x/pins.json' }]) {
    assert.equal(bootstrap.guardGroupsFile(env), guardGroupsFileFrom(env), JSON.stringify(env))
  }
  assert.equal(settingsFromEnvironment({ GATE_KEYS_FILE: '/data/signed-gate/keys.json' }).guardGroupsFile, '/data/signed-gate/guard-groups.json')
})

test('a guard grant moves once, even after a restart', () => {
  const keysFile = temporaryKeysFile()
  const h = harness({ keysFile })
  const grant = guardGrant(root, 'guard install')
  assert.equal(h.run(guardMove(grant)), true)
  const again = guardMove(grant, { responseid: 'again' })
  assert.equal(h.run(again), false)
  assert.match(h.lastReply().result, /already used/)
  const restarted = harness({ keysFile })
  assert.equal(restarted.run(guardMove(grant, { responseid: 'after-restart' })), false)
  assert.match(restarted.lastReply().result, /already used/)
})

test('the same guard install grant still runs the install commands on that Mac', () => {
  const h = harness()
  const grant = guardGrant(root, 'guard install')
  assert.equal(h.run(guardMove(grant)), true)
  assert.equal(h.run(runCommands(grant, [MAC])), true)
})

test('tunnels opened by URL are refused in enforce mode', () => {
  const h = harness()
  assert.equal(h.gate.directTunnel('meshrelay', { nodeid: PC }, 'user//admin'), false)
  assert.deepEqual(h.decisions().at(-1), {
    action: 'meshrelay tunnel',
    user: 'user//admin',
    node: PC,
    reason: 'a tunnel opened by URL cannot carry a grant',
    verdict: 'refused',
  })
})

test('direct HTTP routes that act on devices are refused in enforce mode and pass in log mode', () => {
  const call = (mode, requestPath) => {
    const result = { status: null, next: false }
    const middleware = harness({ mode }).gate.directRoutes('/')
    middleware({ path: requestPath, session: { userid: 'user//admin' } }, { sendStatus: (status) => (result.status = status) }, () => (result.next = true))
    return result
  }
  for (const requestPath of ['/uploadfilebatch.ashx', '/UploadMeshCoreFile.ashx/', '/webrelay.ashx/.websocket', '/webider.ashx/.websocket', '/oneclickrecovery.ashx']) {
    assert.deepEqual(call('enforce', requestPath), { status: 403, next: false }, requestPath)
    assert.deepEqual(call('log', requestPath), { status: null, next: true }, requestPath)
  }
  assert.deepEqual(call('enforce', '/control.ashx/.websocket'), { status: null, next: true })
  assert.deepEqual(call('enforce', '/meshrelay.ashx/.websocket'), { status: null, next: true })
})

test('configuration mistakes stop the gate from starting', () => {
  const base = { origin: ORIGIN, rpId: RP_ID, keysFile: temporaryKeysFile() }
  assert.equal(settingsFromEnvironment({}).mode, 'enforce')
  assert.throws(() => createGate({ ...base, mode: 'enforced' }), /GATE_MODE/)
  assert.throws(() => createGate({ ...base, mode: 'enforce', rpId: 'example.net' }), /GATE_RP_ID/)
  assert.throws(() => createGate({ ...base, mode: 'enforce', origin: 'http://it.example.com' }), /GATE_ORIGIN/)
  assert.throws(() => settingsFromEnvironment({ GATE_ROOT_KEYS: '{' }), /GATE_ROOT_KEYS/)
  assert.throws(() => createGate({ ...base, mode: 'log', rootKeys: [{ ...publicEntry(root), owner: 'Rosa@Example.com' }] }), /GATE_ROOT_KEYS/)
  assert.throws(() => createGate({ ...base, mode: 'log', rootKeys: [publicEntry(root), publicEntry(root)] }), /twice/)
  const weak = crypto.generateKeyPairSync('rsa', { modulusLength: 1024 }).publicKey.export({ format: 'jwk' })
  assert.throws(() => createGate({ ...base, mode: 'log', rootKeys: [{ ...publicEntry(root), jwk: weak }] }), /2048/)
})

const MANAGE_COMPUTERS_CHECK = '                            else if ((parent.GetMeshRights(user, mesh) & MESHRIGHT_MANAGECOMPUTERS) == 0) { err = "Permission denied"; }'
const EDIT_MESH_CHECK = '                            if (((rights & MESHRIGHT_EDITMESH) == 0) || ((targetMeshRights & MESHRIGHT_EDITMESH) == 0)) {'

const MAC_WELCOME_LINE = String.raw`        const welcome = 'Welcome to the MeshCentral agent for MacOS\n\nThis installer will install the mesh agent for "' + opts.meshName + '" and allow the administrator to remotely monitor and control this computer over the internet. For more information, go to https://meshcentral.com.\n\nThis software is provided under Apache 2.0 license.\n';`

const INSTALLER_RIGHTS_LINES = [
  '                    if ((domain.id != mesh.domain) || ((obj.GetMeshRights(req.session.userid, mesh) & 1) == 0)) { try { res.sendStatus(401); } catch (ex) { } return; }',
  '            if ((domain.id != mesh.domain) || ((obj.GetMeshRights(req.session.userid, mesh) & 1) == 0)) { res.sendStatus(401); return; }',
  '            if ((domain.id != mesh.domain) || ((obj.GetMeshRights(req.session.userid, mesh) & 1) == 0)) { return null; }',
]

const SESSIONLESS_LINES = [
  '        if ((obj.parent.config.settings != null) && ((obj.parent.config.settings.lockagentdownload == true) || (domain.lockagentdownload == true)) && (req.session.userid == null)) {',
  '        if ((obj.parent.config.settings != null) && ((obj.parent.config.settings.lockagentdownload == true) || (domain.lockagentdownload == true)) && (req.session.userid == null)) { return null; }',
]

const MODULE_LIST = [
  "        var modules = ['cbor@5.2.0', 'compression@1.8.1', '@seald-io/nedb@4.1.2', 'node-forge@1.4.0', 'ws@8.21.1']; // Base modules",
  "        if (ldap == true) { modules.push('ldapauth-fork@5.0.5'); }",
  "            if (allsspi == false) { modules.push('otplib@13.4.1'); }",
  '        InstallModules(modules, args, function () {',
]

function fakeMeshCentral({ version = '1.3.1', extraCase = '', anchorMissing = false, moveCheckMissing = false, macWelcome = MAC_WELCOME_LINE, installed = { cbor: '5.2.0', compression: '1.8.1', '@seald-io/nedb': '4.1.2', 'node-forge': '1.4.1', ws: '8.21.1' } } = {}) {
  const modules = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'meshcentral-')), 'node_modules')
  const dir = path.join(modules, 'meshcentral')
  fs.mkdirSync(dir, { recursive: true })
  for (const [name, installedVersion] of Object.entries(installed)) {
    fs.mkdirSync(path.join(modules, name), { recursive: true })
    fs.writeFileSync(path.join(modules, name, 'package.json'), JSON.stringify({ name, version: installedVersion }))
  }
  const crlf = (lines) => lines.join('\r\n') + '\r\n'
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'meshcentral', version }))
  fs.writeFileSync(path.join(dir, 'meshcentral.js'), crlf(MODULE_LIST))
  fs.writeFileSync(
    path.join(dir, 'meshuser.js'),
    crlf([
      '    function processWebSocketData(msg) {',
      '        if (common.validateString(command.action, 3, 32) == false) return; // Action must be a string between 3 and 32 chars',
      '        switch (command.action) {',
      "            case 'nodes':",
      MANAGE_COMPUTERS_CHECK,
      "            case 'msg':",
      '                        command.soptions = {};',
      "            case 'changeDeviceMesh':",
      ...(moveCheckMissing ? [] : [MANAGE_COMPUTERS_CHECK]),
      EDIT_MESH_CHECK,
      "            case 'removedevices':",
      MANAGE_COMPUTERS_CHECK,
      ...(extraCase ? [`            case '${extraCase}':`] : []),
      '        }',
      '    }',
      '    const serverCommands = {',
      "        'meshes': serverCommandMeshes,",
      "        'users': serverCommandUsers",
      '    };',
    ]),
  )
  fs.writeFileSync(path.join(dir, 'meshrelay.js'), crlf(['    obj.sendAgentMessage = function (command, userid, domainid) {', '    }']))
  fs.writeFileSync(path.join(dir, 'meshdesktopmultiplex.js'), crlf(['    obj.sendAgentMessage = function (command, userid, domainid) {', '    }']))
  fs.writeFileSync(path.join(dir, 'meshdevicefile.js'), crlf(['    obj.sendAgentMessage = function (command, user, domainid) {', '    }']))
  fs.writeFileSync(
    path.join(dir, 'webserver.js'),
    crlf([
      anchorMissing ? "                obj.app.get(url + 'refresh.ashx', handleRefresh);" : "                obj.app.get(url + 'refresh.ashx', function (req, res) { res.sendStatus(200); });",
      '            agentPath: argentInfo.path,',
      ...INSTALLER_RIGHTS_LINES,
      ...SESSIONLESS_LINES,
    ]),
  )
  fs.writeFileSync(
    path.join(dir, 'macosinstaller.js'),
    [
      'const LAUNCH_DAEMON_PLIST = `<?xml version="1.0" encoding="UTF-8"?>',
      '    <key>RunAtLoad</key>',
      '`;',
      'const LAUNCH_AGENT_PLIST = `<?xml version="1.0" encoding="UTF-8"?>',
      '    <key>RunAtLoad</key>',
      '`;',
      String.raw`chown -R root:wheel "/usr/local/mesh_services/\${COMPANYNAME}" || true`,
      '        await fsp.copyFile(opts.agentPath, path.join(installDir, opts.executableName));',
      "        await fsp.writeFile(path.join(scriptsRoot, 'postinstall'), replaceTokens(POSTINSTALL, tokens));",
      '        await chmodIfExists(path.join(installDir, opts.executableName), 0o755);',
      macWelcome,
      '',
    ].join('\n'),
  )
  return dir
}

test('the build patch puts one gate call at each entry point and keeps the line endings', () => {
  const dir = fakeMeshCentral()
  patchMeshCentral(dir)
  const meshuser = fs.readFileSync(path.join(dir, 'meshuser.js'), 'utf8').split('\r\n')
  assert.equal(meshuser[2], "        if (require('./signed-gate.js').userCommand(command, user, ws) === false) return;")
  assert.equal(meshuser[7], "                        command.soptions = require('./signed-gate.js').tunnelOptions();")
  assert.equal(meshuser[5], MANAGE_COMPUTERS_CHECK)
  assert.equal(
    meshuser[9],
    `                            else if (((parent.GetMeshRights(user, mesh) & MESHRIGHT_MANAGECOMPUTERS) == 0) && (require('./signed-gate.js').guardMoveTo(command, mesh) === false)) { err = "Permission denied"; }`,
  )
  assert.equal(
    meshuser[10],
    `                            if ((((rights & MESHRIGHT_EDITMESH) == 0) || ((targetMeshRights & MESHRIGHT_EDITMESH) == 0)) && (require('./signed-gate.js').guardMoveFrom(command, parent.meshes[node.meshid]) === false)) {`,
  )
  assert.equal(meshuser[12], MANAGE_COMPUTERS_CHECK)
  assert.match(fs.readFileSync(path.join(dir, 'meshrelay.js'), 'utf8'), /\{\r\n {8}if \(require\('\.\/signed-gate\.js'\)\.directTunnel\('meshrelay', command, userid\) === false\) return false;\r\n/)
  assert.match(fs.readFileSync(path.join(dir, 'meshdevicefile.js'), 'utf8'), /directTunnel\('meshdevicefile', command, user \? user\._id : null\)/)
  assert.match(fs.readFileSync(path.join(dir, 'webserver.js'), 'utf8'), /^ {16}obj\.app\.use\(require\('\.\/signed-gate\.js'\)\.directRoutes\(url\)\);\r\n {16}obj\.app\.get\(url \+ 'refresh\.ashx'/)
  assert.ok(fs.existsSync(path.join(dir, 'signed-gate.js')))
  assert.throws(() => patchMeshCentral(dir), /twice/)
})

test('no computer group has the privacy bar, the open groups still ask, and the phone group stays as it was', () => {
  const PRIVACY_BAR = 64
  const ASKS_FOR_THE_SCREEN = 8
  const consentOf = (name) => bootstrap.GROUPS.find((group) => group.name === name).consent
  for (const group of bootstrap.GROUPS.filter((other) => other.name !== 'Android phones')) {
    assert.equal(group.consent & PRIVACY_BAR, 0, group.name)
  }
  assert.equal(consentOf('Guarded Macs') & ASKS_FOR_THE_SCREEN, 0)
  assert.equal(consentOf('Guarded Windows PCs') & ASKS_FOR_THE_SCREEN, 0)
  assert.equal(consentOf('Guarded Linux') & ASKS_FOR_THE_SCREEN, 0)
  assert.equal(consentOf('Linux') & ASKS_FOR_THE_SCREEN, ASKS_FOR_THE_SCREEN)
  assert.equal(consentOf('Macs') & ASKS_FOR_THE_SCREEN, ASKS_FOR_THE_SCREEN)
  assert.equal(consentOf('Windows PCs') & ASKS_FOR_THE_SCREEN, ASKS_FOR_THE_SCREEN)
  assert.equal(consentOf('Android phones'), 127)
})

test('the build patch writes the Mac installer welcome in Portuguese, with our name and the license line', () => {
  const dir = fakeMeshCentral()
  patchMeshCentral(dir)
  const source = fs.readFileSync(path.join(dir, 'macosinstaller.js'), 'utf8')
  const line = source.split('\n').find((text) => text.includes('const welcome'))
  const welcome = new Function('opts', `${line}return welcome`)({ displayName: 'Suporte de TI da Northwind', meshName: 'Macs' })
  assert.match(welcome, /^Este instalador coloca o Suporte de TI da Northwind neste Mac\./)
  assert.match(welcome, /Este software é distribuído sob a licença Apache 2\.0\.\n$/)
  assert.doesNotMatch(welcome, /MeshCentral|meshcentral\.com|Macs"/)
})

test('the build patch gives only the root agent a home with the file its Full Disk Access check opens', () => {
  const dir = fakeMeshCentral()
  patchMeshCentral(dir)
  const source = fs.readFileSync(path.join(dir, 'macosinstaller.js'), 'utf8')
  const [daemon, agent] = source.split('const LAUNCH_AGENT_PLIST')
  assert.match(daemon, /<key>EnvironmentVariables<\/key>\n {4}<dict>\n {6}<key>HOME<\/key>\n {6}<string>\/usr\/local\/mesh_services\/###COMPANYNAME###\/###SERVICENAME###\/agent-home<\/string>\n {4}<\/dict>\n {4}<key>RunAtLoad<\/key>/)
  assert.doesNotMatch(agent.split('const welcome')[0], /<key>HOME<\/key>/)
  assert.match(source, /fsp\.mkdir\(path\.join\(installDir, 'agent-home', 'Library', 'Safari'\), \{ recursive: true \}\)/)
  assert.match(source, /fsp\.writeFile\(path\.join\(installDir, 'agent-home', 'Library', 'Safari', 'CloudTabs\.db'\), ''\)/)
})

test('the Mac package carries the Apple and Intel agents, never the universal one, and the install keeps the one for this Mac', () => {
  const dir = fakeMeshCentral()
  patchMeshCentral(dir)
  assert.match(fs.readFileSync(path.join(dir, 'webserver.js'), 'utf8'), /agentPaths: \{ arm64: obj\.parent\.meshAgentBinaries\[29\]\.path, x86_64: obj\.parent\.meshAgentBinaries\[16\]\.path \},/)
  const source = fs.readFileSync(path.join(dir, 'macosinstaller.js'), 'utf8')
  assert.match(source, /copyFile\(opts\.agentPaths\.arm64, path\.join\(installDir, opts\.executableName \+ '\.arm64'\)\)/)
  assert.match(source, /copyFile\(opts\.agentPaths\.x86_64, path\.join\(installDir, opts\.executableName \+ '\.x86_64'\)\)/)
  assert.doesNotMatch(source, /opts\.agentPath,/)
  const lines = source.split('\n')
  const choose = lines.findIndex((line) => line.includes('hw.optional.arm64'))
  assert.ok(choose >= 0 && choose < lines.findIndex((line) => line.startsWith('chown -R root:wheel')))
  assert.match(source, /mv -f "\\\$\{INSTALLDIR\}\/\\\$\{EXECUTABLENAME\}\.\\\$\{AGENTARCH\}" "\\\$\{INSTALLDIR\}\/\\\$\{EXECUTABLENAME\}"/)
})

test('with the agent download locked, a configured installer goes to a session that can control the group, which is how the panel account asks', () => {
  const dir = fakeMeshCentral()
  patchMeshCentral(dir)
  const lines = fs.readFileSync(path.join(dir, 'webserver.js'), 'utf8').split('\r\n')
  assert.deepEqual(lines.slice(3, 6), INSTALLER_RIGHTS_LINES.map((line) => line.replace('& 1) == 0', '& 8) == 0')))
})

test('with the agent download locked, a request on the agent-only port, which has no session, is judged by its update cookie instead of failing', () => {
  const dir = fakeMeshCentral()
  patchMeshCentral(dir)
  const lines = fs.readFileSync(path.join(dir, 'webserver.js'), 'utf8').split('\r\n')
  assert.deepEqual(lines.slice(6, 8), SESSIONLESS_LINES.map((line) => line.replace('(req.session.userid == null)', '((req.session == null) || (req.session.userid == null))')))
})

test('the build pins the modules MeshCentral checks at startup to the versions the image installed, so it never runs npm', () => {
  const dir = fakeMeshCentral()
  const result = patchMeshCentral(dir)
  assert.deepEqual(result.pinned, ['node-forge 1.4.0 -> 1.4.1'])
  const lines = fs.readFileSync(path.join(dir, 'meshcentral.js'), 'utf8').split('\r\n')
  assert.equal(lines[0], "        var modules = ['cbor@5.2.0', 'compression@1.8.1', '@seald-io/nedb@4.1.2', 'node-forge@1.4.1', 'ws@8.21.1']; // Base modules")
  assert.deepEqual(lines.slice(1, 4), MODULE_LIST.slice(1, 4))
})

test('pinning changes only the startup module list and refuses a MeshCentral without one', () => {
  const versionOf = (name) => ({ 'node-forge': '1.4.1', otplib: '13.5.0' })[name] ?? null
  const source = ["const other = 'node-forge@1.4.0'", ...MODULE_LIST].join('\n')
  const { source: pinned, changed } = requiredModulesPinnedTo(source, versionOf)
  assert.deepEqual(changed, ['node-forge 1.4.0 -> 1.4.1', 'otplib 13.4.1 -> 13.5.0'])
  assert.equal(pinned.split('\n')[0], "const other = 'node-forge@1.4.0'")
  assert.match(pinned, /'ldapauth-fork@5\.0\.5'/)
  assert.throws(() => requiredModulesPinnedTo("const modules = ['node-forge@1.4.0']", versionOf), /could not find the list of modules/)
})

test('the build patch fails loudly when MeshCentral changed under it', () => {
  assert.throws(() => patchMeshCentral(fakeMeshCentral({ macWelcome: "        const welcome = 'Welcome back';" })), /macosinstaller\.js: expected the anchor line once, found it 0 times/)
  assert.throws(() => patchMeshCentral(fakeMeshCentral({ anchorMissing: true })), /webserver\.js: expected the anchor line once, found it 0 times/)
  assert.throws(() => patchMeshCentral(fakeMeshCentral({ extraCase: 'runscript' })), /never reviewed: runscript/)
  assert.throws(() => patchMeshCentral(fakeMeshCentral({ moveCheckMissing: true })), /meshuser\.js: expected the anchor line once, found it 0 times: else if/)
  assert.throws(() => patchMeshCentral(fakeMeshCentral({ version: '1.3.2' })), /reviewed against MeshCentral 1\.3\.1, not 1\.3\.2/)
})
