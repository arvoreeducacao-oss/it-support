import type { respond } from '../agent.ts'
import { buildTools } from '../tools.ts'
import type { Computer, DeviceSpec } from './devices.ts'
import type { DemoMesh } from './mesh.ts'

const CHECKS: [RegExp, string[]][] = [
  [/slow|freez|lag|hang|memory|ram|fan/i, ['memory', 'disk']],
  [/disk|space|storage|full/i, ['disk']],
  [/internet|wi-?fi|network|slack|site|vpn|dns|connect|load/i, ['internet', 'network']],
  [/update|patch/i, ['updates']],
  [/install|program|software|license/i, ['programs']],
]

function freeGB(computer: Computer): number {
  return Math.round(computer.diskGB * (1 - computer.diskUsedPercent / 100) * 10) / 10
}

function finding(spec: DeviceSpec, computer: Computer, check: string): string {
  if (check === 'memory') {
    const [name, megabytes] = computer.heavy[0]
    return `Memory: ${computer.memoryFreeGB} GB free of ${computer.memoryGB} GB; the heaviest program is ${name} with ${(megabytes / 1024).toFixed(1)} GB.`
  }
  if (check === 'disk') {
    const full = computer.diskUsedPercent >= 90 ? ' That is almost full, so freeing space is the first fix.' : ''
    return `Disk C: ${freeGB(computer)} GB free of ${computer.diskGB} GB (${computer.diskUsedPercent}% used).${full}`
  }
  if (check === 'internet') return 'Internet and the work sites (Google, Slack, Meet) answer normally, and the hosts file blocks none of them.'
  if (check === 'network') return `The network settings look normal: address ${spec.ip}, gateway ${spec.ip.replace(/\.\d+$/, '.1')}, no extra entries in the hosts file.`
  if (check === 'updates') return 'Windows updates are current; the latest one went in about a week and a half ago.'
  return 'The usual work programs are installed and up to date.'
}

export function demoAnswer(mesh: DemoMesh): typeof respond {
  return async (ctx, conversation, onStep) => {
    const prompt = typeof conversation === 'string' ? conversation : ''
    const problem = prompt.split("operator's words:").pop() ?? prompt
    const [pc] = ctx.devices ? await ctx.devices() : []
    if (!pc) return 'I could not find this PC.'
    const { spec } = mesh.node(pc.id)
    const computer = spec.computer
    if (!computer) return 'This device is not a PC.'
    const checks = CHECKS.find(([pattern]) => pattern.test(problem))?.[1] ?? ['internet', 'disk', 'memory']
    const tools = buildTools(ctx)
    await tools.notify_on_screen.execute!({ pc: pc.name, title: 'IT support', message: 'IT support is taking a quick look at your computer.' }, { toolCallId: 'demo-notice', messages: [] })
    onStep?.(['notify_on_screen'])
    for (const type of checks) {
      await tools.diagnose.execute!({ pc: pc.name, type }, { toolCallId: `demo-${type}`, messages: [] })
      onStep?.(['diagnose'])
    }
    return [`I checked ${pc.name}. ${checks.map((check) => finding(spec, computer, check)).join(' ')}`, 'Nothing else stands out. If the problem continues, ask the person to describe what they see on screen.'].join('\n\n')
  }
}
