import { QUANTIZE_VALUES, type ControllerKey, type EffectType, type TrackInput } from './types.js'
import { EFFECT_TYPES } from '../devices/effects/registry.js'
import { controllerSpec, isControllerKey } from './controllers.js'
import { SIGIMSAE_VARIANTS, sigimsaeVariant } from './sigimsaeVariants.js'

/** The browser and Node MCP server share this contract and the side-effect-free built-in registry. */
export const COMMAND_LIMITS = Object.freeze({
  maxCommands: 100, maxNotesPerClip: 8192, maxCreatedNotes: 16384,
  maxCreatedTracks: 32, maxCreatedClips: 512, maxRepeatCount: 64,
  maxEffectsPerTrack: 64, maxBeat: 10_000_000, minClipBeats: 0.0625,
  minNoteBeats: 0.000001, minVolumeDb: -120, maxVolumeDb: 20 * Math.log10(2),
  // Region gain/fades/pitch/sustain mirror core/clipEnvelope.ts, devices/region-pitch/state.ts and core/sustain.ts.
  minClipGainDb: -60, maxAudioClipGainDb: 24, maxMidiClipGainDb: 20 * Math.log10(2), maxFadeSeconds: 3600,
  maxRegionSemitones: 24, maxRegionCents: 50, maxSustainEvents: 8192, maxLanePoints: 8192, maxPedalPresses: 4096,
  maxBendRangeSemitones: 48,
})
/** Region fade shapes (FadeCurve in core/types.ts). */
export const COMMAND_FADE_CURVES = ['linear', 'equalPower', 'sCurve', 'exponential', 'logarithmic'] as const
export type CommandFadeCurve = typeof COMMAND_FADE_CURVES[number]

export type DomainErrorCode =
  | 'INVALID_ARGUMENT' | 'UNSUPPORTED_COMMAND' | 'NOT_FOUND' | 'TYPE_MISMATCH'
  | 'LIMIT_EXCEEDED' | 'PROJECT_MISMATCH' | 'REVISION_CONFLICT'
  | 'OPERATION_ID_REUSED' | 'INVALID_PROJECT' | 'UNKNOWN_INSTRUMENT' | 'UNKNOWN_PARAMETER'
  | 'INVALID_REQUEST' | 'DAW_NOT_READY' | 'READ_ONLY' | 'DAW_BUSY' | 'METHOD_NOT_SUPPORTED' | 'TRACK_FROZEN'

export class DomainError extends Error {
  readonly code: DomainErrorCode
  readonly details?: Record<string, unknown>
  constructor(code: DomainErrorCode, message: string, details?: Record<string, unknown>) {
    super(message)
    this.name = 'DomainError'
    this.code = code
    this.details = details
  }
  toJSON() { return { code: this.code, message: this.message, ...(this.details ? { details: this.details } : {}) } }
}

export interface NoteInput { pitch: number; start: number; duration: number; velocity: number }
export interface MidiClipInput { name?: string; startBeat: number; lengthBeats: number; notes: NoteInput[] }
export type LaneMode = 'replace' | 'merge' | 'replaceRange'
export type LaneName = ControllerKey | 'cc64'
export interface LanePoint { beat: number; value: number }
export interface BeatRange { startBeat: number; endBeat: number }
export interface PedalPress { startBeat: number; endBeat: number; depth?: number }
export interface NoteFilter { pitchRange?: { min: number; max: number }; beatRange?: BeatRange }
interface ClipTarget { clipId?: string; createdClipIndex?: number }
export type DawCommand =
  | { type: 'track.create'; kind: 'instrument' | 'audio'; instrument?: string; name?: string; initialClip?: MidiClipInput }
  | { type: 'track.rename'; trackId: string; name: string }
  | { type: 'track.delete'; trackId: string }
  | { type: 'track.setVolumeDb'; trackId: string; volumeDb: number | null }
  | { type: 'track.adjustVolumeDb'; trackId: string; deltaDb: number }
  | { type: 'track.setPan'; trackId: string; pan: number }
  | { type: 'track.setMute'; trackId: string; mute: boolean }
  | { type: 'track.setSolo'; trackId: string; solo: boolean }
  | { type: 'track.setInput'; trackId: string; input: TrackInput | null }
  | { type: 'track.setInstrument'; trackId: string; instrument: string }
  | { type: 'project.setTempo'; bpm: number; beat?: number }
  | { type: 'project.setTimeSignature'; numerator: number; denominator: 2 | 4 | 8 | 16 }
  | { type: 'instrument.setParam'; trackId: string; paramId: string; value: number }
  | { type: 'clip.addMidi'; trackId: string } & MidiClipInput
  | { type: 'clip.rename'; clipId: string; name: string }
  | { type: 'clip.move'; clipId: string; startBeat: number; toTrackId?: string }
  | { type: 'clip.delete'; clipId: string }
  | { type: 'clip.repeat'; clipId: string; count: number; startBeat?: number }
  | { type: 'clip.setMute'; clipId: string; mute: boolean }
  | { type: 'clip.setTranspose'; clipId: string; semitones: number }
  | { type: 'clip.setGain'; clipId: string; gainDb: number }
  | { type: 'clip.setFades'; clipId: string; fadeInSeconds?: number; fadeOutSeconds?: number; fadeInCurve?: CommandFadeCurve; fadeOutCurve?: CommandFadeCurve }
  | { type: 'clip.setPitch'; clipId: string; semitones: number; cents?: number; mode?: 'keep' | 'varispeed'; formant?: boolean }
  | { type: 'clip.setSustain'; clipId: string; events: { beat: number; value: number }[] }
  | ({ type: 'lane.set'; lane: LaneName; mode: LaneMode; points: LanePoint[]; range?: BeatRange } & ClipTarget)
  | ({ type: 'lane.delete'; lane: LaneName; range?: BeatRange } & ClipTarget)
  | ({ type: 'lane.pedal'; presses?: PedalPress[]; pattern?: 'perBar' | 'perChord'; mode?: LaneMode; range?: BeatRange } & ClipTarget)
  | ({ type: 'clip.setBendRange'; semitones: number } & ClipTarget)
  | ({ type: 'note.add'; notes: NoteInput[] } & ClipTarget)
  | ({ type: 'note.update'; noteId: string; pitch?: number; start?: number; duration?: number; velocity?: number } & ClipTarget)
  | ({ type: 'note.delete'; noteIds?: string[]; filter?: NoteFilter } & ClipTarget)
  | ({ type: 'clip.setQuantize'; grid: number; swing?: number; strength?: number } & ClipTarget)
  | { type: 'effect.add'; trackId: string; effectType: EffectType; params?: Record<string, number>; variantId?: string }
  | { type: 'effect.setParam'; trackId: string; deviceId: string; paramId: string; value: number }
  | { type: 'effect.remove'; trackId: string; deviceId: string }
  | { type: 'effect.setEnabled'; trackId: string; deviceId: string; enabled: boolean }

