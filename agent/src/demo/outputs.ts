import { createHash } from 'node:crypto'
import { PC_FACTS_SCRIPT } from '../api/actions.ts'
import { DIAGNOSTICS } from '../diagnostics.ts'
import type { Computer, DeviceSpec, Phone } from './devices.ts'

const DAY_MS = 24 * 60 * 60_000
const SITES: [string, string, number][] = [
  ['google.com', '142.250.79.46', 0.118],
  ['slack.com', '3.164.68.105', 0.207],
  ['app.slack.com', '18.165.83.71', 0.231],
  ['meet.google.com', '142.250.218.14', 0.124],
]
const PROGRAMS: [string, string][] = [
  ['7-Zip 24.08 (x64)', '24.08'],
  ['Adobe Acrobat (64-bit)', '25.001.20756'],
  ['Google Chrome', '141.0.7390.123'],
  ['IT Support', '1.1.0'],
  ['Microsoft 365 Apps for enterprise - en-us', '16.0.19231.20156'],
  ['Microsoft Edge', '141.0.3537.85'],
  ['Microsoft OneDrive', '25.189.0928.0002'],
  ['Microsoft Teams', '25275.2601.4002.2815'],
  ['Slack (Machine - MSI)', '4.46.101'],
  ['Zoom Workplace', '6.6.2'],
]
const MAC_APPS = ['Google Chrome 141.0.7390.123', 'IT Support 1.1.0', 'Microsoft Outlook 16.102', 'Slack 4.46.101', 'zoom.us 6.6.2', 'Visual Studio Code 1.105.1', 'Figma 125.9.10']

type Row = Record<string, string | number | boolean>

function cell(value: string | number | boolean): string {
  return typeof value === 'boolean' ? (value ? 'True' : 'False') : String(value)
}

function table(rows: Row[]): string {
  const headers = Object.keys(rows[0])
  const widths = headers.map((header) => Math.max(header.length, ...rows.map((row) => cell(row[header]).length)))
  const right = headers.map((header) => typeof rows[0][header] !== 'string')
  const pad = (text: string, index: number) => (right[index] ? text.padStart(widths[index]) : text.padEnd(widths[index]))
  const line = (cells: string[]) => cells.map(pad).join(' ').trimEnd()
  return ['', line(headers), line(headers.map((header) => '-'.repeat(header.length))), ...rows.map((row) => line(headers.map((header) => cell(row[header])))), '', ''].join('\n')
}

function daysBack(days: number): Date {
  return new Date(Date.now() - days * DAY_MS)
}

function usDate(date: Date): string {
  return `${date.getUTCMonth() + 1}/${date.getUTCDate()}/${date.getUTCFullYear()} 12:00:00 AM`
}

function hex(seed: string, length: number): string {
  return createHash('sha256').update(seed).digest('hex').slice(0, length)
}

function freeGB(computer: Computer): number {
  return Math.round(computer.diskGB * (1 - computer.diskUsedPercent / 100) * 10) / 10
}

function facts(computer: Computer): string {
  return JSON.stringify({
    manufacturer: computer.manufacturer,
    model: computer.model,
    serial: computer.serial,
    os: computer.os,
    osVersion: computer.osVersion,
    memoryTotalGB: computer.memoryGB,
    memoryFreeGB: computer.memoryFreeGB,
    diskTotalGB: computer.diskGB,
    diskFreeGB: freeGB(computer),
    uptimeHours: computer.uptimeHours,
  })
}

function ipconfig(spec: DeviceSpec): string {
  const wired = /OptiPlex/.test(spec.computer?.model ?? '')
  const adapter = wired ? 'Ethernet adapter Ethernet' : 'Wireless LAN adapter Wi-Fi'
  const gateway = spec.ip.replace(/\.\d+$/, '.1')
  const local = hex(spec.host, 16).match(/.{4}/g)!.join(':')
  return [
    '',
    'Windows IP Configuration',
    '',
    '',
    `${adapter}:`,
    '',
    '   Connection-specific DNS Suffix  . : corp.northwind.example',
    `   Link-local IPv6 Address . . . . . : fe80::${local}%12`,
    `   IPv4 Address. . . . . . . . . . . : ${spec.ip}`,
    '   Subnet Mask . . . . . . . . . . . : 255.255.255.0',
    `   Default Gateway . . . . . . . . . : ${gateway}`,
    '',
    'Ethernet adapter Bluetooth Network Connection:',
    '',
    '   Media State . . . . . . . . . . . : Media disconnected',
    '   Connection-specific DNS Suffix  . :',
    '',
  ].join('\r\n')
}

