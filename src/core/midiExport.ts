import { instrumentDef, isInstrumentId } from './instruments'
import { clipOccurrences, isTrackEnabled, playbackControllers, playbackNotes, playbackSustain, type PlaybackController } from './playback'
import { DEFAULT_BEND_RANGE, bendRangeOf, controllerNumber } from './controllers'
import { DomainError } from './commands'
import { MIN_CLIP_BEATS, trimClipStart } from './project'
import type { Clip, Project, Track } from './types'
import { tempoMapOf, tempoStepsForExport } from './tempoMap'
import { meterEventsForExport, meterMapOf } from './meterMap'

/**
 * Standard MIDI File (Type 1, 960 PPQ) of every MIDI region as it plays: loops expanded, region quantize,
 * transpose, velocity and delay applied, the sustain pedal kept as CC64 controller events (never baked into
 * note lengths), controller lanes as CC / pitch bend / channel pressure / program change events with the chase at
 * each region start and the reset at each region end (docs/MIDI_CONTROLLERS.md), and a region's pitch-bend range as
 * RPN 0. One MTrk per instrument track with MIDI; kits use channel 10. docs/SUSTAIN_PEDAL.md.
 */
export const MIDI_EXPORT_PPQ = 960

const MELODIC_CHANNELS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 10, 11, 12, 13, 14, 15]

interface TimedEvent { tick: number; order: number; bytes: number[] }

/** Wire bytes of one controller event on `channel`. */
export function controllerBytes(event: Pick<PlaybackController, 'key' | 'value'>, channel: number): number[] {
  if (event.key === 'pitchBend') { const raw = Math.max(0, Math.min(16383, event.value + 8192)); return [0xe0 | channel, raw & 0x7f, raw >> 7] }
  if (event.key === 'aftertouch') return [0xd0 | channel, event.value & 0x7f]
  if (event.key === 'program') return [0xc0 | channel, event.value & 0x7f]
  return [0xb0 | channel, controllerNumber(event.key), event.value & 0x7f]
}

/** RPN 0 (pitch-bend sensitivity) data entry, closed with the null RPN. */
export const bendRangeBytes = (channel: number, semitones: number): number[][] =>
  [[0xb0 | channel, 101, 0], [0xb0 | channel, 100, 0], [0xb0 | channel, 6, semitones], [0xb0 | channel, 38, 0], [0xb0 | channel, 101, 127], [0xb0 | channel, 100, 127]]

function variable(value: number): number[] {
  const bytes = [value & 0x7f]
  while ((value >>= 7) > 0) bytes.unshift((value & 0x7f) | 0x80)
  return bytes
}
const text = (value: string): number[] => Array.from(new TextEncoder().encode(value.slice(0, 120)))
const chunk = (id: string, body: number[]): number[] => [...Array.from(id, c => c.charCodeAt(0)), (body.length >>> 24) & 255, (body.length >>> 16) & 255, (body.length >>> 8) & 255, body.length & 255, ...body]

function trackChunk(events: TimedEvent[]): number[] {
  // Same tick: region-end resets, the bend range, program, controllers and pedal (a pedal-down catches a note-off at
  // that tick, like playback), then offs, then ons.
  events.sort((a, b) => a.tick - b.tick || a.order - b.order)
  const body: number[] = []
  let last = 0
  for (const event of events) { body.push(...variable(event.tick - last), ...event.bytes); last = event.tick }
  body.push(0, 0xff, 0x2f, 0)
  return chunk('MTrk', body)
}