export interface RequestIdentity { projectId: string; expectedRevision: number; operationId: string }
export interface CommandRequest extends RequestIdentity { label?: string; commands: DawCommand[] }
export interface HistoryRequest extends RequestIdentity { action: 'undo' | 'redo' }
export interface CreatedIds { trackIds: string[]; clipIds: string[]; deviceIds: string[] }
export interface CommandResult {
  index: number
  type: DawCommand['type']
  changed: boolean
  targetId?: string
  trackId?: string
  createdIds?: CreatedIds
  before?: Record<string, unknown>
  after?: Record<string, unknown>
}
export interface CommandSummary {
  label: string
  commandCount: number
  changedCommandCount: number
  created: { tracks: number; clips: number; notes: number; devices: number }
  deleted: { tracks: number; clips: number; notes: number; devices: number }
  updatedTrackIds: string[]
  updatedClipIds: string[]
  updatedDeviceIds: string[]
  projectLengthBefore: number
  projectLengthAfter: number
}
export interface CommandResponse {
  projectId: string
  revision: number
  operationId: string
  changed: boolean
  summary: string
  changes: CommandSummary
  results: CommandResult[]
}
export interface PreviewResponse extends CommandResponse { preview: true }
export interface HistoryResponse {
  projectId: string
  revision: number
  operationId: string
  action: 'undo' | 'redo'
  changed: boolean
  summary: string
}

type JsonSchema = Record<string, unknown>
const idSchema: JsonSchema = { type: 'string', minLength: 1, maxLength: 200 }
const nameSchema: JsonSchema = { type: 'string', minLength: 1, maxLength: 512 }
const beatSchema: JsonSchema = { type: 'number', minimum: 0, maximum: COMMAND_LIMITS.maxBeat }
const boolSchema: JsonSchema = { type: 'boolean' }
const fadeSchema: JsonSchema = { type: 'number', minimum: 0, maximum: COMMAND_LIMITS.maxFadeSeconds }
const fadeCurveSchema: JsonSchema = { type: 'string', enum: [...COMMAND_FADE_CURVES] }
const effectTypes = EFFECT_TYPES
const objectSchema = (properties: Record<string, JsonSchema>, required = Object.keys(properties)): JsonSchema => ({ type: 'object', properties, required, additionalProperties: false })
const noteSchema: JsonSchema = {
  type: 'object', additionalProperties: false,
  properties: {
    pitch: { type: 'integer', minimum: 0, maximum: 127 }, start: beatSchema,
    duration: { type: 'number', minimum: COMMAND_LIMITS.minNoteBeats, maximum: COMMAND_LIMITS.maxBeat },
    velocity: { type: 'number', minimum: 0, maximum: 1, description: 'Normalized note velocity, not MIDI 1–127.' },
    velocityMidi: { type: 'integer', minimum: 1, maximum: 127, description: 'MIDI velocity 1–127. Stored as velocityMidi/127. Do not also send a conflicting velocity.' },
  },
  required: ['pitch', 'start', 'duration'],
  anyOf: [{ required: ['velocity'] }, { required: ['velocityMidi'] }],
}
const rangeSchema = objectSchema({ startBeat: beatSchema, endBeat: beatSchema })
const lanePointSchema = objectSchema({ beat: beatSchema, value: { type: 'integer', minimum: -8192, maximum: 8191 } })
const laneNameSchema: JsonSchema = { type: 'string', pattern: '^(cc(0|[1-9]\\d?|1[01]\\d|12[0-7])|pitchBend|aftertouch|program)$', description: 'cc64 is the sustain pedal. Other ccN values, pitchBend, aftertouch, and program are controller lanes.' }
const createdClipSchema: JsonSchema = { type: 'integer', minimum: 0, maximum: COMMAND_LIMITS.maxCreatedClips - 1, description: 'Zero-based index of a clip created earlier in this same request (track.create initialClip, clip.addMidi, or clip.repeat). Use instead of clipId.' }
const laneModeSchema: JsonSchema = { type: 'string', enum: ['replace', 'merge', 'replaceRange'] }
const clipTarget = { clipId: idSchema, createdClipIndex: createdClipSchema }
const clipProperties: Record<string, JsonSchema> = {
  name: nameSchema, startBeat: beatSchema,
  lengthBeats: { type: 'number', minimum: COMMAND_LIMITS.minClipBeats, maximum: COMMAND_LIMITS.maxBeat },
  notes: { type: 'array', maxItems: COMMAND_LIMITS.maxNotesPerClip, items: noteSchema },
}
const clipSchema = objectSchema(clipProperties, ['startBeat', 'lengthBeats', 'notes'])
const descriptor = (type: DawCommand['type'], description: string, properties: Record<string, JsonSchema>, required = Object.keys(properties)) => ({
  type, description, inputSchema: objectSchema({ type: { const: type, type: 'string' }, ...properties }, ['type', ...required]),
})

