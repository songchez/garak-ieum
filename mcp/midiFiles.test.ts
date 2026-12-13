import { closeSync, ftruncateSync, lstatSync, mkdtempSync, openSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { BridgeError } from '../src/automation/protocol'
import { MAX_MIDI_FILE_BYTES } from '../src/core/midiImport'
import { decodeMidiBase64, readMidiBytes, resolveMidiPath, writeMidiBytes } from './midiFiles'

const previous = process.env.GARAK_MCP_FILE_ROOTS
afterEach(() => {
  if (previous === undefined) delete process.env.GARAK_MCP_FILE_ROOTS
  else process.env.GARAK_MCP_FILE_ROOTS = previous
})

function root(): string {
  const path = mkdtempSync(join(tmpdir(), 'garak-midi-'))
  process.env.GARAK_MCP_FILE_ROOTS = path
  return path
}

describe('MIDI file access', () => {
  it('writes and reads only .mid files inside the configured root', () => {
    const dir = root()
    const bytes = new Uint8Array([0x4d, 0x54, 0x68, 0x64])
    const saved = writeMidiBytes(join(dir, 'nested', 'Song.MID'), bytes)
    expect(saved.endsWith(`${join('nested', 'Song.MID')}`)).toBe(true)
    expect(readMidiBytes('nested/Song.MID')).toEqual(bytes)
    expect(lstatSync(saved).isSymbolicLink()).toBe(false)
    expect(() => resolveMidiPath(join(dir, 'notes.txt'), 'read')).toThrow(expect.objectContaining({ code: 'UNSUPPORTED_EXTENSION' }))
    expect(() => resolveMidiPath(join(dir, '..', 'escape.mid'), 'read')).toThrow(expect.objectContaining({ code: 'PATH_NOT_ALLOWED' }))
    expect(() => readMidiBytes(join(tmpdir(), 'outside.mid'))).toThrow(expect.objectContaining({ code: 'PATH_NOT_ALLOWED' }))
  })

  it('rejects symlinks and files over the MIDI size limit', () => {
    const dir = root()
    const outside = join(tmpdir(), `outside-${Date.now()}.mid`)
    writeFileSync(outside, new Uint8Array([1, 2, 3]))
    const link = join(dir, 'link.mid')
    try { symlinkSync(outside, link) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EPERM') return
      throw error
    }
    expect(() => readMidiBytes(link)).toThrow(expect.objectContaining({ code: 'SYMLINK_REJECTED' }))
    const huge = join(dir, 'huge.mid')
    const fd = openSync(huge, 'w')
    ftruncateSync(fd, MAX_MIDI_FILE_BYTES + 1)
    closeSync(fd)
    expect(() => readMidiBytes(huge)).toThrow(expect.objectContaining({ code: 'FILE_TOO_LARGE' }))
  })

  it('decodes bounded base64 and rejects garbage', () => {
    expect(decodeMidiBase64(Buffer.from('MThd').toString('base64'))).toEqual(new Uint8Array(Buffer.from('MThd')))
    expect(() => decodeMidiBase64('not midi ***')).toThrow(BridgeError)
  })
})
