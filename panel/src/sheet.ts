import { strFromU8, unzipSync } from 'fflate'
import { t } from './i18n.ts'

export type Cell = string | number | null

export type SheetRow = { line: number; cells: Cell[] }

export type Sheet = { name: string; headers: string[]; rows: SheetRow[] }

export const MAX_FILE_BYTES = 5 * 1024 * 1024
export const MAX_ROWS = 5000

const DATE_FORMAT_IDS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 30, 36, 45, 46, 47, 50, 57])

export class SheetError extends Error {}

function xml(text: string): Document {
  return new DOMParser().parseFromString(text, 'application/xml')
}

function tags(node: Document | Element, name: string): Element[] {
  return Array.from(node.getElementsByTagName(name))
}

function columnIndex(ref: string): number {
  const letters = /^[A-Z]+/.exec(ref)?.[0] ?? 'A'
  return [...letters].reduce((sum, letter) => sum * 26 + letter.charCodeAt(0) - 64, 0) - 1
}

function excelDay(serial: number): string {
  const date = new Date(Date.UTC(1899, 11, 30) + Math.floor(serial) * 86_400_000)
  return `${String(date.getUTCDate()).padStart(2, '0')}/${String(date.getUTCMonth() + 1).padStart(2, '0')}/${date.getUTCFullYear()}`
}

function dateStyles(files: Record<string, Uint8Array>): Set<number> {
  const styles = files['xl/styles.xml']
  if (!styles) return new Set()
  const doc = xml(strFromU8(styles))
  const custom = new Set(
    tags(doc, 'numFmt')
      .filter((format) => /[dmy]/i.test((format.getAttribute('formatCode') ?? '').replace(/"[^"]*"|\[[^\]]*\]/g, '')))
      .map((format) => Number(format.getAttribute('numFmtId'))),
  )
  const xfs = tags(doc, 'cellXfs')[0]
  if (!xfs) return new Set()
  const result = new Set<number>()
  Array.from(xfs.children).forEach((xf, index) => {
    const id = Number(xf.getAttribute('numFmtId') ?? 0)
    if (DATE_FORMAT_IDS.has(id) || custom.has(id)) result.add(index)
  })
  return result
}

function sharedStrings(files: Record<string, Uint8Array>): string[] {
  const shared = files['xl/sharedStrings.xml']
  if (!shared) return []
  return tags(xml(strFromU8(shared)), 'si').map((item) =>
    tags(item, 't')
      .filter((text) => text.parentElement?.tagName !== 'rPh')
      .map((text) => text.textContent ?? '')
      .join(''),
  )
}

function sheetPaths(files: Record<string, Uint8Array>): { name: string; path: string }[] {
  const workbook = files['xl/workbook.xml']
  const rels = files['xl/_rels/workbook.xml.rels']
  if (!workbook || !rels) throw new SheetError('not a spreadsheet')
  const targets = new Map(tags(xml(strFromU8(rels)), 'Relationship').map((rel) => [rel.getAttribute('Id'), rel.getAttribute('Target') ?? '']))
  return tags(xml(strFromU8(workbook)), 'sheet').flatMap((sheet) => {
    const target = targets.get(sheet.getAttribute('r:id') ?? sheet.getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'id'))
    if (!target) return []
    const path = target.startsWith('/') ? target.slice(1) : `xl/${target.replace(/^\.\//, '')}`
    return files[path] ? [{ name: sheet.getAttribute('name') ?? path, path }] : []
  })
}

function readGrid(rows: SheetRow[]): { headers: string[]; rows: SheetRow[] } {
  const filled = rows.filter((row) => row.cells.some((value) => value !== null && String(value).trim() !== ''))
  const [header, ...data] = filled
  if (!header) return { headers: [], rows: [] }
  const width = Math.max(header.cells.length, ...data.map((row) => row.cells.length))
  const used = Array.from({ length: width }, (_, index) => String(header.cells[index] ?? '').trim() !== '' || data.some((row) => String(row.cells[index] ?? '').trim() !== ''))
  const keep = used.flatMap((on, index) => (on ? [index] : []))
  return {
    headers: keep.map((index) => String(header.cells[index] ?? '').trim() || `Coluna ${index + 1}`),
    rows: data.slice(0, MAX_ROWS).map((row) => ({ line: row.line, cells: keep.map((index) => row.cells[index] ?? null) })),
  }
}

function readXlsx(buffer: ArrayBuffer): Sheet[] {
  let files: Record<string, Uint8Array>
  try {
    files = unzipSync(new Uint8Array(buffer), { filter: (file) => (file.name.startsWith('xl/') && file.name.endsWith('.xml')) || file.name.endsWith('.rels') })
  } catch {
    throw new SheetError('not a spreadsheet')
  }
  const strings = sharedStrings(files)
  const dates = dateStyles(files)
  return sheetPaths(files).map(({ name, path }) => {
    const rows = tags(xml(strFromU8(files[path])), 'row').map((row, index) => {
      const cells: Cell[] = []
      tags(row, 'c').forEach((cell, position) => {
        const ref = cell.getAttribute('r')
        const at = ref ? columnIndex(ref) : position
        const type = cell.getAttribute('t')
        const raw = tags(cell, 'v')[0]?.textContent ?? null
        let value: Cell = null
        if (type === 's') value = raw === null ? null : (strings[Number(raw)] ?? null)
        else if (type === 'inlineStr')
          value = tags(cell, 't')
            .map((text) => text.textContent ?? '')
            .join('')
        else if (type === 'str' || type === 'e') value = raw
        else if (type === 'b') value = raw === '1' ? t.common.yes : t.common.no
        else if (raw !== null && raw !== '') {
          const number = Number(raw)
          value = Number.isFinite(number) ? (dates.has(Number(cell.getAttribute('s') ?? -1)) ? excelDay(number) : number) : raw
        }
        cells[at] = value
      })
      return { line: Number(row.getAttribute('r') ?? index + 1), cells: Array.from(cells, (value) => value ?? null) }
    })
    return { name, ...readGrid(rows) }
  })
}

function decode(buffer: ArrayBuffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer)
  } catch {
    return new TextDecoder('windows-1252').decode(buffer)
  }
}

