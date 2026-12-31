'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { REVIEWED_ACTIONS } = require('./signed-gate.js')

const REVIEWED_MESHCENTRAL_VERSION = '1.3.1'
const GATE_FILE = 'signed-gate.js'
const GATE = `require('./${GATE_FILE}')`
const SEND_AGENT_MESSAGE = '    obj.sendAgentMessage = function (command, userid, domainid) {'
const MOVE_CASE = ["            case 'changeDeviceMesh':", "            case 'removedevices':"]
const MAC_WELCOME = String.raw`        const welcome = 'Welcome to the MeshCentral agent for MacOS\n\nThis installer will install the mesh agent for "' + opts.meshName + '" and allow the administrator to remotely monitor and control this computer over the internet. For more information, go to https://meshcentral.com.\n\nThis software is provided under Apache 2.0 license.\n';`
const MAC_WELCOME_IN_PORTUGUESE = String.raw`        const welcome = 'Este instalador coloca o ' + opts.displayName + ' neste Mac. Com ele, o suporte de TI pode acompanhar e controlar este computador pela internet.\n\nEste software é distribuído sob a licença Apache 2.0.\n';`

const LAUNCH_DAEMON_SECTION = ['const LAUNCH_DAEMON_PLIST = `<?xml version="1.0" encoding="UTF-8"?>', 'const LAUNCH_AGENT_PLIST = `<?xml version="1.0" encoding="UTF-8"?>']
const AGENT_HOME = 'agent-home'
const MODULE_LIST_START = '        var modules = ['
const MODULE_LIST_END = '        InstallModules(modules, args, function () {'
const REQUIRED_MODULE = /'((?:@[a-z0-9._-]+\/)?[a-z0-9._-]+)@([0-9][0-9A-Za-z.+-]*)'/g
const MAC_AGENT_ARM = 29
const MAC_AGENT_INTEL = 16
const EDIT_GROUP_RIGHT = 1
const REMOTE_CONTROL_RIGHT = 8
const INSTALLER_RIGHTS_CHECK = (right) => `if ((domain.id != mesh.domain) || ((obj.GetMeshRights(req.session.userid, mesh) & ${right}) == 0))`
const LOCKED_DOWNLOAD = '(obj.parent.config.settings != null) && ((obj.parent.config.settings.lockagentdownload == true) || (domain.lockagentdownload == true))'
const SESSIONLESS_DOWNLOADS = [
  `        if (${LOCKED_DOWNLOAD} && (req.session.userid == null)) {`,
  `        if (${LOCKED_DOWNLOAD} && (req.session.userid == null)) { return null; }`,
]
const INSTALLER_REFUSALS = [
  '                    %CHECK% { try { res.sendStatus(401); } catch (ex) { } return; }',
  '            %CHECK% { res.sendStatus(401); return; }',
  '            %CHECK% { return null; }',
]

