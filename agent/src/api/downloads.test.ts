import assert from 'node:assert/strict'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { PUBLIC_APP_PATH, downloadName, sendAndroidApp } from './downloads.ts'

async function serve(file: string) {
  const server = createServer((req, res) => void sendAndroidApp(file, res, req.method === 'HEAD'))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => server.close() }
}

test('the app downloads as an attachment with its size, and a missing file is a plain 404', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'app-'))
  const file = join(dir, 'app.apk')
  await writeFile(file, Buffer.from('PK fake apk'))
  const present = await serve(file)
  const got = await fetch(`${present.base}${PUBLIC_APP_PATH}`)
  assert.equal(got.status, 200)
  assert.equal(got.headers.get('content-type'), 'application/vnd.android.package-archive')
  assert.equal(got.headers.get('content-disposition'), 'attachment; filename="it-support.apk"')
  assert.equal(got.headers.get('content-length'), '11')
  assert.equal(await got.text(), 'PK fake apk')
  const head = await fetch(`${present.base}${PUBLIC_APP_PATH}`, { method: 'HEAD' })
  assert.equal(head.headers.get('content-length'), '11')
  present.close()
  const missing = await serve(join(dir, 'none.apk'))
  assert.equal((await fetch(`${missing.base}${PUBLIC_APP_PATH}`)).status, 404)
  missing.close()
})

test('downloads are named after DOWNLOAD_FILE_NAME, and anything that is not a plain file name falls back to it-support', () => {
  assert.equal(downloadName({}), 'it-support')
  assert.equal(downloadName({ DOWNLOAD_FILE_NAME: 'suporte-de-ti' }), 'suporte-de-ti')
  assert.equal(downloadName({ DOWNLOAD_FILE_NAME: ' northwind_it ' }), 'northwind_it')
  assert.equal(downloadName({ DOWNLOAD_FILE_NAME: '../etc' }), 'it-support')
  assert.equal(downloadName({ DOWNLOAD_FILE_NAME: 'a"b' }), 'it-support')
})
