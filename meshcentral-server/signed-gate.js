'use strict'

const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

const MODES = new Set(['off', 'log', 'enforce'])
const SCOPE_LIFETIME_SECONDS = { device: 15 * 60, screen: 2 * 60, key: 5 * 60 }
const USER_PRESENT = 0x01
const USER_VERIFIED = 0x04
const RP_ID_HASH_BYTES = 32
const AUTHENTICATOR_DATA_MIN_BYTES = 37
const NONCE_BYTES = 16
const MAX_DETAIL_LENGTH = 300
const MAX_GRANT_LENGTH = 4096
const MAX_ENCODED_LENGTH = 16384
const MAX_CREDENTIAL_ID_LENGTH = 1400
const MAX_EMAIL_LENGTH = 254
const MAX_NODE_ID_LENGTH = 256
const MIN_RSA_BITS = 2048
const DESKTOP_PROTOCOL = 2
const B64URL = /^[A-Za-z0-9_-]+$/
const OPERATOR_EMAIL = /^[a-z0-9._%+-]+@[a-z0-9._%+-]+$/
const NODE_ID = /^node\/[^/]*\/[^/]+$/
const ENVELOPE_FIELDS = ['grant', 'credentialId', 'authenticatorData', 'clientDataJSON', 'signature']
const CANONICAL_JWK_MEMBERS = { EC: ['crv', 'kty', 'x', 'y'], RSA: ['e', 'kty', 'n'], OKP: ['crv', 'kty', 'x'] }
const JWK_CURVES = { EC: 'P-256', OKP: 'Ed25519' }
const LOG_PREFIX = '[signed-gate]'
const REFUSAL_PREFIX = 'Refused by the signed gate'
const KEYS_FILE_VERSION = 1
const MESH_DEVICE_GROUP = 2
const MAX_MESH_ID_LENGTH = 256
const MESH_ID = /^mesh\/[^/]*\/[^/]+$/
const GUARD_SYSTEMS = new Set(['mac', 'windows', 'linux'])
const GUARD_GROUPS_FILE = 'guard-groups.json'
const GUARD_GROUPS_FILE_VERSION = 1
const GUARD_INSTALL_DETAIL = 'guard install'
const GUARD_MOVES = { [GUARD_INSTALL_DETAIL]: 'install', 'guard forget': 'forget' }

const MANY_NODE_ACTIONS = new Set([
  'runcommands',
  'toast',
  'poweraction',
  'wakedevices',
  'uninstallagent',
  'updateAgents',
  'uploadagentcore',
  'sendmqttmsg',
  'oneclickrecovery',
])
const ONE_NODE_ACTIONS = new Set(['getClip', 'setClip', 'software', 'amt', 'pushmessage', 'pushconsole', 'plugin'])
const SPECIAL_DEVICE_ACTIONS = new Set(['msg', 'meshmessenger', 'distributeCore'])
const NO_GRANT_ACTIONS = new Set(['meshamtpolicy', 'serverupdate', 'addplugin', 'installplugin', 'reloadplugin'])
const UNGATED_ACTIONS = new Set([
  'nodes', 'fileoperation', 'events', 'recordings', 'wssessioncount', 'deleteuser', 'userbroadcast', 'edituser',
  'usergroups', 'createusergroup', 'deleteusergroup', 'editusergroup', 'changemeshnotify', 'changeusernotify',
  'changepassword', 'changeuserpass', 'notifyuser', 'createmesh', 'deletemesh', 'editmesh', 'removemeshuser',
  'addlocaldevice', 'addamtdevice', 'scanamtdevice', 'changeDeviceMesh', 'removedevices', 'webrelay', 'changedevice',
  'inviteAgent', 'setDeviceEvent', 'setNotes', 'otpemail', 'otpduo', 'otpauth-request', 'otpauth-setup', 'otpauth-clear',
  'otpauth-getpasswords', 'otp-hkey-get', 'otp-hkey-remove', 'otp-hkey-yubikey-add', 'otpdev-clear', 'otpdev-set',
  'webauthn-startregister', 'webauthn-endregister', 'userWebState', 'getNotes', 'createInviteLink', 'deviceMeshShares',
  'deviceShares', 'removeDeviceShare', 'createDeviceShareLink', 'traceinfo', 'getmqttlogin', 'plugins',
  'pluginLatestCheck', 'disableplugin', 'removeplugin', 'getpluginpermissions', 'setpluginpermissions',
  'getpluginpermissionlist', 'getpluginversions', 'uicustomevent', 'serverBackup', 'twoFactorCookie', 'amtsetupbin',
  'meshToolInfo', 'webpush', 'previousLogins', 'loginTokens', 'createLoginToken', 'getDeviceDetails',
  'endDesktopMultiplex', 'satellite', 'importamtdevices', 'adddeviceuser', 'addmeshuser', 'adduser', 'adduserbatch',
  'addusertousergroup', 'agentdisconnect', 'authcookie', 'changeemail', 'changelang', 'close', 'confirmPhone',
  'confirmMessaging', 'emailuser', 'files', 'getcookie', 'getnetworkinfo', 'getsysinfo', 'intersession', 'interuser',
  'lastconnect', 'lastconnects', 'logincookie', 'meshes', 'ping', 'pong', 'powertimeline', 'print', 'removePhone',
  'removeMessaging', 'removeuserfromusergroup', 'report', 'serverclearerrorlog', 'serverconsole', 'servererrors',
  'serverconfig', 'serverbackuppassword', 'serverstats', 'servertimelinestats', 'serverversion', 'smsuser', 'msguser',
  'trafficdelta', 'trafficstats', 'updateUserImage', 'urlargs', 'users', 'verifyemail', 'verifyPhone',
  'verifyMessaging',
])
const REVIEWED_ACTIONS = new Set([
  ...MANY_NODE_ACTIONS,
  ...ONE_NODE_ACTIONS,
  ...SPECIAL_DEVICE_ACTIONS,
  ...NO_GRANT_ACTIONS,
  ...UNGATED_ACTIONS,
])
const PHONE_READS = new Set(['support-device', 'support-battery', 'support-storage', 'support-memory', 'support-network', 'support-apps'])
const PHONE_APP_SEARCH = /^support-apps [A-Za-z0-9._-]{1,80}$/
const DIRECT_ROUTES = ['uploadfilebatch.ashx', 'uploadmeshcorefile.ashx', 'oneclickrecovery.ashx', 'webrelay.ashx', 'webider.ashx']
const WEBSOCKET_SUFFIX = '/.websocket'

