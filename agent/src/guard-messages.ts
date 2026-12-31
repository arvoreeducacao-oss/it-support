import { messages } from './i18n.ts'

export function approveOnComputer(deviceName: string, windows: boolean): string {
  const { guard } = messages()
  return [guard.approveHead(deviceName), guard.approveWindow, ...(windows ? guard.approveWindows : guard.approveOther), guard.approveAway].join('\n')
}