function windowsDiagnostic(spec: DeviceSpec, computer: Computer, key: string): string {
  if (key === 'internet') {
    return `${table(SITES.map(([site, ip]) => ({ Site: site, Resolves: ip, BlockedLocally: false })))}(BlockedLocally means the hosts file on this PC points the site to 0.0.0.0 or 127.0.0.1)`
  }
  if (key === 'disk') return table([{ DeviceID: 'C:', FreeGB: freeGB(computer), TotalGB: computer.diskGB }])
  if (key === 'memory') {
    return [
      `Free RAM: ${computer.memoryFreeGB} GB of ${computer.memoryGB} GB`,
      '--- Top 5 programs by memory ---',
      table(computer.heavy.map(([name, megabytes]) => ({ Name: name, MemoryMB: megabytes }))),
    ].join('\n')
  }
  if (key === 'network') return `${ipconfig(spec)}\n--- Active entries in the hosts file ---`
  if (key === 'updates') {
    const ids = computer.os.includes('Windows 10') ? ['KB5066791', 'KB5065429', 'KB5063709', 'KB5062554', 'KB5061087'] : ['KB5066835', 'KB5065789', 'KB5065426', 'KB5064081', 'KB5063878']
    return table(ids.map((id, index) => ({ HotFixID: id, InstalledOn: usDate(daysBack(9 + index * 14)) })))
  }
  if (key === 'programs') return table(PROGRAMS.map(([name, version]) => ({ DisplayName: name, DisplayVersion: version })))
  return ''
}

export function windowsOutput(spec: DeviceSpec, script: string): string {
  const computer = spec.computer
  if (!computer) return ''
  if (script === PC_FACTS_SCRIPT) return facts(computer)
  const diagnostic = DIAGNOSTICS.find((candidate) => candidate.script === script)
  return diagnostic ? windowsDiagnostic(spec, computer, diagnostic.key) : ''
}

function macDiagnostic(spec: DeviceSpec, computer: Computer, key: string): string {
  if (key === 'internet') {
    return [
      ...SITES.map(([site, ip, seconds]) => `${site} · resolves: ${ip} · https: 200 in ${seconds}s · blocked in hosts: no`),
      '(blocked in hosts means /etc/hosts on this Mac points the site to 0.0.0.0 or 127.0.0.1)',
    ].join('\n')
  }
  if (key === 'disk') {
    const size = Math.round(computer.diskGB * 1.074)
    const used = Math.round((size * computer.diskUsedPercent) / 100)
    return [
      'Filesystem        Size    Used   Avail Capacity iused ifree %iused  Mounted on',
      `/dev/disk3s1s1    ${size}G     11G    ${size - used}G     3%    453k  2.1G    0%   /`,
      `/dev/disk3s5      ${size}G    ${used}G    ${size - used}G    ${computer.diskUsedPercent}%    1.9M  2.1G    0%   /System/Volumes/Data`,
    ].join('\n')
  }
  if (key === 'memory') {
    return [
      `Memory: ${computer.memoryGB} GB · System-wide memory free percentage: ${Math.round((computer.memoryFreeGB / computer.memoryGB) * 100)}%`,
      `Load (1, 5, 15 min): { 3.12 2.87 2.64 } · CPUs: ${computer.cpu.includes('Pro') ? 12 : 10} · up ${Math.floor(computer.uptimeHours / 24)} days, ${Math.round(computer.uptimeHours % 24)}:14, 3 users`,
      "Power: -InternalBattery-0 (id=21823587)	78%; discharging; 6:12 remaining present: true",
      '--- Top 5 programs by memory ---',
      ...computer.heavy.map(([name, megabytes]) => `${megabytes} MB ${name}`),
      '--- Top 5 programs by CPU ---',
      ...computer.heavy.map(([name], index) => `${[14.2, 9.8, 6.1, 3.4, 2.2][index]}% ${name}`),
    ].join('\n')
  }
  if (key === 'programs') return MAC_APPS.join('\n')
  if (key === 'network') {
    return [
      `   gateway: ${spec.ip.replace(/\.\d+$/, '.1')}`,
      '  interface: en0',
      `en0 ${spec.ip}`,
      '--- DNS servers ---',
      '10.20.0.53',
      '10.20.0.54',
      '--- Active entries in the hosts file ---',
      '127.0.0.1	localhost',
      '255.255.255.255	broadcasthost',
    ].join('\n')
  }
  if (key === 'updates') {
    return [
      'ProductName:		macOS',
      `ProductVersion:		${computer.osVersion}`,
      'BuildVersion:		25A362',
      '--- Latest installed updates ---',
      'Display Name                                       Version    Date',
      '------------                                       -------    ----',
      `XProtectPayloads                                   156        ${usDate(daysBack(4)).split(' ')[0]}`,
      `macOS Tahoe 26.0.1                                 26.0.1     ${usDate(daysBack(18)).split(' ')[0]}`,
      `Background Security Improvement                    26.0.1 (a) ${usDate(daysBack(11)).split(' ')[0]}`,
    ].join('\n')
  }
  return ''
}

