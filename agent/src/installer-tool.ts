import { type ToolSet, tool } from 'ai'
import QRCode from 'qrcode'
import { z } from 'zod'
import type { Enrollment, EnrollmentInput } from './api/enrollments.ts'
import type { OutgoingImage } from './requester.ts'
import { androidInstaller, androidInstallerWithQr, androidQrTitles, linuxInstaller, macInstaller, windowsInstaller } from './installer-messages.ts'

export const INSTALLER_SYSTEMS = { mac: 'mac', windows: 'pc', android: 'phone', linux: 'linux' } as const

export type InstallerSystem = keyof typeof INSTALLER_SYSTEMS

export type InstallerDeps = {
  start: (input: EnrollmentInput, by: string) => Promise<Enrollment>
  personId: number | null
  privateChat?: boolean
  by: string
  appUrl: string
  reply: (text: string) => Promise<void>
  replyWithImages?: (text: string, images: OutgoingImage[]) => Promise<void>
}

export const qrPng = async (text: string) => new Uint8Array(await QRCode.toBuffer(text, { type: 'png', width: 480, margin: 4, errorCorrectionLevel: 'M' }))

export async function androidQrImages(appUrl: string, pairing: string): Promise<OutgoingImage[]> {
  return [
    { filename: 'download-the-app.png', title: androidQrTitles().app, data: await qrPng(appUrl) },
    { filename: 'enroll.png', title: androidQrTitles().pairing, data: await qrPng(pairing) },
  ]
}

export function installerMessage(system: InstallerSystem, enrollment: Enrollment, appUrl: string): string {
  if (system === 'mac') return macInstaller(enrollment.link)
  if (system === 'android') return androidInstaller(appUrl, enrollment.link)
  if (system === 'linux') return linuxInstaller(enrollment.command ?? '')
  return windowsInstaller(enrollment.link)
}

export function installerTools(deps: InstallerDeps): ToolSet {
  const sent = new Set<InstallerSystem>()
  const post = async (system: InstallerSystem, enrollment: Enrollment) => {
    if (system === 'android' && deps.replyWithImages) {
      try {
        await deps.replyWithImages(androidInstallerWithQr(deps.appUrl, enrollment.link), await androidQrImages(deps.appUrl, enrollment.link))
        return
      } catch (error) {
        console.error('installer QR upload failed', error instanceof Error ? error.message : error)
      }
    }
    await deps.reply(installerMessage(system, enrollment, deps.appUrl))
  }
  return {
    send_installer: tool({
      description:
        'Send the person the installer of the IT support app for their own device, with its steps, in this conversation. The link or command lasts 1 hour.',
      inputSchema: z.object({ system: z.enum(['mac', 'windows', 'android', 'linux']).describe('the device the person will install the support on') }),
      execute: async ({ system }) => {
        if (deps.personId === null) {
          return 'This person is not in the IT panel, so no installer can be made for them.'
        }
        if (deps.privateChat === false) return 'Installers only go in a direct message.'
        if (sent.has(system)) return 'The installer for this device was already sent in this answer. Do not send it again.'
        let enrollment: Enrollment
        try {
          enrollment = await deps.start({ kind: INSTALLER_SYSTEMS[system], personId: deps.personId, displayName: null }, deps.by)
        } catch (error) {
          console.error('installer for the person failed', error instanceof Error ? error.message : error)
          return 'The installer could not be created.'
        }
        sent.add(system)
        await post(system, enrollment)
        return 'Posted the installer and its steps here. They last 1 hour, and IT confirms the device once it connects.'
      },
    }),
  }
}
