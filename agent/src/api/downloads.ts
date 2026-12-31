import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import type { ServerResponse } from 'node:http'
import type { DownloadLinks } from './links.ts'
import { SECURITY_HEADERS } from './static.ts'

export function appPath(env = process.env): string {
  const path = env.PANEL_APP_PATH?.trim()
  return path && /^\/[a-z0-9/_-]+\.apk$/i.test(path) ? path : '/app/it-support.apk'
}

export function downloadName(env = process.env): string {
  const name = env.DOWNLOAD_FILE_NAME?.trim()
  return name && /^[a-z0-9][a-z0-9_-]*$/i.test(name) ? name : 'it-support'
}

export const PUBLIC_APP_PATH = appPath()
export const ANDROID_APP_PURPOSE = 'android-app'

export function androidAppLink(panelUrl: string, links: DownloadLinks): string {
  return `${panelUrl}${PUBLIC_APP_PATH}?t=${links.token(ANDROID_APP_PURPOSE)}`
}

export function notFound(res: ServerResponse): void {
  res.writeHead(404, { ...SECURITY_HEADERS, 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }).end('not found')
}

export async function hasFile(path: string): Promise<boolean> {
  return (await stat(path).catch(() => null))?.isFile() ?? false
}

export async function sendAndroidApp(file: string, res: ServerResponse, headOnly = false): Promise<void> {
  const found = await stat(file).catch(() => null)
  if (!found?.isFile()) {
    res.writeHead(404, { ...SECURITY_HEADERS, 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }).end('no Android app on this server')
    return
  }
  res.writeHead(200, {
    ...SECURITY_HEADERS,
    'content-type': 'application/vnd.android.package-archive',
    'content-disposition': `attachment; filename="${downloadName()}.apk"`,
    'content-length': String(found.size),
    'cache-control': 'no-cache',
  })
  if (headOnly) {
    res.end()
    return
  }
  createReadStream(file).pipe(res)
}
