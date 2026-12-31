import { createInterface } from 'node:readline/promises'
import { respond } from './agent.ts'
import type { ApprovalRequest, Decision } from './api/approvals.ts'
import { Audit } from './audit.ts'
import { aiRunsCommands } from './autonomy.ts'
import { Mesh } from './mesh.ts'
import { isRecognizedDevice } from './api/fleet.ts'
import { openStore } from './store.ts'

function require(name: string): string {
  const value = process.env[name]
  if (!value) {
    console.error(`Missing variable ${name}.`)
    process.exit(1)
  }
  return value
}

const rl = createInterface({ input: process.stdin, output: process.stdout })

async function approveOnTerminal({ pc, command, reason }: ApprovalRequest): Promise<Decision> {
  console.log(`\n--- APPROVAL REQUEST (${pc}) ---\nReason: ${reason}\nCommand:\n${command}\n`)
  const answer = (await rl.question('Approve? (y/N) ')).trim().toLowerCase()
  return { approved: answer === 'y' || answer === 'yes', by: 'operator at terminal' }
}

const ctx = {
  mesh: new Mesh(require('MESH_URL'), require('MESH_USER'), require('MESH_PASS')),
  audit: new Audit(openStore(), 'cli'),
  operator: 'cli',
  isRecognized: (deviceId: string) => isRecognizedDevice(openStore(), deviceId),
  approveCommand: aiRunsCommands() ? undefined : approveOnTerminal,
}

const question = process.argv.slice(2).join(' ')
if (question) {
  console.log(await respond(ctx, question))
  ctx.mesh.close()
  rl.close()
} else {
  console.log('Support agent (ctrl+c to quit).')
  for (;;) {
    const input = await rl.question('\nyou> ')
    if (!input.trim()) continue
    console.log(`\n${await respond(ctx, input)}`)
  }
}
