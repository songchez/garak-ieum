import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, writeSync, type Stats } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { BridgeError } from '../src/automation/protocol.js'
import { MAX_MIDI_FILE_BYTES } from '../src/core/midiImport.js'

const EXTENSIONS = new Set(['.mid', '.midi', '.smf'])
const NOFOLLOW = constants.O_NOFOLLOW ?? 0

export function midiFileRoots(): { paths: string[]; createDefault: boolean } {
  const raw = process.env.GARAK_MCP_FILE_ROOTS
  if (raw !== undefined && raw.trim()) {
    const paths = raw.split(delimiter).map(item => item.trim()).filter(Boolean).map(item => resolve(item))
    if (!paths.length) throw new BridgeError('INVALID_PATH', 'GARAK_MCP_FILE_ROOTS가 비어 있습니다.')
    return { paths, createDefault: false }
  }
  return { paths: [resolve(homedir(), 'GarakMidi')], createDefault: true }
}

function fail(code: string, message: string): never {
  throw new BridgeError(code, message)
}

function hasDotDot(input: string): boolean {
  return input.split(/[\\/]/).some(part => part === '..')
}

function inside(root: string, target: string): boolean {
  const rel = relative(root, target)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

function lstatOrMissing(path: string): Stats | undefined {
  try { return lstatSync(path) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

function ensureDirectory(path: string, create: boolean): void {
  const existing = lstatOrMissing(path)
  if (!existing) {
    if (!create) fail('PATH_NOT_ALLOWED', 'MIDI 루트 폴더가 없습니다. GARAK_MCP_FILE_ROOTS를 확인하거나 폴더를 만들어 주세요.')
    mkdirSync(path, { recursive: false, mode: 0o700 })
  }
  const stat = existing ?? lstatSync(path)
  if (stat.isSymbolicLink()) fail('SYMLINK_REJECTED', 'MIDI 루트는 심볼릭 링크일 수 없습니다.')
  if (!stat.isDirectory()) fail('PATH_NOT_ALLOWED', 'MIDI 루트는 폴더여야 합니다.')
}

/** Absolute path of a .mid/.midi/.smf file inside a configured root, with no symlink and no .. . */
export function resolveMidiPath(input: string, mode: 'read' | 'write'): string {
  if (typeof input !== 'string' || !input.trim() || input.includes('\0')) fail('INVALID_PATH', 'MIDI 경로가 올바르지 않습니다.')
  if (hasDotDot(input)) fail('PATH_NOT_ALLOWED', '경로에 .. 를 사용할 수 없습니다.')
  const { paths: roots, createDefault } = midiFileRoots()
  const absolute = isAbsolute(input) ? resolve(input) : resolve(roots[0], input)
  if (!EXTENSIONS.has(extname(absolute).toLowerCase())) fail('UNSUPPORTED_EXTENSION', 'MIDI 파일은 .mid, .midi, .smf만 사용할 수 있습니다.')
  const root = roots.find(item => inside(item, absolute))
  if (!root) fail('PATH_NOT_ALLOWED', 'MIDI 경로는 GARAK_MCP_FILE_ROOTS 안의 파일이어야 합니다.')
  ensureDirectory(root, mode === 'write' && createDefault && root === roots[0])
  const parts = relative(root, absolute).split(sep).filter(Boolean)
  let current = root
  for (let index = 0; index < parts.length; index += 1) {
    current = join(current, parts[index])
    const last = index === parts.length - 1
    const stat = lstatOrMissing(current)
    if (!stat) {
      if (mode === 'read') fail('NOT_FOUND', 'MIDI 파일을 찾을 수 없습니다.')
      if (!last) { mkdirSync(current, { mode: 0o700 }); continue }
      return absolute
    }
    if (stat.isSymbolicLink()) fail('SYMLINK_REJECTED', '심볼릭 링크는 MIDI 경로로 사용할 수 없습니다.')
    if (last) {
      if (!stat.isFile()) fail('NOT_A_FILE', 'MIDI 경로는 파일이어야 합니다.')
      if (mode === 'read' && stat.size > MAX_MIDI_FILE_BYTES) fail('FILE_TOO_LARGE', 'MIDI 파일은 16 MiB 이하여야 합니다.')
    } else if (!stat.isDirectory()) fail('NOT_A_FILE', 'MIDI 경로의 상위는 폴더여야 합니다.')
  }
  return absolute
}

function openMidi(path: string, flags: number, mode?: number): number {
  try { return mode === undefined ? openSync(path, flags) : openSync(path, flags, mode) }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ELOOP') fail('SYMLINK_REJECTED', '심볼릭 링크는 MIDI 경로로 사용할 수 없습니다.')
    if (code === 'ENOENT') fail('NOT_FOUND', 'MIDI 파일을 찾을 수 없습니다.')
    throw error
  }
}

export function readMidiBytes(input: string): Uint8Array {
  const path = resolveMidiPath(input, 'read')
  const fd = openMidi(path, constants.O_RDONLY | NOFOLLOW)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile()) fail('NOT_A_FILE', 'MIDI 경로는 파일이어야 합니다.')
    if (stat.size > MAX_MIDI_FILE_BYTES) fail('FILE_TOO_LARGE', 'MIDI 파일은 16 MiB 이하여야 합니다.')
    return new Uint8Array(readFileSync(fd))
  } finally { closeSync(fd) }
}

export function writeMidiBytes(input: string, bytes: Uint8Array): string {
  if (bytes.byteLength > MAX_MIDI_FILE_BYTES) fail('FILE_TOO_LARGE', 'MIDI 파일은 16 MiB 이하여야 합니다.')
  const path = resolveMidiPath(input, 'write')
  const fd = openMidi(path, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | NOFOLLOW, 0o600)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile()) fail('NOT_A_FILE', 'MIDI 경로는 파일이어야 합니다.')
    let offset = 0
    while (offset < bytes.byteLength) {
      const wrote = writeSync(fd, bytes, offset, bytes.byteLength - offset)
      if (wrote <= 0) fail('INVALID_PATH', 'MIDI 파일을 저장하지 못했습니다.')
      offset += wrote
    }
  } finally { closeSync(fd) }
  return path
}

export function decodeMidiBase64(value: string): Uint8Array {
  if (typeof value !== 'string' || !value.trim()) fail('INVALID_MIDI', 'base64 MIDI가 필요합니다.')
  const compact = value.replace(/\s+/g, '')
  if (compact.length > Math.ceil(MAX_MIDI_FILE_BYTES / 3) * 4 + 8) fail('FILE_TOO_LARGE', 'MIDI 파일은 16 MiB 이하여야 합니다.')
  if (!/^[A-Za-z0-9+/_-]+=*$/.test(compact)) fail('INVALID_MIDI', 'base64가 올바르지 않습니다.')
  const bytes = Buffer.from(compact.replace(/-/g, '+').replace(/_/g, '/'), 'base64')
  if (!bytes.byteLength || bytes.byteLength > MAX_MIDI_FILE_BYTES) fail('FILE_TOO_LARGE', 'MIDI 파일은 16 MiB 이하여야 합니다.')
  return new Uint8Array(bytes)
}