export const COMMAND_METADATA = [
  descriptor('track.create', 'Create a track using a known instrument ID. An instrument track may contain one initial editable MIDI clip.', {
    kind: { type: 'string', enum: ['instrument', 'audio'] }, instrument: idSchema, name: nameSchema, initialClip: clipSchema,
  }, ['kind']),
  descriptor('track.rename', 'Rename the explicit track.', { trackId: idSchema, name: nameSchema }),
  descriptor('track.delete', 'Delete the explicit track and its clips/effects. The transaction can be undone.', { trackId: idSchema }),
  descriptor('track.setVolumeDb', 'Set the track fader in dB. null means silence; gain range is 0–2.', {
    trackId: idSchema, volumeDb: { anyOf: [{ type: 'number', minimum: COMMAND_LIMITS.minVolumeDb, maximum: COMMAND_LIMITS.maxVolumeDb }, { type: 'null' }] },
  }),
  descriptor('track.adjustVolumeDb', 'Apply a relative dB change. A silent fader stays silent; out-of-range results are rejected.', { trackId: idSchema, deltaDb: { type: 'number', minimum: -120, maximum: 120 } }),
  descriptor('track.setPan', 'Set pan from -1 (left) through 0 (center) to 1 (right).', { trackId: idSchema, pan: { type: 'number', minimum: -1, maximum: 1 } }),
  descriptor('track.setMute', 'Set mute explicitly; this is not a toggle.', { trackId: idSchema, mute: boolSchema }),
  descriptor('track.setSolo', 'Set solo explicitly; other tracks are not modified.', { trackId: idSchema, solo: boolSchema }),
  descriptor('track.setInstrument', 'Replace the instrument on an existing instrument track. Resets that instrument\'s parameters to its defaults and clears a previous wavetable or VST3 instrument. Clips stay.', { trackId: idSchema, instrument: idSchema }),
  descriptor('project.setTempo', 'Set the project tempo in quarter notes per minute (30–300). With a tempo map, this edits the point in effect at beat (default 0, the start). It does not add or remove tempo points.', {
    bpm: { type: 'number', minimum: 30, maximum: 300 }, beat: beatSchema,
  }, ['bpm']),
  descriptor('project.setTimeSignature', 'Set the time signature of bar 1. Later meter-map entries stay on their bar numbers. Quarter-note positions do not move.', {
    numerator: { type: 'integer', minimum: 1, maximum: 32 }, denominator: { type: 'integer', enum: [2, 4, 8, 16] },
  }),
  descriptor('track.setInput', 'Choose the physical input an audio track records and monitors: zero-based device channels, one (mono) or two different ones (stereo), with the channel name as label so another computer can re-find it. null = the engine default input. Monitoring and record-enable stay user-only.', {
    trackId: idSchema, input: { anyOf: [{ type: 'null' }, objectSchema({
      channels: { type: 'array', minItems: 1, maxItems: 2, items: { type: 'integer', minimum: 0, maximum: 255 } },
      label: { type: 'string', minLength: 1, maxLength: 128 },
    }, ['channels'])] },
  }),
  descriptor('instrument.setParam', 'Set an instrument parameter in its catalog unit. Waveform banks and modulation routes are preserved; native instruments still require a connected native audio host to sound.', { trackId: idSchema, paramId: idSchema, value: { type: 'number' } }),
  descriptor('clip.addMidi', 'Add editable MIDI notes to an instrument track. Note starts are clip-relative beats; pitch is MIDI 0–127 (60=C3).', { trackId: idSchema, ...clipProperties }, ['trackId', 'startBeat', 'lengthBeats', 'notes']),
  descriptor('clip.rename', 'Rename the explicit clip.', { clipId: idSchema, name: nameSchema }),
  descriptor('clip.move', 'Move a clip to an absolute project beat, optionally to a compatible track. Overlaps are preserved.', { clipId: idSchema, startBeat: beatSchema, toTrackId: idSchema }, ['clipId', 'startBeat']),
  descriptor('clip.delete', 'Delete the explicit clip.', { clipId: idSchema }),
  descriptor('clip.repeat', 'Create count additional copies, spaced by clip length. Default first position is the original clip end.', { clipId: idSchema, count: { type: 'integer', minimum: 1, maximum: COMMAND_LIMITS.maxRepeatCount }, startBeat: beatSchema }, ['clipId', 'count']),
  descriptor('clip.setMute', 'Set clip mute explicitly.', { clipId: idSchema, mute: boolSchema }),
  descriptor('clip.setTranspose', 'Set the non-destructive MIDI clip transposition in semitones; original note pitches remain unchanged.', { clipId: idSchema, semitones: { type: 'integer', minimum: -96, maximum: 96 } }),
  descriptor('clip.setGain', 'Set region gain in dB. -60 or below is silence; audio regions go up to +24 dB, MIDI regions up to +6.02 dB.', { clipId: idSchema, gainDb: { type: 'number', minimum: COMMAND_LIMITS.minClipGainDb, maximum: COMMAND_LIMITS.maxAudioClipGainDb } }),
  descriptor('clip.setFades', 'Audio regions only: set fade-in/out lengths in seconds and/or their curve shapes. Give at least one field. A fade can use what the other fade leaves of the region; longer values are shortened and the result reports the applied length.', {
    clipId: idSchema, fadeInSeconds: fadeSchema, fadeOutSeconds: fadeSchema, fadeInCurve: fadeCurveSchema, fadeOutCurve: fadeCurveSchema,
  }, ['clipId']),
  descriptor('clip.setPitch', 'Audio regions only: region pitch (docs/REGION_PITCH.md). semitones -24..24 plus cents -50..50. mode keep (default) keeps the length; varispeed changes speed with pitch, so the region length scales. formant only applies in keep mode. 0/0 resets. The app renders the result offline; regions with note-level pitch edits are rejected.', {
    clipId: idSchema, semitones: { type: 'integer', minimum: -COMMAND_LIMITS.maxRegionSemitones, maximum: COMMAND_LIMITS.maxRegionSemitones },
    cents: { type: 'integer', minimum: -COMMAND_LIMITS.maxRegionCents, maximum: COMMAND_LIMITS.maxRegionCents }, mode: { type: 'string', enum: ['keep', 'varispeed'] }, formant: boolSchema,
  }, ['clipId', 'semitones']),
  descriptor('clip.setSustain', 'MIDI regions only: replace the sustain pedal (CC64) lane. beat uses the same source beats as stored note starts; value 0-127, 64 or more = pedal down. An empty list removes the pedal. lane.set with lane cc64 is the same operation and also supports merge and replaceRange.', {
    clipId: idSchema, events: { type: 'array', maxItems: COMMAND_LIMITS.maxSustainEvents, items: objectSchema({ beat: beatSchema, value: { type: 'integer', minimum: 0, maximum: 127 } }) },
  }),
  descriptor('lane.set', 'MIDI regions only: edit one controller lane. lane cc64 is the sustain pedal (same storage as clip.setSustain). mode replace writes the whole lane, merge keeps existing points and lets these win on the same beat, replaceRange rewrites only range. Values are integers in the lane range (CC/aftertouch/program 0–127, pitch bend −8192–8191).', {
    ...clipTarget, lane: laneNameSchema, mode: laneModeSchema,
    points: { type: 'array', maxItems: COMMAND_LIMITS.maxLanePoints, items: lanePointSchema },
    range: rangeSchema,
  }, ['lane', 'mode', 'points']),
  descriptor('lane.delete', 'MIDI regions only: clear one controller lane, or only the points inside range. lane cc64 clears the sustain pedal.', {
    ...clipTarget, lane: laneNameSchema, range: rangeSchema,
  }, ['lane']),
  descriptor('lane.pedal', 'MIDI regions only: write the sustain pedal from presses or from a pattern. presses are { startBeat, endBeat, depth? } in source beats (depth 0–127, default 127). pattern perBar holds each bar in the clip or range; perChord holds notes that start within 1/64 beat. mode defaults to replace.', {
    ...clipTarget,
    presses: { type: 'array', maxItems: COMMAND_LIMITS.maxPedalPresses, items: objectSchema({
      startBeat: beatSchema, endBeat: beatSchema, depth: { type: 'integer', minimum: 0, maximum: 127 },
    }, ['startBeat', 'endBeat']) },
    pattern: { type: 'string', enum: ['perBar', 'perChord'] },
    mode: laneModeSchema, range: rangeSchema,
  }, []),
  descriptor('clip.setBendRange', 'MIDI regions only: pitch-bend range in semitones, 0–48. 2 is the default and is stored by omitting the field.', {
    ...clipTarget, semitones: { type: 'integer', minimum: 0, maximum: COMMAND_LIMITS.maxBendRangeSemitones },
  }, ['semitones']),
  descriptor('note.add', 'MIDI regions only: append notes. velocity is normalized 0–1; velocityMidi 1–127 is converted as n/127. The note must end inside the clip. One command may add many notes and still counts as one undo step.', {
    ...clipTarget, notes: { type: 'array', minItems: 1, maxItems: COMMAND_LIMITS.maxNotesPerClip, items: noteSchema },
  }, ['notes']),
  descriptor('note.update', 'MIDI regions only: change one note by noteId. Give at least one of pitch, start, duration, velocity, or velocityMidi. Omitted fields stay as they are.', {
    ...clipTarget, noteId: idSchema,
    pitch: { type: 'integer', minimum: 0, maximum: 127 }, start: beatSchema,
    duration: { type: 'number', minimum: COMMAND_LIMITS.minNoteBeats, maximum: COMMAND_LIMITS.maxBeat },
    velocity: { type: 'number', minimum: 0, maximum: 1 },
    velocityMidi: { type: 'integer', minimum: 1, maximum: 127 },
  }, ['noteId']),
  descriptor('note.delete', 'MIDI regions only: delete notes by noteIds, by filter, or by both (intersection). filter.pitchRange is inclusive. filter.beatRange matches note starts in [startBeat, endBeat). An empty filter deletes every note. Unknown note ids reject the whole command.', {
    ...clipTarget,
    noteIds: { type: 'array', minItems: 1, maxItems: COMMAND_LIMITS.maxNotesPerClip, items: idSchema },
    filter: objectSchema({
      pitchRange: objectSchema({ min: { type: 'integer', minimum: 0, maximum: 127 }, max: { type: 'integer', minimum: 0, maximum: 127 } }),
      beatRange: rangeSchema,
    }, []),
  }, []),
  descriptor('clip.setQuantize', 'MIDI regions only: non-destructive playback quantize. grid 0 turns it off; other grids are the project quantize list (quarter-note beats, including triplets). swing 0–100 (50 = straight) and strength 0–100 (100 = full). Stored notes are not moved.', {
    ...clipTarget,
    grid: { type: 'number', minimum: 0, maximum: 4, description: '0 or one of the playback quantize grids in beats.' },
    swing: { type: 'number', minimum: 0, maximum: 100 },
    strength: { type: 'number', minimum: 0, maximum: 100 },
  }, ['grid']),
  descriptor('effect.add', 'Append a built-in insert effect (시김새). variantId (get_catalog effects[].variants) starts from a named library preset of that effect and shows its name; params then override. Unknown parameter names or values outside the catalog are rejected.', { trackId: idSchema, effectType: { type: 'string', enum: effectTypes }, params: { type: 'object', additionalProperties: { type: 'number' }, maxProperties: 32 }, variantId: { type: 'string', enum: SIGIMSAE_VARIANTS.map(variant => variant.id) } }, ['trackId', 'effectType']),
  descriptor('effect.setParam', 'Set one parameter using its native catalog unit, not a normalized knob value.', { trackId: idSchema, deviceId: idSchema, paramId: idSchema, value: { type: 'number' } }),
  descriptor('effect.remove', 'Remove the explicit insert effect.', { trackId: idSchema, deviceId: idSchema }),
  descriptor('effect.setEnabled', 'Set insert enable/bypass explicitly.', { trackId: idSchema, deviceId: idSchema, enabled: boolSchema }),
] as const