export function writeMidiFile(project: Project, tracks: readonly Track[] = project.tracks): Uint8Array<ArrayBuffer> {
  const tick = (beat: number) => Math.max(0, Math.round(beat * MIDI_EXPORT_PPQ))
  // The tempo map as SMF tempo events; ramps become 32nd-note steps (docs/TEMPO_MAP.md).
  const tempos = tempoStepsForExport(tempoMapOf(project), MIDI_EXPORT_PPQ).map(({ tick, microseconds }): TimedEvent =>
    ({ tick, order: 1, bytes: [0xff, 0x51, 3, (microseconds >> 16) & 255, (microseconds >> 8) & 255, microseconds & 255] }))
  const conductor = trackChunk([
    { tick: 0, order: 0, bytes: [0xff, 0x03, ...variable(text(project.name).length), ...text(project.name)] },
    ...tempos,
    // One FF 58 per time-signature change, on its bar line (docs/METER_MAP.md).
    ...meterEventsForExport(meterMapOf(project), MIDI_EXPORT_PPQ).map(({ tick, numerator, denominatorPower, clocksPerClick }): TimedEvent =>
      ({ tick, order: 2, bytes: [0xff, 0x58, 4, numerator, denominatorPower, clocksPerClick, 8] })),
  ])
  const chunks: number[][] = [conductor]
  let melodic = 0
  for (const track of tracks) {
    if (track.kind !== 'instrument' || !isTrackEnabled(track) || !track.clips.some(clip => clip.kind === 'midi' && !clip.mute)) continue
    const kit = isInstrumentId(track.instrument) && instrumentDef(track.instrument).isKit
    const channel = kit ? 9 : MELODIC_CHANNELS[melodic++ % MELODIC_CHANNELS.length]
    const events: TimedEvent[] = [{ tick: 0, order: 0, bytes: [0xff, 0x03, ...variable(text(track.name).length), ...text(track.name)] }]
    for (const clip of track.clips) {
      if (clip.kind !== 'midi' || clip.mute) continue
      for (const occurrence of clipOccurrences(track, clip, project.lengthBeats)) {
        for (const event of playbackSustain(track, clip, occurrence)) events.push({ tick: tick(event.beat), order: 1, bytes: [0xb0 | channel, 64, event.value] })
        const controllers = playbackControllers(track, clip, occurrence)
        if (clip.bendRange !== undefined && bendRangeOf(clip) !== DEFAULT_BEND_RANGE && controllers.some(event => event.key === 'pitchBend')) {
          for (const bytes of bendRangeBytes(channel, bendRangeOf(clip))) events.push({ tick: tick(occurrence.start + (clip.delayTicks ?? 0) / MIDI_EXPORT_PPQ + (track.delayTicks ?? 0) / MIDI_EXPORT_PPQ), order: 0.3, bytes })
        }
        for (const event of controllers) events.push({ tick: tick(event.beat), order: event.reset ? 0.1 : event.key === 'program' ? 0.5 : 1, bytes: controllerBytes(event, channel) })
        for (const note of playbackNotes(track, { ...clip, gain: 1 }, occurrence, false)) {
          const velocity = Math.max(1, Math.min(127, Math.round(note.velocity * 127)))
          const on = tick(note.start), off = Math.max(on + 1, tick(note.end))
          events.push({ tick: on, order: 3, bytes: [0x90 | channel, note.pitch, velocity] }, { tick: off, order: 2, bytes: [0x80 | channel, note.pitch, 0] })
        }
      }
    }
    chunks.push(trackChunk(events))
  }
  if (chunks.length === 1) throw new Error('내보낼 MIDI 리전이 없습니다.')
  const header = chunk('MThd', [0, 1, (chunks.length >> 8) & 255, chunks.length & 255, (MIDI_EXPORT_PPQ >> 8) & 255, MIDI_EXPORT_PPQ & 255])
  return new Uint8Array([...header, ...chunks.flat()])
}

/** Bridge responses must stay under the 512 KiB loopback limit after base64 expansion. */
export const MAX_MIDI_EXPORT_BRIDGE_BYTES = 300_000

export interface MidiExportSelection {
  trackIds?: readonly string[]
  clipIds?: readonly string[]
  range?: { startBeat: number; endBeat: number }
}

function uniqueIds(ids: readonly string[] | undefined, label: string): string[] | undefined {
  if (!ids) return undefined
  if (!ids.length || ids.length > 512) throw new DomainError('INVALID_ARGUMENT', `${label}는 1–512개여야 합니다.`)
  if (new Set(ids).size !== ids.length) throw new DomainError('INVALID_ARGUMENT', `${label}에 중복이 있습니다.`)
  return [...ids]
}

