/**
 * Desktop side of the 40 ms `engine.snapshot` frame (native/src/snapshot_frame.hpp).
 * The host writes one little-endian buffer; this module turns it back into the object
 * the renderer already reads. Nothing here depends on host endianness or allocation alignment.
 */
const textEncoder = new TextEncoder()
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER)
export const SNAPSHOT_HEADER_BYTES = 112
export const MAX_SNAPSHOT_BYTES = 1024 * 1024
export const SNAPSHOT_RESPONSE_MARK = 0x1e
export const SNAPSHOT_ENVELOPE_BYTES = 13
const MAX_TRACKS = 256
const MAX_DYNAMICS = 64
const MAX_MIDI = 512
const MAX_CHANNELS = 64
const MAX_ID_BYTES = 512
const MAX_NAME_BYTES = 1024
const MAX_ERROR_BYTES = 4096
const PROCESSING_AUTO = 0xff
const FLAG_READY = 1
const FLAG_PLAYING = 2
const FLAG_RECORDING = 4
const FLAG_TEST_CLOCK = 8
const FLAG_RUST = 16
const FLAG_DEVICE = 32
const FLAG_ERROR = 64
const FLAG_ENGINE = 128
const KNOWN_FLAGS = FLAG_READY | FLAG_PLAYING | FLAG_RECORDING | FLAG_TEST_CLOCK | FLAG_RUST | FLAG_DEVICE | FLAG_ERROR | FLAG_ENGINE
const SECTION_LEVELS = 1
const SECTION_DYNAMICS = 2
const SECTION_MIDI = 3
const SECTION_MISSING = 4
const SECTION_ERROR = 5
const SECTION_DEVICE = 6

export interface SnapshotLevel { id: string; peak: number }
export interface SnapshotDynamics { id: string; input: number; gain: number }
export interface SnapshotMidi { source: string; status: number; data1: number; data2: number; frame: number | null }
export interface SnapshotDevice {
  configured: boolean
  running: boolean
  needsReconfigure: boolean
  resampling: boolean
  bufferAdjusted: boolean
  recovering: boolean
  suspended: boolean
  directMonitoring: boolean
  testClock: boolean
  backend: string
  inputDeviceId: string
  outputDeviceId: string
  name: string
  error: string
  errorCode: string
  sampleRate: number
  bufferFrames: number
  inputChannels: number
  outputChannels: number
  inputChannelOffset: number
  outputChannelOffset: number
  inputDeviceSampleRate: number
  outputDeviceSampleRate: number
  inputLatencyFrames: number | null
  outputLatencyFrames: number | null
  underruns: number
  overloads: number
  lastCallbackLoad: number
  recoveries: number
  clockSource: number | null
  inputChannelList: number[]
  inputNames: string[]
  outputNames: string[]
}
export interface SnapshotFrame {
  ready?: boolean
  playing?: boolean
  recording?: boolean
  testClock?: boolean
  rustEngine?: boolean
  hasEngine?: boolean
  hasDevice?: boolean
  error?: string
  sampleRate?: number
  frame?: number
  revision?: number
  masterLevel?: number
  commandOverflows?: number
  voiceOverflows?: number
  invalidSamples?: number
  recordingStartFrame?: number
  recordedFrames?: number
  recordingDroppedFrames?: number
  latencyFrames?: number
  workerThreads?: number
  renderAheadTracks?: number
  renderAheadResyncs?: number
  midiDropped?: number
  processingThreads?: number | 'auto'
  renderAhead?: 'off' | 'normal' | 'high'
  levels?: readonly SnapshotLevel[]
  dynamics?: readonly SnapshotDynamics[]
  midi?: readonly SnapshotMidi[]
  tracksMissingInput?: readonly string[]
  device?: SnapshotDevice
}

export type SnapshotPeek =
  | { status: 'partial' }
  | { status: 'invalid' }
  | { status: 'ok'; id: number; frame: Uint8Array; consumed: number }

