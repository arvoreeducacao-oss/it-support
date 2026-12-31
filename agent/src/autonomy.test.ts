import assert from 'node:assert/strict'
import { test } from 'node:test'
import { aiRunsCommands } from './autonomy.ts'

test('the AI runs commands by itself only when the setting says true', () => {
  assert.equal(aiRunsCommands(undefined), false)
  assert.equal(aiRunsCommands(''), false)
  assert.equal(aiRunsCommands('false'), false)
  assert.equal(aiRunsCommands('yes'), false)
  assert.equal(aiRunsCommands('true'), true)
  assert.equal(aiRunsCommands(' TRUE '), true)
})