class GateRefusal extends Error {}

function refuse(reason) {
  throw new GateRefusal(reason)
}

function reasonOf(error) {
  return error instanceof GateRefusal ? error.message : 'the gate failed while checking the grant'
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest()
}

function b64url(bytes) {
  return Buffer.from(bytes).toString('base64url')
}

function isB64url(value, maxLength = MAX_ENCODED_LENGTH) {
  return typeof value === 'string' && value.length <= maxLength && B64URL.test(value)
}

function decodeB64url(value, what) {
  if (!isB64url(value)) refuse(`${what} is not base64url`)
  return Buffer.from(value, 'base64url')
}

function isOperatorEmail(value) {
  return typeof value === 'string' && value.length <= MAX_EMAIL_LENGTH && OPERATOR_EMAIL.test(value)
}

function isNodeId(value) {
  return typeof value === 'string' && value.length <= MAX_NODE_ID_LENGTH && NODE_ID.test(value)
}

function isCredentialId(value) {
  return isB64url(value, MAX_CREDENTIAL_ID_LENGTH)
}

function canonicalGrant(grant) {
  return JSON.stringify({
    v: grant.v,
    op: grant.op,
    cred: grant.cred,
    node: grant.node,
    scope: grant.scope,
    detail: grant.detail,
    exp: grant.exp,
    nonce: grant.nonce,
  })
}

function grantChallenge(grantText) {
  return b64url(sha256(Buffer.from(grantText, 'utf8')))
}

function canonicalJwk(jwk) {
  if (!isPlainObject(jwk) || !Object.hasOwn(CANONICAL_JWK_MEMBERS, jwk.kty)) refuse('the key type is not supported')
  if (Object.hasOwn(JWK_CURVES, jwk.kty) && jwk.crv !== JWK_CURVES[jwk.kty]) refuse('the key curve is not supported')
  const members = CANONICAL_JWK_MEMBERS[jwk.kty]
  for (const member of members) {
    if (member !== 'kty' && member !== 'crv' && !isB64url(jwk[member])) refuse(`the key member ${member} is not base64url`)
  }
  return JSON.stringify(Object.fromEntries(members.map((member) => [member, jwk[member]])))
}

function jwkHash(jwk) {
  return b64url(sha256(canonicalJwk(jwk)))
}

function publicKeyFrom(jwk) {
  const canonical = JSON.parse(canonicalJwk(jwk))
  let keyObject
  try {
    keyObject = crypto.createPublicKey({ key: canonical, format: 'jwk' })
  } catch {
    refuse('the key is not a valid public key')
  }
  if (canonical.kty === 'RSA' && keyObject.asymmetricKeyDetails.modulusLength < MIN_RSA_BITS) refuse(`RSA keys need at least ${MIN_RSA_BITS} bits`)
  return { jwk: canonical, keyObject }
}

function keyFrom(entry, what) {
  if (!isPlainObject(entry)) refuse(`${what} is not an object`)
  if (!isCredentialId(entry.credentialId)) refuse(`${what} has no valid credentialId`)
  if (!isOperatorEmail(entry.owner)) refuse(`${what} owner must be a lowercase email`)
  return { credentialId: entry.credentialId, owner: entry.owner, ...publicKeyFrom(entry.jwk) }
}

