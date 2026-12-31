import { inflateRawSync } from 'node:zlib'

const END_OF_DIRECTORY = Buffer.from('504b0506', 'hex')
const DIRECTORY_ENTRY = 0x02014b50
const LOCAL_ENTRY = 0x04034b50
const STORED = 0
const DEFLATED = 8

export type ZipEntry = { name: string; data: Buffer }

export function findZipEntry(archive: Buffer, matches: (name: string) => boolean): ZipEntry | null {
  const end = archive.lastIndexOf(END_OF_DIRECTORY)
  if (end < 0) throw new Error('not a zip archive')
  const count = archive.readUInt16LE(end + 10)
  let at = archive.readUInt32LE(end + 16)
  for (let index = 0; index < count; index++) {
    if (archive.readUInt32LE(at) !== DIRECTORY_ENTRY) throw new Error('broken zip directory')
    const method = archive.readUInt16LE(at + 10)
    const compressedSize = archive.readUInt32LE(at + 20)
    const size = archive.readUInt32LE(at + 24)
    const nameLength = archive.readUInt16LE(at + 28)
    const localAt = archive.readUInt32LE(at + 42)
    const name = archive.toString('utf8', at + 46, at + 46 + nameLength)
    at += 46 + nameLength + archive.readUInt16LE(at + 30) + archive.readUInt16LE(at + 32)
    if (!matches(name)) continue
    if (archive.readUInt32LE(localAt) !== LOCAL_ENTRY) throw new Error(`broken zip entry ${name}`)
    const dataAt = localAt + 30 + archive.readUInt16LE(localAt + 26) + archive.readUInt16LE(localAt + 28)
    const packed = archive.subarray(dataAt, dataAt + compressedSize)
    const data = method === STORED ? Buffer.from(packed) : method === DEFLATED ? inflateRawSync(packed) : null
    if (!data) throw new Error(`zip entry ${name} uses an unsupported compression`)
    if (data.length !== size) throw new Error(`zip entry ${name} came out with the wrong size`)
    return { name, data }
  }
  return null
}
