import { describe, expect, it } from 'vitest'
import { createEmptyProject, createTrack } from '../core/project'
import { canPlayInstrument, instrumentUnavailableReason, unsupportedNativeInstruments } from './instrumentSupport'
import type { AudioEngine } from '../core/types'
import type { WavetableBridgeStatus, WavetableNativeBridge } from '../devices/wavetable-synth/bridge'

function fixture() {
  const track = createTrack('instrument', 'wavetable')
  track.clips = [{ id: 'phrase', kind: 'midi', name: 'Phrase', startBeat: 0, lengthBeats: 4, gain: 1, notes: [{ id: 'note', start: 0, duration: 1, pitch: 60, velocity: 0.8 }] }]
  return { ...createEmptyProject(), tracks: [track] }
}

describe('native instrument availability', () => {
  it('follows the desktop host handshake for IEUM WAVE', () => {
    let status: WavetableBridgeStatus = { available: false, reason: '네이티브 오디오 엔진을 연결하는 중' }
    const wavetable = { protocolVersion: 1, getStatus: () => status } as unknown as WavetableNativeBridge
    const engine = { kind: 'native', wavetable } as unknown as AudioEngine
    expect(canPlayInstrument(engine, 'wavetable')).toBe(false)
    expect(instrumentUnavailableReason(engine, 'wavetable')).toBe('네이티브 오디오 엔진을 연결하는 중')
    expect(canPlayInstrument(engine, 'keys')).toBe(true)
    status = { available: true }
    expect(canPlayInstrument(engine, 'wavetable')).toBe(true)
    expect(instrumentUnavailableReason(engine, 'wavetable')).toBe('')
    expect(canPlayInstrument({ kind: 'native' } as unknown as AudioEngine, 'wavetable')).toBe(false)
  })

  it('lets empty, muted, disabled or excluded tracks coexist with other instruments', () => {
    const project = fixture()
    expect(unsupportedNativeInstruments(project)).toEqual(['IEUM WAVE'])
    for (const patch of [{ mute: true }, { enabled: false }, { volume: 0 }, { clips: [] }]) {
      expect(unsupportedNativeInstruments({ ...project, tracks: [{ ...project.tracks[0], ...patch }] })).toEqual([])
    }
    expect(unsupportedNativeInstruments({ ...project, tracks: [...project.tracks, { ...createTrack('instrument', 'keys'), solo: true }] })).toEqual([])
  })

  it('uses the visible playback window and note limits, including delayed repetitions and velocity offsets', () => {
    const project = fixture()
    const track = project.tracks[0], clip = track.clips[0]
    if (clip.kind !== 'midi') throw new Error('MIDI fixture expected')
    const checked = (patch: Partial<typeof track>) => unsupportedNativeInstruments({ ...project, tracks: [{ ...track, ...patch }] })
    expect(checked({ clips: [{ ...clip, sourceOffsetBeats: 2 }] })).toEqual([])
    expect(checked({ keyLimit: [72, 127] })).toEqual([])
    expect(checked({ clips: [{ ...clip, startBeat: project.lengthBeats }] })).toEqual([])
    expect(checked({ delayTicks: -1920, clips: [{ ...clip, lengthBeats: 1 }] })).toEqual([])
    expect(checked({ delayTicks: -1920, clips: [{ ...clip, lengthBeats: 1, loop: true, loopLengthBeats: 4 }] })).toEqual(['IEUM WAVE'])
    expect(checked({ velocityOffset: 20, clips: [{ ...clip, notes: [{ ...clip.notes[0], velocity: 0 }] }] })).toEqual(['IEUM WAVE'])
    expect(unsupportedNativeInstruments({ ...project, masterVolume: 0 })).toEqual([])
  })
})
