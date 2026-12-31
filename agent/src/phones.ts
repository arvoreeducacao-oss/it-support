import { messages } from './i18n.ts'

export type PhoneDiagnostic = {
  key: string
  title: string
  command: string
}

export type PhoneAction = {
  key: string
  title: string
  command: string
  needsApp: boolean
  needsDeviceOwner: boolean
  afterwards?: string
}

export const PHONE_DIAGNOSTICS: PhoneDiagnostic[] = [
  { key: 'device', title: 'Phone model, Android version and support mode', command: 'support-device' },
  { key: 'battery', title: 'Battery and charging', command: 'support-battery' },
  { key: 'storage', title: 'Storage space', command: 'support-storage' },
  { key: 'memory', title: 'Memory', command: 'support-memory' },
  { key: 'network', title: 'Network and work sites', command: 'support-network' },
  { key: 'apps', title: 'Installed apps', command: 'support-apps' },
]

export const PHONE_ACTIONS: PhoneAction[] = [
  {
    key: 'open_app_settings',
    title: "Open an app's settings page on the phone screen",
    command: 'support-open-app-settings',
    needsApp: true,
    needsDeviceOwner: false,
  },
  {
    key: 'clear_app_data',
    title: "Clear an app's data (the person signs in to that app again)",
    command: 'support-clear-app-data',
    needsApp: true,
    needsDeviceOwner: true,
  },
  {
    key: 'lock',
    title: 'Lock the phone screen now',
    command: 'support-lock',
    needsApp: false,
    needsDeviceOwner: true,
    afterwards: 'The phone disconnects from support until the person unlocks it and opens the support app again.',
  },
  {
    key: 'reboot',
    title: 'Restart the phone',
    command: 'support-reboot',
    needsApp: false,
    needsDeviceOwner: true,
    afterwards: 'The phone disconnects from support until it is back on and the person opens the support app again.',
  },
]

const PACKAGE_NAME = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/
const APP_FILTER = /^[A-Za-z0-9._-]{1,40}$/

export function findPhoneDiagnostic(key: string): PhoneDiagnostic | undefined {
  return PHONE_DIAGNOSTICS.find((d) => d.key === key)
}

export function findPhoneAction(key: string): PhoneAction | undefined {
  return PHONE_ACTIONS.find((a) => a.key === key)
}

export function diagnosticCommand(diagnostic: PhoneDiagnostic, appFilter?: string): string {
  if (diagnostic.key !== 'apps' || !appFilter) return diagnostic.command
  if (!APP_FILTER.test(appFilter)) throw new Error('the app filter may only have letters, digits, dot, dash and underscore')
  return `${diagnostic.command} ${appFilter}`
}

export function actionCommand(action: PhoneAction, app?: string): string {
  if (!action.needsApp) return action.command
  if (!app || !PACKAGE_NAME.test(app)) {
    throw new Error('this action needs the app package name, like com.whatsapp; find it with the apps diagnostic')
  }
  return `${action.command} ${app}`
}

export function noticeCommand(title: string, message: string): string {
  const clean = (text: string, fallback: string) => text.replace(/["\s]+/g, ' ').trim().slice(0, 300) || fallback
  const fallback = messages().phoneNotice
  return `alert "${clean(message, fallback.message)}" "${clean(title, fallback.title)}"`
}
