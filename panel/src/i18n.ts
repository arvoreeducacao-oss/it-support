import { type Locale, companyName, locale, tagPrefix } from './config.ts'
import { type Messages, en } from './locales/en.ts'
import { ptBR } from './locales/pt-BR.ts'

const DICTIONARIES: Record<Locale, (company: string, tagPrefix: string) => Messages> = { en, 'pt-BR': ptBR }

const DEFAULT_COMPANY: Record<Locale, string> = { en: 'Your company', 'pt-BR': 'sua empresa' }

export const t: Messages = DICTIONARIES[locale](companyName ?? DEFAULT_COMPANY[locale], tagPrefix)
