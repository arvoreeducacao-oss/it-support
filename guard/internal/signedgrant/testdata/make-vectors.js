'use strict'

const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createGate, canonicalGrant, approvalDetail, jwkHash } = require('../../../../meshcentral-server/signed-gate.js')

const ORIGIN = 'https://it.example.com'
const RP_ID = 'it.example.com'
const NOW = Date.UTC(2026, 9, 30, 12, 0, 0) / 1000
const PC = 'node//pc-one'
const OTHER_PC = 'node//pc-two'
const ROOT_OWNER = 'rosa@example.com'
const OPERATOR = 'operator@example.com'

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
const rootRsa = keyPair('RS256', ROOT_OWNER)
const rootEd = keyPair('EdDSA', ROOT_OWNER)
const operatorEs = keyPair('ES256', OPERATOR)
const operatorRsa = keyPair('RS256', OPERATOR)
const operatorEd = keyPair('EdDSA', OPERATOR)
const rootKeys = [root, rootRsa, rootEd]

const publicEntry = (key) => ({ credentialId: key.credentialId, owner: key.owner, jwk: key.jwk })

function sign(key, fields = {}, tamper = {}) {
  const grant =
    tamper.grantText ||
    canonicalGrant({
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

function approval(signer, key, fields = {}) {
  return { ...publicEntry(key), approvedAt: '2026-10-30T11:00:00.000Z', approvedBy: signer.owner, approval: sign(signer, { scope: 'key', node: null, detail: approvalDetail(publicEntry(key)), exp: NOW + 120, ...fields }) }
}

function verdictOf(scope, envelope, keys) {
  const keysFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'guard-vectors-')), 'keys.json')
  if (keys.length > 0) fs.writeFileSync(keysFile, JSON.stringify({ v: 1, keys, usedNonces: {} }))
  const lines = []
  const gate = createGate({
    mode: 'enforce',
    origin: ORIGIN,
    rpId: RP_ID,
    rootKeys: rootKeys.map(publicEntry),
    keysFile,
    clock: () => NOW * 1000,
    write: (line) => lines.push(JSON.parse(line.slice('[signed-gate] '.length))),
  })
  const command =
    scope === 'screen'
      ? { action: 'msg', type: 'tunnel', nodeid: PC, value: `*/meshrelay.ashx?p=2&nodeid=${PC}&id=abc&rauth=cookie`, usage: 2, grant: envelope }
      : { action: 'runcommands', nodeids: [PC], type: 2, cmds: 'echo', runAsUser: 0, reply: true, grant: envelope }
  gate.userCommand(command, { _id: 'user//bot' }, { send() {} })
  const decision = lines.at(-1)
  return {
    expect: decision.verdict === 'allowed' ? null : decision.reason,
    dropped: lines.filter((line) => line.event === 'stored key dropped').map((line) => ({ credentialId: line.credentialId, reason: line.reason })),
  }
}

const cases = []

function add(name, scope, envelope, keys = []) {
  cases.push({ name, scope, envelope, keys, ...verdictOf(scope, envelope, keys) })
}

const approvedOperators = [approval(root, operatorEs), approval(rootRsa, operatorRsa), approval(rootEd, operatorEd)]
const spaced = sign(root)
const parsed = JSON.parse(spaced.grant)
const tampered = sign(root)
const flipped = Buffer.from(tampered.signature, 'base64url')
flipped[flipped.length - 1] ^= 0xff