function parseGrant(text) {
  if (typeof text !== 'string' || text.length > MAX_GRANT_LENGTH) refuse('the grant is missing or too long')
  let grant
  try {
    grant = JSON.parse(text)
  } catch {
    refuse('the grant is not JSON')
  }
  if (!isPlainObject(grant) || canonicalGrant(grant) !== text) refuse('the grant is not canonical')
  if (grant.v !== 1) refuse('the grant version is not supported')
  if (!isOperatorEmail(grant.op)) refuse('the grant operator must be a lowercase email')
  if (!isCredentialId(grant.cred)) refuse('the grant credential is not base64url')
  if (typeof grant.scope !== 'string' || !Object.hasOwn(SCOPE_LIFETIME_SECONDS, grant.scope)) refuse('the grant scope is unknown')
  if (grant.scope === 'key' ? grant.node !== null : !isNodeId(grant.node)) refuse('the grant node is not valid for its scope')
  if (typeof grant.detail !== 'string' || grant.detail.length > MAX_DETAIL_LENGTH) refuse('the grant detail is missing or too long')
  if (!Number.isSafeInteger(grant.exp)) refuse('the grant expiry is not a whole number of seconds')
  if (!isB64url(grant.nonce) || Buffer.from(grant.nonce, 'base64url').length !== NONCE_BYTES) refuse('the grant nonce is not 16 bytes')
  return grant
}

function readEnvelope(envelope) {
  if (envelope == null) refuse('no grant')
  if (!isPlainObject(envelope)) refuse('the grant is not an object')
  for (const field of ENVELOPE_FIELDS) {
    if (typeof envelope[field] !== 'string') refuse(`the grant has no ${field}`)
  }
  return parseGrant(envelope.grant)
}

function checkLifetime(grant, nowSeconds) {
  if (grant.exp <= nowSeconds) refuse('the grant has expired')
  if (grant.exp - nowSeconds > SCOPE_LIFETIME_SECONDS[grant.scope]) refuse('the grant lives longer than its scope allows')
}

function signatureIsValid(key, signedBytes, signature) {
  try {
    if (key.jwk.kty === 'EC') return crypto.verify('sha256', signedBytes, { key: key.keyObject, dsaEncoding: 'der' }, signature)
    if (key.jwk.kty === 'RSA') return crypto.verify('sha256', signedBytes, { key: key.keyObject, padding: crypto.constants.RSA_PKCS1_PADDING }, signature)
    return crypto.verify(null, signedBytes, key.keyObject, signature)
  } catch {
    return false
  }
}

function verifyAssertion(envelope, key, settings) {
  const clientDataBytes = decodeB64url(envelope.clientDataJSON, 'clientDataJSON')
  let clientData
  try {
    clientData = JSON.parse(clientDataBytes.toString('utf8'))
  } catch {
    refuse('clientDataJSON is not JSON')
  }
  if (!isPlainObject(clientData) || clientData.type !== 'webauthn.get') refuse('the assertion is not a WebAuthn get')
  if (clientData.challenge !== grantChallenge(envelope.grant)) refuse('the assertion challenge does not match the grant')
  if (clientData.origin !== settings.origin) refuse('the assertion comes from another origin')
  const authenticatorData = decodeB64url(envelope.authenticatorData, 'authenticatorData')
  if (authenticatorData.length < AUTHENTICATOR_DATA_MIN_BYTES) refuse('authenticatorData is too short')
  if (!authenticatorData.subarray(0, RP_ID_HASH_BYTES).equals(settings.rpIdHash)) refuse('the assertion is for another relying party')
  const flags = authenticatorData[RP_ID_HASH_BYTES]
  if ((flags & USER_PRESENT) === 0) refuse('the authenticator did not see the user present')
  if ((flags & USER_VERIFIED) === 0) refuse('the authenticator did not verify the user')
  const signature = decodeB64url(envelope.signature, 'signature')
  const signedBytes = Buffer.concat([authenticatorData, sha256(clientDataBytes)])
  if (!signatureIsValid(key, signedBytes, signature)) refuse('the signature does not verify')
}

function approvalDetail(key) {
  return `approve:${key.credentialId}:${jwkHash(key.jwk)}:${key.owner}`
}

function revokeDetail(credentialId) {
  return `revoke:${credentialId}`
}

function chatsWithUser(command) {
  return typeof command.userid === 'string' && command.userid.length >= 1 && command.userid.length <= 2048
}

function isPhoneRead(command) {
  return command.type === 'console' && typeof command.value === 'string' && (PHONE_READS.has(command.value) || PHONE_APP_SEARCH.test(command.value))
}

function gatedTarget(command) {
  const action = command.action
  if (action === 'msg' && isPhoneRead(command)) return { scope: 'device', nodes: [command.nodeid], read: true }
  if (action === 'msg') return { scope: command.type === 'tunnel' ? 'screen' : 'device', nodes: [command.nodeid] }
  if (action === 'meshmessenger') return chatsWithUser(command) ? null : { scope: 'device', nodes: [command.nodeid] }
  if (action === 'distributeCore') {
    return { scope: 'device', nodes: Array.isArray(command.nodes) ? command.nodes.map((node) => (isPlainObject(node) ? node._id : null)) : null }
  }
  if (MANY_NODE_ACTIONS.has(action)) return { scope: 'device', nodes: command.nodeids }
  if (ONE_NODE_ACTIONS.has(action)) return { scope: 'device', nodes: [command.nodeid] }
  if (NO_GRANT_ACTIONS.has(action)) return { refusal: 'this action cannot carry a grant' }
  if (UNGATED_ACTIONS.has(action)) return null
  return { refusal: 'the gate has not reviewed this action' }
}