export function parseCsv(text: string): string[][] {
  const body = text.replace(/^﻿/, '')
  const firstLine = body.slice(0, body.search(/\r?\n/) >= 0 ? body.search(/\r?\n/) : body.length)
  const delimiter = [';', '\t', ','].reduce((best, candidate) => (firstLine.split(candidate).length > firstLine.split(best).length ? candidate : best), ',')
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let quoted = false
  for (let index = 0; index < body.length; index++) {
    const char = body[index]
    if (quoted) {
      if (char === '"' && body[index + 1] === '"') {
        field += '"'
        index++
      } else if (char === '"') {
        quoted = false
      } else {
        field += char
      }
    } else if (char === '"' && field === '') {
      quoted = true
    } else if (char === delimiter) {
      row.push(field)
      field = ''
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && body[index + 1] === '\n') index++
      row.push(field)
      rows.push(row)
      row = []
      field = ''
    } else {
      field += char
    }
  }
  if (field !== '' || row.length > 0) {
    row.push(field)
    rows.push(row)
  }
  return rows
}

export async function readSpreadsheet(file: File): Promise<Sheet[]> {
  if (file.size > MAX_FILE_BYTES) throw new SheetError('too big')
  const buffer = await file.arrayBuffer()
  const name = file.name.toLowerCase()
  const sheets =
    name.endsWith('.csv') || name.endsWith('.txt')
      ? [
          {
            name: file.name.replace(/\.[^.]+$/, ''),
            ...readGrid(parseCsv(decode(buffer)).map((cells, index) => ({ line: index + 1, cells: cells.map((value) => value.trim() || null) }))),
          },
        ]
      : name.endsWith('.xlsx') || name.endsWith('.xlsm')
        ? readXlsx(buffer)
        : null
  if (!sheets) throw new SheetError('wrong type')
  const useful = sheets.filter((sheet) => sheet.headers.length > 0 && sheet.rows.length > 0)
  if (useful.length === 0) throw new SheetError('empty')
  return useful
}

function csvField(value: Cell): string {
  const text = value === null ? '' : String(value)
  return /[";\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

export function toCsv(rows: Cell[][]): string {
  return `﻿${rows.map((row) => row.map(csvField).join(';')).join('\r\n')}\r\n`
}

export function saveFile(name: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }))
  const link = document.createElement('a')
  link.href = url
  link.download = name
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}