add('a valid ES256 root device grant', 'device', sign(root))
add('a valid RS256 root device grant', 'device', sign(rootRsa))
add('a valid EdDSA root device grant', 'device', sign(rootEd))
add('a valid screen grant', 'screen', sign(root, { scope: 'screen', exp: NOW + 120 }))
add('a grant signed from another origin', 'device', sign(root, {}, { origin: 'https://evil.example' }))
add('a grant for another relying party', 'device', sign(root, {}, { rpId: 'evil.example' }))
add('a grant without user verification', 'device', sign(root, {}, { flags: 0x01 }))
add('a grant without user presence', 'device', sign(root, {}, { flags: 0x04 }))
add('a grant that is not a WebAuthn get', 'device', sign(root, {}, { type: 'webauthn.create' }))
add('an expired grant', 'device', sign(root, { exp: NOW }))
add('a device grant that lives longer than its scope', 'device', sign(root, { exp: NOW + 15 * 60 + 1 }))
add('a screen grant that lives longer than its scope', 'screen', sign(root, { scope: 'screen', exp: NOW + 2 * 60 + 1 }))
add('a grant for another node', 'device', sign(root, { node: OTHER_PC }))
add('a screen grant for a device request', 'device', sign(root, { scope: 'screen' }))
add('a device grant for a screen request', 'screen', sign(root))
add('a key grant for a device request', 'device', sign(root, { scope: 'key', node: null }))
add('a key that is neither root nor approved', 'device', sign(operatorEs))
add('a grant whose operator is not the key owner', 'device', sign(root, { op: OPERATOR }))
add('a grant whose credential field does not match', 'device', { ...sign(root), credentialId: operatorEs.credentialId })
add('a tampered grant', 'device', { ...tampered, grant: tampered.grant.replace(PC, OTHER_PC) })
add('a tampered signature', 'device', { ...tampered, signature: flipped.toString('base64url') })
add('a grant with whitespace', 'device', { ...spaced, grant: spaced.grant.replace('"v":1,', '"v": 1,') })
add('a grant with reordered fields', 'device', {
  ...spaced,
  grant: JSON.stringify({ op: parsed.op, v: parsed.v, cred: parsed.cred, node: parsed.node, scope: parsed.scope, detail: parsed.detail, exp: parsed.exp, nonce: parsed.nonce }),
})
add('no grant', 'device', null)
add('a grant that is not an object', 'device', 'grant')
add('a grant without a signature', 'device', { ...sign(root), signature: undefined })
add('a grant that is not JSON', 'device', sign(root, {}, { grantText: '{"v":1,' }))
add('a grant of version 2', 'device', sign(root, { v: 2 }))
add('a grant with an uppercase operator', 'device', sign(root, { op: 'Rosa@example.com' }))
add('a grant with a right-to-left mark in the operator', 'device', sign(root, { op: 'rosa\u202e@example.com' }))
add('a grant with markup in the operator', 'device', sign(root, { op: '<b>rosa</b>@example.com' }))
add('a grant with a short nonce', 'device', sign(root, { nonce: crypto.randomBytes(15).toString('base64url') }))
add('a grant with a detail that is too long', 'device', sign(root, { detail: 'x'.repeat(301) }))
add('a grant with a detail that has quotes, accents and line breaks', 'device', sign(root, { detail: 'ask: "impressora" não\nimprime   <b>&</b>' }))
add('a grant whose text carries a lone surrogate', 'device', sign(root, {}, {
  grantText: canonicalGrant({ v: 1, op: root.owner, cred: root.credentialId, node: PC, scope: 'device', detail: 'x', exp: NOW + 60, nonce: crypto.randomBytes(16).toString('base64url') }).replace('"detail":"x"', '"detail":"x\ud800y"'),
}))
add('a grant with an unknown scope', 'device', sign(root, { scope: 'admin' }))
add('a grant with a fractional expiry', 'device', sign(root, { exp: NOW + 30.5 }))
add('an ES256 operator key approved by a root key', 'device', sign(operatorEs), approvedOperators)
add('an RS256 operator key approved by a root key', 'screen', sign(operatorRsa, { scope: 'screen', exp: NOW + 120 }), approvedOperators)
add('an EdDSA operator key approved by a root key', 'device', sign(operatorEd), approvedOperators)
add('an approval whose expiry passed long ago', 'device', sign(operatorEs), [approval(root, operatorEs, { exp: NOW - 86400 })])
add('a stored key whose public key was swapped', 'device', sign(operatorEd), [approval(root, operatorEs), { ...approval(root, operatorEd), jwk: operatorRsa.jwk }])
add('a key approved by a non-root key', 'device', sign(operatorEd), [approval(root, operatorEs), approval(operatorEs, operatorEd)])
add('an approval for another key', 'device', sign(operatorEs), [
  approval(root, operatorEs, { detail: `approve:${operatorEs.credentialId}:${jwkHash(operatorRsa.jwk)}:${OPERATOR}` }),
])
add('an approval with a device scope', 'device', sign(operatorEs), [approval(root, operatorEs, { scope: 'device', node: PC })])
add('an approval with a tampered signature', 'device', sign(operatorEs), [
  (() => {
    const entry = approval(root, operatorEs)
    const signature = Buffer.from(entry.approval.signature, 'base64url')
    signature[8] ^= 0xff
    return { ...entry, approval: { ...entry.approval, signature: signature.toString('base64url') } }
  })(),
])
add('an approval that names a root key', 'device', sign(root), [approval(root, root)])

const vectors = { origin: ORIGIN, rpId: RP_ID, now: NOW, node: PC, rootKeys: rootKeys.map(publicEntry), cases }
fs.writeFileSync(path.join(__dirname, 'vectors.json'), `${JSON.stringify(vectors, null, 2)}\n`)
console.log(`wrote ${cases.length} vectors`)
