import { describe, expect, it } from 'vitest'
import { decodeSnapshotFrame, encodeSnapshotFrame, peekSnapshotResponse, writeSnapshotEnvelope, type SnapshotFrame } from './snapshotFrame'

const rich = (): SnapshotFrame => ({
  hasEngine: true, ready: true, playing: true, testClock: true, rustEngine: true,
  sampleRate: 44100, frame: -2, revision: Number.MAX_SAFE_INTEGER, masterLevel: 0.5,
  commandOverflows: 1, voiceOverflows: 2, invalidSamples: 3, recordingStartFrame: 10,
  recordedFrames: 11, recordingDroppedFrames: 12, latencyFrames: 13, workerThreads: 2,
  renderAheadTracks: 4, renderAheadResyncs: 5, midiDropped: 6,
  processingThreads: 4, renderAhead: 'high',
  levels: [{ id: 'drums', peak: 0.5 }],
  dynamics: [{ id: 'comp', input: 0.25, gain: 1 }],
  midi: [
    { source: 'keys', status: 0x90, data1: 60, data2: 100, frame: -3 },
    { source: 'keys', status: 0x80, data1: 60, data2: 0, frame: null },
  ],
  tracksMissingInput: ['mic'],
  error: '오류',
  hasDevice: true,
  device: {
    configured: true, running: true, needsReconfigure: false, resampling: true, bufferAdjusted: true, recovering: false, suspended: false,
    directMonitoring: true, testClock: true, backend: 'coreaudio', inputDeviceId: 'in', outputDeviceId: 'out', name: '인터페이스', error: '',
    errorCode: 'DEVICE_LOST', sampleRate: 48000, bufferFrames: 128, inputChannels: 2, outputChannels: 2, inputChannelOffset: 0, outputChannelOffset: 2,
    inputDeviceSampleRate: 48000, outputDeviceSampleRate: 44100, inputLatencyFrames: 0, outputLatencyFrames: null, underruns: 3, overloads: 4,
    lastCallbackLoad: 0.25, recoveries: 1, clockSource: 0, inputChannelList: [0, 2], inputNames: ['Mic', 'Hi-Z'], outputNames: ['L', 'R'],
  },
})