class ByteWriter {
  private readonly bytes: number[] = []
  u8(value: number): void {
    if (!Number.isInteger(value) || value < 0 || value > 255) throw new Error('Snapshot byte is out of range.')
    this.bytes.push(value)
    if (this.bytes.length > MAX_SNAPSHOT_BYTES) throw new Error('Snapshot frame exceeds 1 MiB.')
  }
  u16(value: number): void {
    if (!Number.isInteger(value) || value < 0 || value > 0xffff) throw new Error('Snapshot integer is out of range.')
    this.u8(value & 0xff); this.u8((value >>> 8) & 0xff)
  }
  u32(value: number): void {
    if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) throw new Error('Snapshot integer is out of range.')
    this.u16(value & 0xffff); this.u16((value >>> 16) & 0xffff)
  }
  i32(value: number): void {
    if (!Number.isInteger(value) || value < -0x80000000 || value > 0x7fffffff) throw new Error('Snapshot integer is out of range.')
    this.u32(value < 0 ? value + 0x100000000 : value)
  }
  raw64(value: bigint): void {
    this.u32(Number(value & 0xffffffffn))
    this.u32(Number((value >> 32n) & 0xffffffffn))
  }
  u64(value: number): void { this.raw64(safeUnsigned(value)) }
  i64(value: number): void { this.raw64(safeSigned(value)) }
  f32(value: number): void {
    const sample = Number.isFinite(value) ? value : 0
    const bytes = new Uint8Array(4)
    new DataView(bytes.buffer).setFloat32(0, sample, true)
    this.raw(bytes)
  }
  str(value: string, max: number, allowEmpty: boolean): void {
    if (typeof value !== 'string' || (!allowEmpty && value.length === 0) || value.includes('\0')) throw new Error('Invalid snapshot string.')
    const encoded = textEncoder.encode(value)
    if (encoded.byteLength > max || new TextDecoder('utf-8', { fatal: true }).decode(encoded) !== value) throw new Error('Invalid snapshot string.')
    this.u16(encoded.byteLength)
    this.raw(encoded)
  }
  raw(bytes: Uint8Array): void { for (const byte of bytes) this.u8(byte) }
  section(tag: number, body: (payload: ByteWriter) => void): void {
    const payload = new ByteWriter()
    body(payload)
    this.u8(tag)
    this.u32(payload.bytes.length)
    for (const byte of payload.bytes) this.u8(byte)
  }
  get length(): number { return this.bytes.length }
  toUint8Array(): Uint8Array { return Uint8Array.from(this.bytes) }
}

class FrameReader {
  constructor(private readonly data: Uint8Array, private readonly view: DataView, private offset: number, private readonly end: number) {}
  static open(data: Uint8Array, offset = 0, end = data.length): FrameReader {
    return new FrameReader(data, new DataView(data.buffer, data.byteOffset, data.byteLength), offset, end)
  }
  done(): boolean { return this.offset === this.end }
  private need(count: number): void { if (count < 0 || count > this.end - this.offset) throw new Error('Snapshot frame truncated.') }
  u8(): number { this.need(1); return this.data[this.offset++] }
  u16(): number { this.need(2); const value = this.view.getUint16(this.offset, true); this.offset += 2; return value }
  u32(): number { this.need(4); const value = this.view.getUint32(this.offset, true); this.offset += 4; return value }
  u64(): number {
    const value = this.viewUint()
    if (!Number.isSafeInteger(value)) throw new Error('Snapshot integer is out of range.')
    return value
  }
  i32(): number { const bits = this.u32(); return bits > 0x7fffffff ? bits - 0x100000000 : bits }
  i64(): number {
    const at = this.consume(8)
    const value = this.view.getBigInt64(at, true)
    if (value < -MAX_SAFE || value > MAX_SAFE) throw new Error('Snapshot integer is out of range.')
    return Number(value)
  }
  f32(): number {
    const value = this.view.getFloat32(this.consume(4), true)
    if (!Number.isFinite(value)) throw new Error('Snapshot float is not finite.')
    return value
  }
  str(max: number, allowEmpty: boolean): string {
    const length = this.u16()
    if (length > max) throw new Error('Invalid snapshot string.')
    this.need(length)
    const bytes = this.data.subarray(this.offset, this.offset + length)
    this.offset += length
    if ((!allowEmpty && length === 0) || bytes.includes(0)) throw new Error('Invalid snapshot string.')
    try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes) } catch { throw new Error('Invalid snapshot string.') }
  }
  take(length: number): FrameReader {
    this.need(length)
    const sub = new FrameReader(this.data, this.view, this.offset, this.offset + length)
    this.offset += length
    return sub
  }
  private consume(count: number): number { this.need(count); const at = this.offset; this.offset += count; return at }
  private viewUint(): number {
    const lo = this.u32()
    const hi = this.u32()
    return hi * 4294967296 + lo
  }
}

