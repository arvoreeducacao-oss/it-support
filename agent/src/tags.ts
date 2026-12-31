export function tagPrefix(value = process.env.ASSET_TAG_PREFIX): string {
  const prefix = value?.trim().toUpperCase().replace(/[^A-Z0-9]/g, '')
  return prefix || 'IT'
}

export function numberedTag(text: string, prefix = tagPrefix()): string | null {
  const match = new RegExp(`^(?:${prefix}[\\s-]*)?(\\d{1,6})$`, 'i').exec(text.trim())
  return match ? `${prefix}-${match[1].padStart(4, '0')}` : null
}
