import { BridgeError } from '../src/automation/protocol.js'
import { COMMAND_LIMITS, type DawCommand, type LaneName, type LanePoint, type NoteInput } from '../src/core/commands.js'
import { isControllerKey } from '../src/core/controllers.js'
import type { MidiImportResult, MidiImportTrack } from '../src/core/midiImport.js'

export interface MidiImportPlanInput {
  mode: 'new' | 'replace'
  trackId?: string
  /** Track that owns clipId when replacing one region. */
  clipTrackId?: string
  clipId?: string
  /** Existing MIDI regions to remove when replacing a whole track. */
  replaceClipIds?: string[]
  instrument?: string
  name?: string
  sourceTrack?: number
  channel?: number
  startBeat?: number
  includeControllers?: boolean
  parsed: MidiImportResult
}

export interface MidiImportPlan {
  commands: DawCommand[]
  warnings: string[]
  partCount: number
  noteCount: number
}

const TICK = 1 / 960

function fail(code: string, message: string, details?: Record<string, unknown>): never {
  throw new BridgeError(code, message, details)
}

function clipLength(notes: readonly NoteInput[], sustain: readonly LanePoint[], lanes: readonly LanePoint[][]): number {
  let end: number = COMMAND_LIMITS.minClipBeats
  for (const note of notes) end = Math.max(end, note.start + note.duration)
  for (const point of sustain) end = Math.max(end, point.beat + TICK)
  for (const lane of lanes) for (const point of lane) end = Math.max(end, point.beat + TICK)
  if (end > COMMAND_LIMITS.maxBeat) fail('LIMIT_EXCEEDED', '가져온 MIDI가 프로젝트 길이 한도를 넘습니다.')
  return end
}

function notesOf(track: MidiImportTrack, warnings: string[]): NoteInput[] {
  const notes: NoteInput[] = []
  track.notes.forEach((note, index) => {
    if (!Number.isFinite(note.velocity) || note.velocity < 0 || note.velocity > 1) {
      warnings.push(`${track.name}의 ${index + 1}번째 음표는 벨로시티가 범위를 벗어나 건너뛰었습니다.`)
      return
    }
    if (!(note.duration > 0) || !Number.isFinite(note.start) || note.start < 0) {
      warnings.push(`${track.name}의 ${index + 1}번째 음표는 길이가 없어 건너뛰었습니다.`)
      return
    }
    const duration = Math.max(note.duration, COMMAND_LIMITS.minNoteBeats)
    if (note.start + duration > COMMAND_LIMITS.maxBeat) fail('LIMIT_EXCEEDED', '가져온 음표가 위치 한도를 넘습니다.')
    notes.push({ pitch: note.pitch, start: note.start, duration, velocity: Math.min(1, note.velocity) })
  })
  if (notes.length > COMMAND_LIMITS.maxNotesPerClip) fail('LIMIT_EXCEEDED', '리전당 음표 한도를 넘는 MIDI입니다.', { limit: COMMAND_LIMITS.maxNotesPerClip, actual: notes.length })
  return notes
}

function lanesOf(track: MidiImportTrack): { lane: LaneName; points: LanePoint[] }[] {
  const lanes: { lane: LaneName; points: LanePoint[] }[] = []
  if (track.sustain?.length) {
    if (track.sustain.length > COMMAND_LIMITS.maxLanePoints) fail('LIMIT_EXCEEDED', '서스테인 이벤트가 너무 많습니다.')
    lanes.push({ lane: 'cc64', points: track.sustain.map(event => ({ beat: event.beat, value: event.value })) })
  }
  for (const [lane, points] of Object.entries(track.controllers ?? {})) {
    if (!isControllerKey(lane) || !points?.length) continue
    if (points.length > COMMAND_LIMITS.maxLanePoints) fail('LIMIT_EXCEEDED', `${lane} 레인이 너무 깁니다.`)
    lanes.push({ lane, points: points.map(point => ({ beat: point.beat, value: point.value })) })
  }
  return lanes
}

function mergeParts(parts: readonly MidiImportTrack[]): MidiImportTrack {
  const [first, ...rest] = parts
  const notes = parts.flatMap(part => part.notes)
  const sustain = parts.flatMap(part => part.sustain ?? [])
  const controllers: NonNullable<MidiImportTrack['controllers']> = {}
  for (const part of parts) {
    for (const [lane, points] of Object.entries(part.controllers ?? {})) {
      if (!points?.length) continue
      const key = lane as keyof typeof controllers
      controllers[key] = [...(controllers[key] ?? []), ...points]
    }
  }
  return {
    ...first, name: rest.length ? `${first.name} 외 ${rest.length}` : first.name, notes,
    ...(sustain.length ? { sustain } : {}),
    ...(Object.keys(controllers).length ? { controllers } : {}),
    ...(first.bendRange === undefined ? {} : { bendRange: first.bendRange }),
  }
}

