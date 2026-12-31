import { agentName, messages } from './i18n.ts'

const escape = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

export function windowsInstaller(link: string): string {
  const { installer } = messages()
  const [lead, ...steps] = installer.windows
  return [lead, `<${link}|${installer.openInstaller}>`, ...steps, installer.onlyFromBot].join('\n')
}

export function macInstaller(link: string): string {
  const { installer } = messages()
  const [lead, ...steps] = installer.mac(agentName())
  return [lead, `<${link}|${installer.openInstaller}>`, ...steps, installer.onlyFromBot].join('\n')
}

export function linuxInstaller(command: string): string {
  const [lead, ...steps] = messages().installer.linux
  return [lead, `\`\`\`${escape(command)}\`\`\``, ...steps].join('\n')
}

export function androidInstaller(appUrl: string, pairing: string): string {
  const { installer } = messages()
  return [...installer.android(appUrl, pairing), installer.pairingCode(escape(pairing)), installer.androidLast, installer.pairingValidity].join('\n')
}

export function androidQrTitles(): { app: string; pairing: string } {
  return messages().installer.qrTitles
}

export function androidInstallerWithQr(appUrl: string, pairing: string): string {
  const { installer } = messages()
  const titles = androidQrTitles()
  return [
    ...installer.androidQr(titles.app, titles.pairing),
    installer.androidLast,
    installer.androidLinks(appUrl, pairing),
    installer.pairingCode(escape(pairing)),
    installer.pairingValidity,
  ].join('\n')
}
