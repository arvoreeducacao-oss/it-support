import { z } from 'zod'
import type { Store } from '../store.ts'

const percent = z.number().int().min(1).max(99)

export const deviceRulesInput = z
  .object({ diskWarn: percent, diskBad: percent, batteryWarn: percent, batteryBad: percent })
  .refine((rules) => rules.diskWarn < rules.diskBad, 'the disk alert must come before the critical level')
  .refine((rules) => rules.batteryWarn > rules.batteryBad, 'the battery alert must come before the critical level')

export type DeviceRules = z.infer<typeof deviceRulesInput>

export const DEFAULT_DEVICE_RULES: DeviceRules = { diskWarn: 75, diskBad: 90, batteryWarn: 30, batteryBad: 15 }

export function readDeviceRules(store: Store): DeviceRules {
  const row = store.prepare("SELECT value FROM settings WHERE key = 'device_rules'").get() as { value: string } | undefined
  if (!row) return DEFAULT_DEVICE_RULES
  try {
    const parsed = deviceRulesInput.safeParse(JSON.parse(row.value))
    return parsed.success ? parsed.data : DEFAULT_DEVICE_RULES
  } catch {
    return DEFAULT_DEVICE_RULES
  }
}

export function saveDeviceRules(store: Store, rules: DeviceRules, by: string): DeviceRules {
  store
    .prepare(
      "INSERT INTO settings (key, value, updated_at, updated_by) VALUES ('device_rules', ?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by",
    )
    .run(JSON.stringify(rules), new Date().toISOString(), by)
  return rules
}