function nodesMatch(nodes, grantNode) {
  return Array.isArray(nodes) && nodes.length > 0 && nodes.every((node) => node === grantNode)
}

function screenTunnelProblem(command) {
  if (command.tcpport != null || command.udpport != null || command.tcpaddr != null || command.udpaddr != null) {
    return 'a screen grant does not cover port forwarding'
  }
  let address
  try {
    address = new URL(String(command.value), 'http://localhost')
  } catch {
    return 'the tunnel address is not valid'
  }
  return address.searchParams.get('p') === String(DESKTOP_PROTOCOL) ? null : 'a screen grant opens only the remote screen'
}

function payloadDigest(command) {
  const payload = command.action === 'runcommands' ? command.cmds : command.action === 'msg' && command.type !== 'tunnel' ? command.value : null
  return typeof payload === 'string' ? sha256(payload).toString('hex') : undefined
}

function nodeForLog(nodes) {
  if (!Array.isArray(nodes)) return null
  return nodes.length === 1 ? nodes[0] : nodes
}

function routeOf(req) {
  let route = String(req.path || '').toLowerCase()
  if (route.endsWith(WEBSOCKET_SUFFIX)) route = route.slice(0, -WEBSOCKET_SUFFIX.length)
  return route.replace(/\/+$/, '')
}

function send(ws, message) {
  try {
    ws.send(JSON.stringify(message))
  } catch {}
}

function withReplyIds(command, message) {
  if (command.responseid != null) message.responseid = command.responseid
  if (command.tag != null) message.tag = command.tag
  return message
}

function parseRootKeys(text) {
  let entries
  try {
    entries = JSON.parse(text)
  } catch {
    throw new Error('GATE_ROOT_KEYS is not JSON')
  }
  if (!Array.isArray(entries)) throw new Error('GATE_ROOT_KEYS must be a JSON array')
  return entries
}

function keysFileFrom(env) {
  return env.GATE_KEYS_FILE || path.join(env.MESH_DATA_DIR || '/data', 'meshcentral-data', 'signed-gate-keys.json')
}

function guardGroupsFileFrom(env) {
  return env.GATE_GUARD_GROUPS_FILE || path.join(path.dirname(keysFileFrom(env)), GUARD_GROUPS_FILE)
}

function settingsFromEnvironment(env) {
  const mode = env.GATE_MODE == null || env.GATE_MODE === '' ? 'enforce' : env.GATE_MODE
  return {
    mode,
    origin: env.GATE_ORIGIN || '',
    rpId: env.GATE_RP_ID || '',
    rootKeys: parseRootKeys(env.GATE_ROOT_KEYS || '[]'),
    keysFile: keysFileFrom(env),
    guardGroupsFile: guardGroupsFileFrom(env),
  }
}

function isMeshId(value) {
  return typeof value === 'string' && value.length <= MAX_MESH_ID_LENGTH && MESH_ID.test(value)
}

function guardPairsFrom(stored) {
  if (!isPlainObject(stored) || stored.v !== GUARD_GROUPS_FILE_VERSION || !isPlainObject(stored.pairs)) refuse('the guard groups file is not valid')
  const pairs = {}
  for (const [system, pair] of Object.entries(stored.pairs)) {
    if (!GUARD_SYSTEMS.has(system) || !isPlainObject(pair) || !isMeshId(pair.open) || !isMeshId(pair.guarded)) refuse('the guard groups file is not valid')
    pairs[system] = { open: pair.open, guarded: pair.guarded }
  }
  const ids = Object.values(pairs).flatMap((pair) => [pair.open, pair.guarded])
  if (new Set(ids).size !== ids.length) refuse('the guard groups file names a group twice')
  return pairs
}

function checkSettings(settings) {
  if (!MODES.has(settings.mode)) throw new Error(`GATE_MODE must be off, log or enforce, not "${settings.mode}"`)
  if (settings.mode === 'off') return
  let origin
  try {
    origin = new URL(settings.origin)
  } catch {
    throw new Error('GATE_ORIGIN must be the panel origin, such as https://it.example.com')
  }
  if (origin.origin !== settings.origin || origin.protocol !== 'https:') throw new Error('GATE_ORIGIN must be an https origin with no path')
  if (!settings.rpId || (origin.hostname !== settings.rpId && !origin.hostname.endsWith(`.${settings.rpId}`))) {
    throw new Error('GATE_RP_ID must be the origin host or one of its parent domains')
  }
}

