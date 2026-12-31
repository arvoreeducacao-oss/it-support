import { type Messages, en } from './i18n/en.ts'
import { ptBR } from './i18n/pt-BR.ts'

export type Locale = 'en' | 'pt-BR'

export type { Messages }

export const DICTIONARIES: Record<Locale, Messages> = { en, 'pt-BR': ptBR }

export function localeFrom(value: string | undefined | null): Locale {
  return value?.trim().toLowerCase().startsWith('pt') ? 'pt-BR' : 'en'
}

let chosen: Locale | null = null

export function setLocale(locale: Locale | null): void {
  chosen = locale
}

export function currentLocale(): Locale {
  return chosen ?? localeFrom(process.env.SUPPORT_LOCALE)
}

export function messages(): Messages {
  return DICTIONARIES[currentLocale()]
}

export function companyName(): string {
  return process.env.SUPPORT_COMPANY_NAME?.trim() || messages().defaultCompany
}

export function companyLegalName(): string {
  return process.env.SUPPORT_COMPANY_LEGAL_NAME?.trim() || companyName()
}

export function agentName(): string {
  return process.env.SUPPORT_AGENT_NAME?.trim() || 'meshagent'
}
