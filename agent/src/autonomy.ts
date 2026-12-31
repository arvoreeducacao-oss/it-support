export function aiRunsCommands(value = process.env.AI_RUNS_COMMANDS): boolean {
  return value?.trim().toLowerCase() === 'true'
}

export function remoteAccess(value = process.env.SUPPORT_REMOTE_ACCESS): boolean {
  return value?.trim().toLowerCase() !== 'off'
}
