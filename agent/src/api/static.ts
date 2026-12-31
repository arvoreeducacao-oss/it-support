import { readFile, stat } from 'node:fs/promises'
import type { ServerResponse } from 'node:http'
import { extname, join, normalize, sep } from 'node:path'

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.json': 'application/json; charset=utf-8',
}

export const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'same-origin',
  'x-frame-options': 'DENY',
  'content-security-policy': [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com",
    "img-src 'self' data:",
    "connect-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'",
  ].join('; '),
}

export type PanelSettings = Partial<Record<'locale' | 'company' | 'currency' | 'timezone' | 'ai' | 'tag-prefix', string>>

const attribute = (value: string) => value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

export function withSettings(html: string, settings: PanelSettings): string {
  const attributes = Object.entries(settings)
    .flatMap(([name, value]) => (value?.trim() ? [` data-${name}="${attribute(value.trim())}"`] : []))
    .join('')
  return html.replace(/<html\b([^>]*)>/i, (_, existing: string) => `<html${existing}${attributes}>`)
}

export class StaticSite {
  constructor(
    private readonly root: string,
    private readonly settings: PanelSettings = {},
  ) {}

  async serve(path: string, res: ServerResponse): Promise<void> {
    const file = await this.resolve(path)
    if (!file) {
      res.writeHead(404, { ...SECURITY_HEADERS, 'content-type': 'text/plain' }).end('not found')
      return
    }
    const body = file === join(this.root, 'index.html') ? Buffer.from(withSettings(await readFile(file, 'utf8'), this.settings)) : await readFile(file)
    const immutable = file.includes(`${sep}assets${sep}`)
    res
      .writeHead(200, {
        ...SECURITY_HEADERS,
        'content-type': TYPES[extname(file)] ?? 'application/octet-stream',
        'cache-control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
      })
      .end(body)
  }

  private async resolve(path: string): Promise<string | null> {
    const candidate = normalize(join(this.root, decodeURIComponent(path)))
    if (!extname(candidate)) return join(this.root, 'index.html')
    if (!candidate.startsWith(this.root + sep)) return null
    const found = await stat(candidate).catch(() => null)
    return found?.isFile() ? candidate : null
  }
}