function clipForRange(clip: Clip, rangeStart: number, rangeEnd: number, bpm: number): Clip | null {
  const window = rangeEnd - rangeStart
  let shifted: Clip = { ...clip, startBeat: clip.startBeat - rangeStart }
  const loopSpan = shifted.loop ? shifted.loopLengthBeats ?? window : shifted.lengthBeats
  if (shifted.startBeat + loopSpan <= 1e-9 || shifted.startBeat >= window - 1e-9) return null
  if (shifted.startBeat < 0) shifted = trimClipStart(shifted, 0, bpm)
  if (shifted.startBeat + shifted.lengthBeats > window) {
    const lengthBeats = Math.max(MIN_CLIP_BEATS, window - shifted.startBeat)
    if (!(lengthBeats > 0)) return null
    shifted = { ...shifted, lengthBeats }
  }
  if (shifted.loop) {
    const cap = window - shifted.startBeat
    if (cap <= shifted.lengthBeats + 1e-9) {
      const { loop: _loop, loopLengthBeats: _span, ...rest } = shifted
      shifted = rest
    } else shifted = { ...shifted, loopLengthBeats: Math.min(shifted.loopLengthBeats ?? cap, cap) }
  }
  return shifted.lengthBeats + 1e-9 < MIN_CLIP_BEATS ? null : shifted
}

/** A project slice whose playback matches the requested tracks, clips, and beat range. Explicit ids include muted clips and disabled tracks. */
export function selectMidiExport(project: Project, selection: MidiExportSelection = {}): Project {
  const trackIds = uniqueIds(selection.trackIds, 'trackIds')
  const clipIds = uniqueIds(selection.clipIds, 'clipIds')
  const range = selection.range
  if (range && !(range.endBeat > range.startBeat)) throw new DomainError('INVALID_ARGUMENT', 'range.endBeat는 startBeat보다 커야 합니다.', range)
  const wantedTracks = trackIds ? new Set(trackIds) : undefined
  const wantedClips = clipIds ? new Set(clipIds) : undefined
  if (wantedTracks) {
    const known = new Set(project.tracks.map(track => track.id))
    for (const id of wantedTracks) if (!known.has(id)) throw new DomainError('NOT_FOUND', '트랙을 찾을 수 없습니다.', { trackId: id })
  }
  if (wantedClips) {
    const known = new Set(project.tracks.flatMap(track => track.clips.map(clip => clip.id)))
    for (const id of wantedClips) if (!known.has(id)) throw new DomainError('NOT_FOUND', '리전을 찾을 수 없습니다.', { clipId: id })
  }
  let tracks = project.tracks.filter(track => !wantedTracks || wantedTracks.has(track.id)).map(track => {
    let clips = wantedClips ? track.clips.filter(clip => wantedClips.has(clip.id)) : track.clips
    if (range) clips = clips.flatMap(clip => {
      const sliced = clipForRange(clip, range.startBeat, range.endBeat, project.bpm)
      return sliced ? [sliced] : []
    })
    if (wantedClips) clips = clips.map(clip => clip.mute ? { ...clip, mute: false } : clip)
    const explicit = Boolean(wantedTracks || wantedClips)
    return explicit ? { ...track, enabled: true, clips } : { ...track, clips }
  }).filter(track => !wantedClips || track.clips.length > 0)
  if (wantedTracks && wantedClips) {
    const found = new Set(tracks.flatMap(track => track.clips.map(clip => clip.id)))
    for (const id of wantedClips) if (!found.has(id)) throw new DomainError('NOT_FOUND', '리전이 지정한 트랙에 없습니다.', { clipId: id })
  }
  return { ...project, ...(range ? { lengthBeats: range.endBeat - range.startBeat } : {}), tracks }
}

export function exportProjectMidi(project: Project, tracks: readonly Track[] = project.tracks): { bytes: Uint8Array<ArrayBuffer>; trackCount: number; noteCount: number } {
  let noteCount = 0
  let trackCount = 0
  for (const track of tracks) {
    if (track.kind !== 'instrument' || !isTrackEnabled(track)) continue
    let notes = 0
    for (const clip of track.clips) {
      if (clip.kind !== 'midi' || clip.mute) continue
      for (const occurrence of clipOccurrences(track, clip, project.lengthBeats)) notes += playbackNotes(track, { ...clip, gain: 1 }, occurrence, false).length
    }
    if (notes) { trackCount += 1; noteCount += notes }
  }
  const bytes = writeMidiFile(project, tracks)
  return { bytes, trackCount, noteCount }
}

export function midiBytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000))
  }
  return btoa(binary)
}