describe('snapshot frame', () => {
  it('matches the C++ encoder byte for byte on the rich frame', () => {
    const expected = '47534e500100fb0044ac0000feffffffffffffffffffffffffff1f000000003f0100000000000000020000000000000003000000000000000a000000000000000b000000000000000c000000000000000d00000002000000040000000500000000000000060000000000000004020000010d000000010005006472756d730000003f021000000001000400636f6d700000803e0000803f0326000000020004006b657973903c6401fdffffffffffffff04006b657973803c000000000000000000000407000000010003006d696305080000000600ec98a4eba59806a10000009b1d000080bb0000800000000200000002000000000000000200000080bb000044ac00000000000000000000030000000000000004000000000000000000803e010000000000000000000000020002000200000000000000020000000900636f7265617564696f0200696e03006f75740f00ec9db8ed84b0ed8e98ec9db4ec8aa400000b004445564943455f4c4f535403004d6963040048692d5a01004c010052'
    expect(Buffer.from(encodeSnapshotFrame(rich())).toString('hex')).toBe(expected)
  })

  it('writes the idle poll as the documented little-endian header', () => {
    const frame = encodeSnapshotFrame({})
    expect(frame.length).toBe(126)
    expect([...frame.subarray(0, 12)]).toEqual([0x47, 0x53, 0x4e, 0x50, 1, 0, 0, 0, 0x80, 0xbb, 0, 0])
    expect(frame.subarray(12, 108).every(byte => byte === 0)).toBe(true)
    expect([...frame.subarray(108)]).toEqual([0xff, 0, 0, 0, 1, 2, 0, 0, 0, 0, 0, 3, 2, 0, 0, 0, 0, 0])
    expect(decodeSnapshotFrame(frame)).toEqual({
      type: 'state', ready: false, playing: false, frame: 0, sampleRate: 48000, masterLevel: 0, levels: {},
      testClock: false, processingThreads: 'auto', renderAhead: 'off', midi: [],
    })
  })

  it('round-trips engine, device, MIDI and UTF-8 fields, including an unaligned view', () => {
    const frame = encodeSnapshotFrame(rich())
    const padded = new Uint8Array(frame.byteLength + 1)
    padded.set(frame, 1)
    expect(decodeSnapshotFrame(padded.subarray(1))).toEqual(decodeSnapshotFrame(frame))
    expect(decodeSnapshotFrame(frame)).toMatchObject({
      type: 'state', ready: true, playing: true, recording: false, testClock: true, rustEngine: true,
      sampleRate: 44100, frame: -2, revision: Number.MAX_SAFE_INTEGER, masterLevel: 0.5,
      commandOverflows: 1, voiceOverflows: 2, invalidSamples: 3, recordingStartFrame: 10, recordedFrames: 11,
      recordingDroppedFrames: 12, latencyFrames: 13, workerThreads: 2, renderAheadTracks: 4, renderAheadResyncs: 5,
      midiDropped: 6, processingThreads: 4, renderAhead: 'high', levels: { drums: 0.5 },
      dynamics: { comp: { input: 0.25, gain: 1 } }, tracksMissingInput: ['mic'], error: '오류',
      midi: [
        { source: 'keys', data: [0x90, 60, 100], frame: -3 },
        { source: 'keys', data: [0x80, 60, 0], frame: null },
      ],
      device: {
        configured: true, running: true, resampling: true, bufferAdjusted: true, directMonitoring: true, testClock: true,
        backend: 'coreaudio', inputName: '인터페이스', outputName: '인터페이스', errorCode: 'DEVICE_LOST',
        inputLatencyFrames: 0, outputLatencyFrames: null, clockSource: 0, underruns: 3, overloads: 4, lastCallbackLoad: 0.25,
        inputChannelList: [0, 2], inputNames: ['Mic', 'Hi-Z'], outputNames: ['L', 'R'], outputChannelOffset: 2,
      },
    })
  })

  it('rejects truncated, trailing, oversize, non-finite and out-of-range frames', () => {
    const frame = encodeSnapshotFrame(rich())
    expect(() => decodeSnapshotFrame(frame.subarray(0, frame.byteLength - 1))).toThrow(/truncated/)
    const extra = new Uint8Array(frame.byteLength + 1)
    extra.set(frame)
    expect(() => decodeSnapshotFrame(extra)).toThrow(/trailing|section|invalid/i)
    const bad = new Uint8Array(frame)
    bad[0] = 0
    expect(() => decodeSnapshotFrame(bad)).toThrow(/magic/)
    bad.set(frame)
    bad[4] = 2
    expect(() => decodeSnapshotFrame(bad)).toThrow(/version/)
    expect(decodeSnapshotFrame(encodeSnapshotFrame({ masterLevel: Number.NaN })).masterLevel).toBe(0)
    expect(() => encodeSnapshotFrame({ hasEngine: true, levels: Array.from({ length: 257 }, (_, i) => ({ id: `t${i}`, peak: 0 })) })).toThrow(/too large/)
    expect(() => encodeSnapshotFrame({ revision: Number.MAX_SAFE_INTEGER + 2 })).toThrow(/range|engine/)
    expect(() => encodeSnapshotFrame({ levels: [{ id: 'a\0b', peak: 0 }], hasEngine: true })).toThrow(/string/)
    const text = encodeSnapshotFrame({ error: 'abc' })
    const at = text.indexOf(0x61)
    text[at] = 0xff
    expect(() => decodeSnapshotFrame(text)).toThrow(/string/)
  })

  it('reads a snapshot envelope only when the declared bytes have arrived', () => {
    const frame = encodeSnapshotFrame({})
    const packet = writeSnapshotEnvelope(7, frame)
    expect(packet[0]).toBe(0x1e)
    expect(peekSnapshotResponse(packet.subarray(0, 10))).toEqual({ status: 'partial' })
    expect(peekSnapshotResponse(packet)).toMatchObject({ status: 'ok', id: 7, consumed: packet.byteLength })
    const huge = new Uint8Array(13)
    huge[0] = 0x1e
    new DataView(huge.buffer).setUint32(9, 0xffffffff, true)
    expect(peekSnapshotResponse(huge)).toEqual({ status: 'invalid' })
    const negative = new Uint8Array(packet)
    new DataView(negative.buffer).setBigInt64(1, -1n, true)
    expect(peekSnapshotResponse(negative)).toEqual({ status: 'invalid' })
  })
})
