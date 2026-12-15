import { EFFECT_DEFS } from './devices'
import { pruneProjectAutomation } from './automation'
import { sigimsaeVariant } from './sigimsaeVariants'
import { deviceFromVariant } from './sigimsaeDevices'
import { instrumentDef, isInstrumentId } from './instruments'
import { copyTrackInput, createDevice, createTrack, fitProjectLength, validateProject, withInstrument } from './project'
import { setTempoAt } from './tempoMap'
import { setProjectTimeSignature } from './meter'
import { detachDeletedSends } from './sends'
import { FROZEN_EDIT_MESSAGE, frozenEditViolation } from './freeze'
import type { Clip, Device, EffectType, MidiClip, Project, Track } from './types'
import { sameTrackInput } from './trackInputs'
import { clipGainMaxDb, clipSeconds, fadeCurveOf, gainToDb, withClipGainDb, withFade, withFadeCurve } from './clipEnvelope'
import {
  addMidiNotes, applyControllerLane, applySustainLane, deleteMidiNotes, pedalPerBar, pedalPerChord,
  pressesToSustain, updateMidiNote, withBendRange, withQuantize,
} from './laneEdit'
import { setClipTranspose, transposeSettings } from '../devices/region-pitch/state'
import {
  COMMAND_LIMITS, DomainError, parseCommandRequest, parseHistoryRequest, requestFingerprint,
  type CommandRequest, type CommandResponse, type CommandResult, type CommandSummary,
  type CreatedIds, type HistoryRequest, type HistoryResponse, type MidiClipInput,
  type PreviewResponse, type RequestIdentity,
} from './commands'

export interface ProjectHistory { past: Project[]; present: Project; future: Project[] }

function assertNotFrozen(current: Project, next: Project): void {
  const track = frozenEditViolation(current, next)
  if (track) throw new DomainError('TRACK_FROZEN', FROZEN_EDIT_MESSAGE(track.name), { trackId: track.id })
}
export interface SessionChange {
  source: 'ui' | 'mcp' | 'history' | 'reset'
  label: string
  summary: string
  revision: number
  operationId?: string
}
export interface ProjectSessionSnapshot { history: ProjectHistory; revision: number; undoLabel: string | null; redoLabel: string | null; lastChange?: SessionChange }
/** Transport undo/redo chrome. Cached so a subscriber does not allocate when the labels did not change. */
export interface HistoryChrome { readonly canUndo: boolean; readonly canRedo: boolean; readonly undoLabel: string | null; readonly redoLabel: string | null }
export type SessionAction =
  | { type: 'edit'; edit: (project: Project) => Project; merge: boolean; label?: string }
  | { type: 'live'; edit: (project: Project) => Project }
  | { type: 'undo' }
  | { type: 'redo' }
  | { type: 'reset'; project: Project }

/** Live record/monitor state (arm, I flag, monitor mode) survives history changes exactly as it does in the UI. */
function carryLiveState(from: Project, to: Project): Project {
  const live = new Map(from.tracks.map(track => [track.id, track]))
  let changed = false
  const tracks = to.tracks.map(track => {
    const current = live.get(track.id)
    if (!current || (current.armed === track.armed && current.monitor === track.monitor && current.monitorMode === track.monitorMode)) return track
    changed = true
    const { monitorMode: _mode, ...rest } = track
    return { ...rest, armed: current.armed, monitor: current.monitor, ...(current.monitorMode ? { monitorMode: current.monitorMode } : {}) }
  })
  return changed ? { ...to, tracks } : to
}

function transition(history: ProjectHistory, action: 'undo' | 'redo'): ProjectHistory {
  if (action === 'undo') {
    const previous = history.past.at(-1)
    return previous ? { past: history.past.slice(0, -1), present: carryLiveState(history.present, previous), future: [history.present, ...history.future] } : history
  }
  const next = history.future[0]
  return next ? { past: [...history.past.slice(-49), history.present], present: carryLiveState(history.present, next), future: history.future.slice(1) } : history
}

const emptyCreatedIds = (): CreatedIds => ({ trackIds: [], clipIds: [], deviceIds: [] })
const emptyCounts = () => ({ tracks: 0, clips: 0, notes: 0, devices: 0 })
const noteCount = (clips: readonly Clip[]) => clips.reduce((sum, clip) => sum + (clip.kind === 'midi' ? clip.notes.length : 0), 0)
const gainDb = (gain: number) => gain === 0 ? null : 20 * Math.log10(gain)
function volumeGain(db: number | null): number {
  return db === null ? 0 : db === COMMAND_LIMITS.maxVolumeDb ? 2 : 10 ** (db / 20)
}
function checkGain(gain: number): number {
  // Permit only arithmetic rounding at the exact upper limit, never a user-visible clamp.
  if (!Number.isFinite(gain) || gain < 0 || gain > 2 + 1e-12) throw new DomainError('INVALID_ARGUMENT', '볼륨 변경 결과가 허용 범위(선형 gain 0–2)를 벗어납니다.', { gain, maxVolumeDb: COMMAND_LIMITS.maxVolumeDb })
  return gain > 2 ? 2 : gain
}
function knownTrack(project: Project, id: string): Track {
  const track = project.tracks.find(item => item.id === id)
  if (!track) throw new DomainError('NOT_FOUND', '트랙을 찾을 수 없습니다.', { trackId: id })
  return track
}
function knownClip(project: Project, id: string): { track: Track; clip: Clip } {
  for (const track of project.tracks) {
    const clip = track.clips.find(item => item.id === id)
    if (clip) return { track, clip }
  }
  throw new DomainError('NOT_FOUND', '리전을 찾을 수 없습니다.', { clipId: id })
}
function knownDevice(track: Track, id: string): Device {
  const device = track.devices.find(item => item.id === id)
  if (!device) throw new DomainError('NOT_FOUND', '지정한 트랙에서 이펙트를 찾을 수 없습니다.', { trackId: track.id, deviceId: id })
  return device
}
function checkParameter(type: EffectType, id: string, value: number): void {
  const def = EFFECT_DEFS[type].params.find(item => item.id === id)
  if (!def) throw new DomainError('UNKNOWN_PARAMETER', '이 이펙트에 없는 파라미터입니다.', { effectType: type, paramId: id })
  if (!Number.isFinite(value) || value < def.min || value > def.max || (def.options && !def.options.some(option => option.value === value))) {
    throw new DomainError('INVALID_ARGUMENT', '이펙트 파라미터의 값이나 단위가 허용 범위를 벗어납니다.', { effectType: type, paramId: id, value, min: def.min, max: def.max, unit: def.unit, ...(def.options ? { allowedValues: def.options.map(option => option.value) } : {}) })
  }
}
function checkEnd(start: number, length: number): void {
  if (!Number.isFinite(start + length) || start + length > COMMAND_LIMITS.maxBeat) throw new DomainError('INVALID_ARGUMENT', '리전 끝이 프로젝트 위치 한도를 벗어납니다.', { startBeat: start, lengthBeats: length })
}

