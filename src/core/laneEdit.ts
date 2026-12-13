import { COMMAND_LIMITS, DomainError, type BeatRange, type LaneMode, type LanePoint, type NoteFilter, type NoteInput, type PedalPress } from './commands'
import { DEFAULT_BEND_RANGE, MAX_BEND_RANGE, normalizeController, pruneController, withController } from './controllers'
import { meterMapOf } from './meterMap'
import { normalizeSustain } from './sustain'
import type { ControllerKey, ControllerPoint, MidiClip, MidiNote, Project, SustainEvent } from './types'

const EPSILON = 1e-9
/** One MIDI tick at 960 PPQ, so a bar or chord can lift before the next press at the same beat. */
const TICK = 1 / 960
/** Notes that start within a 1/64 note belong to one chord for `lane.pedal` pattern perChord. */
export const CHORD_WINDOW_BEATS = 1 / 64

function samePoints(a: readonly { beat: number; value: number }[], b: readonly { beat: number; value: number }[]): boolean {
  return a.length === b.length && a.every((point, index) => Math.abs(point.beat - b[index].beat) < EPSILON && point.value === b[index].value)
}

function rangeOrThrow(range: BeatRange | undefined, path = 'range'): BeatRange {
  if (!range) throw new DomainError('INVALID_ARGUMENT', 'replaceRange에는 range.startBeat와 range.endBeat가 필요합니다.')
  if (!(range.endBeat > range.startBeat)) throw new DomainError('INVALID_ARGUMENT', `${path}.endBeat는 startBeat보다 커야 합니다.`, { startBeat: range.startBeat, endBeat: range.endBeat })
  return range
}

function pointsInRange(points: readonly LanePoint[], range: BeatRange): LanePoint[] {
  return points.filter(point => point.beat >= range.startBeat - EPSILON && point.beat < range.endBeat - EPSILON)
}

/** Replace, merge, or rewrite one controller lane. Returns the same clip when the stored lane does not change. */
export function applyControllerLane(clip: MidiClip, key: ControllerKey, mode: LaneMode, points: readonly LanePoint[], range?: BeatRange): MidiClip {
  const existing = clip.controllers?.[key] ?? []
  let next: ControllerPoint[]
  if (mode === 'replace') next = pruneController(normalizeController(key, points))
  else if (mode === 'merge') next = pruneController(normalizeController(key, [...existing, ...points]))
  else {
    const window = rangeOrThrow(range)
    const outside = points.filter(point => point.beat < window.startBeat - EPSILON || point.beat >= window.endBeat - EPSILON)
    if (outside.length) throw new DomainError('INVALID_ARGUMENT', 'replaceRange의 포인트는 range 안에 있어야 합니다.', { lane: key })
    const kept = existing.filter(point => point.beat < window.startBeat - EPSILON || point.beat >= window.endBeat - EPSILON)
    next = pruneController(normalizeController(key, [...kept, ...pointsInRange(points, window)]))
  }
  if (samePoints(next, existing)) return clip
  return withController(clip, key, next)
}

/** Same rules as controller lanes, stored on MidiClip.sustain. `clip.setSustain` is replace mode. */
export function applySustainLane(clip: MidiClip, mode: LaneMode, events: readonly SustainEvent[], range?: BeatRange): MidiClip {
  const existing = clip.sustain ?? []
  let next: SustainEvent[]
  if (mode === 'replace') next = normalizeSustain(events)
  else if (mode === 'merge') next = normalizeSustain([...existing, ...events])
  else {
    const window = rangeOrThrow(range)
    const outside = events.filter(event => event.beat < window.startBeat - EPSILON || event.beat >= window.endBeat - EPSILON)
    if (outside.length) throw new DomainError('INVALID_ARGUMENT', 'replaceRange의 서스테인 이벤트는 range 안에 있어야 합니다.')
    const kept = existing.filter(event => event.beat < window.startBeat - EPSILON || event.beat >= window.endBeat - EPSILON)
    next = normalizeSustain([...kept, ...events.filter(event => event.beat >= window.startBeat - EPSILON && event.beat < window.endBeat - EPSILON)])
  }
  if (samePoints(next, existing)) return clip
  const { sustain: _sustain, ...rest } = clip
  return next.length ? { ...rest, sustain: next } : rest
}

/** Overlapping presses keep the deepest value. A following press wins at the shared boundary. */
export function pressesToSustain(presses: readonly PedalPress[]): SustainEvent[] {
  const points: { beat: number; on: boolean; depth: number; index: number }[] = []
  presses.forEach((press, index) => {
    points.push({ beat: press.startBeat, on: true, depth: press.depth ?? 127, index })
    points.push({ beat: press.endBeat, on: false, depth: press.depth ?? 127, index })
  })
  points.sort((a, b) => a.beat - b.beat || Number(a.on) - Number(b.on) || a.index - b.index)
  const active = new Map<number, number>()
  let current = 0
  let lastBeat = Number.NaN
  const events: SustainEvent[] = []
  const flush = (beat: number) => {
    const depth = active.size ? Math.max(...active.values()) : 0
    if (depth !== current && Number.isFinite(beat)) {
      events.push({ beat, value: depth })
      current = depth
    }
  }
  for (const point of points) {
    if (point.beat !== lastBeat) flush(lastBeat)
    if (point.on) active.set(point.index, point.depth)
    else active.delete(point.index)
    lastBeat = point.beat
  }
  flush(lastBeat)
  return normalizeSustain(events)
}