function safeSigned(value: number): bigint {
  if (!Number.isSafeInteger(value)) throw new Error('Snapshot integer is out of range.')
  return BigInt(value) & ((1n << 64n) - 1n)
}
function safeUnsigned(value: number): bigint {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('Snapshot integer is out of range.')
  return BigInt(value)
}
function byte(value: number, label: string): number {
  if (!Number.isInteger(value) || value < 0 || value > 255) throw new Error(`Invalid snapshot ${label}.`)
  return value
}

function engineIsIdle(snapshot: SnapshotFrame): boolean {
  return !snapshot.revision && !snapshot.commandOverflows && !snapshot.voiceOverflows && !snapshot.invalidSamples && !snapshot.recordingStartFrame &&
    !snapshot.recordedFrames && !snapshot.recordingDroppedFrames && !snapshot.latencyFrames && !snapshot.workerThreads && !snapshot.renderAheadTracks &&
    !snapshot.renderAheadResyncs && !snapshot.ready && !snapshot.playing && !snapshot.recording && !snapshot.rustEngine &&
    !(snapshot.levels?.length) && !(snapshot.dynamics?.length) && !(snapshot.tracksMissingInput?.length)
}

/** Packed frame. Non-finite floats are stored as 0. */
export function encodeSnapshotFrame(snapshot: SnapshotFrame): Uint8Array {
  const hasEngine = snapshot.hasEngine === true
  if (!hasEngine && !engineIsIdle(snapshot)) throw new Error('Snapshot engine fields require an engine.')
  const levels = snapshot.levels ?? []
  const dynamics = snapshot.dynamics ?? []
  const midi = snapshot.midi ?? []
  const missing = snapshot.tracksMissingInput ?? []
  if (levels.length > MAX_TRACKS || dynamics.length > MAX_DYNAMICS || midi.length > MAX_MIDI || missing.length > MAX_TRACKS) throw new Error('Snapshot count is too large.')
  if (snapshot.error === '') throw new Error('Invalid snapshot string.')
  const processing = snapshot.processingThreads ?? 'auto'
  if (processing !== 'auto' && (!Number.isInteger(processing) || processing < 0 || processing > 16)) throw new Error('Snapshot processing thread count is out of range.')
  const ahead = snapshot.renderAhead ?? 'off'
  const aheadByte = ahead === 'off' ? 0 : ahead === 'normal' ? 1 : ahead === 'high' ? 2 : -1
  if (aheadByte < 0) throw new Error('Snapshot render-ahead mode is out of range.')
  let flags = 0
  if (snapshot.ready) flags |= FLAG_READY
  if (snapshot.playing) flags |= FLAG_PLAYING
  if (snapshot.recording) flags |= FLAG_RECORDING
  if (snapshot.testClock) flags |= FLAG_TEST_CLOCK
  if (snapshot.rustEngine) flags |= FLAG_RUST
  if (snapshot.hasDevice) flags |= FLAG_DEVICE
  if (snapshot.error) flags |= FLAG_ERROR
  if (hasEngine) flags |= FLAG_ENGINE
  const out = new ByteWriter()
  out.u32(0x504e5347)
  out.u16(1)
  out.u16(flags)
  out.u32(snapshot.sampleRate ?? 48000)
  out.i64(snapshot.frame ?? 0)
  out.u64(snapshot.revision ?? 0)
  out.f32(snapshot.masterLevel ?? 0)
  out.u64(snapshot.commandOverflows ?? 0)
  out.u64(snapshot.voiceOverflows ?? 0)
  out.u64(snapshot.invalidSamples ?? 0)
  out.i64(snapshot.recordingStartFrame ?? 0)
  out.u64(snapshot.recordedFrames ?? 0)
  out.u64(snapshot.recordingDroppedFrames ?? 0)
  out.u32(snapshot.latencyFrames ?? 0)
  out.u32(snapshot.workerThreads ?? 0)
  out.u32(snapshot.renderAheadTracks ?? 0)
  out.u64(snapshot.renderAheadResyncs ?? 0)
  out.u64(snapshot.midiDropped ?? 0)
  out.u8(processing === 'auto' ? PROCESSING_AUTO : processing)
  out.u8(aheadByte)
  out.u16(0)
  if (out.length !== SNAPSHOT_HEADER_BYTES) throw new Error('Snapshot header layout changed.')
  out.section(SECTION_LEVELS, payload => {
    payload.u16(levels.length)
    for (const level of levels) { payload.str(level.id, MAX_ID_BYTES, false); payload.f32(level.peak) }
  })
  if (hasEngine) out.section(SECTION_DYNAMICS, payload => {
    payload.u16(dynamics.length)
    for (const item of dynamics) { payload.str(item.id, MAX_ID_BYTES, false); payload.f32(item.input); payload.f32(item.gain) }
  })
  out.section(SECTION_MIDI, payload => {
    payload.u16(midi.length)
    for (const message of midi) {
      payload.str(message.source, MAX_ID_BYTES, false)
      payload.u8(byte(message.status, 'MIDI status'))
      payload.u8(byte(message.data1, 'MIDI data'))
      payload.u8(byte(message.data2, 'MIDI data'))
      payload.u8(message.frame === null ? 0 : 1)
      payload.i64(message.frame ?? 0)
    }
  })
  if (hasEngine) out.section(SECTION_MISSING, payload => {
    payload.u16(missing.length)
    for (const id of missing) payload.str(id, MAX_ID_BYTES, false)
  })
  if (snapshot.error) out.section(SECTION_ERROR, payload => payload.str(snapshot.error!, MAX_ERROR_BYTES, false))
  if (snapshot.hasDevice) out.section(SECTION_DEVICE, payload => writeDevice(payload, snapshot.device ?? emptyDevice()))
  return out.toUint8Array()
}

