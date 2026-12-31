import assert from 'node:assert/strict'
import { test } from 'node:test'
import { en } from '../src/locales/en.ts'
import { ptBR } from '../src/locales/pt-BR.ts'

type Shape = string | { [key: string]: Shape } | Shape[]

function shape(value: unknown): Shape {
  if (typeof value === 'function') return `function(${value.length})`
  if (Array.isArray(value)) return value.map(shape)
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, shape(inner)]))
  return typeof value
}

test('the pt-BR dictionary has every key, list length and function of the English one, and nothing more', () => {
  assert.deepEqual(shape(ptBR('Acme')), shape(en('Acme')))
})

test('the company name comes from the setting, in both languages', () => {
  const english = en('Acme')
  const portuguese = ptBR('Jacarandá')
  assert.equal(english.company, 'Acme')
  assert.equal(english.person.since('Jan 10, 2024'), 'at Acme since Jan 10, 2024')
  assert.equal(portuguese.person.since('10/jan/2024'), 'na Jacarandá desde 10/jan/2024')
  assert.equal(portuguese.screen.pcPrompt, 'TI da Jacarandá quer ver e controlar a sua tela. Permitir?')
  assert.equal(portuguese.screen.phonePrompt, 'Iniciar gravação ou transmissão com Suporte de TI da Jacarandá?')
  for (const dictionary of [english, portuguese]) assert.doesNotMatch(JSON.stringify(dictionary), /\.com\.br/)
})

test('dates and prices read the way each language writes them', () => {
  const english = en('Acme')
  const portuguese = ptBR('Jacarandá')
  assert.equal(english.time.dayMonthYear(10, 'Jan', 2024), 'Jan 10, 2024')
  assert.equal(portuguese.time.dayMonthYear(10, 'jan', 2024), '10/jan/2024')
  assert.equal(portuguese.time.dueClock('14:20'), '14h20')
  assert.equal(portuguese.itemForm.priceHint('R$ 8.240,00', 'BRL'), 'Em reais, como R$ 8.240,00.')
  assert.equal(portuguese.itemForm.priceBad('8.240,00'), 'Escreva o valor como 8.240,00.')
  assert.equal(english.itemForm.priceHint('$8,240.00', 'USD'), 'In USD, like $8,240.00.')
})
