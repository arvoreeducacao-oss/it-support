import assert from 'node:assert/strict'
import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { DownloadLinks, LINK_SECONDS, linkKeyFrom } from './links.ts'

const KEY = Buffer.alloc(32, 3)

test('a link opens only its own download, and only until it runs out', () => {
  let now = Date.UTC(2026, 9, 31, 12, 0, 0)
  const links = new DownloadLinks(KEY, () => now)
  const token = links.token('android-app')
  assert.equal(links.valid('android-app', token), true)
  assert.equal(links.valid('guard:mac', token), false)
  assert.equal(new DownloadLinks(Buffer.alloc(32, 4), () => now).valid('android-app', token), false)
  now += (LINK_SECONDS - 1) * 1000
  assert.equal(links.valid('android-app', token), true)
  now += 1000
  assert.equal(links.valid('android-app', token), false)
})

test('a link that claims to last longer than an hour, or is not well formed, opens nothing', () => {
  const now = Date.UTC(2026, 9, 31, 12, 0, 0)
  const links = new DownloadLinks(KEY, () => now)
  const later = Math.floor(now / 1000) + 2 * LINK_SECONDS
  assert.equal(links.valid('android-app', links.token('android-app', later)), false)
  const token = links.token('android-app')
  for (const bad of [null, undefined, '', 'abc', token.replace(/.$/, (last) => (last === 'A' ? 'B' : 'A')), `${token}x`, `-1.${token.split('.')[1]}`]) {
    assert.equal(links.valid('android-app', bad), false, String(bad))
  }
})

test('the key is made once, kept only for the panel, and read again after a restart', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'links-test-'))
  const file = join(dir, 'keys', 'download-links.key')
  const first = linkKeyFrom(file)
  assert.equal(first.length, 32)
  assert.equal((await stat(file)).mode & 0o777, 0o600)
  assert.deepEqual(linkKeyFrom(file), first)
  assert.deepEqual(await readFile(file), first)
  await writeFile(file, 'short')
  assert.throws(() => linkKeyFrom(file), /32 byte key/)
})
