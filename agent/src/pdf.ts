const PAGE_WIDTH = 595
const PAGE_HEIGHT = 842
const MARGIN = 56
const BODY_SIZE = 11
const TITLE_SIZE = 16
const LEADING = 15
const LINE_CHARS = 88
const LINES_PER_PAGE = Math.floor((PAGE_HEIGHT - 2 * MARGIN - 2 * LEADING) / LEADING)

const WIN_ANSI: Record<string, number> = { '€': 0x80, '‚': 0x82, '„': 0x84, '…': 0x85, '‘': 0x91, '’': 0x92, '“': 0x93, '”': 0x94, '•': 0x95, '–': 0x96, '—': 0x97 }

function encode(text: string): Buffer {
  const bytes: number[] = []
  for (const char of text.normalize('NFC')) {
    const code = char.codePointAt(0)!
    const mapped = WIN_ANSI[char] ?? (code < 0x80 || (code >= 0xa0 && code <= 0xff) ? code : 0x3f)
    if (mapped === 0x28 || mapped === 0x29 || mapped === 0x5c) bytes.push(0x5c)
    bytes.push(mapped)
  }
  return Buffer.from(bytes)
}

export function wrap(text: string, width = LINE_CHARS): string[] {
  const lines: string[] = []
  for (const paragraph of text.split('\n')) {
    let line = ''
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      if (line && line.length + 1 + word.length > width) {
        lines.push(line)
        line = word
      } else {
        line = line ? `${line} ${word}` : word
      }
    }
    lines.push(line)
  }
  return lines
}

function pageContent(title: string | null, lines: string[]): Buffer {
  const parts: Buffer[] = [Buffer.from('BT\n')]
  let y = PAGE_HEIGHT - MARGIN
  if (title) {
    parts.push(Buffer.from(`/F2 ${TITLE_SIZE} Tf\n1 0 0 1 ${MARGIN} ${y - TITLE_SIZE} Tm\n(`), encode(title), Buffer.from(') Tj\n'))
    y -= TITLE_SIZE + LEADING * 2
  }
  parts.push(Buffer.from(`/F1 ${BODY_SIZE} Tf\n${LEADING} TL\n1 0 0 1 ${MARGIN} ${y} Tm\n`))
  for (const line of lines) parts.push(Buffer.from('('), encode(line), Buffer.from(") '\n"))
  parts.push(Buffer.from('ET\n'))
  return Buffer.concat(parts)
}

export function textPdf(title: string, paragraphs: string[]): Buffer {
  const lines = paragraphs.flatMap((paragraph, index) => (index === 0 ? wrap(paragraph) : ['', ...wrap(paragraph)]))
  const pages: string[][] = []
  for (let at = 0; at < lines.length; at += LINES_PER_PAGE) pages.push(lines.slice(at, at + LINES_PER_PAGE))
  if (pages.length === 0) pages.push([])

  const objects: Buffer[] = []
  const add = (body: Buffer | string) => objects.push(typeof body === 'string' ? Buffer.from(body) : body)
  const pageIds = pages.map((_, index) => 5 + index * 2)
  add('<< /Type /Catalog /Pages 2 0 R >>')
  add(`<< /Type /Pages /Count ${pages.length} /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] >>`)
  add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>')
  add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>')
  pages.forEach((page, index) => {
    const content = pageContent(index === 0 ? title : null, page)
    add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_WIDTH} ${PAGE_HEIGHT}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${pageIds[index] + 1} 0 R >>`)
    add(Buffer.concat([Buffer.from(`<< /Length ${content.length} >>\nstream\n`), content, Buffer.from('endstream')]))
  })

  const chunks: Buffer[] = [Buffer.from('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n', 'latin1')]
  const offsets: number[] = []
  let size = chunks[0].length
  objects.forEach((body, index) => {
    offsets.push(size)
    const chunk = Buffer.concat([Buffer.from(`${index + 1} 0 obj\n`), body, Buffer.from('\nendobj\n')])
    chunks.push(chunk)
    size += chunk.length
  })
  const xref = [`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`, ...offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`)].join('')
  chunks.push(Buffer.from(`${xref}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${size}\n%%EOF\n`))
  return Buffer.concat(chunks)
}