function createGate(options) {
  const settings = {
    ...options,
    rootKeys: options.rootKeys || [],
    guardGroupsFile: options.guardGroupsFile || path.join(path.dirname(options.keysFile), GUARD_GROUPS_FILE),
  }
  checkSettings(settings)
  const mode = settings.mode
  const clock = settings.clock || Date.now
  const write = settings.write || ((line) => console.log(line))
  const verification = { origin: settings.origin, rpIdHash: sha256(Buffer.from(settings.rpId, 'utf8')) }
  const rootKeys = new Map()
  const approvedKeys = new Map()
  const usedNonces = new Map()
  const guardMoves = new WeakMap()
  const guardedNodes = new Map()

  const nowSeconds = () => Math.floor(clock() / 1000)
  const record = (entry) => write(`${LOG_PREFIX} ${JSON.stringify(entry)}`)
  const trustedKey = (credentialId) => rootKeys.get(credentialId) || approvedKeys.get(credentialId) || null

  settings.rootKeys.forEach((entry, index) => {
    let key
    try {
      key = keyFrom(entry, `root key ${index}`)
    } catch (error) {
      throw new Error(`GATE_ROOT_KEYS: ${reasonOf(error)}`)
    }
    if (rootKeys.has(key.credentialId)) throw new Error(`GATE_ROOT_KEYS: the credential ${key.credentialId} appears twice`)
    rootKeys.set(key.credentialId, { ...key, root: true, approvedAt: null, approvedBy: null })
  })

  function signerOf(envelope, grant) {
    if (envelope.credentialId !== grant.cred) refuse('the credential does not match the grant')
    const key = trustedKey(grant.cred)
    if (!key) refuse('the signing key is not trusted')
    if (key.owner !== grant.op) refuse('the signing key belongs to someone else')
    return key
  }

  function checkSignedGrant(envelope) {
    const grant = readEnvelope(envelope)
    checkLifetime(grant, nowSeconds())
    const signer = signerOf(envelope, grant)
    verifyAssertion(envelope, signer, verification)
    return { grant, signer }
  }

  function checkKeyGrant(envelope, expectedDetail) {
    const checked = checkSignedGrant(envelope)
    if (!checked.signer.root) refuse('only a root key can approve or revoke keys')
    if (checked.grant.scope !== 'key') refuse('the grant is not a key grant')
    if (typeof expectedDetail === 'function' ? !expectedDetail(checked.grant.detail) : checked.grant.detail !== expectedDetail) {
      refuse('the grant approves something else')
    }
    if (usedNonces.has(checked.grant.nonce)) refuse('the grant was already used')
    return checked
  }

  function verifyStoredKey(entry) {
    const key = keyFrom(entry, 'the stored key')
    if (rootKeys.has(key.credentialId)) refuse('the stored key is already a root key')
    const approval = entry.approval
    const grant = readEnvelope(approval)
    const signer = signerOf(approval, grant)
    if (!signer.root) refuse('the approval was not signed by a root key')
    if (grant.scope !== 'key' || grant.detail !== approvalDetail(key)) refuse('the approval is for another key')
    verifyAssertion(approval, signer, verification)
    return { ...key, root: false, approvedAt: String(entry.approvedAt || ''), approvedBy: signer.owner, approval }
  }

  function guardedEntry(node, envelope, at) {
    const grant = readEnvelope(envelope)
    const signer = signerOf(envelope, grant)
    if (grant.scope !== 'device' || grant.detail !== GUARD_INSTALL_DETAIL || grant.node !== node) refuse('the device was not moved with a guard install grant for it')
    verifyAssertion(envelope, signer, verification)
    return { grant: Object.fromEntries(ENVELOPE_FIELDS.map((field) => [field, envelope[field]])), operator: grant.op, credential: grant.cred, at }
  }

  function forgetGuarded(nodes, reason) {
    const dropped = nodes.filter((node) => guardedNodes.delete(node))
    if (dropped.length === 0) return
    record({ event: 'guarded device forgotten', node: nodeForLog(dropped), reason })
    try {
      saveKeysFile()
    } catch (error) {
      record({ event: 'guarded device not saved', reason: reasonOf(error) })
    }
  }

  function guardedTarget(target) {
    return target.scope === 'device' && !target.refusal && Array.isArray(target.nodes) && target.nodes.length > 0 && target.nodes.every((node) => guardedNodes.has(node))
  }

  function loadKeysFile() {
    let text
    try {
      text = fs.readFileSync(settings.keysFile, 'utf8')
    } catch (error) {
      if (error.code === 'ENOENT') return
      throw new Error(`could not read GATE_KEYS_FILE: ${error.message}`)
    }
    let stored
    try {
      stored = JSON.parse(text)
    } catch {
      throw new Error('GATE_KEYS_FILE is not JSON')
    }
    if (!isPlainObject(stored) || !Array.isArray(stored.keys)) throw new Error('GATE_KEYS_FILE has no key list')
    for (const entry of stored.keys) {
      try {
        const key = verifyStoredKey(entry)
        approvedKeys.set(key.credentialId, key)
      } catch (error) {
        record({ event: 'stored key dropped', credentialId: isPlainObject(entry) ? entry.credentialId : null, reason: reasonOf(error) })
      }
    }
    const now = nowSeconds()
    for (const [nonce, exp] of Object.entries(isPlainObject(stored.usedNonces) ? stored.usedNonces : {})) {
      if (Number.isSafeInteger(exp) && exp > now) usedNonces.set(nonce, exp)
    }
    for (const [node, entry] of Object.entries(isPlainObject(stored.guardedNodes) ? stored.guardedNodes : {})) {
      try {
        if (!isNodeId(node) || !isPlainObject(entry)) refuse('the guarded device entry is not valid')
        guardedNodes.set(node, guardedEntry(node, entry.grant, String(entry.at || '')))
      } catch (error) {
        record({ event: 'stored guarded device dropped', node: isNodeId(node) ? node : null, reason: reasonOf(error) })
      }
    }
  }

  function saveKeysFile() {
    const now = nowSeconds()
    for (const [nonce, exp] of usedNonces) {
      if (exp <= now) usedNonces.delete(nonce)
    }
    const stored = {
      v: KEYS_FILE_VERSION,
      keys: [...approvedKeys.values()].map((key) => ({
        credentialId: key.credentialId,
        owner: key.owner,
        jwk: key.jwk,
        approvedAt: key.approvedAt,
        approvedBy: key.approvedBy,
        approval: key.approval,
      })),
      usedNonces: Object.fromEntries(usedNonces),
      guardedNodes: Object.fromEntries([...guardedNodes].map(([node, entry]) => [node, { grant: entry.grant, at: entry.at }])),
    }
    fs.mkdirSync(path.dirname(settings.keysFile), { recursive: true, mode: 0o700 })
    const temporary = `${settings.keysFile}.${process.pid}.tmp`
    fs.writeFileSync(temporary, `${JSON.stringify(stored, null, 2)}\n`, { mode: 0o600 })
    fs.renameSync(temporary, settings.keysFile)
  }

  function changeKeys(change, grant) {
    const previousKeys = new Map(approvedKeys)
    const previousNonces = new Map(usedNonces)
    const previousGuarded = new Map(guardedNodes)
    change()
    usedNonces.set(grant.nonce, grant.exp)
    try {
      saveKeysFile()
    } catch {
      approvedKeys.clear()
      previousKeys.forEach((key, id) => approvedKeys.set(id, key))
      usedNonces.clear()
      previousNonces.forEach((exp, nonce) => usedNonces.set(nonce, exp))
      guardedNodes.clear()
      previousGuarded.forEach((entry, node) => guardedNodes.set(node, entry))
      refuse('the gate could not save the keys')
    }
  }

  function listKeys() {
    return [...rootKeys.values(), ...approvedKeys.values()].map((key) => ({
      credentialId: key.credentialId,
      owner: key.owner,
      root: key.root,
      approvedAt: key.approvedAt,
      approvedBy: key.approvedBy,
    }))
  }

  function addKey(command) {
    const candidate = keyFrom(command.key, 'the key')
    const { grant, signer } = checkKeyGrant(command.grant, approvalDetail(candidate))
    if (trustedKey(candidate.credentialId)) refuse('the key is already trusted')
    const approvedAt = new Date(clock()).toISOString()
    changeKeys(() => {
      approvedKeys.set(candidate.credentialId, {
        ...candidate,
        root: false,
        approvedAt,
        approvedBy: signer.owner,
        approval: Object.fromEntries(ENVELOPE_FIELDS.map((field) => [field, command.grant[field]])),
      })
    }, grant)
    return { grant, credentialId: candidate.credentialId, owner: candidate.owner }
  }

  function revokeKey(command) {
    if (!isCredentialId(command.credentialId)) refuse('the revoke has no valid credentialId')
    const { grant } = checkKeyGrant(command.grant, revokeDetail(command.credentialId))
    if (rootKeys.has(command.credentialId)) refuse('root keys change only through GATE_ROOT_KEYS')
    if (!approvedKeys.has(command.credentialId)) refuse('the key is not trusted')
    changeKeys(() => {
      approvedKeys.delete(command.credentialId)
      for (const [node, entry] of guardedNodes) {
        if (entry.credential === command.credentialId) guardedNodes.delete(node)
      }
    }, grant)
    return { grant, credentialId: command.credentialId }
  }

  function keyCommand(command, user, ws) {
    const op = typeof command.op === 'string' ? command.op : null
    if (op === 'keys') {
      send(ws, withReplyIds(command, { action: 'signedgate', op, result: 'ok', mode, keys: listKeys() }))
      return
    }
    const change = op === 'addkey' ? addKey : op === 'revoke' ? revokeKey : null
    if (!change) {
      send(ws, withReplyIds(command, { action: 'signedgate', op, result: 'unknown signedgate op' }))
      return
    }
    let outcome = null
    let reason = null
    try {
      outcome = change(command)
    } catch (error) {
      reason = reasonOf(error)
    }
    const requested = isPlainObject(command.key) ? command.key.credentialId : command.credentialId
    record({
      action: 'signedgate',
      op,
      user: user ? user._id : null,
      credentialId: outcome ? outcome.credentialId : isCredentialId(requested) ? requested : null,
      verdict: reason ? 'refused' : 'allowed',
      reason: reason || undefined,
      operator: outcome ? outcome.grant.op : undefined,
    })
    send(ws, withReplyIds(command, { action: 'signedgate', op, result: reason || 'ok', credentialId: outcome ? outcome.credentialId : undefined }))
  }

  function pinnedPair(system) {
    let text
    try {
      text = fs.readFileSync(settings.guardGroupsFile, 'utf8')
    } catch {
      refuse('the guard groups are not pinned yet')
    }
    let stored
    try {
      stored = JSON.parse(text)
    } catch {
      refuse('the guard groups file is not valid')
    }
    const pair = guardPairsFrom(stored)[system]
    if (!pair) refuse('the guard groups for this system are not pinned')
    return pair
  }

  function guardMoveOf(command, grant) {
    if (typeof command.system !== 'string' || !GUARD_SYSTEMS.has(command.system)) refuse('the guard move names no known system')
    if (!isNodeId(command.nodeid)) refuse('the guard move has no valid device')
    const pair = pinnedPair(command.system)
    if (grant === null) {
      forgetGuarded([command.nodeid], 'released to the group that asks')
      return { from: pair.guarded, to: pair.open, node: command.nodeid, operator: null, direction: 'release' }
    }
    if (grant.scope !== 'device') refuse('the grant scope does not cover this action')
    if (grant.node !== command.nodeid) refuse('the grant is for another device')
    const direction = Object.hasOwn(GUARD_MOVES, grant.detail) ? GUARD_MOVES[grant.detail] : refuse('the grant approves something else')
    if (usedNonces.has(grant.nonce)) refuse('the grant was already used')
    const entry = direction === 'install' ? guardedEntry(grant.node, command.grant, new Date(clock()).toISOString()) : null
    changeKeys(() => {
      if (entry) guardedNodes.set(grant.node, entry)
      else guardedNodes.delete(grant.node)
    }, grant)
    const move = direction === 'install' ? { from: pair.open, to: pair.guarded } : { from: pair.guarded, to: pair.open }
    return { ...move, node: grant.node, operator: grant.op, direction }
  }

  function guardCommand(command, user, ws) {
    let grant = null
    let move = null
    let reason = null
    try {
      grant = command.grant == null ? null : checkSignedGrant(command.grant).grant
      move = guardMoveOf(command, grant)
    } catch (error) {
      reason = reasonOf(error)
    }
    record({
      action: 'signedgate',
      op: 'guard',
      user: user ? user._id : null,
      node: isNodeId(command.nodeid) ? command.nodeid : null,
      scope: 'device',
      verdict: reason ? 'refused' : 'allowed',
      reason: reason || undefined,
      signed: command.grant != null,
      from: move ? move.from : undefined,
      to: move ? move.to : undefined,
      operator: grant ? grant.op : undefined,
      credential: grant ? grant.cred : undefined,
      detail: grant ? grant.detail : undefined,
    })
    if (reason) {
      send(ws, withReplyIds(command, { action: 'signedgate', op: 'guard', result: `${REFUSAL_PREFIX}: ${reason}` }))
      return false
    }
    for (const field of Object.keys(command)) {
      if (field !== 'responseid' && field !== 'tag') delete command[field]
    }
    Object.assign(command, { action: 'changeDeviceMesh', nodeids: [move.node], meshid: move.to })
    guardMoves.set(command, move)
    return true
  }

  function isDeviceGroup(mesh, id) {
    return isPlainObject(mesh) && mesh.mtype === MESH_DEVICE_GROUP && mesh._id === id
  }

  function guardMoveTo(command, mesh) {
    const move = guardMoves.get(command)
    const allowed = Boolean(move) && isDeviceGroup(mesh, move.to)
    if (move && !allowed && move.direction === 'install') forgetGuarded([move.node], 'the move did not reach the guarded group')
    return allowed
  }

  function guardMoveFrom(command, mesh) {
    const move = guardMoves.get(command)
    if (!move) return false
    guardMoves.delete(command)
    const allowed = isDeviceGroup(mesh, move.from)
    if (!allowed && move.direction === 'install') forgetGuarded([move.node], 'the device was not in the group the move starts from')
    record({
      action: 'changeDeviceMesh',
      node: move.node,
      from: isPlainObject(mesh) && typeof mesh._id === 'string' ? mesh._id : null,
      fromName: isPlainObject(mesh) && typeof mesh.name === 'string' ? mesh.name : undefined,
      to: move.to,
      verdict: allowed ? 'allowed' : 'refused',
      reason: allowed ? undefined : 'the device is not in the group this move starts from',
      operator: move.operator,
    })
    return allowed
  }

  function judge(command, target) {
    if (target.refusal) return { reason: target.refusal, grant: null }
    let checked = null
    try {
      checked = checkSignedGrant(command.grant)
      if (checked.grant.scope !== target.scope) refuse('the grant scope does not cover this action')
      if (!nodesMatch(target.nodes, checked.grant.node)) refuse('the grant is for another device')
      if (target.scope === 'screen') {
        const problem = screenTunnelProblem(command)
        if (problem) refuse(problem)
      }
      return { reason: null, grant: checked.grant }
    } catch (error) {
      return { reason: reasonOf(error), grant: checked ? checked.grant : null }
    }
  }

  function userCommand(command, user, ws) {
    if (command.action === 'signedgate') {
      if (command.op === 'guard') return guardCommand(command, user, ws)
      keyCommand(command, user, ws)
      return false
    }
    if (command.action === 'changeDeviceMesh' || command.action === 'removedevices') {
      forgetGuarded(Array.isArray(command.nodeids) ? command.nodeids.filter(isNodeId) : [], `${command.action} by a user`)
    }
    if (mode === 'off') return true
    const target = gatedTarget(command)
    if (target === null) return true
    if (target.read) {
      delete command.grant
      record({ action: command.action, type: 'console', user: user ? user._id : null, node: nodeForLog(target.nodes), verdict: 'allowed-read', read: command.value })
      return true
    }
    if (command.grant == null && guardedTarget(target)) {
      delete command.grant
      record({
        action: command.action,
        type: command.action === 'msg' ? String(command.type) : undefined,
        user: user ? user._id : null,
        node: nodeForLog(target.nodes),
        scope: target.scope,
        verdict: 'allowed-guarded',
        payloadSha256: payloadDigest(command),
      })
      return true
    }
    const { reason, grant } = judge(command, target)
    delete command.grant
    const allowed = reason === null || mode === 'log'
    record({
      action: command.action,
      type: command.action === 'msg' ? String(command.type) : undefined,
      user: user ? user._id : null,
      node: nodeForLog(target.nodes),
      scope: target.scope,
      verdict: reason === null ? 'allowed' : allowed ? 'would-refuse' : 'refused',
      reason: reason || undefined,
      operator: grant ? grant.op : undefined,
      credential: grant ? grant.cred : undefined,
      detail: grant ? grant.detail : undefined,
      payloadSha256: payloadDigest(command),
    })
    if (!allowed) send(ws, withReplyIds(command, { action: command.action, result: `${REFUSAL_PREFIX}: ${reason}` }))
    return allowed
  }

  function refuseDirect(entry) {
    if (mode === 'off') return true
    const allowed = mode === 'log'
    record({ ...entry, verdict: allowed ? 'would-refuse' : 'refused' })
    return allowed
  }

  function directTunnel(entry, command, userid) {
    return refuseDirect({
      action: `${entry} tunnel`,
      user: userid == null ? null : String(userid),
      node: command && typeof command.nodeid === 'string' ? command.nodeid : null,
      reason: 'a tunnel opened by URL cannot carry a grant',
    })
  }

  function directRoutes(prefix) {
    const guarded = new Set(DIRECT_ROUTES.map((route) => `${prefix}${route}`.toLowerCase()))
    return (req, res, next) => {
      const route = routeOf(req)
      if (!guarded.has(route)) return next()
      const allowed = refuseDirect({
        action: route,
        user: req.session && typeof req.session.userid === 'string' ? req.session.userid : null,
        node: null,
        reason: 'a direct request cannot carry a grant',
      })
      if (allowed) return next()
      res.sendStatus(403)
    }
  }

  function tunnelOptions() {
    return mode === 'enforce' ? { usages: [DESKTOP_PROTOCOL] } : {}
  }

  loadKeysFile()

  return {
    mode,
    userCommand,
    guardMoveTo,
    guardMoveFrom,
    directTunnel,
    directRoutes,
    tunnelOptions,
    keys: listKeys,
    summary: () => ({ event: 'ready', mode, rootKeys: rootKeys.size, approvedKeys: approvedKeys.size, guardedDevices: guardedNodes.size }),
    guardedDevices: () => [...guardedNodes.keys()],
  }
}