const identityProperties: Record<string, JsonSchema> = {
  projectId: idSchema,
  expectedRevision: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
  operationId: { type: 'string', minLength: 1, maxLength: 128 },
}
export const COMMAND_REQUEST_SCHEMA = objectSchema({
  ...identityProperties, label: { type: 'string', minLength: 1, maxLength: 200 },
  commands: { type: 'array', minItems: 1, maxItems: COMMAND_LIMITS.maxCommands, items: { oneOf: COMMAND_METADATA.map(item => item.inputSchema) } },
}, ['projectId', 'expectedRevision', 'operationId', 'commands'])
export const HISTORY_REQUEST_SCHEMA = objectSchema({ ...identityProperties, action: { type: 'string', enum: ['undo', 'redo'] } })
export const COMMAND_UNSUPPORTED = ['recording', 'audioDeviceMutation', 'automation', 'tempoMapPoints', 'meterMap', 'stemRendering', 'audioAnalysis', 'codeEvaluation'] as const

function fail(path: string, message: string): never { throw new DomainError('INVALID_ARGUMENT', `${path}: ${message}`, { path }) }
function record(value: unknown, path: string, fields?: readonly string[]): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail(path, 'must be an object')
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) fail(path, 'must be a plain JSON object')
  if (Object.getOwnPropertySymbols(value).length) fail(path, 'symbol keys are not supported')
  const source = value as Record<string, unknown>
  if (fields) for (const key of Object.keys(source)) if (!fields.includes(key)) fail(`${path}.${key}`, 'unknown field')
  return source
}
function string(value: unknown, path: string, max = 200, trim = false): string {
  if (typeof value !== 'string') fail(path, 'must be a string')
  const result = trim ? value.trim() : value
  if (!result.length || result.length > max) fail(path, `must contain 1–${max} characters`)
  return result
}
function numeric(value: unknown, path: string, min: number, max: number, integer = false): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max || (integer && !Number.isSafeInteger(value))) fail(path, `must be a finite ${integer ? 'integer' : 'number'} in ${min}–${max}`)
  return value
}
function boolean(value: unknown, path: string): boolean { if (typeof value !== 'boolean') fail(path, 'must be a boolean'); return value }

