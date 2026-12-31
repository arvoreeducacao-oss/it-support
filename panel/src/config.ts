export type Locale = 'en' | 'pt-BR'

const settings = document.documentElement.dataset

export function localeFrom(value: string | undefined | null): Locale {
  return value?.trim().toLowerCase().startsWith('pt') ? 'pt-BR' : 'en'
}

export const locale: Locale = localeFrom(settings.locale?.trim() || navigator.language)

export const intlLocale = locale === 'pt-BR' ? 'pt-BR' : 'en-US'

export const currency = settings.currency?.trim().toUpperCase() || (locale === 'pt-BR' ? 'BRL' : 'USD')

export const companyName = settings.company?.trim() || null

export const tagPrefix = settings.tagPrefix?.trim().toUpperCase().replace(/[^A-Z0-9]/g, '') || 'IT'

export function numberedTag(text: string): string | null {
  const match = new RegExp(`^(?:${tagPrefix}[\\s-]*)?(\\d{1,6})$`, 'i').exec(text.trim())
  return match ? `${tagPrefix}-${match[1].padStart(4, '0')}` : null
}

export const aiRunsCommands = settings.ai?.trim() === 'autonomous'

export const timeZone = settings.timezone?.trim() || Intl.DateTimeFormat().resolvedOptions().timeZone