const PATCHES = [
  ...SESSIONLESS_DOWNLOADS.map((line) => ({
    file: 'webserver.js',
    anchor: line,
    replaceWith: line.replace('(req.session.userid == null)', '((req.session == null) || (req.session.userid == null))'),
  })),
  ...INSTALLER_REFUSALS.map((line) => ({
    file: 'webserver.js',
    anchor: line.replace('%CHECK%', INSTALLER_RIGHTS_CHECK(EDIT_GROUP_RIGHT)),
    replaceWith: line.replace('%CHECK%', INSTALLER_RIGHTS_CHECK(REMOTE_CONTROL_RIGHT)),
  })),
  {
    file: 'meshuser.js',
    anchor: '        if (common.validateString(command.action, 3, 32) == false) return; // Action must be a string between 3 and 32 chars',
    insertAfter: `        if (${GATE}.userCommand(command, user, ws) === false) return;`,
  },
  {
    file: 'meshuser.js',
    anchor: '                        command.soptions = {};',
    replaceWith: `                        command.soptions = ${GATE}.tunnelOptions();`,
  },
  {
    file: 'meshuser.js',
    within: MOVE_CASE,
    anchor: '                            else if ((parent.GetMeshRights(user, mesh) & MESHRIGHT_MANAGECOMPUTERS) == 0) { err = "Permission denied"; }',
    replaceWith: `                            else if (((parent.GetMeshRights(user, mesh) & MESHRIGHT_MANAGECOMPUTERS) == 0) && (${GATE}.guardMoveTo(command, mesh) === false)) { err = "Permission denied"; }`,
  },
  {
    file: 'meshuser.js',
    within: MOVE_CASE,
    anchor: '                            if (((rights & MESHRIGHT_EDITMESH) == 0) || ((targetMeshRights & MESHRIGHT_EDITMESH) == 0)) {',
    replaceWith: `                            if ((((rights & MESHRIGHT_EDITMESH) == 0) || ((targetMeshRights & MESHRIGHT_EDITMESH) == 0)) && (${GATE}.guardMoveFrom(command, parent.meshes[node.meshid]) === false)) {`,
  },
  {
    file: 'meshrelay.js',
    anchor: SEND_AGENT_MESSAGE,
    insertAfter: `        if (${GATE}.directTunnel('meshrelay', command, userid) === false) return false;`,
  },
  {
    file: 'meshdesktopmultiplex.js',
    anchor: SEND_AGENT_MESSAGE,
    insertAfter: `        if (${GATE}.directTunnel('meshdesktopmultiplex', command, userid) === false) return false;`,
  },
  {
    file: 'meshdevicefile.js',
    anchor: '    obj.sendAgentMessage = function (command, user, domainid) {',
    insertAfter: `        if (${GATE}.directTunnel('meshdevicefile', command, user ? user._id : null) === false) return false;`,
  },
  {
    file: 'webserver.js',
    anchor: '            agentPath: argentInfo.path,',
    replaceWith: `            agentPaths: { arm64: obj.parent.meshAgentBinaries[${MAC_AGENT_ARM}].path, x86_64: obj.parent.meshAgentBinaries[${MAC_AGENT_INTEL}].path },`,
  },
  {
    file: 'webserver.js',
    anchor: "                obj.app.get(url + 'refresh.ashx', function (req, res) { res.sendStatus(200); });",
    insertBefore: `                obj.app.use(${GATE}.directRoutes(url));`,
  },
  {
    file: 'macosinstaller.js',
    anchor: '        await fsp.copyFile(opts.agentPath, path.join(installDir, opts.executableName));',
    replaceWith: "        await fsp.copyFile(opts.agentPaths.arm64, path.join(installDir, opts.executableName + '.arm64'));\n        await fsp.copyFile(opts.agentPaths.x86_64, path.join(installDir, opts.executableName + '.x86_64'));",
  },
  {
    file: 'macosinstaller.js',
    anchor: '        await chmodIfExists(path.join(installDir, opts.executableName), 0o755);',
    replaceWith: "        await chmodIfExists(path.join(installDir, opts.executableName + '.arm64'), 0o755);\n        await chmodIfExists(path.join(installDir, opts.executableName + '.x86_64'), 0o755);",
  },
  {
    file: 'macosinstaller.js',
    anchor: String.raw`chown -R root:wheel "/usr/local/mesh_services/\${COMPANYNAME}" || true`,
    insertBefore: String.raw`if [ "$(/usr/sbin/sysctl -n hw.optional.arm64 2>/dev/null)" = "1" ]; then AGENTARCH=arm64; OTHERARCH=x86_64; else AGENTARCH=x86_64; OTHERARCH=arm64; fi
mv -f "\${INSTALLDIR}/\${EXECUTABLENAME}.\${AGENTARCH}" "\${INSTALLDIR}/\${EXECUTABLENAME}"
rm -f "\${INSTALLDIR}/\${EXECUTABLENAME}.\${OTHERARCH}"`,
  },
  {
    file: 'macosinstaller.js',
    anchor: MAC_WELCOME,
    replaceWith: MAC_WELCOME_IN_PORTUGUESE,
  },
  {
    file: 'macosinstaller.js',
    within: LAUNCH_DAEMON_SECTION,
    anchor: '    <key>RunAtLoad</key>',
    insertBefore: `    <key>EnvironmentVariables</key>\n    <dict>\n      <key>HOME</key>\n      <string>/usr/local/mesh_services/###COMPANYNAME###/###SERVICENAME###/${AGENT_HOME}</string>\n    </dict>`,
  },
  {
    file: 'macosinstaller.js',
    anchor: "        await fsp.writeFile(path.join(scriptsRoot, 'postinstall'), replaceTokens(POSTINSTALL, tokens));",
    insertBefore: `        await fsp.mkdir(path.join(installDir, '${AGENT_HOME}', 'Library', 'Safari'), { recursive: true });\n        await fsp.writeFile(path.join(installDir, '${AGENT_HOME}', 'Library', 'Safari', 'CloudTabs.db'), '');`,
  },
]

function withoutCarriageReturns(text) {
  return text.split('\n').map((line) => line.replace(/\r$/, ''))
}

function matchesOf(lines, pattern) {
  return lines.flatMap((line) => {
    const match = pattern.exec(line)
    return match ? [match[1]] : []
  })
}

function actionsOf(meshuserSource) {
  const lines = withoutCarriageReturns(meshuserSource)
  const handlerStart = lines.indexOf('    function processWebSocketData(msg) {')
  const mapStart = lines.indexOf('    const serverCommands = {')
  const mapEnd = lines.indexOf('    };', mapStart)
  if (handlerStart < 0 || mapStart < handlerStart || mapEnd < mapStart) throw new Error('meshuser.js: could not find the user command handlers')
  const switchActions = matchesOf(lines.slice(handlerStart, mapStart), /^ {12}case '([^']+)'/)
  const mapLines = lines.slice(mapStart + 1, mapEnd).filter((line) => line.trim() !== '')
  const mapActions = matchesOf(mapLines, /^ {8}'([^']+)': serverCommand[A-Za-z]+,?$/)
  if (switchActions.length === 0 || mapActions.length !== mapLines.length) throw new Error('meshuser.js: the user command list changed shape')
  return [...new Set([...switchActions, ...mapActions])]
}

