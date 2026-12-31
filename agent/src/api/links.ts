import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export const LINK_SECONDS = 3600
const CLOCK_DRIFT_SECONDS = 60
const KEY_BYTES = 32
const TOKEN = /^(\d{1,12})\.([A-Za-z0-9_-]{43})$/

export function linkKeyFrom(file: string): Buffer {
  try {
    const key = readFileSync(file)
    if (key.length === KEY_BYTES) return key
    throw new Error(`${file} does not hold a ${KEY_BYTES} byte key`)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const key = randomBytes(KEY_BYTES)
  try {
    writeFileSync(file, key, { mode: 0o600, flag: 'wx' })
    return key
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return readFileSync(file)
    throw error
  }
}

export class DownloadLinks {
  constructor(
    private readonly key: Buffer,
    private readonly now = () => Date.now(),
  ) {}

  token(purpose: string, expiresAt = this.seconds() + LINK_SECONDS): string {
    return `${expiresAt}.${this.mac(purpose, expiresAt)}`
  }

  valid(purpose: string, token: string | null | undefined): boolean {
    const found = TOKEN.exec(token ?? '')
    if (!found) return false
    const expiresAt = Number(found[1])
    const now = this.seconds()
    if (expiresAt <= now || expiresAt - now > LINK_SECONDS + CLOCK_DRIFT_SECONDS) return false
    const expected = Buffer.from(this.mac(purpose, expiresAt))
    const given = Buffer.from(found[2])
    return given.length === expected.length && timingSafeEqual(given, expected)
  }

  private seconds(): number {
    return Math.floor(this.now() / 1000)
  }

  private mac(purpose: string, expiresAt: number): string {
    return createHmac('sha256', this.key).update(`${purpose}\n${expiresAt}`).digest('base64url')
  }
}