function emptyDevice(): SnapshotDevice {
  return {
    configured: false, running: false, needsReconfigure: false, resampling: false, bufferAdjusted: false, recovering: false, suspended: false,
    directMonitoring: false, testClock: false, backend: '', inputDeviceId: '', outputDeviceId: '', name: '', error: '', errorCode: '',
    sampleRate: 0, bufferFrames: 0, inputChannels: 0, outputChannels: 0, inputChannelOffset: 0, outputChannelOffset: 0,
    inputDeviceSampleRate: 0, outputDeviceSampleRate: 0, inputLatencyFrames: null, outputLatencyFrames: null, underruns: 0, overloads: 0,
    lastCallbackLoad: 0, recoveries: 0, clockSource: null, inputChannelList: [], inputNames: [], outputNames: [],
  }
}

function writeDevice(out: ByteWriter, device: SnapshotDevice): void {
  if (device.inputChannelList.length > MAX_CHANNELS || device.inputNames.length > MAX_CHANNELS || device.outputNames.length > MAX_CHANNELS) throw new Error('Snapshot device channel list is too long.')
  let flags = 0
  if (device.configured) flags |= 1
  if (device.running) flags |= 2
  if (device.needsReconfigure) flags |= 4
  if (device.resampling) flags |= 8
  if (device.bufferAdjusted) flags |= 16
  if (device.recovering) flags |= 32
  if (device.suspended) flags |= 64
  if (device.directMonitoring) flags |= 128
  if (device.inputLatencyFrames !== null) flags |= 256
  if (device.outputLatencyFrames !== null) flags |= 512
  if (device.errorCode) flags |= 1024
  if (device.clockSource !== null) flags |= 2048
  if (device.testClock) flags |= 4096
  out.u32(flags)
  out.u32(device.sampleRate); out.u32(device.bufferFrames); out.u32(device.inputChannels); out.u32(device.outputChannels)
  out.u32(device.inputChannelOffset); out.u32(device.outputChannelOffset); out.u32(device.inputDeviceSampleRate); out.u32(device.outputDeviceSampleRate)
  out.u32(device.inputLatencyFrames ?? 0); out.u32(device.outputLatencyFrames ?? 0)
  out.u64(device.underruns); out.u64(device.overloads); out.f32(device.lastCallbackLoad); out.u64(device.recoveries)
  out.i32(device.clockSource ?? 0)
  out.u16(device.inputChannelList.length); out.u16(device.inputNames.length); out.u16(device.outputNames.length); out.u16(0)
  for (const channel of device.inputChannelList) out.u32(channel)
  out.str(device.backend, MAX_NAME_BYTES, true); out.str(device.inputDeviceId, MAX_NAME_BYTES, true); out.str(device.outputDeviceId, MAX_NAME_BYTES, true)
  out.str(device.name, MAX_NAME_BYTES, true); out.str(device.error, MAX_ERROR_BYTES, true); out.str(device.errorCode, MAX_ERROR_BYTES, true)
  for (const name of device.inputNames) out.str(name, MAX_NAME_BYTES, true)
  for (const name of device.outputNames) out.str(name, MAX_NAME_BYTES, true)
}