function resolveVelocity(velocity: unknown, velocityMidi: unknown, path: string): number {
  if (velocity === undefined && velocityMidi === undefined) fail(path, 'velocity (0–1) or velocityMidi (1–127) is required')
  const midi = velocityMidi === undefined ? undefined : numeric(velocityMidi, `${path}.velocityMidi`, 1, 127, true)
  const norm = velocity === undefined ? undefined : numeric(velocity, `${path}.velocity`, 0, 1)
  if (midi !== undefined && norm !== undefined && Math.abs(midi / 127 - norm) > 0.5 / 127 + 1e-9) fail(path, 'velocity and velocityMidi disagree')
  return midi !== undefined ? midi / 127 : norm!
}

function parseNote(value: unknown, path: string, lengthBeats?: number): NoteInput {
  const n = record(value, path, ['pitch', 'start', 'duration', 'velocity', 'velocityMidi'])
  const note: NoteInput = {
    pitch: numeric(n.pitch, `${path}.pitch`, 0, 127, true),
    start: numeric(n.start, `${path}.start`, 0, COMMAND_LIMITS.maxBeat),
    duration: numeric(n.duration, `${path}.duration`, COMMAND_LIMITS.minNoteBeats, COMMAND_LIMITS.maxBeat),
    velocity: resolveVelocity(n.velocity, n.velocityMidi, path),
  }
  if (lengthBeats !== undefined && note.start + note.duration > lengthBeats + 1e-9) fail(path, 'note end must be inside the clip')
  return note
}

function parseLaneName(value: unknown, path: string): LaneName {
  const lane = string(value, path, 16)
  if (lane === 'cc64') return lane
  if (!isControllerKey(lane)) fail(path, 'must be cc64, cc0–cc127 except cc64, pitchBend, aftertouch, or program')
  return lane
}

function parseLanePoint(value: unknown, path: string, lane: LaneName): LanePoint {
  const point = record(value, path, ['beat', 'value'])
  const beat = numeric(point.beat, `${path}.beat`, 0, COMMAND_LIMITS.maxBeat)
  const spec = lane === 'cc64' ? { min: 0, max: 127 } : controllerSpec(lane)
  return { beat, value: numeric(point.value, `${path}.value`, spec.min, spec.max, true) }
}

function parseRange(value: unknown, path: string): BeatRange {
  const range = record(value, path, ['startBeat', 'endBeat'])
  const startBeat = numeric(range.startBeat, `${path}.startBeat`, 0, COMMAND_LIMITS.maxBeat)
  const endBeat = numeric(range.endBeat, `${path}.endBeat`, 0, COMMAND_LIMITS.maxBeat)
  if (!(endBeat > startBeat)) fail(path, 'endBeat must be greater than startBeat')
  return { startBeat, endBeat }
}

function parseClipTarget(c: Record<string, unknown>, path: string): ClipTarget {
  const hasId = c.clipId !== undefined
  const hasCreated = c.createdClipIndex !== undefined
  if (hasId === hasCreated) fail(path, 'give exactly one of clipId or createdClipIndex')
  if (hasCreated) return { createdClipIndex: numeric(c.createdClipIndex, `${path}.createdClipIndex`, 0, COMMAND_LIMITS.maxCreatedClips - 1, true) }
  return { clipId: string(c.clipId, `${path}.clipId`) }
}

function parseQuantizeGrid(value: unknown, path: string): number {
  const grid = numeric(value, path, 0, 4)
  const match = QUANTIZE_VALUES.find(item => Math.abs(item - grid) <= 1e-6)
  if (match === undefined) fail(path, 'must be 0 or one of the playback quantize grids')
  return match
}

function parseMidiClip(value: unknown, path: string, fields = ['name', 'startBeat', 'lengthBeats', 'notes']): MidiClipInput {
  const c = record(value, path, fields)
  const lengthBeats = numeric(c.lengthBeats, `${path}.lengthBeats`, COMMAND_LIMITS.minClipBeats, COMMAND_LIMITS.maxBeat)
  const startBeat = numeric(c.startBeat, `${path}.startBeat`, 0, COMMAND_LIMITS.maxBeat)
  if (startBeat + lengthBeats > COMMAND_LIMITS.maxBeat) fail(path, 'clip end exceeds the project position limit')
  if (!Array.isArray(c.notes) || c.notes.length > COMMAND_LIMITS.maxNotesPerClip) fail(`${path}.notes`, `must be an array of at most ${COMMAND_LIMITS.maxNotesPerClip} notes`)
  const notes = c.notes.map((item, index) => parseNote(item, `${path}.notes[${index}]`, lengthBeats))
  return { startBeat, lengthBeats, notes, ...(c.name === undefined ? {} : { name: string(c.name, `${path}.name`, 512, true) }) }
}