function partCommands(part: MidiImportTrack, placement: 'new-track' | 'existing-track', createdClipIndex: number, input: MidiImportPlanInput, warnings: string[]): DawCommand[] {
  const includeControllers = input.includeControllers !== false
  const notes = notesOf(part, warnings)
  const lanes = includeControllers ? lanesOf(part) : []
  if (!notes.length && !lanes.length) return []
  const startBeat = input.startBeat ?? 0
  const lengthBeats = clipLength(notes, lanes.find(lane => lane.lane === 'cc64')?.points ?? [], lanes.filter(lane => lane.lane !== 'cc64').map(lane => lane.points))
  if (startBeat + lengthBeats > COMMAND_LIMITS.maxBeat) fail('LIMIT_EXCEEDED', '가져온 리전 끝이 위치 한도를 넘습니다.')
  const name = (input.name ?? part.name).trim().slice(0, 512) || 'MIDI'
  const clip = { name, startBeat, lengthBeats, notes }
  const commands: DawCommand[] = []
  if (placement === 'new-track') {
    const instrument = input.instrument ?? (part.channel === 9 ? 'kit-acoustic' : 'keys')
    commands.push({ type: 'track.create', kind: 'instrument', instrument, name, initialClip: clip })
  } else {
    commands.push({ type: 'clip.addMidi', trackId: (input.clipTrackId ?? input.trackId)!, ...clip })
  }
  for (const lane of lanes) {
    commands.push({ type: 'lane.set', createdClipIndex, lane: lane.lane, mode: 'replace', points: lane.points })
  }
  if (includeControllers && part.bendRange !== undefined) {
    commands.push({ type: 'clip.setBendRange', createdClipIndex, semitones: part.bendRange })
  }
  return commands
}

export function planMidiImport(input: MidiImportPlanInput): MidiImportPlan {
  if (input.mode !== 'new' && input.mode !== 'replace') fail('INVALID_ARGUMENT', 'mode는 new 또는 replace여야 합니다.')
  if (input.mode === 'new' && input.clipId) fail('INVALID_ARGUMENT', 'mode new에는 clipId를 지정하지 않습니다. 트랙에 추가하려면 trackId를 사용하세요.')
  if (input.mode === 'replace' && !input.clipId && !input.trackId) fail('INVALID_ARGUMENT', 'mode replace에는 trackId 또는 clipId가 필요합니다.')
  if (input.mode === 'replace' && input.clipId && input.trackId) fail('INVALID_ARGUMENT', 'mode replace에는 trackId와 clipId 중 하나만 지정합니다.')
  if (input.mode === 'replace' && input.clipId && !input.clipTrackId) fail('INVALID_ARGUMENT', '바꿀 리전의 트랙을 확인하지 못했습니다.')
  let parts = input.parsed.tracks
  if (input.sourceTrack !== undefined) {
    if (!Number.isInteger(input.sourceTrack) || input.sourceTrack < 0 || input.sourceTrack >= parts.length) fail('NOT_FOUND', 'sourceTrack 번호에 해당하는 MIDI 트랙이 없습니다.', { sourceTrack: input.sourceTrack, trackCount: parts.length })
    parts = [parts[input.sourceTrack]]
  }
  if (input.channel !== undefined) {
    if (!Number.isInteger(input.channel) || input.channel < 0 || input.channel > 15) fail('INVALID_ARGUMENT', 'channel은 0–15여야 합니다.')
    parts = parts.filter(part => part.channel === input.channel)
  }
  if (!parts.length) fail('NOT_FOUND', '가져올 MIDI 트랙이 없습니다.')
  const replaceOneClip = input.mode === 'replace' && !!input.clipId
  const selected = replaceOneClip && parts.length > 1 ? [mergeParts(parts)] : parts
  const warnings = [...input.parsed.warnings]
  const commands: DawCommand[] = []
  if (input.mode === 'replace' && input.trackId) {
    for (const clipId of input.replaceClipIds ?? []) commands.push({ type: 'clip.delete', clipId })
  }
  if (input.mode === 'replace' && input.clipId) commands.push({ type: 'clip.delete', clipId: input.clipId })
  let created = 0
  let noteCount = 0
  const placement = input.mode === 'new' && !input.trackId ? 'new-track' : 'existing-track'
  for (const part of selected) {
    const next = partCommands(part, placement, created, input, warnings)
    if (!next.length) continue
    const createdClip = next.find(command => command.type === 'clip.addMidi' || command.type === 'track.create')
    noteCount += createdClip?.type === 'clip.addMidi' ? createdClip.notes.length : createdClip?.type === 'track.create' ? createdClip.initialClip?.notes.length ?? 0 : 0
    commands.push(...next)
    created += 1
  }
  if (!created) fail('NOT_FOUND', '가져올 음표나 컨트롤러가 없습니다.')
  if (commands.length > COMMAND_LIMITS.maxCommands) fail('LIMIT_EXCEEDED', '한 번에 가져오기에는 명령이 너무 많습니다. sourceTrack 또는 channel로 나눠 주세요.', { commands: commands.length, limit: COMMAND_LIMITS.maxCommands })
  return { commands, warnings, partCount: created, noteCount }
}