function sourceWindow(clip: MidiClip, range?: BeatRange): { from: number; to: number } {
  const offset = clip.sourceOffsetBeats ?? 0
  const visibleEnd = offset + clip.lengthBeats
  const from = range ? Math.max(offset, range.startBeat) : offset
  const to = range ? Math.min(visibleEnd, range.endBeat) : visibleEnd
  return { from, to }
}

function liftBefore(start: number, end: number): number {
  return Math.max(start + TICK, end - TICK)
}

/** Pedal down on each bar line inside the clip (or range), released one tick before the next bar. */
export function pedalPerBar(clip: MidiClip, project: Project, range?: BeatRange): SustainEvent[] {
  const { from, to } = sourceWindow(clip, range)
  if (!(to > from + EPSILON)) return []
  const offset = clip.sourceOffsetBeats ?? 0
  const projectFrom = clip.startBeat + (from - offset)
  const projectTo = clip.startBeat + (to - offset)
  const map = meterMapOf(project)
  const events: SustainEvent[] = []
  let barBeat = map.barStart(projectFrom)
  for (let guard = 0; guard < 100_000 && barBeat < projectTo - EPSILON; guard += 1) {
    const next = map.nextBarStart(barBeat)
    if (!(next > barBeat + EPSILON)) break
    const start = Math.max(barBeat, projectFrom)
    const end = Math.min(next, projectTo)
    if (end - start > TICK) {
      const sourceStart = start - clip.startBeat + offset
      const sourceEnd = end - clip.startBeat + offset
      events.push({ beat: sourceStart, value: 127 }, { beat: liftBefore(sourceStart, sourceEnd), value: 0 })
    }
    barBeat = next
  }
  return normalizeSustain(events)
}

/** One press per group of notes that start together, held until the chord ends or the next chord. */
export function pedalPerChord(clip: MidiClip, range?: BeatRange): SustainEvent[] {
  const { from, to } = sourceWindow(clip, range)
  const notes = [...clip.notes].filter(note => note.start >= from - EPSILON && note.start < to - EPSILON).sort((a, b) => a.start - b.start || a.pitch - b.pitch)
  const groups: MidiNote[][] = []
  for (const note of notes) {
    const last = groups[groups.length - 1]
    if (!last || note.start - last[0].start > CHORD_WINDOW_BEATS) groups.push([note])
    else last.push(note)
  }
  const events: SustainEvent[] = []
  groups.forEach((group, index) => {
    const start = Math.min(...group.map(note => note.start))
    const noteEnd = Math.max(...group.map(note => note.start + note.duration))
    const next = groups[index + 1]?.[0].start
    const end = next === undefined ? Math.min(noteEnd, to) : Math.min(noteEnd, next, to)
    if (end - start > TICK) events.push({ beat: start, value: 127 }, { beat: liftBefore(start, end), value: 0 })
  })
  return normalizeSustain(events)
}

export function withBendRange(clip: MidiClip, semitones: number): MidiClip {
  if (!Number.isInteger(semitones) || semitones < 0 || semitones > MAX_BEND_RANGE) {
    throw new DomainError('INVALID_ARGUMENT', `피치 벤드 범위는 0–${MAX_BEND_RANGE} 반음입니다.`, { semitones })
  }
  const next = semitones === DEFAULT_BEND_RANGE ? undefined : semitones
  if ((clip.bendRange ?? DEFAULT_BEND_RANGE) === (next ?? DEFAULT_BEND_RANGE)) return clip
  const { bendRange: _bendRange, ...rest } = clip
  return next === undefined ? rest : { ...rest, bendRange: next }
}

export function withQuantize(clip: MidiClip, grid: number, swing: number | undefined, strength: number | undefined): MidiClip {
  const quantize = grid > 0 ? grid : undefined
  const nextSwing = swing === undefined ? clip.swing : swing === 50 ? undefined : swing
  const nextStrength = strength === undefined ? clip.qStrength : strength === 100 ? undefined : strength
  const same = (clip.quantize ?? 0) === (quantize ?? 0)
    && (clip.swing ?? 50) === (nextSwing ?? 50)
    && (clip.qStrength ?? 100) === (nextStrength ?? 100)
  if (same) return clip
  const { quantize: _quantize, swing: _swing, qStrength: _strength, ...rest } = clip
  return {
    ...rest,
    ...(quantize === undefined ? {} : { quantize }),
    ...(nextSwing === undefined ? {} : { swing: nextSwing }),
    ...(nextStrength === undefined ? {} : { qStrength: nextStrength }),
  }
}