export function parseCommand(value: unknown, index = 0): DawCommand {
  const path = `commands[${index}]`, base = record(value, path)
  const type = string(base.type, `${path}.type`, 80)
  const meta = COMMAND_METADATA.find(item => item.type === type)
  if (!meta) throw new DomainError('UNSUPPORTED_COMMAND', `Unknown command: ${type}`, { index, type })
  const fields = Object.keys(meta.inputSchema.properties as Record<string, unknown>)
  const c = record(base, path, fields)
  const trackId = () => string(c.trackId, `${path}.trackId`)
  const clipId = () => string(c.clipId, `${path}.clipId`)
  const deviceId = () => string(c.deviceId, `${path}.deviceId`)
  const name = () => string(c.name, `${path}.name`, 512, true)
  switch (c.type) {
    case 'track.create': {
      if (c.kind !== 'audio' && c.kind !== 'instrument') fail(`${path}.kind`, 'must be audio or instrument')
      if (c.kind === 'audio' && c.initialClip !== undefined) fail(`${path}.initialClip`, 'MIDI clips require an instrument track')
      return { type: c.type, kind: c.kind,
        ...(c.instrument === undefined ? {} : { instrument: string(c.instrument, `${path}.instrument`) }),
        ...(c.name === undefined ? {} : { name: name() }),
        ...(c.initialClip === undefined ? {} : { initialClip: parseMidiClip(c.initialClip, `${path}.initialClip`) }),
      }
    }
    case 'track.rename': return { type: c.type, trackId: trackId(), name: name() }
    case 'track.delete': return { type: c.type, trackId: trackId() }
    case 'track.setVolumeDb': return { type: c.type, trackId: trackId(), volumeDb: c.volumeDb === null ? null : numeric(c.volumeDb, `${path}.volumeDb`, COMMAND_LIMITS.minVolumeDb, COMMAND_LIMITS.maxVolumeDb) }
    case 'track.adjustVolumeDb': return { type: c.type, trackId: trackId(), deltaDb: numeric(c.deltaDb, `${path}.deltaDb`, -120, 120) }
    case 'track.setPan': return { type: c.type, trackId: trackId(), pan: numeric(c.pan, `${path}.pan`, -1, 1) }
    case 'track.setMute': return { type: c.type, trackId: trackId(), mute: boolean(c.mute, `${path}.mute`) }
    case 'track.setSolo': return { type: c.type, trackId: trackId(), solo: boolean(c.solo, `${path}.solo`) }
    case 'track.setInput': {
      if (c.input === null) return { type: c.type, trackId: trackId(), input: null }
      const input = record(c.input, `${path}.input`, ['channels', 'label'])
      if (!Array.isArray(input.channels) || input.channels.length < 1 || input.channels.length > 2) fail(`${path}.input.channels`, 'must list one or two channels')
      const channels = input.channels.map((channel, index) => numeric(channel, `${path}.input.channels[${index}]`, 0, 255, true))
      if (channels.length === 2 && channels[0] === channels[1]) fail(`${path}.input.channels`, 'must be two different channels')
      return { type: c.type, trackId: trackId(), input: { channels: channels as TrackInput['channels'], ...(input.label === undefined ? {} : { label: string(input.label, `${path}.input.label`, 128) }) } }
    }
    case 'track.setInstrument': return { type: c.type, trackId: trackId(), instrument: string(c.instrument, `${path}.instrument`) }
    case 'project.setTempo': return { type: c.type, bpm: numeric(c.bpm, `${path}.bpm`, 30, 300), ...(c.beat === undefined ? {} : { beat: numeric(c.beat, `${path}.beat`, 0, COMMAND_LIMITS.maxBeat) }) }
    case 'project.setTimeSignature': {
      const numerator = numeric(c.numerator, `${path}.numerator`, 1, 32, true)
      const denominator = numeric(c.denominator, `${path}.denominator`, 2, 16, true)
      if (denominator !== 2 && denominator !== 4 && denominator !== 8 && denominator !== 16) fail(`${path}.denominator`, 'must be 2, 4, 8 or 16')
      return { type: c.type, numerator, denominator }
    }
    case 'instrument.setParam': return { type: c.type, trackId: trackId(), paramId: string(c.paramId, `${path}.paramId`), value: numeric(c.value, `${path}.value`, -Number.MAX_VALUE, Number.MAX_VALUE) }
    case 'clip.addMidi': return { type: c.type, trackId: trackId(), ...parseMidiClip(c, path, fields) }
    case 'clip.rename': return { type: c.type, clipId: clipId(), name: name() }
    case 'clip.move': return { type: c.type, clipId: clipId(), startBeat: numeric(c.startBeat, `${path}.startBeat`, 0, COMMAND_LIMITS.maxBeat), ...(c.toTrackId === undefined ? {} : { toTrackId: string(c.toTrackId, `${path}.toTrackId`) }) }
    case 'clip.delete': return { type: c.type, clipId: clipId() }
    case 'clip.repeat': return { type: c.type, clipId: clipId(), count: numeric(c.count, `${path}.count`, 1, COMMAND_LIMITS.maxRepeatCount, true), ...(c.startBeat === undefined ? {} : { startBeat: numeric(c.startBeat, `${path}.startBeat`, 0, COMMAND_LIMITS.maxBeat) }) }
    case 'clip.setMute': return { type: c.type, clipId: clipId(), mute: boolean(c.mute, `${path}.mute`) }
    case 'clip.setTranspose': return { type: c.type, clipId: clipId(), semitones: numeric(c.semitones, `${path}.semitones`, -96, 96, true) }
    case 'clip.setGain': return { type: c.type, clipId: clipId(), gainDb: numeric(c.gainDb, `${path}.gainDb`, COMMAND_LIMITS.minClipGainDb, COMMAND_LIMITS.maxAudioClipGainDb) }
    case 'clip.setFades': {
      const curve = (value: unknown, key: string): CommandFadeCurve => { if (!COMMAND_FADE_CURVES.includes(value as CommandFadeCurve)) fail(`${path}.${key}`, `must be one of ${COMMAND_FADE_CURVES.join(', ')}`); return value as CommandFadeCurve }
      const result: DawCommand = { type: c.type, clipId: clipId(),
        ...(c.fadeInSeconds === undefined ? {} : { fadeInSeconds: numeric(c.fadeInSeconds, `${path}.fadeInSeconds`, 0, COMMAND_LIMITS.maxFadeSeconds) }),
        ...(c.fadeOutSeconds === undefined ? {} : { fadeOutSeconds: numeric(c.fadeOutSeconds, `${path}.fadeOutSeconds`, 0, COMMAND_LIMITS.maxFadeSeconds) }),
        ...(c.fadeInCurve === undefined ? {} : { fadeInCurve: curve(c.fadeInCurve, 'fadeInCurve') }),
        ...(c.fadeOutCurve === undefined ? {} : { fadeOutCurve: curve(c.fadeOutCurve, 'fadeOutCurve') }),
      }
      if (Object.keys(result).length === 2) fail(path, 'give at least one of fadeInSeconds, fadeOutSeconds, fadeInCurve, fadeOutCurve')
      return result
    }
    case 'clip.setPitch': {
      if (c.mode !== undefined && c.mode !== 'keep' && c.mode !== 'varispeed') fail(`${path}.mode`, 'must be keep or varispeed')
      const semitones = numeric(c.semitones, `${path}.semitones`, -COMMAND_LIMITS.maxRegionSemitones, COMMAND_LIMITS.maxRegionSemitones, true)
      const cents = c.cents === undefined ? undefined : numeric(c.cents, `${path}.cents`, -COMMAND_LIMITS.maxRegionCents, COMMAND_LIMITS.maxRegionCents, true)
      if (cents && Math.abs(semitones) === COMMAND_LIMITS.maxRegionSemitones && Math.sign(cents) === Math.sign(semitones)) fail(`${path}.cents`, `the total must stay within ±${COMMAND_LIMITS.maxRegionSemitones} semitones`)
      const formant = c.formant === undefined ? undefined : boolean(c.formant, `${path}.formant`)
      if (formant && c.mode === 'varispeed') fail(`${path}.formant`, 'formant preservation only applies in keep mode')
      return { type: c.type, clipId: clipId(), semitones, ...(cents === undefined ? {} : { cents }), ...(c.mode === undefined ? {} : { mode: c.mode as 'keep' | 'varispeed' }), ...(formant === undefined ? {} : { formant }) }
    }
    case 'clip.setSustain': {
      if (!Array.isArray(c.events) || c.events.length > COMMAND_LIMITS.maxSustainEvents) fail(`${path}.events`, `must be an array of at most ${COMMAND_LIMITS.maxSustainEvents} events`)
      const events = c.events.map((value, index) => {
        const p = `${path}.events[${index}]`, e = record(value, p, ['beat', 'value'])
        return { beat: numeric(e.beat, `${p}.beat`, 0, COMMAND_LIMITS.maxBeat), value: numeric(e.value, `${p}.value`, 0, 127, true) }
      })
      return { type: c.type, clipId: clipId(), events }
    }
    case 'lane.set': {
      const lane = parseLaneName(c.lane, `${path}.lane`)
      if (c.mode !== 'replace' && c.mode !== 'merge' && c.mode !== 'replaceRange') fail(`${path}.mode`, 'must be replace, merge, or replaceRange')
      if (!Array.isArray(c.points) || c.points.length > COMMAND_LIMITS.maxLanePoints) fail(`${path}.points`, `must be an array of at most ${COMMAND_LIMITS.maxLanePoints} points`)
      const points = c.points.map((item, index) => parseLanePoint(item, `${path}.points[${index}]`, lane))
      const range = c.range === undefined ? undefined : parseRange(c.range, `${path}.range`)
      if (c.mode === 'replaceRange' && !range) fail(`${path}.range`, 'replaceRange requires range')
      return { type: c.type, ...parseClipTarget(c, path), lane, mode: c.mode, points, ...(range ? { range } : {}) }
    }
    case 'lane.delete': {
      const lane = parseLaneName(c.lane, `${path}.lane`)
      const range = c.range === undefined ? undefined : parseRange(c.range, `${path}.range`)
      return { type: c.type, ...parseClipTarget(c, path), lane, ...(range ? { range } : {}) }
    }
    case 'lane.pedal': {
      const hasPresses = c.presses !== undefined
      const hasPattern = c.pattern !== undefined
      if (hasPresses === hasPattern) fail(path, 'give exactly one of presses or pattern')
      if (c.mode !== undefined && c.mode !== 'replace' && c.mode !== 'merge' && c.mode !== 'replaceRange') fail(`${path}.mode`, 'must be replace, merge, or replaceRange')
      if (c.mode === 'replaceRange' && c.range === undefined) fail(`${path}.range`, 'replaceRange requires range')
      const range = c.range === undefined ? undefined : parseRange(c.range, `${path}.range`)
      let presses: PedalPress[] | undefined
      let pattern: 'perBar' | 'perChord' | undefined
      if (hasPresses) {
        if (!Array.isArray(c.presses) || !c.presses.length || c.presses.length > COMMAND_LIMITS.maxPedalPresses) fail(`${path}.presses`, `must contain 1–${COMMAND_LIMITS.maxPedalPresses} presses`)
        presses = c.presses.map((item, index) => {
          const press = record(item, `${path}.presses[${index}]`, ['startBeat', 'endBeat', 'depth'])
          const startBeat = numeric(press.startBeat, `${path}.presses[${index}].startBeat`, 0, COMMAND_LIMITS.maxBeat)
          const endBeat = numeric(press.endBeat, `${path}.presses[${index}].endBeat`, 0, COMMAND_LIMITS.maxBeat)
          if (!(endBeat > startBeat)) fail(`${path}.presses[${index}]`, 'endBeat must be greater than startBeat')
          const depth = press.depth === undefined ? undefined : numeric(press.depth, `${path}.presses[${index}].depth`, 0, 127, true)
          return { startBeat, endBeat, ...(depth === undefined ? {} : { depth }) }
        })
      } else {
        if (c.pattern !== 'perBar' && c.pattern !== 'perChord') fail(`${path}.pattern`, 'must be perBar or perChord')
        pattern = c.pattern
      }
      return { type: c.type, ...parseClipTarget(c, path), ...(presses ? { presses } : {}), ...(pattern ? { pattern } : {}), ...(c.mode === undefined ? {} : { mode: c.mode }), ...(range ? { range } : {}) }
    }
    case 'clip.setBendRange': return { type: c.type, ...parseClipTarget(c, path), semitones: numeric(c.semitones, `${path}.semitones`, 0, COMMAND_LIMITS.maxBendRangeSemitones, true) }
    case 'note.add': {
      if (!Array.isArray(c.notes) || !c.notes.length || c.notes.length > COMMAND_LIMITS.maxNotesPerClip) fail(`${path}.notes`, `must contain 1–${COMMAND_LIMITS.maxNotesPerClip} notes`)
      return { type: c.type, ...parseClipTarget(c, path), notes: c.notes.map((item, index) => parseNote(item, `${path}.notes[${index}]`)) }
    }
    case 'note.update': {
      const patch: { pitch?: number; start?: number; duration?: number; velocity?: number } = {}
      if (c.pitch !== undefined) patch.pitch = numeric(c.pitch, `${path}.pitch`, 0, 127, true)
      if (c.start !== undefined) patch.start = numeric(c.start, `${path}.start`, 0, COMMAND_LIMITS.maxBeat)
      if (c.duration !== undefined) patch.duration = numeric(c.duration, `${path}.duration`, COMMAND_LIMITS.minNoteBeats, COMMAND_LIMITS.maxBeat)
      if (c.velocity !== undefined || c.velocityMidi !== undefined) patch.velocity = resolveVelocity(c.velocity, c.velocityMidi, path)
      if (!Object.keys(patch).length) fail(path, 'change at least one of pitch, start, duration, velocity, or velocityMidi')
      return { type: c.type, ...parseClipTarget(c, path), noteId: string(c.noteId, `${path}.noteId`), ...patch }
    }
    case 'note.delete': {
      if (c.noteIds === undefined && c.filter === undefined) fail(path, 'give noteIds or filter')
      let noteIds: string[] | undefined
      if (c.noteIds !== undefined) {
        if (!Array.isArray(c.noteIds) || !c.noteIds.length || c.noteIds.length > COMMAND_LIMITS.maxNotesPerClip) fail(`${path}.noteIds`, `must contain 1–${COMMAND_LIMITS.maxNotesPerClip} ids`)
        noteIds = c.noteIds.map((item, index) => string(item, `${path}.noteIds[${index}]`))
        if (new Set(noteIds).size !== noteIds.length) fail(`${path}.noteIds`, 'ids must be unique')
      }
      let filter: NoteFilter | undefined
      if (c.filter !== undefined) {
        const source = record(c.filter, `${path}.filter`, ['pitchRange', 'beatRange'])
        if (source.pitchRange === undefined && source.beatRange === undefined) filter = {}
        else {
          let pitchRange: NoteFilter['pitchRange']
          if (source.pitchRange !== undefined) {
            const pitch = record(source.pitchRange, `${path}.filter.pitchRange`, ['min', 'max'])
            const min = numeric(pitch.min, `${path}.filter.pitchRange.min`, 0, 127, true)
            const max = numeric(pitch.max, `${path}.filter.pitchRange.max`, 0, 127, true)
            if (max < min) fail(`${path}.filter.pitchRange`, 'max must be greater than or equal to min')
            pitchRange = { min, max }
          }
          filter = { ...(pitchRange ? { pitchRange } : {}), ...(source.beatRange === undefined ? {} : { beatRange: parseRange(source.beatRange, `${path}.filter.beatRange`) }) }
        }
      }
      return { type: c.type, ...parseClipTarget(c, path), ...(noteIds ? { noteIds } : {}), ...(filter ? { filter } : {}) }
    }
    case 'clip.setQuantize': {
      const grid = parseQuantizeGrid(c.grid, `${path}.grid`)
      const swing = c.swing === undefined ? undefined : numeric(c.swing, `${path}.swing`, 0, 100)
      const strength = c.strength === undefined ? undefined : numeric(c.strength, `${path}.strength`, 0, 100)
      return { type: c.type, ...parseClipTarget(c, path), grid, ...(swing === undefined ? {} : { swing }), ...(strength === undefined ? {} : { strength }) }
    }
    case 'effect.add': {
      if (!effectTypes.includes(c.effectType as EffectType)) fail(`${path}.effectType`, 'unknown built-in effect')
      let params: Record<string, number> | undefined
      if (c.params !== undefined) {
        const source = record(c.params, `${path}.params`)
        if (Object.keys(source).length > 256) fail(`${path}.params`, 'too many parameters')
        params = {}
        for (const [key, value] of Object.entries(source)) {
          string(key, `${path}.params key`)
          Object.defineProperty(params, key, { value: numeric(value, `${path}.params.${key}`, -Number.MAX_VALUE, Number.MAX_VALUE), enumerable: true, writable: true, configurable: true })
        }
      }
      let variantId: string | undefined
      if (c.variantId !== undefined) {
        const variant = sigimsaeVariant(string(c.variantId, `${path}.variantId`))
        if (!variant || variant.effectType !== c.effectType) fail(`${path}.variantId`, 'unknown variant for this effect')
        variantId = variant!.id
      }
      return { type: c.type, trackId: trackId(), effectType: c.effectType as EffectType, ...(params ? { params } : {}), ...(variantId ? { variantId } : {}) }
    }
    case 'effect.setParam': return { type: c.type, trackId: trackId(), deviceId: deviceId(), paramId: string(c.paramId, `${path}.paramId`), value: numeric(c.value, `${path}.value`, -Number.MAX_VALUE, Number.MAX_VALUE) }
    case 'effect.remove': return { type: c.type, trackId: trackId(), deviceId: deviceId() }
    case 'effect.setEnabled': return { type: c.type, trackId: trackId(), deviceId: deviceId(), enabled: boolean(c.enabled, `${path}.enabled`) }
    default: throw new DomainError('UNSUPPORTED_COMMAND', 'Unsupported command')
  }
}