function readDevice(payload: FrameReader): Record<string, unknown> {
  const flags = payload.u32()
  if (flags & ~0x1fff) throw new Error('Snapshot device flags are not supported.')
  const sampleRate = payload.u32(), bufferFrames = payload.u32(), inputChannels = payload.u32(), outputChannels = payload.u32()
  const inputChannelOffset = payload.u32(), outputChannelOffset = payload.u32(), inputDeviceSampleRate = payload.u32(), outputDeviceSampleRate = payload.u32()
  const inputLatency = payload.u32(), outputLatency = payload.u32()
  if (!(flags & 256) && inputLatency) throw new Error('Snapshot latency flag does not match its value.')
  if (!(flags & 512) && outputLatency) throw new Error('Snapshot latency flag does not match its value.')
  const underruns = payload.u64(), overloads = payload.u64(), lastCallbackLoad = payload.f32(), recoveries = payload.u64()
  const clock = payload.i32()
  if (!(flags & 2048) && clock) throw new Error('Snapshot clock flag does not match its value.')
  const channels = payload.u16(), inputNameCount = payload.u16(), outputNameCount = payload.u16()
  if (payload.u16() !== 0) throw new Error('Snapshot device header is not supported.')
  if (channels > MAX_CHANNELS || inputNameCount > MAX_CHANNELS || outputNameCount > MAX_CHANNELS) throw new Error('Snapshot device channel list is too long.')
  const inputChannelList = []
  for (let i = 0; i < channels; i++) inputChannelList.push(payload.u32())
  const backend = payload.str(MAX_NAME_BYTES, true), inputDeviceId = payload.str(MAX_NAME_BYTES, true), outputDeviceId = payload.str(MAX_NAME_BYTES, true)
  const name = payload.str(MAX_NAME_BYTES, true), error = payload.str(MAX_ERROR_BYTES, true), errorCode = payload.str(MAX_ERROR_BYTES, true)
  if (Boolean(flags & 1024) !== (errorCode.length > 0)) throw new Error('Snapshot error code flag does not match its value.')
  const inputNames = [], outputNames = []
  for (let i = 0; i < inputNameCount; i++) inputNames.push(payload.str(MAX_NAME_BYTES, true))
  for (let i = 0; i < outputNameCount; i++) outputNames.push(payload.str(MAX_NAME_BYTES, true))
  if (!payload.done()) throw new Error('Snapshot device section has trailing bytes.')
  return {
    configured: (flags & 1) !== 0, running: (flags & 2) !== 0, backend, inputDeviceId, outputDeviceId, inputName: name, outputName: name,
    sampleRate, bufferFrames, inputChannels, outputChannels, inputChannelOffset, outputChannelOffset, inputDeviceSampleRate, outputDeviceSampleRate,
    inputLatencyFrames: flags & 256 ? inputLatency : null, outputLatencyFrames: flags & 512 ? outputLatency : null, underruns,
    needsReconfigure: (flags & 4) !== 0, resampling: (flags & 8) !== 0, error, errorCode: errorCode ? errorCode : null, inputChannelList, inputNames, outputNames,
    bufferAdjusted: (flags & 16) !== 0, recovering: (flags & 32) !== 0, recoveries, suspended: (flags & 64) !== 0,
    clockSource: flags & 2048 ? clock : null, directMonitoring: (flags & 128) !== 0, testClock: (flags & 4096) !== 0, overloads, lastCallbackLoad,
  }
}

