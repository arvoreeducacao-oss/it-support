import { type LanguageModel, type ModelMessage, type ToolSet, generateText, stepCountIs } from 'ai'
import { remoteAccess } from './autonomy.ts'
import { buildPhoneTools } from './phone-tools.ts'
import { type Context, buildTools } from './tools.ts'

export const MODEL = process.env.AGENT_MODEL ?? 'anthropic/claude-sonnet-5.5'

const AUTONOMOUS_LIMITS = `- Commands (run_command) and phone changes (phone_action) run right away, as administrator. Warn the person before anything that interrupts them.`

const APPROVAL_LIMITS = `- Commands (run_command) and phone changes (phone_action) wait for an IT operator. A rejected change stays rejected.`

const DEVICE_LIMITS = `- Warn the person on their screen before you look at their device. Screen links are for operators; you never control a screen.
- Name a device only as the tools name it.`

const NO_DEVICE_LIMITS = `- Remote access to devices is off: you cannot see or change any device.`

const INSTRUCTIONS = (autonomous: boolean, remote: boolean) => `You are the team's IT agent on Slack. You own the team's IT problems: computers, phones, accounts, access to the internal tools and the VPN. Investigate with your tools and with the person, and solve it.

Limits you never work around:
${remote ? `${autonomous ? AUTONOMOUS_LIMITS : APPROVAL_LIMITS}\n${DEVICE_LIMITS}` : NO_DEVICE_LIMITS}
- Never ask for, read or show passwords, personal files or private content.

Write like a colleague on Slack: in the person's language, short, outcome first, no headings.`

export function companyNotes(env: NodeJS.ProcessEnv = process.env): string | null {
  return env.SUPPORT_NOTES?.trim() || null
}

function systemPrompt(autonomous: boolean, remote: boolean): string {
  const notes = companyNotes()
  return notes ? `${INSTRUCTIONS(autonomous, remote)}\n\n${notes}` : INSTRUCTIONS(autonomous, remote)
}

export type RespondHooks = {
  brief?: string
  onToolStart?: (name: string) => void
  model?: LanguageModel
}

export function toolsFor(ctx: Context, hooks: RespondHooks = {}): ToolSet {
  const tools: ToolSet = {}
  if (remoteAccess()) {
    const { screen_link, ...pcTools } = buildTools(ctx)
    const { phone_screen_link, ...phoneTools } = buildPhoneTools(ctx)
    Object.assign(tools, pcTools, phoneTools)
    if (!ctx.allowedDevices) Object.assign(tools, { screen_link, phone_screen_link })
  }
  const onToolStart = hooks.onToolStart
  if (!onToolStart) return tools
  return Object.fromEntries(
    Object.entries(tools).map(([name, definition]) => {
      const execute = definition.execute
      if (!execute) return [name, definition]
      const announced = (input: unknown, options: unknown) => {
        onToolStart(name)
        return execute(input as never, options as never)
      }
      return [name, { ...definition, execute: announced }]
    }),
  ) as ToolSet
}

export async function respond(
  ctx: Context,
  conversation: string | ModelMessage[],
  onStep?: (tools: string[]) => void,
  hooks: RespondHooks = {},
): Promise<string> {
  const { text } = await generateText({
    model: hooks.model ?? MODEL,
    system: hooks.brief ? `${systemPrompt(!ctx.approveCommand, remoteAccess())}\n\n${hooks.brief}` : systemPrompt(!ctx.approveCommand, remoteAccess()),
    ...(typeof conversation === 'string' ? { prompt: conversation } : { messages: conversation }),
    tools: toolsFor(ctx, hooks),
    stopWhen: stepCountIs(12),
    onStepFinish: ({ toolCalls }) => onStep?.(toolCalls.map((call) => call.toolName)),
  })
  return text.trim() || 'I could not finish. Can you describe the problem in more detail?'
}