/** IDs are deterministic for one request and its preview. They are editing IDs, not credentials. */
function idFactory(project: Project, operationId: string): () => string {
  const used = new Set<string>([project.id])
  for (const track of project.tracks) {
    used.add(track.id)
    for (const device of track.devices) used.add(device.id)
    for (const clip of track.clips) { used.add(clip.id); if (clip.kind === 'midi') for (const note of clip.notes) used.add(note.id) }
  }
  for (const marker of project.markers) used.add(marker.id)
  let hash = 2166136261
  for (const character of `${project.id}\0${operationId}`) hash = Math.imul(hash ^ character.charCodeAt(0), 16777619) >>> 0
  let sequence = 0
  return () => {
    let candidate: string
    do { candidate = `ai-${hash.toString(36)}-${(++sequence).toString(36)}` } while (used.has(candidate))
    used.add(candidate)
    return candidate
  }
}

interface PlannedCommands { project: Project; changes: CommandSummary; results: CommandResult[] }
function planCommands(project: Project, request: CommandRequest): PlannedCommands {
  let next = project
  let fitLength = false
  const nextId = idFactory(project, request.operationId)
  const createdClipIds: string[] = []
  const changes: CommandSummary = {
    label: request.label ?? 'AI 편집', commandCount: request.commands.length, changedCommandCount: 0,
    created: emptyCounts(), deleted: emptyCounts(), updatedTrackIds: [], updatedClipIds: [], updatedDeviceIds: [],
    projectLengthBefore: project.lengthBeats, projectLengthAfter: project.lengthBeats,
  }
  const updatedTracks = new Set<string>(), updatedClips = new Set<string>(), updatedDevices = new Set<string>()
  const results: CommandResult[] = []
  const budget = () => {
    const checks = [
      ['tracks', changes.created.tracks, COMMAND_LIMITS.maxCreatedTracks],
      ['clips', changes.created.clips, COMMAND_LIMITS.maxCreatedClips],
      ['notes', changes.created.notes, COMMAND_LIMITS.maxCreatedNotes],
    ] as const
    for (const [kind, actual, limit] of checks) if (actual > limit) throw new DomainError('LIMIT_EXCEEDED', '한 번의 편집에서 생성할 수 있는 양을 초과했습니다.', { kind, actual, limit })
  }
  const replaceTrack = (track: Track) => { next = { ...next, tracks: next.tracks.map(item => item.id === track.id ? track : item) }; updatedTracks.add(track.id) }
  const replaceClip = (track: Track, clip: Clip) => { replaceTrack({ ...track, clips: track.clips.map(item => item.id === clip.id ? clip : item) }); updatedClips.add(clip.id) }
  const makeMidiClip = (input: MidiClipInput): MidiClip => {
    changes.created.clips += 1; changes.created.notes += input.notes.length; budget()
    const clip: MidiClip = { id: nextId(), kind: 'midi', name: input.name ?? 'MIDI 리전', startBeat: input.startBeat, lengthBeats: input.lengthBeats, gain: 1, notes: input.notes.map(note => ({ id: nextId(), ...note })).sort((a, b) => a.start - b.start || a.pitch - b.pitch) }
    createdClipIds.push(clip.id)
    return clip
  }

  for (const [index, command] of request.commands.entries()) {
    const beforeProject = next
    const result: CommandResult = { index, type: command.type, changed: false }
    try {
      switch (command.type) {
        case 'track.create': {
          const instrument = command.instrument ?? 'keys'
          if (!isInstrumentId(instrument)) throw new DomainError('UNKNOWN_INSTRUMENT', '등록되지 않은 악기입니다.', { instrument })
          changes.created.tracks += 1; budget()
          const track = { ...createTrack(command.kind, instrument), id: nextId() }
          if (command.name !== undefined) track.name = command.name
          if (command.initialClip) { track.clips = [makeMidiClip(command.initialClip)]; fitLength = true }
          next = { ...next, tracks: [...next.tracks, track] }
          result.targetId = track.id; result.trackId = track.id
          result.createdIds = { trackIds: [track.id], clipIds: track.clips.map(clip => clip.id), deviceIds: [] }
          result.after = { name: track.name, kind: track.kind, instrument: track.instrument, clipCount: track.clips.length, noteCount: noteCount(track.clips) }
          break
        }
        case 'track.rename': case 'track.delete': case 'track.setVolumeDb': case 'track.adjustVolumeDb': case 'track.setPan': case 'track.setMute': case 'track.setSolo': {
          const track = knownTrack(next, command.trackId)
          result.targetId = track.id; result.trackId = track.id
          if (command.type === 'track.delete') {
            changes.deleted.tracks += 1; changes.deleted.clips += track.clips.length; changes.deleted.notes += noteCount(track.clips); changes.deleted.devices += track.devices.length
            // Sends that fed a deleted return disappear with it (docs/SENDS_RETURNS.md).
            next = detachDeletedSends({ ...next, tracks: next.tracks.filter(item => item.id !== track.id) })
            result.before = { name: track.name, clipCount: track.clips.length, deviceCount: track.devices.length }
          } else if (command.type === 'track.rename') {
            result.before = { name: track.name }; result.after = { name: command.name }
            if (track.name !== command.name) replaceTrack({ ...track, name: command.name })
          } else if (command.type === 'track.setVolumeDb' || command.type === 'track.adjustVolumeDb') {
            const gain = checkGain(command.type === 'track.setVolumeDb' ? volumeGain(command.volumeDb) : track.volume * 10 ** (command.deltaDb / 20))
            result.before = { volumeDb: gainDb(track.volume), gain: track.volume }; result.after = { volumeDb: gainDb(gain), gain }
            if (gain !== track.volume) replaceTrack({ ...track, volume: gain })
          } else if (command.type === 'track.setPan') {
            result.before = { pan: track.pan }; result.after = { pan: command.pan }
            if (track.pan !== command.pan) replaceTrack({ ...track, pan: command.pan })
          } else if (command.type === 'track.setMute') {
            result.before = { mute: track.mute }; result.after = { mute: command.mute }
            if (track.mute !== command.mute) replaceTrack({ ...track, mute: command.mute })
          } else {
            result.before = { solo: track.solo }; result.after = { solo: command.solo }
            if (track.solo !== command.solo) replaceTrack({ ...track, solo: command.solo })
          }
          break
        }
        case 'track.setInput': {
          const track = knownTrack(next, command.trackId)
          if (track.kind !== 'audio') throw new DomainError('TYPE_MISMATCH', '입력은 오디오 트랙에만 지정할 수 있습니다.', { trackId: track.id })
          result.targetId = track.id; result.trackId = track.id
          result.before = { input: track.input ? copyTrackInput(track.input) : null }; result.after = { input: command.input }
          if (!sameTrackInput(track.input, command.input ?? undefined)) {
            const { input: _previous, ...rest } = track
            replaceTrack(command.input ? { ...rest, input: copyTrackInput(command.input) } : rest)
          }
          break
        }
        case 'clip.addMidi': {
          const track = knownTrack(next, command.trackId)
          if (track.kind !== 'instrument') throw new DomainError('TYPE_MISMATCH', 'MIDI 리전은 소프트웨어 악기 트랙에만 추가할 수 있습니다.', { trackId: track.id })
          const clip = makeMidiClip(command)
          fitLength = true
          replaceTrack({ ...track, clips: [...track.clips, clip] })
          result.targetId = clip.id; result.trackId = track.id; result.createdIds = { ...emptyCreatedIds(), clipIds: [clip.id] }
          result.after = { startBeat: clip.startBeat, lengthBeats: clip.lengthBeats, noteCount: clip.notes.length }
          break
        }
        case 'clip.rename': case 'clip.move': case 'clip.delete': case 'clip.repeat': case 'clip.setMute': case 'clip.setTranspose': {
          const { track, clip } = knownClip(next, command.clipId)
          result.targetId = clip.id; result.trackId = track.id
          if (command.type === 'clip.rename') {
            result.before = { name: clip.name }; result.after = { name: command.name }
            if (clip.name !== command.name) replaceClip(track, { ...clip, name: command.name })
          } else if (command.type === 'clip.delete') {
            changes.deleted.clips += 1; changes.deleted.notes += noteCount([clip])
            replaceTrack({ ...track, clips: track.clips.filter(item => item.id !== clip.id) })
            result.before = { name: clip.name, startBeat: clip.startBeat, lengthBeats: clip.lengthBeats }
          } else if (command.type === 'clip.move') {
            const target = command.toTrackId ? knownTrack(next, command.toTrackId) : track
            if (target.kind !== (clip.kind === 'midi' ? 'instrument' : 'audio')) throw new DomainError('TYPE_MISMATCH', '같은 종류의 리전을 받을 수 있는 트랙으로만 이동할 수 있습니다.', { clipId: clip.id, toTrackId: target.id })
            checkEnd(command.startBeat, clip.lengthBeats)
            result.before = { trackId: track.id, startBeat: clip.startBeat }; result.after = { trackId: target.id, startBeat: command.startBeat }
            if (target.id !== track.id) {
              fitLength = true
              replaceTrack({ ...track, clips: track.clips.filter(item => item.id !== clip.id) })
              replaceTrack({ ...target, clips: [...target.clips, { ...clip, startBeat: command.startBeat }] })
              updatedClips.add(clip.id)
            } else if (clip.startBeat !== command.startBeat) { replaceClip(track, { ...clip, startBeat: command.startBeat }); fitLength = true }
          } else if (command.type === 'clip.repeat') {
            fitLength = true
            const first = command.startBeat ?? clip.startBeat + clip.lengthBeats
            checkEnd(first, clip.lengthBeats * command.count)
            changes.created.clips += command.count; changes.created.notes += noteCount([clip]) * command.count; budget()
            const copies = Array.from({ length: command.count }, (_, repeat): Clip => ({
              ...clip, id: nextId(), startBeat: first + clip.lengthBeats * repeat,
              ...(clip.kind === 'midi' ? { notes: clip.notes.map(note => ({ ...note, id: nextId() })) } : {}),
            }))
            for (const copy of copies) createdClipIds.push(copy.id)
            replaceTrack({ ...track, clips: [...track.clips, ...copies] })
            result.createdIds = { ...emptyCreatedIds(), clipIds: copies.map(copy => copy.id) }
            result.after = { copies: command.count, firstStartBeat: first, lengthBeats: clip.lengthBeats }
          } else if (command.type === 'clip.setMute') {
            result.before = { mute: clip.mute ?? false }; result.after = { mute: command.mute }
            if ((clip.mute ?? false) !== command.mute) replaceClip(track, { ...clip, mute: command.mute })
          } else {
            if (clip.kind !== 'midi') throw new DomainError('TYPE_MISMATCH', '오디오 리전의 피치 변환은 이 명령에서 지원하지 않습니다.', { clipId: clip.id })
            result.before = { semitones: clip.transpose ?? 0 }; result.after = { semitones: command.semitones }
            if ((clip.transpose ?? 0) !== command.semitones) replaceClip(track, { ...clip, transpose: command.semitones })
          }
          break
        }
        case 'clip.setGain': case 'clip.setFades': case 'clip.setPitch': case 'clip.setSustain': {
          const { track, clip } = knownClip(next, command.clipId)
          result.targetId = clip.id; result.trackId = track.id
          if (command.type === 'clip.setGain') {
            const max = clipGainMaxDb(clip)
            if (command.gainDb > max + 1e-9) throw new DomainError('INVALID_ARGUMENT', `이 리전의 게인은 최대 +${max.toFixed(2)} dB입니다.`, { clipId: clip.id, gainDb: command.gainDb, maxGainDb: max })
            const edited = withClipGainDb(clip, command.gainDb)
            result.before = { gainDb: clip.gain > 0 ? gainToDb(clip.gain) : null, gain: clip.gain }; result.after = { gainDb: edited.gain > 0 ? gainToDb(edited.gain) : null, gain: edited.gain }
            if (edited !== clip) replaceClip(track, edited)
          } else if (command.type === 'clip.setSustain') {
            if (clip.kind !== 'midi') throw new DomainError('TYPE_MISMATCH', '서스테인 페달은 MIDI 리전에만 있습니다.', { clipId: clip.id })
            const edited = applySustainLane(clip, 'replace', command.events)
            result.before = { sustainEventCount: clip.sustain?.length ?? 0 }; result.after = { sustainEventCount: edited.sustain?.length ?? 0 }
            if (edited !== clip) replaceClip(track, edited)
          } else {
            if (clip.kind !== 'audio') throw new DomainError('TYPE_MISMATCH', command.type === 'clip.setFades' ? '페이드는 오디오 리전에만 있습니다.' : '리전 피치는 오디오 리전에만 적용합니다. MIDI 리전은 clip.setTranspose를 사용하세요.', { clipId: clip.id })
            if (command.type === 'clip.setFades') {
              const region = clipSeconds(clip, next.bpm)
              let edited = clip
              if (command.fadeInCurve) edited = withFadeCurve(edited, 'in', command.fadeInCurve)
              if (command.fadeOutCurve) edited = withFadeCurve(edited, 'out', command.fadeOutCurve)
              if (command.fadeInSeconds !== undefined) edited = withFade(edited, 'in', command.fadeInSeconds, region)
              if (command.fadeOutSeconds !== undefined) edited = withFade(edited, 'out', command.fadeOutSeconds, region)
              const fades = (c: typeof clip) => ({ fadeInSeconds: c.fadeIn, fadeOutSeconds: c.fadeOut, fadeInCurve: fadeCurveOf(c.fadeInCurve), fadeOutCurve: fadeCurveOf(c.fadeOutCurve) })
              result.before = fades(clip); result.after = fades(edited)
              if (edited !== clip) replaceClip(track, edited)
            } else {
              if (clip.pitch) throw new DomainError('TYPE_MISMATCH', '음표 피치 편집을 적용한 리전에는 리전 피치를 쓸 수 없습니다. 피치 편집을 초기화한 뒤 다시 시도해 주세요.', { clipId: clip.id })
              const prev = transposeSettings(clip)
              const edited = setClipTranspose(clip, { semitones: command.semitones, cents: command.cents ?? 0, mode: command.mode ?? prev.mode, formant: command.formant ?? (command.mode === 'varispeed' ? false : prev.formant) })
              const after = transposeSettings(edited)
              result.before = { ...prev, lengthBeats: clip.lengthBeats }; result.after = { ...after, lengthBeats: edited.lengthBeats }
              if (edited !== clip) { checkEnd(edited.startBeat, edited.lengthBeats); replaceClip(track, edited); fitLength = true }
            }
          }
          break
        }
        case 'lane.set': case 'lane.delete': case 'lane.pedal': case 'clip.setBendRange': case 'clip.setQuantize':
        case 'note.add': case 'note.update': case 'note.delete': {
          const clipId = command.createdClipIndex === undefined ? command.clipId! : createdClipIds[command.createdClipIndex]
          if (!clipId) throw new DomainError('NOT_FOUND', '이 요청에서 앞서 만든 리전이 없습니다.', { createdClipIndex: command.createdClipIndex, createdClipCount: createdClipIds.length })
          const found = knownClip(next, clipId)
          if (found.clip.kind !== 'midi') throw new DomainError('TYPE_MISMATCH', '컨트롤러·음표·퀀타이즈 편집은 MIDI 리전에만 적용됩니다.', { clipId })
          const track = found.track
          let clip = found.clip
          result.targetId = clip.id; result.trackId = track.id
          const write = (edited: MidiClip) => { if (edited !== clip) replaceClip(track, edited) }
          if (command.type === 'lane.set' || command.type === 'lane.delete') {
            const before = command.lane === 'cc64' ? clip.sustain?.length ?? 0 : clip.controllers?.[command.lane]?.length ?? 0
            const edited = command.type === 'lane.delete'
              ? command.lane === 'cc64'
                ? applySustainLane(clip, command.range ? 'replaceRange' : 'replace', [], command.range)
                : applyControllerLane(clip, command.lane, command.range ? 'replaceRange' : 'replace', [], command.range)
              : command.lane === 'cc64'
                ? applySustainLane(clip, command.mode, command.points, command.range)
                : applyControllerLane(clip, command.lane, command.mode, command.points, command.range)
            const after = command.lane === 'cc64' ? edited.sustain?.length ?? 0 : edited.controllers?.[command.lane]?.length ?? 0
            result.before = { lane: command.lane, pointCount: before }
            result.after = { lane: command.lane, pointCount: after }
            write(edited)
          } else if (command.type === 'lane.pedal') {
            const mode = command.mode ?? 'replace'
            const events = command.presses ? pressesToSustain(command.presses) : command.pattern === 'perBar' ? pedalPerBar(clip, next, command.range) : pedalPerChord(clip, command.range)
            const edited = applySustainLane(clip, mode, events, command.range)
            result.before = { sustainEventCount: clip.sustain?.length ?? 0 }
            result.after = { sustainEventCount: edited.sustain?.length ?? 0, pattern: command.pattern ?? 'presses' }
            write(edited)
          } else if (command.type === 'clip.setBendRange') {
            const edited = withBendRange(clip, command.semitones)
            result.before = { semitones: clip.bendRange ?? 2 }
            result.after = { semitones: edited.bendRange ?? 2 }
            write(edited)
          } else if (command.type === 'clip.setQuantize') {
            const edited = withQuantize(clip, command.grid, command.swing, command.strength)
            const view = (item: MidiClip) => ({ grid: item.quantize ?? 0, swing: item.swing ?? 50, strength: item.qStrength ?? 100 })
            result.before = view(clip); result.after = view(edited)
            write(edited)
          } else if (command.type === 'note.add') {
            changes.created.notes += command.notes.length
            budget()
            const added = addMidiNotes(clip, command.notes, nextId)
            result.after = { noteIds: added.noteIds, noteCount: added.clip.notes.length }
            result.before = { noteCount: clip.notes.length }
            write(added.clip)
          } else if (command.type === 'note.update') {
            const edited = updateMidiNote(clip, command.noteId, command)
            const before = clip.notes.find(note => note.id === command.noteId)
            const after = edited.notes.find(note => note.id === command.noteId)
            result.before = before ? { pitch: before.pitch, start: before.start, duration: before.duration, velocity: before.velocity } : undefined
            result.after = after ? { pitch: after.pitch, start: after.start, duration: after.duration, velocity: after.velocity } : undefined
            write(edited)
          } else {
            const removed = deleteMidiNotes(clip, command.noteIds, command.filter)
            changes.deleted.notes += removed.deleted
            result.before = { noteCount: clip.notes.length }
            result.after = { noteCount: removed.clip.notes.length, deleted: removed.deleted }
            write(removed.clip)
          }
          break
        }
        case 'track.setInstrument': {
          const track = knownTrack(next, command.trackId)
          if (track.kind !== 'instrument') throw new DomainError('TYPE_MISMATCH', '악기 트랙이 필요합니다.', { trackId: track.id })
          if (!isInstrumentId(command.instrument)) throw new DomainError('UNKNOWN_INSTRUMENT', '등록되지 않은 악기입니다.', { instrument: command.instrument })
          result.targetId = track.id; result.trackId = track.id
          result.before = { instrument: track.instrument }
          result.after = { instrument: command.instrument }
          if (track.instrument !== command.instrument) replaceTrack(withInstrument(track, command.instrument))
          break
        }
        case 'project.setTempo': {
          const beat = command.beat ?? 0
          const edited = setTempoAt(next, beat, command.bpm)
          result.before = { bpm: next.bpm, beat }
          result.after = { bpm: edited.bpm, beat }
          if (edited.bpm !== next.bpm || JSON.stringify(edited.tempoMap ?? null) !== JSON.stringify(next.tempoMap ?? null)) next = edited
          break
        }
        case 'project.setTimeSignature': {
          const edited = setProjectTimeSignature(next, command.numerator, command.denominator)
          result.before = { ...next.timeSignature, beatsPerBar: next.beatsPerBar }
          result.after = { ...edited.timeSignature, beatsPerBar: edited.beatsPerBar }
          if (edited !== next) next = edited
          break
        }
        case 'instrument.setParam': {
          const track = knownTrack(next, command.trackId)
          if (track.kind !== 'instrument') throw new DomainError('TYPE_MISMATCH', '악기 트랙이 필요합니다.', { trackId: track.id })
          const def = instrumentDef(track.instrument).params.find(param => param.id === command.paramId)
          if (!def) throw new DomainError('UNKNOWN_PARAMETER', '이 악기에 없는 파라미터입니다.', { instrument: track.instrument, paramId: command.paramId })
          if (command.value < def.min || command.value > def.max || (def.options && !def.options.some(option => option.value === command.value))) {
            const allowed = def.options?.length ? `허용 값: ${def.options.map(option => option.value).join(', ')}` : `허용 범위: ${def.min}–${def.max}${def.unit ? ` ${def.unit}` : ''}`
            throw new DomainError('INVALID_ARGUMENT', `악기 파라미터 "${def.label || command.paramId}" 값이 범위를 벗어납니다. ${allowed}.`, { paramId: command.paramId, value: command.value, min: def.min, max: def.max, unit: def.unit, ...(def.options ? { allowedValues: def.options.map(option => option.value) } : {}) })
          }
          const before = track.instrumentParams[command.paramId] ?? def.default
          result.trackId = track.id
          result.before = { paramId: command.paramId, value: before }
          result.after = { paramId: command.paramId, value: command.value }
          if (before !== command.value) replaceTrack({ ...track, instrumentParams: { ...track.instrumentParams, [command.paramId]: command.value } })
          break
        }
        case 'effect.add': case 'effect.setParam': case 'effect.remove': case 'effect.setEnabled': {
          const track = knownTrack(next, command.trackId)
          result.trackId = track.id
          if (command.type === 'effect.add') {
            if (track.devices.length >= COMMAND_LIMITS.maxEffectsPerTrack) throw new DomainError('LIMIT_EXCEEDED', '트랙당 이펙트 한도를 초과했습니다.', { trackId: track.id, limit: COMMAND_LIMITS.maxEffectsPerTrack })
            for (const [id, value] of Object.entries(command.params ?? {})) checkParameter(command.effectType, id, value)
            const variant = sigimsaeVariant(command.variantId)
            const base = variant && variant.effectType === command.effectType ? deviceFromVariant(variant) : createDevice(command.effectType)
            const device = { ...base, params: { ...base.params, ...command.params }, id: nextId() }
            changes.created.devices += 1
            replaceTrack({ ...track, devices: [...track.devices, device] })
            result.targetId = device.id; result.createdIds = { ...emptyCreatedIds(), deviceIds: [device.id] }
            result.after = { effectType: device.type, params: { ...device.params }, enabled: device.enabled, ...(device.name ? { name: device.name } : {}) }
          } else {
            const device = knownDevice(track, command.deviceId)
            result.targetId = device.id
            if (command.type === 'effect.remove') {
              changes.deleted.devices += 1
              replaceTrack({ ...track, devices: track.devices.filter(item => item.id !== device.id) })
              result.before = { effectType: device.type }
            } else if (command.type === 'effect.setParam') {
              if (device.type === 'vst3') throw new DomainError('UNSUPPORTED_COMMAND', 'VST3 파라미터는 데스크톱 앱의 시김새 체인에서 플러그인 창을 열어 조절해 주세요.', { deviceId: device.id })
              checkParameter(device.type, command.paramId, command.value)
              const before = device.params[command.paramId] ?? EFFECT_DEFS[device.type].params.find(item => item.id === command.paramId)!.default
              result.before = { paramId: command.paramId, value: before }; result.after = { paramId: command.paramId, value: command.value }
              if (before !== command.value) {
                replaceTrack({ ...track, devices: track.devices.map(item => item.id === device.id && item.type !== 'vst3' ? { ...item, params: { ...item.params, [command.paramId]: command.value } } : item) })
                updatedDevices.add(device.id)
              }
            } else {
              result.before = { enabled: device.enabled }; result.after = { enabled: command.enabled }
              if (device.enabled !== command.enabled) {
                replaceTrack({ ...track, devices: track.devices.map(item => item.id === device.id ? { ...item, enabled: command.enabled } : item) })
                updatedDevices.add(device.id)
              }
            }
          }
          break
        }
      }
    } catch (error) {
      if (error instanceof DomainError) throw new DomainError(error.code, error.message, { ...error.details, commandIndex: index, commandType: command.type })
      throw error
    }
    result.changed = next !== beforeProject
    if (result.changed) changes.changedCommandCount += 1
    results.push(result)
  }
  if (next !== project) {
    if (fitLength) next = fitProjectLength(next)
    // Constructor/reset normalize imported state, and commands create only validated native fields.
    // Validate without replacing every unchanged track/note reference and invalidating engine caches.
    try { validateProject(next) } catch (error) { throw new DomainError('INVALID_PROJECT', '명령 결과가 유효한 프로젝트를 만들지 못했습니다.', { reason: error instanceof Error ? error.message : String(error) }) }
  }
  changes.updatedTrackIds = [...updatedTracks]; changes.updatedClipIds = [...updatedClips]; changes.updatedDeviceIds = [...updatedDevices]
  changes.projectLengthAfter = next.lengthBeats
  // A removed device or changed instrument takes its automation lanes with it (docs/AUTOMATION.md).
  return { project: pruneProjectAutomation(next), changes, results }
}