/** Same object `engine.snapshot` used to return as JSON, including `midi`. */
export function decodeSnapshotFrame(data: Uint8Array): Record<string, unknown> {
  if (data.byteLength < SNAPSHOT_HEADER_BYTES || data.byteLength > MAX_SNAPSHOT_BYTES) throw new Error(data.byteLength > MAX_SNAPSHOT_BYTES ? 'Snapshot frame exceeds 1 MiB.' : 'Snapshot frame truncated.')
  const reader = FrameReader.open(data)
  if (reader.u32() !== 0x504e5347) throw new Error('Invalid snapshot magic.')
  if (reader.u16() !== 1) throw new Error('Unsupported snapshot version.')
  const flags = reader.u16()
  if (flags & ~KNOWN_FLAGS) throw new Error('Snapshot flags are not supported.')
  const hasEngine = (flags & FLAG_ENGINE) !== 0
  const hasDevice = (flags & FLAG_DEVICE) !== 0
  const hasError = (flags & FLAG_ERROR) !== 0
  const sampleRate = reader.u32()
  const frame = reader.i64()
  const revision = reader.u64()
  const masterLevel = reader.f32()
  const commandOverflows = reader.u64()
  const voiceOverflows = reader.u64()
  const invalidSamples = reader.u64()
  const recordingStartFrame = reader.i64()
  const recordedFrames = reader.u64()
  const recordingDroppedFrames = reader.u64()
  const latencyFrames = reader.u32()
  const workerThreads = reader.u32()
  const renderAheadTracks = reader.u32()
  const renderAheadResyncs = reader.u64()
  const midiDropped = reader.u64()
  const processing = reader.u8()
  const ahead = reader.u8()
  if (reader.u16() !== 0) throw new Error('Snapshot header is not supported.')
  if (processing !== PROCESSING_AUTO && processing > 16) throw new Error('Snapshot processing thread count is out of range.')
  if (ahead > 2) throw new Error('Snapshot render-ahead mode is out of range.')
  const ready = (flags & FLAG_READY) !== 0
  const playing = (flags & FLAG_PLAYING) !== 0
  const recording = (flags & FLAG_RECORDING) !== 0
  if (!hasEngine && (ready || playing || recording || (flags & FLAG_RUST) || revision || commandOverflows || voiceOverflows || invalidSamples || recordingStartFrame || recordedFrames || recordingDroppedFrames || latencyFrames || workerThreads || renderAheadTracks || renderAheadResyncs))
    throw new Error('Snapshot engine fields require an engine.')
  const seen = [false, false, false, false, false, false, false]
  const levels: Record<string, number> = {}
  const dynamics: Record<string, { input: number; gain: number }> = {}
  const midi: { source: string; data: number[]; frame: number | null }[] = []
  const missing: string[] = []
  let error: string | undefined
  let device: Record<string, unknown> | undefined
  let levelCount = 0
  while (!reader.done()) {
    const tag = reader.u8()
    if (tag < SECTION_LEVELS || tag > SECTION_DEVICE || seen[tag]) throw new Error('Snapshot section is invalid.')
    seen[tag] = true
    const payload = reader.take(reader.u32())
    if (tag === SECTION_LEVELS) {
      const count = payload.u16()
      if (count > MAX_TRACKS) throw new Error('Snapshot track count is too large.')
      for (let i = 0; i < count; i++) levels[payload.str(MAX_ID_BYTES, false)] = payload.f32()
      levelCount = count
    } else if (tag === SECTION_DYNAMICS) {
      const count = payload.u16()
      if (count > MAX_DYNAMICS) throw new Error('Snapshot dynamics count is too large.')
      for (let i = 0; i < count; i++) { const id = payload.str(MAX_ID_BYTES, false); dynamics[id] = { input: payload.f32(), gain: payload.f32() } }
    } else if (tag === SECTION_MIDI) {
      const count = payload.u16()
      if (count > MAX_MIDI) throw new Error('Snapshot MIDI count is too large.')
      for (let i = 0; i < count; i++) {
        const source = payload.str(MAX_ID_BYTES, false)
        const status = payload.u8(), data1 = payload.u8(), data2 = payload.u8(), mark = payload.u8()
        if (mark > 1) throw new Error('Snapshot MIDI flags are not supported.')
        const at = payload.i64()
        if (mark === 0 && at !== 0) throw new Error('Snapshot MIDI frame does not match its flag.')
        midi.push({ source, data: [status, data1, data2], frame: mark ? at : null })
      }
    } else if (tag === SECTION_MISSING) {
      const count = payload.u16()
      if (count > MAX_TRACKS) throw new Error('Snapshot track count is too large.')
      for (let i = 0; i < count; i++) missing.push(payload.str(MAX_ID_BYTES, false))
    } else if (tag === SECTION_ERROR) error = payload.str(MAX_ERROR_BYTES, false)
    else device = readDevice(payload)
    if (!payload.done()) throw new Error('Snapshot section has trailing bytes.')
  }
  if (!seen[SECTION_LEVELS] || !seen[SECTION_MIDI]) throw new Error('Snapshot frame is missing a section.')
  if (seen[SECTION_DYNAMICS] !== hasEngine || seen[SECTION_MISSING] !== hasEngine) throw new Error('Snapshot engine section does not match its flag.')
  if (seen[SECTION_ERROR] !== hasError || seen[SECTION_DEVICE] !== hasDevice) throw new Error('Snapshot section does not match its flag.')
  if (!hasEngine && levelCount) throw new Error('Snapshot engine fields require an engine.')
  const result: Record<string, unknown> = {
    type: 'state', ready, playing, frame, sampleRate, masterLevel, levels, testClock: (flags & FLAG_TEST_CLOCK) !== 0,
    processingThreads: processing === PROCESSING_AUTO ? 'auto' : processing,
    renderAhead: ahead === 0 ? 'off' : ahead === 1 ? 'normal' : 'high',
    midi,
  }
  if (midiDropped) result.midiDropped = midiDropped
  if (error !== undefined) result.error = error
  if (device) result.device = device
  if (hasEngine) Object.assign(result, {
    revision, recording, recordingStartFrame, recordedFrames, recordingDroppedFrames, latencyFrames, commandOverflows, voiceOverflows, invalidSamples,
    workerThreads, renderAheadTracks, renderAheadResyncs, rustEngine: (flags & FLAG_RUST) !== 0, dynamics, tracksMissingInput: missing,
  })
  return result
}

