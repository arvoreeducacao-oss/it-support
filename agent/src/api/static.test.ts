import assert from 'node:assert/strict'
import { mkdtemp, writeFile } from 'node:fs/promises'
import type { ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { StaticSite, withSettings } from './static.ts'

const PAGE = '<!doctype html>\n<html lang="en">\n  <head><title>IT Support</title></head>\n  <body><div id="root"></div></body>\n</html>\n'

function response() {
  const sent: { status: number; headers: Record<string, string>; body: string } = { status: 0, headers: {}, body: '' }
  const res = {
    writeHead(status: number, headers: Record<string, string>) {
      sent.status = status
      sent.headers = headers
      return res
    },
    end(body: Buffer | string) {
      sent.body = String(body)
      return res
    },
  }
  return { sent, res: res as unknown as ServerResponse }
}

test('the panel page carries the locale, company, currency and time zone the server was given', () => {
  const html = withSettings(PAGE, { locale: 'pt-BR', company: 'Jacarandá', currency: 'BRL', timezone: 'America/Sao_Paulo' })
  assert.match(html, /<html lang="en" data-locale="pt-BR" data-company="Jacarandá" data-currency="BRL" data-timezone="America\/Sao_Paulo">/)
})

test('settings that are not set stay out of the page, and values cannot break out of the attribute', () => {
  assert.equal(withSettings(PAGE, {}), PAGE)
  assert.equal(withSettings(PAGE, { locale: '  ', company: undefined }), PAGE)
  const html = withSettings(PAGE, { company: 'Acme "Labs" <b>&</b> $& co' })
  assert.match(html, /data-company="Acme &quot;Labs&quot; &lt;b&gt;&amp;&lt;\/b&gt; \$&amp; co">/)
  assert.equal(html.match(/<html/g)?.length, 1)
})

test('every app route gets the page with the settings, and the built assets go out untouched', async () => {
  const root = await mkdtemp(join(tmpdir(), 'panel-'))
  await writeFile(join(root, 'index.html'), PAGE)
  await writeFile(join(root, 'app.js'), 'console.log("<html>")')
  const site = new StaticSite(root, { locale: 'en', company: 'Acme' })

  for (const path of ['/', '/tickets/12', '/index.html']) {
    const { sent, res } = response()
    await site.serve(path, res)
    assert.equal(sent.status, 200)
    assert.match(sent.body, /<html lang="en" data-locale="en" data-company="Acme">/)
    assert.equal(sent.headers['cache-control'], 'no-cache')
  }

  const { sent, res } = response()
  await site.serve('/app.js', res)
  assert.equal(sent.body, 'console.log("<html>")')
})
