import assert from 'node:assert/strict'
import { test } from 'node:test'
import { legacyPath } from '../src/legacy.ts'

test('links from before the English paths still land on the same screen', () => {
  assert.equal(legacyPath('/aparelhos/abc123/tela'), '/devices/abc123/screen')
  assert.equal(legacyPath('/aparelhos/novo', '?pessoa=4&tipo=mac'), '/devices/new?person=4&kind=mac')
  assert.equal(legacyPath('/aparelhos/novo', '?tipo=linux&teste=1'), '/devices/new?kind=linux&test=1')
  assert.equal(legacyPath('/inventario/12/editar'), '/inventory/12/edit')
  assert.equal(legacyPath('/inventario/importacoes/3'), '/inventory/imports/3')
  assert.equal(legacyPath('/registro', '?aparelho=node%2F%2Fx'), '/log?device=node%2F%2Fx')
  assert.equal(legacyPath('/ajustes/passkeys'), '/settings/passkeys')
  assert.equal(legacyPath('/chamados/217'), null)
  assert.equal(legacyPath('/'), null)
})
