import assert from 'node:assert/strict'
import { test } from 'node:test'
import { deflateRawSync } from 'node:zlib'
import { installerArch } from './enrollments.ts'
import { findZipEntry } from './zip.ts'

function zipOf(files: { name: string; data: Buffer; deflate: boolean }[]): Buffer {
  const locals: Buffer[] = []
  const entries: Buffer[] = []
  let offset = 0
  for (const file of files) {
    const name = Buffer.from(file.name)
    const packed = file.deflate ? deflateRawSync(file.data) : file.data
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(file.deflate ? 8 : 0, 8)
    local.writeUInt32LE(packed.length, 18)
    local.writeUInt32LE(file.data.length, 22)
    local.writeUInt16LE(name.length, 26)
    const entry = Buffer.alloc(46)
    entry.writeUInt32LE(0x02014b50, 0)
    entry.writeUInt16LE(file.deflate ? 8 : 0, 10)
    entry.writeUInt32LE(packed.length, 20)
    entry.writeUInt32LE(file.data.length, 24)
    entry.writeUInt16LE(name.length, 28)
    entry.writeUInt32LE(offset, 42)
    locals.push(local, name, packed)
    entries.push(entry, name)
    offset += local.length + name.length + packed.length
  }
  const directory = Buffer.concat(entries)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(files.length, 8)
  end.writeUInt16LE(files.length, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, directory, end])
}

test('the Mac package comes out of the zip the support server hands over', () => {
  const pkg = Buffer.from('xar! '.repeat(500))
  const archive = zipOf([
    { name: 'Uninstall.command', data: Buffer.from('#!/bin/sh\n'), deflate: false },
    { name: 'MeshAgent.pkg', data: pkg, deflate: true },
  ])
  const found = findZipEntry(archive, (name) => name.endsWith('.pkg'))
  assert.equal(found?.name, 'MeshAgent.pkg')
  assert.deepEqual(found?.data, pkg)
  assert.equal(findZipEntry(archive, (name) => name === 'Uninstall.command')?.data.toString(), '#!/bin/sh\n')
  assert.equal(findZipEntry(archive, (name) => name.endsWith('.exe')), null)
  assert.throws(() => findZipEntry(Buffer.from('MZ not a zip'), () => true), /not a zip/)
})

test('a Mac enrollment always downloads the Mac installer, and a PC one never does', () => {
  assert.equal(installerArch('mac', 'x64'), 'mac')
  assert.equal(installerArch('mac', 'mac'), 'mac')
  assert.equal(installerArch('pc', 'mac'), 'x64')
  assert.equal(installerArch('pc', 'arm64'), 'arm64')
})