let sharedGate = null

function shared() {
  if (!sharedGate) {
    sharedGate = createGate(settingsFromEnvironment(process.env))
    console.log(`${LOG_PREFIX} ${JSON.stringify(sharedGate.summary())}`)
  }
  return sharedGate
}

module.exports = {
  REVIEWED_ACTIONS,
  DIRECT_ROUTES,
  SCOPE_LIFETIME_SECONDS,
  GUARD_GROUPS_FILE_VERSION,
  createGate,
  settingsFromEnvironment,
  guardGroupsFileFrom,
  canonicalGrant,
  canonicalJwk,
  jwkHash,
  grantChallenge,
  approvalDetail,
  revokeDetail,
  userCommand: (command, user, ws) => shared().userCommand(command, user, ws),
  guardMoveTo: (command, mesh) => shared().guardMoveTo(command, mesh),
  guardMoveFrom: (command, mesh) => shared().guardMoveFrom(command, mesh),
  directTunnel: (entry, command, userid) => shared().directTunnel(entry, command, userid),
  directRoutes: (prefix) => shared().directRoutes(prefix),
  tunnelOptions: () => shared().tunnelOptions(),
}

if (require.main === module) {
  try {
    const [command] = process.argv.slice(2)
    if (command !== 'check') throw new Error('usage: node signed-gate.js check')
    shared()
  } catch (error) {
    console.error(`${LOG_PREFIX} ${error.message}`)
    process.exit(1)
  }
}