function checkReviewed(packageDir) {
  const { version } = JSON.parse(fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8'))
  if (version !== REVIEWED_MESHCENTRAL_VERSION) {
    throw new Error(`the signed gate was reviewed against MeshCentral ${REVIEWED_MESHCENTRAL_VERSION}, not ${version}: review every device entry point, then update the gate`)
  }
  const unreviewed = actionsOf(fs.readFileSync(path.join(packageDir, 'meshuser.js'), 'utf8')).filter((action) => !REVIEWED_ACTIONS.has(action))
  if (unreviewed.length > 0) throw new Error(`meshuser.js has user actions the signed gate never reviewed: ${unreviewed.join(', ')}`)
}

function indexesOf(lines, text) {
  return lines.flatMap((line, index) => (line.replace(/\r$/, '') === text ? [index] : []))
}

function searchRange(file, lines, within) {
  if (!within) return [0, lines.length]
  const [first, last] = within
  const starts = indexesOf(lines, first)
  if (starts.length !== 1) throw new Error(`${file}: expected the section start once, found it ${starts.length} times: ${first.trim()}`)
  const end = indexesOf(lines, last).find((index) => index > starts[0])
  if (end === undefined) throw new Error(`${file}: the section that starts at ${first.trim()} has no end: ${last.trim()}`)
  return [starts[0], end]
}

function patchedSource(file, source, patches) {
  if (source.includes(GATE_FILE)) throw new Error(`${file} already mentions ${GATE_FILE}; refusing to patch it twice`)
  const lines = source.split('\n')
  for (const patch of patches) {
    const [start, end] = searchRange(file, lines, patch.within)
    const found = indexesOf(lines, patch.anchor).filter((index) => index >= start && index < end)
    if (found.length !== 1) throw new Error(`${file}: expected the anchor line once, found it ${found.length} times: ${patch.anchor.trim()}`)
    const [index] = found
    const ending = lines[index].endsWith('\r') ? '\r' : ''
    if (patch.insertAfter) lines.splice(index + 1, 0, patch.insertAfter + ending)
    if (patch.insertBefore) lines.splice(index, 0, patch.insertBefore + ending)
    if (patch.replaceWith) lines[index] = patch.replaceWith + ending
  }
  return lines.join('\n')
}

function installedVersion(packageDir, name) {
  for (const candidate of [path.join(packageDir, 'node_modules', name, 'package.json'), path.join(packageDir, '..', name, 'package.json')]) {
    if (fs.existsSync(candidate)) return JSON.parse(fs.readFileSync(candidate, 'utf8')).version
  }
  return null
}

function requiredModulesPinnedTo(source, versionOf) {
  const lines = source.split('\n')
  const start = lines.findIndex((line) => line.startsWith(MODULE_LIST_START))
  const end = lines.findIndex((line, index) => index > start && line.replace(/\r$/, '') === MODULE_LIST_END)
  if (start < 0 || end < 0) throw new Error('meshcentral.js: could not find the list of modules it installs at startup')
  const changed = []
  for (let index = start; index < end; index += 1) {
    lines[index] = lines[index].replace(REQUIRED_MODULE, (literal, name, wanted) => {
      const installed = versionOf(name)
      if (installed === null || installed === wanted) return literal
      changed.push(`${name} ${wanted} -> ${installed}`)
      return `'${name}@${installed}'`
    })
  }
  return { source: lines.join('\n'), changed }
}

function pinRequiredModules(packageDir) {
  const target = path.join(packageDir, 'meshcentral.js')
  const { source, changed } = requiredModulesPinnedTo(fs.readFileSync(target, 'utf8'), (name) => installedVersion(packageDir, name))
  fs.writeFileSync(target, source)
  return changed
}

function patchMeshCentral(packageDir) {
  checkReviewed(packageDir)
  const files = [...new Set(PATCHES.map((patch) => patch.file))]
  const patched = files.map((file) => {
    const target = path.join(packageDir, file)
    const patches = PATCHES.filter((patch) => patch.file === file)
    return { target, source: patchedSource(file, fs.readFileSync(target, 'utf8'), patches) }
  })
  for (const { target, source } of patched) fs.writeFileSync(target, source)
  fs.copyFileSync(path.join(__dirname, GATE_FILE), path.join(packageDir, GATE_FILE))
  const pinned = pinRequiredModules(packageDir)
  return { files, patches: PATCHES.length, pinned }
}

module.exports = { PATCHES, REVIEWED_MESHCENTRAL_VERSION, actionsOf, patchMeshCentral, requiredModulesPinnedTo }

if (require.main === module) {
  const [packageDir] = process.argv.slice(2)
  try {
    if (!packageDir) throw new Error('usage: node patch-meshcentral.js <meshcentral package directory>')
    const result = patchMeshCentral(packageDir)
    console.log(`[signed-gate] patched ${result.patches} lines in ${result.files.join(', ')}`)
    for (const line of result.pinned) console.log(`[signed-gate] startup module pinned to the installed version: ${line}`)
  } catch (error) {
    console.error(`[signed-gate] ${error.message}`)
    process.exit(1)
  }
}
