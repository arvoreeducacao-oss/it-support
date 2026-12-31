import { tool } from 'ai'
import { z } from 'zod'
import {
  PHONE_ACTIONS,
  PHONE_DIAGNOSTICS,
  actionCommand,
  diagnosticCommand,
  findPhoneAction,
  findPhoneDiagnostic,
  noticeCommand,
} from './phones.ts'
import { type Context, PHONE_CHANGE_NEEDS_OPERATOR, clamp, findDevice, gate, notRegistered, visibleDevices } from './tools.ts'

async function isDeviceOwner(ctx: Context, phoneId: string): Promise<boolean> {
  const output = await ctx.mesh.runOnPhone(phoneId, 'support-device')
  try {
    return JSON.parse(output).supportMode === 'device owner'
  } catch {
    return false
  }
}

export function buildPhoneTools(ctx: Context) {
  return {
    list_phones: tool({
      description:
        'List the team Android phones with name, owner and whether the support app is connected right now. Use before acting on a phone.',
      inputSchema: z.object({}),
      execute: async () => {
        const phones = (await visibleDevices(ctx)).filter((d) => d.kind === 'phone')
        if (phones.length === 0) return ctx.allowedDevices ? notRegistered('phone') : 'No phone has the support app paired yet.'
        return phones
          .map((p) => `- ${p.name}${p.owner ? ` (${p.owner})` : ''} — ${p.online ? 'connected' : 'not connected'}`)
          .join('\n')
      },
    }),

    diagnose_phone: tool({
      description:
        'Run a ready-made diagnostic on an Android phone. It only reads information and changes nothing. ' +
        `Options: ${PHONE_DIAGNOSTICS.map((d) => `${d.key} (${d.title})`).join(', ')}. ` +
        'For apps, pass app_filter to look for one app by name or package.',
      inputSchema: z.object({
        phone: z.string().describe('phone name or id'),
        type: z.enum(PHONE_DIAGNOSTICS.map((d) => d.key) as [string, ...string[]]),
        app_filter: z.string().optional().describe('only for apps: part of the app name or package, like whatsapp'),
      }),
      execute: async ({ phone, type, app_filter }) => {
        const found = await findDevice(ctx, phone, 'phone')
        if (typeof found === 'string') return found
        const diagnostic = findPhoneDiagnostic(type)
        if (!diagnostic) return `Unknown diagnostic: ${type}`
        let command: string
        try {
          command = diagnosticCommand(diagnostic, app_filter)
        } catch (error) {
          return error instanceof Error ? error.message : String(error)
        }
        await ctx.audit.record({ operator: ctx.operator, pc: found.name, deviceId: found.id, action: `phone diagnostic: ${type}`, detail: app_filter })
        const output = await ctx.mesh.runOnPhone(found.id, command, { grant: ctx.grant })
        return `### ${diagnostic.title} — ${found.name}\n${clamp(output).trim() || '(no output)'}`
      },
    }),

    phone_action: tool({
      description:
        'Change something on an Android phone. ' +
        `Options: ${PHONE_ACTIONS.map((a) => `${a.key} (${a.title})`).join(', ')}. ` +
        (ctx.approveCommand ? 'It waits for an IT operator to approve it before it runs. ' : 'It runs right away, with no one approving it. ') +
        'clear_app_data, lock and reboot only work when the support app is the device owner on that phone.',
      inputSchema: z.object({
        phone: z.string().describe('phone name or id'),
        action: z.enum(PHONE_ACTIONS.map((a) => a.key) as [string, ...string[]]),
        app: z.string().optional().describe('the app package name, like com.whatsapp, for the actions that need one'),
        reason: z.string().describe('what the action does and why, in one sentence, for the IT log and the person who approves it'),
      }),
      execute: async ({ phone, action, app, reason }) => {
        const found = await findDevice(ctx, phone, 'phone')
        if (typeof found === 'string') return found
        if (ctx.guard && !ctx.grant) return PHONE_CHANGE_NEEDS_OPERATOR
        const chosen = findPhoneAction(action)
        if (!chosen) return `Unknown action: ${action}`
        let command: string
        try {
          command = actionCommand(chosen, app)
        } catch (error) {
          return error instanceof Error ? error.message : String(error)
        }
        if (chosen.needsDeviceOwner && !(await isDeviceOwner(ctx, found.id))) {
          return (
            `The support app is a regular app on ${found.name}, so it cannot ${chosen.title.toLowerCase()}. ` +
            'Guide the person to do it by hand, or use open_app_settings.'
          )
        }
        const refused = await gate(ctx, { pc: found.name, deviceId: found.id, command, reason }, 'phone action')
        if (refused) return refused
        const output = await ctx.mesh.runOnPhone(found.id, command, { grant: ctx.grant })
        const note = chosen.afterwards ? `\n${chosen.afterwards}` : ''
        return `Done on ${found.name} (${chosen.title}):\n${clamp(output).trim() || '(no output)'}${note}`
      },
    }),

    notify_phone: tool({
      description: 'Show a short message on the phone screen. Use it to warn the person that support is about to take a look.',
      inputSchema: z.object({
        phone: z.string(),
        title: z.string(),
        message: z.string(),
      }),
      execute: async ({ phone, title, message }) => {
        const found = await findDevice(ctx, phone, 'phone')
        if (typeof found === 'string') return found
        if (ctx.guard && !ctx.grant) return PHONE_CHANGE_NEEDS_OPERATOR
        await ctx.audit.record({ operator: ctx.operator, pc: found.name, deviceId: found.id, action: 'phone notice', detail: message })
        const output = await ctx.mesh.runOnPhone(found.id, noticeCommand(title, message), { grant: ctx.grant })
        return output.trim().toLowerCase() === 'ok' ? `Message shown on ${found.name}.` : `The phone answered: ${output.trim()}`
      },
    }),

    phone_screen_link: tool({
      description:
        'Return the link to watch the phone screen live. Android asks the person on the phone to allow it every time. ' +
        'Give this link to the human operator; the AI does not control the screen.',
      inputSchema: z.object({ phone: z.string() }),
      execute: async ({ phone }) => {
        const found = await findDevice(ctx, phone, 'phone')
        if (typeof found === 'string') return found
        await ctx.audit.record({ operator: ctx.operator, pc: found.name, deviceId: found.id, action: 'asked for phone screen link' })
        return `Screen link for ${found.name} (the person must allow it on the phone): ${ctx.mesh.screenLink(found.id)}`
      },
    }),
  }
}
