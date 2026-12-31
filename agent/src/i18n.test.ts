import assert from 'node:assert/strict'
import { test } from 'node:test'
import { answerLanguage } from './asker.ts'
import { DICTIONARIES, companyLegalName, companyName, localeFrom, messages, setLocale } from './i18n.ts'

function shape(value: unknown, path = ''): string[] {
  if (Array.isArray(value)) return [`${path}[${value.length}]`, ...value.flatMap((item, index) => shape(item, `${path}[${index}]`))]
  if (typeof value === 'function') return [`${path}()`]
  if (value && typeof value === 'object') return Object.keys(value).sort().flatMap((key) => shape((value as Record<string, unknown>)[key], path ? `${path}.${key}` : key))
  return [path]
}

test('every dictionary has exactly the keys, functions and list sizes of the English one', () => {
  const english = shape(DICTIONARIES.en)
  for (const [locale, dictionary] of Object.entries(DICTIONARIES)) assert.deepEqual(shape(dictionary), english, locale)
})

test('a pt locale picks Brazilian Portuguese and anything else falls back to English', () => {
  assert.equal(localeFrom('pt-BR'), 'pt-BR')
  assert.equal(localeFrom('PT'), 'pt-BR')
  assert.equal(localeFrom(' pt_br '), 'pt-BR')
  assert.equal(localeFrom('en'), 'en')
  assert.equal(localeFrom('fr-FR'), 'en')
  assert.equal(localeFrom(''), 'en')
  assert.equal(localeFrom(undefined), 'en')
})

test('SUPPORT_LOCALE chooses the language until the code sets one, and the company name falls back per language', () => {
  const saved = { locale: process.env.SUPPORT_LOCALE, name: process.env.SUPPORT_COMPANY_NAME, legal: process.env.SUPPORT_COMPANY_LEGAL_NAME }
  try {
    delete process.env.SUPPORT_COMPANY_NAME
    delete process.env.SUPPORT_COMPANY_LEGAL_NAME
    process.env.SUPPORT_LOCALE = 'pt-BR'
    assert.equal(messages(), DICTIONARIES['pt-BR'])
    assert.equal(companyName(), 'sua empresa')
    setLocale('en')
    assert.equal(messages(), DICTIONARIES.en)
    assert.equal(companyName(), 'Your company')
    process.env.SUPPORT_COMPANY_NAME = ' Acme '
    assert.equal(companyName(), 'Acme')
    assert.equal(companyLegalName(), 'Acme')
    process.env.SUPPORT_COMPANY_LEGAL_NAME = 'Acme Inc.'
    assert.equal(companyLegalName(), 'Acme Inc.')
  } finally {
    setLocale(null)
    for (const [key, value] of [['SUPPORT_LOCALE', saved.locale], ['SUPPORT_COMPANY_NAME', saved.name], ['SUPPORT_COMPANY_LEGAL_NAME', saved.legal]] as const) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test('the AI answers in the person language and falls back to the language of the locale', () => {
  try {
    setLocale('pt-BR')
    assert.equal(answerLanguage(), "Answer in the person's language; if unclear, in Brazilian Portuguese.")
    setLocale('en')
    assert.equal(answerLanguage(), "Answer in the person's language; if unclear, in English.")
  } finally {
    setLocale(null)
  }
})