function identity(value: Record<string, unknown>): RequestIdentity {
  return {
    projectId: string(value.projectId, 'projectId'), expectedRevision: numeric(value.expectedRevision, 'expectedRevision', 0, Number.MAX_SAFE_INTEGER, true),
    operationId: string(value.operationId, 'operationId', 128),
  }
}
export function parseCommandRequest(value: unknown): CommandRequest {
  const request = record(value, 'request', ['projectId', 'expectedRevision', 'operationId', 'label', 'commands'])
  if (!Array.isArray(request.commands) || !request.commands.length || request.commands.length > COMMAND_LIMITS.maxCommands) fail('commands', `must contain 1–${COMMAND_LIMITS.maxCommands} commands`)
  const ids = identity(request)
  let inputNotes = 0
  const commands = request.commands.map((value, index) => {
    const command = parseCommand(value, index)
    inputNotes += command.type === 'clip.addMidi' ? command.notes.length : command.type === 'track.create' ? command.initialClip?.notes.length ?? 0 : command.type === 'note.add' ? command.notes.length : 0
    if (inputNotes > COMMAND_LIMITS.maxCreatedNotes) throw new DomainError('LIMIT_EXCEEDED', '한 번의 요청에 포함할 수 있는 음표 수를 초과했습니다.', { kind: 'notes', actual: inputNotes, limit: COMMAND_LIMITS.maxCreatedNotes, commandIndex: index })
    return command
  })
  return { ...ids, commands, ...(request.label === undefined ? {} : { label: string(request.label, 'label', 200, true) }) }
}
export function parseHistoryRequest(value: unknown): HistoryRequest {
  const request = record(value, 'request', ['projectId', 'expectedRevision', 'operationId', 'action'])
  if (request.action !== 'undo' && request.action !== 'redo') fail('action', 'must be undo or redo')
  return { ...identity(request), action: request.action }
}

/** Stable JSON comparison ignores object key order, but keeps arrays and all submitted values. */
export function requestFingerprint(value: unknown): string {
  const encode = (item: unknown): string => {
    if (Array.isArray(item)) return `[${item.map(encode).join(',')}]`
    if (item && typeof item === 'object') return `{${Object.keys(item).sort().map(key => `${JSON.stringify(key)}:${encode((item as Record<string, unknown>)[key])}`).join(',')}}`
    return JSON.stringify(item) ?? 'undefined'
  }
  return encode(value)
}