/** `0x1E`, int64 id, uint32 byte length, then the frame. A short buffer is `partial`, not an error. */
export function peekSnapshotResponse(buffer: Uint8Array): SnapshotPeek {
  if (buffer.length === 0 || buffer[0] !== SNAPSHOT_RESPONSE_MARK) return { status: 'invalid' }
  if (buffer.length < SNAPSHOT_ENVELOPE_BYTES) return { status: 'partial' }
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength)
  const id = view.getBigInt64(1, true)
  if (id < 0n || id > MAX_SAFE) return { status: 'invalid' }
  const size = view.getUint32(9, true)
  if (size < SNAPSHOT_HEADER_BYTES || size > MAX_SNAPSHOT_BYTES) return { status: 'invalid' }
  const consumed = SNAPSHOT_ENVELOPE_BYTES + size
  if (buffer.length < consumed) return { status: 'partial' }
  return { status: 'ok', id: Number(id), frame: buffer.subarray(SNAPSHOT_ENVELOPE_BYTES, consumed), consumed }
}

export function writeSnapshotEnvelope(id: number, frame: Uint8Array): Uint8Array {
  if (!Number.isSafeInteger(id) || id < 0) throw new Error('Invalid snapshot id.')
  if (frame.byteLength < SNAPSHOT_HEADER_BYTES || frame.byteLength > MAX_SNAPSHOT_BYTES) throw new Error('Snapshot frame exceeds 1 MiB.')
  const out = new Uint8Array(SNAPSHOT_ENVELOPE_BYTES + frame.byteLength)
  const view = new DataView(out.buffer)
  out[0] = SNAPSHOT_RESPONSE_MARK
  view.setBigInt64(1, BigInt(id), true)
  view.setUint32(9, frame.byteLength, true)
  out.set(frame, SNAPSHOT_ENVELOPE_BYTES)
  return out
}