export function addMidiNotes(clip: MidiClip, notes: readonly NoteInput[], nextId: () => string): { clip: MidiClip; noteIds: string[] } {
  if (clip.notes.length + notes.length > COMMAND_LIMITS.maxNotesPerClip) {
    throw new DomainError('LIMIT_EXCEEDED', '리전에 넣을 수 있는 음표 수를 초과했습니다.', { clipId: clip.id, limit: COMMAND_LIMITS.maxNotesPerClip })
  }
  notes.forEach((note, index) => {
    if (note.start + note.duration > clip.lengthBeats + 1e-9) {
      throw new DomainError('INVALID_ARGUMENT', '음표 끝이 리전 안에 있어야 합니다.', { clipId: clip.id, noteIndex: index, start: note.start, duration: note.duration, lengthBeats: clip.lengthBeats })
    }
  })
  const created = notes.map(note => ({ id: nextId(), pitch: note.pitch, start: note.start, duration: note.duration, velocity: note.velocity }))
  const merged = [...clip.notes, ...created].sort((a, b) => a.start - b.start || a.pitch - b.pitch || a.id.localeCompare(b.id))
  return { clip: { ...clip, notes: merged }, noteIds: created.map(note => note.id) }
}

export interface NotePatch { pitch?: number; start?: number; duration?: number; velocity?: number }

export function updateMidiNote(clip: MidiClip, noteId: string, patch: NotePatch): MidiClip {
  const index = clip.notes.findIndex(note => note.id === noteId)
  if (index < 0) throw new DomainError('NOT_FOUND', '음표를 찾을 수 없습니다.', { clipId: clip.id, noteId })
  const note = clip.notes[index]
  const next: MidiNote = {
    ...note,
    ...(patch.pitch === undefined ? {} : { pitch: patch.pitch }),
    ...(patch.start === undefined ? {} : { start: patch.start }),
    ...(patch.duration === undefined ? {} : { duration: patch.duration }),
    ...(patch.velocity === undefined ? {} : { velocity: patch.velocity }),
  }
  if (next.start + next.duration > clip.lengthBeats + 1e-9) {
    throw new DomainError('INVALID_ARGUMENT', '음표 끝이 리전 안에 있어야 합니다.', { clipId: clip.id, noteId, start: next.start, duration: next.duration, lengthBeats: clip.lengthBeats })
  }
  if (next.pitch === note.pitch && next.start === note.start && next.duration === note.duration && next.velocity === note.velocity) return clip
  const notes = clip.notes.slice()
  notes[index] = next
  return { ...clip, notes }
}

function matchesFilter(note: MidiNote, filter: NoteFilter): boolean {
  if (filter.pitchRange && (note.pitch < filter.pitchRange.min || note.pitch > filter.pitchRange.max)) return false
  if (filter.beatRange && (note.start < filter.beatRange.startBeat - EPSILON || note.start >= filter.beatRange.endBeat - EPSILON)) return false
  return true
}

export function deleteMidiNotes(clip: MidiClip, noteIds: readonly string[] | undefined, filter: NoteFilter | undefined): { clip: MidiClip; deleted: number } {
  const idSet = noteIds ? new Set(noteIds) : undefined
  if (idSet) {
    for (const id of idSet) {
      if (!clip.notes.some(note => note.id === id)) throw new DomainError('NOT_FOUND', '음표를 찾을 수 없습니다.', { clipId: clip.id, noteId: id })
    }
  }
  const notes = clip.notes.filter(note => {
    const idMatch = idSet ? idSet.has(note.id) : true
    const filterMatch = filter ? matchesFilter(note, filter) : true
    const selected = idSet && filter ? idMatch && filterMatch : idSet ? idMatch : filterMatch
    return !selected
  })
  if (notes.length === clip.notes.length) return { clip, deleted: 0 }
  return { clip: { ...clip, notes }, deleted: clip.notes.length - notes.length }
}

export interface LaneSummary {
  count: number
  firstBeat: number
  lastBeat: number
  min: number
  max: number
  /** Sustain only: how many down/up presses the lane contains. */
  pressCount?: number
}

export function summarizePoints(points: readonly { beat: number; value: number }[]): LaneSummary | undefined {
  if (!points.length) return undefined
  let min = points[0].value
  let max = points[0].value
  for (const point of points) {
    if (point.value < min) min = point.value
    if (point.value > max) max = point.value
  }
  return { count: points.length, firstBeat: points[0].beat, lastBeat: points[points.length - 1].beat, min, max }
}

export function lanePoints(clip: MidiClip, lane: ControllerKey | 'cc64', range?: BeatRange, maxPoints = 256): { summary: LaneSummary | undefined; points: LanePoint[]; truncated: boolean } {
  const source = lane === 'cc64' ? clip.sustain ?? [] : clip.controllers?.[lane] ?? []
  const selected = range ? source.filter(point => point.beat >= range.startBeat - EPSILON && point.beat < range.endBeat - EPSILON) : source
  const summary = summarizePoints(selected)
  const truncated = selected.length > maxPoints
  return { summary, points: selected.slice(0, maxPoints).map(point => ({ beat: point.beat, value: point.value })), truncated }
}