type CachedResponse = { fingerprint: string; result: CommandResponse | HistoryResponse }

/** Synchronous shared project/history store. Audio devices and persistence remain separate services. */
export class ProjectSession {
  private snapshot: ProjectSessionSnapshot
  private readonly listeners = new Set<() => void>()
  private readonly operations = new Map<string, CachedResponse>()
  private lastEdit = { key: '', time: 0 }
  private pastLabels: string[] = []
  private futureLabels: string[] = []
  private gesture: { id: string; label?: string; changed: boolean; base: ProjectHistory; pastLabels: string[]; futureLabels: string[] } | null = null

  constructor(project: Project) {
    this.snapshot = { history: { past: [], present: validateProject(project), future: [] }, revision: 0, undoLabel: null, redoLabel: null }
  }
  readonly getSnapshot = (): ProjectSessionSnapshot => this.snapshot
  /** Present project only. The same reference until an edit replaces it. */
  readonly getPresent = (): Project => this.snapshot.history.present
  private historyChrome: HistoryChrome = { canUndo: false, canRedo: false, undoLabel: null, redoLabel: null }
  /** Undo/redo labels. Stable when the history chrome did not change, even if the snapshot object is new. */
  readonly getHistoryChrome = (): HistoryChrome => {
    const history = this.snapshot.history
    const canUndo = history.past.length > 0, canRedo = history.future.length > 0
    const { undoLabel, redoLabel } = this.snapshot
    const current = this.historyChrome
    if (current.canUndo === canUndo && current.canRedo === canRedo && current.undoLabel === undoLabel && current.redoLabel === redoLabel) return current
    return this.historyChrome = { canUndo, canRedo, undoLabel, redoLabel }
  }
  private readonly blockedListeners = new Set<(message: string) => void>()
  /** Edits refused because they would change a frozen track's content (docs/BOUNCE_FREEZE_STEMS.md). */
  readonly onBlocked = (listener: (message: string) => void): (() => void) => { this.blockedListeners.add(listener); return () => { this.blockedListeners.delete(listener) } }
  /** True (and listeners told) when `next` changes a frozen track's regions, instrument or chain. */
  private refusedFrozen(current: Project, next: Project): boolean {
    const track = frozenEditViolation(current, next)
    if (!track) return false
    for (const listener of [...this.blockedListeners]) listener(FROZEN_EDIT_MESSAGE(track.name))
    return true
  }
  readonly subscribe = (listener: () => void): (() => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  readonly breakMerge = (): void => { this.lastEdit = { key: '', time: 0 }; this.gesture = null }
  /** A pointer drag or held adjustment key is one edit, even when it pauses. */
  readonly beginGesture = (id: string, label?: string): void => {
    if (this.gesture?.id === id) return
    this.breakMerge()
    this.gesture = { id, label, changed: false, base: this.snapshot.history, pastLabels: this.pastLabels, futureLabels: this.futureLabels }
  }
  readonly endGesture = (id: string): void => { if (this.gesture?.id === id) this.breakMerge() }
  /** Cancel only this gesture; external edits terminate it before they publish. */
  readonly cancelGesture = (id: string): void => {
    const gesture = this.gesture
    if (!gesture || gesture.id !== id) return
    this.breakMerge()
    if (!gesture.changed) return
    this.pastLabels = gesture.pastLabels; this.futureLabels = gesture.futureLabels
    const present = carryLiveState(this.snapshot.history.present, gesture.base.present)
    this.publish({ ...gesture.base, present }, { source: 'ui', label: `${gesture.label ?? '편집'} 취소`, summary: '진행 중인 조절을 취소했습니다.' })
  }
  readonly isGestureActive = (): boolean => this.gesture !== null

  private publish(history: ProjectHistory, change: Omit<SessionChange, 'revision'>): void {
    const revision = this.snapshot.revision + 1
    this.snapshot = { history, revision, undoLabel: this.pastLabels.at(-1) ?? null, redoLabel: this.futureLabels[0] ?? null, lastChange: { ...change, revision } }
    for (const listener of [...this.listeners]) listener()
  }
  private edited(next: Project, merge: boolean, label: string): ProjectHistory {
    const { history } = this.snapshot
    merge = merge && history.past.length > 0
    if (!merge) this.pastLabels = [...this.pastLabels.slice(-49), label]
    this.futureLabels = []
    return { past: merge ? history.past : [...history.past.slice(-49), history.present], present: next, future: [] }
  }
  private historyTransition(action: 'undo' | 'redo'): ProjectHistory {
    const history = transition(this.snapshot.history, action)
    if (history === this.snapshot.history) return history
    if (action === 'undo') {
      this.futureLabels = [this.pastLabels.at(-1) ?? '프로젝트 편집', ...this.futureLabels]
      this.pastLabels = this.pastLabels.slice(0, -1)
    } else {
      this.pastLabels = [...this.pastLabels.slice(-49), this.futureLabels[0] ?? '프로젝트 편집']
      this.futureLabels = this.futureLabels.slice(1)
    }
    return history
  }
  readonly edit = (edit: (project: Project) => Project, key = '', label = '프로젝트 편집'): void => {
    const current = this.snapshot.history.present
    const next = edit(current)
    if (next === current || this.refusedFrozen(current, next)) return
    const now = performance.now()
    const merge = this.gesture ? this.gesture.changed : !!key && this.lastEdit.key === key && now - this.lastEdit.time < 450
    label = this.gesture?.label ?? label
    if (this.gesture) this.gesture.changed = true
    this.lastEdit = { key, time: now }
    this.publish(this.edited(next, merge, label), { source: 'ui', label, summary: `${label}을(를) 적용했습니다.` })
  }
  readonly dispatch = (action: SessionAction): void => {
    const { history } = this.snapshot
    if (action.type === 'reset') {
      const project = validateProject(action.project)
      this.operations.clear(); this.breakMerge()
      this.pastLabels = []; this.futureLabels = []
      this.publish({ past: [], present: carryLiveState(history.present, project), future: [] }, { source: 'reset', label: '프로젝트 열기', summary: '프로젝트를 열었습니다.' })
      return
    }
    if (action.type === 'undo' || action.type === 'redo') {
      this.breakMerge()
      const next = this.historyTransition(action.type)
      if (next !== history) this.publish(next, { source: 'history', label: action.type === 'undo' ? '실행 취소' : '다시 실행', summary: action.type === 'undo' ? '프로젝트 편집을 실행 취소했습니다.' : '프로젝트 편집을 다시 실행했습니다.' })
      return
    }
    const next = action.edit(history.present)
    if (next === history.present) return
    if (action.type !== 'live' && this.refusedFrozen(history.present, next)) return
    if (action.type === 'live') {
      // Do not add an undo item, but a live change invalidates outstanding external edits.
      // A held control still owns its gesture; cancellation carries these live
      // arm/monitor flags onto the restored project instead of rolling them back.
      this.lastEdit = { key: '', time: 0 }
      this.publish({ ...history, present: next }, { source: 'ui', label: '라이브 상태', summary: '녹음 대기 또는 모니터링 상태를 변경했습니다.' })
    } else {
      const label = this.gesture?.label ?? action.label ?? '프로젝트 편집'
      const merge = this.gesture ? this.gesture.changed : action.merge
      if (this.gesture) this.gesture.changed = true
      this.publish(this.edited(next, merge, label), { source: 'ui', label, summary: `${label}을(를) 적용했습니다.` })
    }
  }

  private assertProject(request: RequestIdentity): void {
    const actual = this.snapshot.history.present.id
    if (request.projectId !== actual) throw new DomainError('PROJECT_MISMATCH', '요청한 프로젝트가 현재 열린 프로젝트와 다릅니다.', { requestedProjectId: request.projectId, currentProjectId: actual })
  }
  private assertRevision(request: RequestIdentity): void {
    if (request.expectedRevision !== this.snapshot.revision) throw new DomainError('REVISION_CONFLICT', '프로젝트가 변경되었습니다. 최신 상태를 읽은 뒤 다시 요청해주세요.', { expectedRevision: request.expectedRevision, actualRevision: this.snapshot.revision })
  }
  private cached(request: RequestIdentity, fingerprint: string): CommandResponse | HistoryResponse | undefined {
    this.assertProject(request)
    const previous = this.operations.get(request.operationId)
    if (previous && previous.fingerprint !== fingerprint) throw new DomainError('OPERATION_ID_REUSED', '같은 operationId를 다른 요청에 사용할 수 없습니다.', { operationId: request.operationId })
    return previous ? structuredClone(previous.result) : undefined
  }
  private remember(operationId: string, fingerprint: string, result: CommandResponse | HistoryResponse): void {
    this.operations.set(operationId, { fingerprint, result: structuredClone(result) })
    if (this.operations.size > 256) this.operations.delete(this.operations.keys().next().value!)
  }
  readonly preview = (input: unknown): PreviewResponse => {
    const request = parseCommandRequest(input), fingerprint = `edit:${requestFingerprint(input)}`
    this.cached(request, fingerprint)
    this.assertRevision(request)
    const planned = planCommands(this.snapshot.history.present, request)
    assertNotFrozen(this.snapshot.history.present, planned.project)
    return {
      projectId: request.projectId, revision: this.snapshot.revision, operationId: request.operationId, preview: true,
      changed: planned.project !== this.snapshot.history.present,
      summary: planned.changes.changedCommandCount ? `미리보기: ${planned.changes.changedCommandCount}개 명령으로 프로젝트를 변경합니다.` : '미리보기: 변경할 내용이 없습니다.',
      changes: planned.changes, results: planned.results,
    }
  }
  readonly execute = (input: unknown): CommandResponse => {
    const request = parseCommandRequest(input), fingerprint = `edit:${requestFingerprint(input)}`
    const cached = this.cached(request, fingerprint)
    if (cached) return cached as CommandResponse
    this.assertRevision(request)
    const planned = planCommands(this.snapshot.history.present, request)
    assertNotFrozen(this.snapshot.history.present, planned.project)
    const changed = planned.project !== this.snapshot.history.present
    const summary = changed ? `${planned.changes.label}: ${planned.changes.changedCommandCount}개 명령을 적용했습니다.` : `${planned.changes.label}: 변경할 내용이 없습니다.`
    const result: CommandResponse = { projectId: request.projectId, revision: this.snapshot.revision + (changed ? 1 : 0), operationId: request.operationId, changed, summary, changes: planned.changes, results: planned.results }
    this.breakMerge()
    // Remember before notifying subscribers, so an immediate retry cannot apply twice.
    this.remember(request.operationId, fingerprint, result)
    if (changed) this.publish(this.edited(planned.project, false, planned.changes.label), { source: 'mcp', label: planned.changes.label, summary, operationId: request.operationId })
    return result
  }
  readonly history = (input: unknown): HistoryResponse => {
    const request: HistoryRequest = parseHistoryRequest(input), fingerprint = `history:${requestFingerprint(input)}`
    const cached = this.cached(request, fingerprint)
    if (cached) return cached as HistoryResponse
    this.assertRevision(request)
    const history = this.historyTransition(request.action), changed = history !== this.snapshot.history
    const label = request.action === 'undo' ? '실행 취소' : '다시 실행'
    const summary = changed ? `${label}를 완료했습니다.` : `${label}할 편집 이력이 없습니다.`
    const result: HistoryResponse = { projectId: request.projectId, revision: this.snapshot.revision + (changed ? 1 : 0), operationId: request.operationId, action: request.action, changed, summary }
    this.breakMerge(); this.remember(request.operationId, fingerprint, result)
    if (changed) this.publish(history, { source: 'history', label, summary, operationId: request.operationId })
    return result
  }
}