export function macOutput(spec: DeviceSpec, script: string): string {
  const computer = spec.computer
  if (!computer) return ''
  const diagnostic = DIAGNOSTICS.find((candidate) => candidate.mac === script)
  return diagnostic ? macDiagnostic(spec, computer, diagnostic.key) : ''
}

function json(value: unknown): string {
  return JSON.stringify(value, null, 2)
}

function securityPatch(): string {
  const date = daysBack(35)
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-01`
}

function apps(phone: Phone, filter: string | undefined): string {
  const needle = filter?.toLowerCase()
  const lines = phone.apps
    .filter(([name, pkg]) => !needle || name.toLowerCase().includes(needle) || pkg.toLowerCase().includes(needle))
    .sort(([a], [b]) => a.toLowerCase().localeCompare(b.toLowerCase()))
    .map(([name, pkg, version], index) => `${name} | ${pkg} | ${version} | updated ${daysBack(2 + index * 3).toISOString().slice(0, 10)}`)
  if (lines.length === 0) return needle ? `no app matches "${filter}"` : 'no apps installed by the user'
  return `name | package | version | last update\n${lines.join('\n')}`
}

function phoneAction(phone: Phone, command: string, target: string | undefined): string {
  const ok = (result: string) => json({ ok: true, result })
  const failure = (error: string) => json({ ok: false, error })
  const installed = phone.apps.some(([, pkg]) => pkg === target)
  if (command === 'support-open-app-settings') return installed ? ok(`opened the settings page of ${target} on the screen`) : failure(`unknown or invalid package: ${target ?? '(none)'}`)
  if (!phone.managed) return failure('this action needs the support app to be the device owner, and it is a regular app on this phone')
  if (command === 'support-lock') return ok('screen locked')
  if (command === 'support-reboot') return ok('restarting in 3 seconds')
  return installed ? ok(`cleared the data of ${target}`) : failure(`unknown or invalid package: ${target ?? '(none)'}`)
}

export function phoneOutput(spec: DeviceSpec, command: string): string {
  const phone = spec.phone
  if (!phone) return ''
  if (command.startsWith('alert ')) return 'ok'
  const [name, argument] = command.split(/\s+/)
  if (name === 'support-device') {
    return json({
      manufacturer: phone.manufacturer,
      model: phone.model,
      androidVersion: phone.androidVersion,
      sdk: phone.sdk,
      securityPatch: securityPatch(),
      uptimeHours: 31.4,
      supportMode: phone.managed ? 'device owner' : 'regular app',
    })
  }
  if (name === 'support-battery') return json({ ...phone.battery, batterySaverOn: false })
  if (name === 'support-storage') return json({ ...phone.storage, freePercent: Math.round((phone.storage.freeGB / phone.storage.totalGB) * 100) })
  if (name === 'support-memory') return json({ ...phone.memory, systemSaysLowMemory: phone.memory.availableGB < 2 })
  if (name === 'support-network') {
    const mobile = phone.network.includes('mobile data')
    return json({
      airplaneMode: false,
      activeNetwork: phone.network,
      internetValidated: true,
      metered: mobile,
      downstreamMbps: mobile ? 38.5 : 212.4,
      sites: ['google.com', 'slack.com', 'web.whatsapp.com', 'meet.google.com'].map((site, index) => ({
        site,
        resolves: true,
        blockedLocally: false,
        reachable: true,
        milliseconds: (mobile ? 64 : 21) + index * 7,
      })),
    })
  }
  if (name === 'support-apps') return apps(phone, argument)
  return phoneAction(phone, name, argument)
}
