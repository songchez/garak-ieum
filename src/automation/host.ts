import { ProjectSession } from '../core/ProjectSession'
import { COMMAND_LIMITS, COMMAND_METADATA, COMMAND_REQUEST_SCHEMA, COMMAND_UNSUPPORTED, HISTORY_REQUEST_SCHEMA, DomainError, type CommandRequest, type HistoryRequest } from '../core/commands'
import { EFFECT_DEFS } from '../core/devices'
import { SIGIMSAE_VARIANTS } from '../core/sigimsaeVariants'
import { GM_KIT_NAMES, INSTRUMENTS } from '../core/instruments'
import { bendRangeOf, controllerKeys, isControllerKey } from '../core/controllers'
import { lanePoints, summarizePoints } from '../core/laneEdit'
import { MAX_MIDI_EXPORT_BRIDGE_BYTES, exportProjectMidi, midiBytesToBase64, selectMidiExport } from '../core/midiExport'
import { sustainSpans } from '../core/sustain'
import type { MidiClip, Project, RenderBitDepth, Track, TransportSnapshot } from '../core/types'
import { monitorModeOf } from '../core/trackActions'
import { sendsOf } from '../core/sends'
import { meterMapOf } from '../core/meterMap'
import { BRIDGE_PROTOCOL_VERSION, type BridgeParams, type DawMethod } from './protocol'

export interface DawSelection {
  focusedTrackId: string | null
  trackIds: string[]
  clipIds: string[]
}
export interface DawRuntime {
  ready: boolean
  editsAllowed: boolean
  blockedReason: string | null
  persistence: 'loading' | 'pending' | 'saved' | 'error'
}
export interface DawHostOptions {
  session: ProjectSession
  getSelection: () => DawSelection
  getTransport: () => TransportSnapshot
  getRuntime: () => DawRuntime
  /** Called after the project transaction has committed; audio/storage remain separate lifecycles. */
  onMutation?: (summary: string) => void
  /** Playback. Absent in a headless preview; the method then reports that transport is unavailable. */
  controlTransport?: (action: TransportControl) => Promise<TransportSnapshot> | TransportSnapshot
  /** Offline mix to a WAV file on this computer. Returns the path the desktop host wrote. */
  renderMix?: (request: { bitDepth: RenderBitDepth; fileName?: string }) => Promise<MixRenderResult> | MixRenderResult
}

export type TransportControl =
  | { action: 'play' | 'stop' | 'goToStart' | 'state' }
  | { action: 'seek'; beat: number }

export interface MixRenderResult {
  path: string
  sampleRate: number
  frames: number
  bitDepth: RenderBitDepth
}

const units = {
  pitch: 'MIDI integer 0..127; displayed middle C is C3=60',
  position: 'Zero-based quarter-note beats. clip startBeat is absolute; stored note start is source-relative. Region-local note start = note.start - (clip.sourceOffsetBeats ?? 0); new MIDI clips use offset 0.',
  regionLoop: 'loop=true repeats the visible source window; loopLengthBeats optionally bounds the total span from startBeat. The next region or project end can stop repeats sooner. Missing loopLengthBeats means continuous.',
  meter: 'project.timeSignature is the meter of bar 1: numerator/denominator (numerator 1..32; denominator 2, 4, 8 or 16). beatsPerBar is its quarter-note length = numerator * 4 / denominator; user bar 1 starts at beat 0. project.meterMap lists time-signature changes (read-only here) as { bar (zero-based), beat (quarter-note bar line), numerator, denominator }, the first at bar 0; later bars use the meter in effect, so never derive bar numbers from beatsPerBar alone. BPM remains quarter notes per minute.',
  noteVelocity: '0..1 normalized; distinct from MIDI-unit region/track velocity offsets',
  volume: 'track volume is linear gain 0..2; volumeDb uses 20*log10(gain), null means silence',
  pan: '-1=left, 0=center, 1=right',
  delayTicks: '960 ticks per quarter note; notes themselves are stored in beats',
  trackInput: 'input.channels are zero-based physical device channels (one = mono, two = stereo); label is the channel name used to re-find it on other hardware; null = engine default input. monitorMode in/auto/off is read-only here (live state set by the user). inputRoute (read-only) replaces input when set: { kind: track, trackId, tap: preFx|postFx|postFader } records another track, { kind: master } resamples the master mix, { kind: none } is a deleted source.',
  sends: "kind 'return' is an aux (return) track: no regions or inputs, its own effect chain, output to the master. sends (read-only) lists an audio/instrument track's aux sends: returnId, level (linear gain 0..2 like volume, 0 = off), levelDb (null = silence), pre (true = pre-fader, false = post-fader). Returns have no sends.",
}
const unsupported = [
  'audio capture and device changes', 'audio asset transfer',
  'effective playback-note queries', 'piano-roll note selection', 'automation',
  'tempo-map points other than the tempo at a beat (project.setTempo)',
  'meter changes after bar 1 (project.setTimeSignature changes bar 1 only)',
  'editing sends/returns through MCP (read-only) and sidechain', 'external VST/AU/CLAP',
  'bounce, freeze and stem export (render_mix writes the stereo mix)',
  'audio analysis', 'composition-language execution',
  'selective undo of a non-latest transaction',
]

function object(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new DomainError('INVALID_REQUEST', '조회 조건은 객체여야 합니다.')
  for (const key of Object.keys(value)) if (!keys.includes(key)) throw new DomainError('INVALID_REQUEST', `지원하지 않는 조회 조건: ${key}`)
  return value as Record<string, unknown>
}
function identifier(value: unknown, name: string): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !value.length || value.length > 200) throw new DomainError('INVALID_REQUEST', `${name} 형식이 올바르지 않습니다.`)
  return value
}
function page(value: unknown, fallback: number, min: number, max: number, name: string): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) throw new DomainError('INVALID_REQUEST', `${name}은 ${min}~${max} 정수여야 합니다.`)
  return value
}
function trackSummary(track: Track) {
  return {
    id: track.id, name: track.name, kind: track.kind, instrument: track.instrument,
    volume: track.volume, volumeDb: track.volume === 0 ? null : 20 * Math.log10(track.volume), pan: track.pan,
    mute: track.mute, solo: track.solo, soloSafe: track.soloSafe, enabled: track.enabled,
    armed: track.armed, monitor: track.monitor, monitorMode: monitorModeOf(track), hidden: track.hidden, color: track.color,
    input: track.input ? { channels: [...track.input.channels], ...(track.input.label === undefined ? {} : { label: track.input.label }) } : null,
    inputRoute: track.kind === 'audio' && track.inputRoute ? { ...track.inputRoute } : null,
    clipCount: track.clips.length, effectCount: track.devices.length,
    sends: sendsOf(track).map(send => ({ returnId: send.returnId, level: send.level, levelDb: send.level === 0 ? null : 20 * Math.log10(send.level), pre: !!send.pre })),
  }
}
/** Describe editable synth state without returning megabytes of raw frame samples in MCP reads. */
function instrumentStateSummary(track: Track) {
  const state = track.instrumentState
  if (!state) return {}
  return { instrumentStateSummary: {
    version: state.version, metadata: { ...state.metadata },
    routes: state.routes.map(route => ({ ...route })),
    customBanks: state.customBanks.map(bank => ({ slot: bank.slot, name: bank.name, frameCount: bank.frames.length, frameSize: bank.frames[0]?.length ?? 0 })),
    lfoCurveCount: state.lfoCurves.length,
  } }
}
function laneDetail(value: unknown): 'summary' | 'full' {
  if (value === undefined || value === 'summary') return 'summary'
  if (value === 'full') return 'full'
  throw new DomainError('INVALID_REQUEST', 'laneDetail은 summary 또는 full이어야 합니다.')
}
function copyControllers(clip: MidiClip) {
  const controllers = clip.controllers
  if (!controllers) return undefined
  return Object.fromEntries(Object.entries(controllers).map(([key, points]) => [key, (points ?? []).map(point => ({ beat: point.beat, value: point.value }))]))
}
/** Track and clip reads summarize sustain/controller lanes unless laneDetail is full. */
function midiClipView(clip: MidiClip, detail: 'summary' | 'full', includeNotes: boolean) {
  const { notes, sustain, controllers, ...rest } = clip
  const summary = detail === 'summary'
  const sustainSummary = summarizePoints(sustain ?? [])
  const controllerSummaries = Object.fromEntries(controllerKeys(clip).flatMap(key => {
    const item = summarizePoints(clip.controllers?.[key] ?? [])
    return item ? [[key, item]] : []
  }))
  return {
    ...rest,
    ...(summary ? {
      ...(sustainSummary ? { sustain: { ...sustainSummary, pressCount: sustainSpans(sustain).length } } : {}),
      ...(Object.keys(controllerSummaries).length ? { controllers: controllerSummaries } : {}),
    } : {
      ...(sustain?.length ? { sustain: sustain.map(event => ({ beat: event.beat, value: event.value })) } : {}),
      ...(controllers ? { controllers: copyControllers(clip) } : {}),
    }),
    ...(includeNotes ? {} : { noteCount: notes.length }),
  }
}
function boundedIds(value: unknown, name: string): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string' || !item.length || item.length > 200)) throw new DomainError('INVALID_REQUEST', `${name}는 1–200자 ID 배열이어야 합니다.`)
  return value
}
function beatRange(value: unknown): { startBeat: number; endBeat: number } | undefined {
  if (value === undefined) return undefined
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new DomainError('INVALID_REQUEST', 'range는 { startBeat, endBeat }여야 합니다.')
  const range = value as Record<string, unknown>
  for (const key of Object.keys(range)) if (key !== 'startBeat' && key !== 'endBeat') throw new DomainError('INVALID_REQUEST', `지원하지 않는 range 필드: ${key}`)
  const startBeat = range.startBeat, endBeat = range.endBeat
  if (typeof startBeat !== 'number' || typeof endBeat !== 'number' || !Number.isFinite(startBeat) || !Number.isFinite(endBeat) || startBeat < 0 || endBeat > COMMAND_LIMITS.maxBeat || !(endBeat > startBeat)) {
    throw new DomainError('INVALID_REQUEST', 'range.startBeat와 range.endBeat는 0 이상이고 endBeat가 더 커야 합니다.')
  }
  return { startBeat, endBeat }
}
function selection(project: Project, current: DawSelection): DawSelection {
  const tracks = new Set(project.tracks.map(track => track.id))
  const clips = new Set(project.tracks.flatMap(track => track.clips.map(clip => clip.id)))
  return {
    focusedTrackId: current.focusedTrackId && tracks.has(current.focusedTrackId) ? current.focusedTrackId : null,
    trackIds: [...new Set(current.trackIds)].filter(id => tracks.has(id)),
    clipIds: [...new Set(current.clipIds)].filter(id => clips.has(id)),
  }
}

/** Explicit, bounded reads and the same project transactions used by the UI. */
export function createDawRequestHandler(options: DawHostOptions) {
  return (method: DawMethod, params: BridgeParams): unknown => {
    const snapshot = options.session.getSnapshot()
    const project = snapshot.history.present
    const runtime = options.getRuntime()
    if (!runtime.ready) throw new DomainError('DAW_NOT_READY', '프로젝트 불러오기가 끝난 뒤 다시 요청해주세요.')
    const context = {
      projectId: project.id, revision: snapshot.revision,
      project: { id: project.id, name: project.name, bpm: project.bpm, timeSignature: { ...project.timeSignature }, beatsPerBar: project.beatsPerBar, meterMap: meterMapOf(project).segments.map(({ bar, beat, numerator, denominator }) => ({ bar, beat, numerator, denominator })), lengthBeats: project.lengthBeats, sampleRate: project.sampleRate, masterVolume: project.masterVolume, loop: { ...project.loop }, markerCount: project.markers.length },
      selection: selection(project, options.getSelection()), transport: { ...options.getTransport() },
      history: { canUndo: snapshot.history.past.length > 0, canRedo: snapshot.history.future.length > 0, lastChange: snapshot.lastChange ?? null },
      persistence: runtime.persistence,
      editAccess: { allowed: runtime.editsAllowed && !runtime.blockedReason, reason: !runtime.editsAllowed ? '이 탭은 읽기만 허용합니다.' : runtime.blockedReason },
    }
    if (method === 'get_state') {
      const query = object(params, ['projectId', 'trackId', 'clipId', 'trackOffset', 'trackLimit', 'clipOffset', 'clipLimit', 'noteOffset', 'noteLimit', 'laneDetail'])
      const projectId = identifier(query.projectId, 'projectId')
      if (projectId !== undefined && projectId !== project.id) throw new DomainError('PROJECT_MISMATCH', '현재 열린 프로젝트가 요청한 프로젝트와 다릅니다.', { projectId: project.id, revision: snapshot.revision })
      const trackId = identifier(query.trackId, 'trackId'), clipId = identifier(query.clipId, 'clipId')
      if (trackId && clipId) throw new DomainError('INVALID_REQUEST', 'trackId와 clipId 중 하나만 지정해주세요.')
      const detail = laneDetail(query.laneDetail)
      const scopedKeys = clipId ? ['noteOffset', 'noteLimit', 'laneDetail'] : trackId ? ['clipOffset', 'clipLimit', 'laneDetail'] : ['trackOffset', 'trackLimit']
      for (const key of ['trackOffset', 'trackLimit', 'clipOffset', 'clipLimit', 'noteOffset', 'noteLimit', 'laneDetail']) {
        if (query[key] !== undefined && !scopedKeys.includes(key)) throw new DomainError('INVALID_REQUEST', `${key}은 현재 조회 범위에서 사용할 수 없습니다.`)
      }
      if (clipId) {
        const track = project.tracks.find(item => item.clips.some(clip => clip.id === clipId))
        const clip = track?.clips.find(item => item.id === clipId)
        if (!track || !clip) throw new DomainError('NOT_FOUND', '리전을 찾을 수 없습니다.', { clipId })
        const offset = page(query.noteOffset, 0, 0, Number.MAX_SAFE_INTEGER, 'noteOffset')
        const limit = page(query.noteLimit, 128, 1, 512, 'noteLimit')
        if (clip.kind === 'audio') {
          if (query.noteOffset !== undefined || query.noteLimit !== undefined) throw new DomainError('INVALID_REQUEST', '오디오 리전에는 음표 페이지가 없습니다.')
          return { ...context, scope: 'clip', track: trackSummary(track), clip: { ...clip } }
        }
        const notes = clip.notes
        return { ...context, scope: 'clip', track: trackSummary(track), clip: midiClipView(clip, detail, true), noteView: 'source', notes: notes.slice(offset, offset + limit).map(note => ({ ...note })), noteCount: notes.length, noteOffset: offset, nextNoteOffset: offset + limit < notes.length ? offset + limit : null }
      }
      if (trackId) {
        const track = project.tracks.find(item => item.id === trackId)
        if (!track) throw new DomainError('NOT_FOUND', '트랙을 찾을 수 없습니다.', { trackId })
        const offset = page(query.clipOffset, 0, 0, Number.MAX_SAFE_INTEGER, 'clipOffset')
        const limit = page(query.clipLimit, 50, 1, 100, 'clipLimit')
        const clips = track.clips.slice(offset, offset + limit).map(clip => {
          if (clip.kind === 'audio') return { ...clip }
          return midiClipView(clip, detail, false)
        })
        return { ...context, scope: 'track', track: { ...trackSummary(track), transpose: track.transpose, velocityOffset: track.velocityOffset, keyLimit: [...track.keyLimit], velocityLimit: [...track.velocityLimit], delayTicks: track.delayTicks, instrumentParams: { ...track.instrumentParams }, ...instrumentStateSummary(track), devices: track.devices.map(device => device.type === 'vst3' ? { id: device.id, type: device.type, name: device.name, enabled: device.enabled } : { ...device, params: { ...device.params } }) }, clips, clipOffset: offset, nextClipOffset: offset + limit < track.clips.length ? offset + limit : null }
      }
      const offset = page(query.trackOffset, 0, 0, Number.MAX_SAFE_INTEGER, 'trackOffset')
      const limit = page(query.trackLimit, 50, 1, 100, 'trackLimit')
      return { ...context, scope: 'project', trackCount: project.tracks.length, tracks: project.tracks.slice(offset, offset + limit).map(trackSummary), trackOffset: offset, nextTrackOffset: offset + limit < project.tracks.length ? offset + limit : null }
    }
    if (method === 'get_catalog') {
      const query = object(params, ['kind'])
      const kind = query.kind ?? 'all'
      if (typeof kind !== 'string' || !['all', 'instruments', 'effects'].includes(kind)) throw new DomainError('INVALID_REQUEST', 'kind는 all, instruments, effects 중 하나여야 합니다.')
      return {
        units,
        ...(kind === 'effects' ? {} : { instruments: INSTRUMENTS.map(def => ({ id: def.id, name: def.name, nameKo: def.nameKo, kind: def.kind, category: def.category, isKit: def.isKit, description: def.description, params: def.params.map(param => ({ ...param })), ...(def.isKit ? { padNames: { ...(def.padNames ?? GM_KIT_NAMES) } } : {}) })) }),
        ...(kind === 'instruments' ? {} : { effects: Object.entries(EFFECT_DEFS).map(([id, def]) => ({ id, name: def.name, label: def.label ?? def.short, params: def.params.map(param => ({ ...param })), variants: SIGIMSAE_VARIANTS.filter(variant => variant.effectType === id).map(variant => ({ id: variant.id, name: variant.name, label: variant.label, category: variant.category, params: { ...variant.params } })) })) }),
      }
    }
    if (method === 'get_capabilities') {
      object(params, [])
      return {
        protocol: BRIDGE_PROTOCOL_VERSION, projectId: project.id, revision: snapshot.revision, units, limits: COMMAND_LIMITS,
        commandCount: COMMAND_METADATA.length, commands: COMMAND_METADATA, commandRequestSchema: COMMAND_REQUEST_SCHEMA, historyRequestSchema: HISTORY_REQUEST_SCHEMA,
        editAccess: context.editAccess, unsupported, unsupportedCommands: COMMAND_UNSUPPORTED,
        notes: [
          '프로젝트 상태 적용과 자동 저장 완료는 별개입니다. persistence를 확인하세요.',
          '마디 1은 beat 0입니다. 생성 결과는 일반 MIDI 리전이며 코드 원본 저장은 아직 지원하지 않습니다.',
          'history는 가장 최근 프로젝트 편집을 되돌립니다. 임의의 과거 AI 작업만 선택해서 되돌리지는 않습니다.',
          '음표는 note.add, note.update, note.delete로 고칩니다. clip.setQuantize는 비파괴 재생 퀀타이즈입니다.',
          'MIDI 파일은 MCP 도구 midi_export, midi_inspect, midi_import가 다룹니다. 가져오기는 clip.addMidi와 레인 명령을 한 번의 Undo로 적용합니다.',
          'get_state의 sustain과 controllers는 기본적으로 개수와 범위 요약입니다. 전체 포인트는 laneDetail:"full" 또는 lane_get을 사용합니다.',
          'transport는 play, stop(정지하고 처음으로), goToStart(재생 여부와 상관없이 처음으로), seek, state입니다. get_state의 transport와 같습니다.',
          'render_mix는 현재 믹스를 WAV 파일로 쓰고 경로를 반환합니다. 재생 중이면 렌더 동안 멈춥니다. 트랙 악기 변경은 track.setInstrument입니다.',
        ],
      }
    }
    if (method === 'lane_get') {
      const query = object(params, ['projectId', 'clipId', 'lanes', 'range', 'maxPoints'])
      const projectId = identifier(query.projectId, 'projectId')
      if (projectId !== undefined && projectId !== project.id) throw new DomainError('PROJECT_MISMATCH', '현재 열린 프로젝트가 요청한 프로젝트와 다릅니다.', { projectId: project.id, revision: snapshot.revision })
      const clipId = identifier(query.clipId, 'clipId')
      if (!clipId) throw new DomainError('INVALID_REQUEST', 'clipId가 필요합니다.')
      const found = project.tracks.flatMap(track => track.clips.filter(clip => clip.id === clipId).map(clip => ({ track, clip })))[0]
      if (!found) throw new DomainError('NOT_FOUND', '리전을 찾을 수 없습니다.', { clipId })
      if (found.clip.kind !== 'midi') throw new DomainError('TYPE_MISMATCH', '컨트롤러 레인은 MIDI 리전에만 있습니다.', { clipId })
      const clip = found.clip
      const requested = boundedIds(query.lanes, 'lanes')
      const lanes = requested ?? [...(clip.sustain?.length ? ['cc64'] : []), ...controllerKeys(clip)]
      for (const lane of lanes) if (lane !== 'cc64' && !isControllerKey(lane)) throw new DomainError('INVALID_ARGUMENT', '알 수 없는 컨트롤러 레인입니다.', { lane })
      const range = beatRange(query.range)
      const maxPoints = page(query.maxPoints, 256, 1, 2048, 'maxPoints')
      return {
        projectId: project.id, revision: snapshot.revision, clipId, trackId: found.track.id,
        bendRange: bendRangeOf(clip), quantize: clip.quantize ?? 0, swing: clip.swing ?? 50, strength: clip.qStrength ?? 100,
        lanes: lanes.map(lane => {
          const read = lanePoints(clip, lane === 'cc64' || isControllerKey(lane) ? lane : 'cc64', range, maxPoints)
          return { lane, count: read.summary?.count ?? 0, ...(read.summary ?? {}), returned: read.points.length, truncated: read.truncated, points: read.points }
        }),
      }
    }
    if (method === 'midi_export') {
      const query = object(params, ['projectId', 'trackIds', 'clipIds', 'range'])
      const projectId = identifier(query.projectId, 'projectId')
      if (projectId !== undefined && projectId !== project.id) throw new DomainError('PROJECT_MISMATCH', '현재 열린 프로젝트가 요청한 프로젝트와 다릅니다.', { projectId: project.id, revision: snapshot.revision })
      let sliced: Project
      try { sliced = selectMidiExport(project, { trackIds: boundedIds(query.trackIds, 'trackIds'), clipIds: boundedIds(query.clipIds, 'clipIds'), range: beatRange(query.range) }) }
      catch (error) { if (error instanceof DomainError) throw error; throw new DomainError('INVALID_ARGUMENT', error instanceof Error ? error.message : 'MIDI 내보내기 범위가 올바르지 않습니다.') }
      let exported: ReturnType<typeof exportProjectMidi>
      try { exported = exportProjectMidi(sliced) }
      catch (error) {
        const message = error instanceof Error ? error.message : 'MIDI를 만들지 못했습니다.'
        throw new DomainError(message.includes('없습니다') ? 'NOT_FOUND' : 'INVALID_PROJECT', message)
      }
      if (exported.bytes.byteLength > MAX_MIDI_EXPORT_BRIDGE_BYTES) {
        throw new DomainError('LIMIT_EXCEEDED', 'MIDI가 브리지로 보내기에는 너무 큽니다. trackIds, clipIds 또는 range로 범위를 줄여 주세요.', { byteSize: exported.bytes.byteLength, limit: MAX_MIDI_EXPORT_BRIDGE_BYTES })
      }
      return { projectId: project.id, revision: snapshot.revision, trackCount: exported.trackCount, noteCount: exported.noteCount, byteSize: exported.bytes.byteLength, base64: midiBytesToBase64(exported.bytes) }
    }
    if (method === 'transport') {
      const action = parseTransport(params, project.id)
      if (!options.controlTransport) throw new DomainError('METHOD_NOT_SUPPORTED', '이 작업실에는 재생 제어가 연결되어 있지 않습니다.')
      if (runtime.blockedReason && action.action !== 'state') throw new DomainError('DAW_BUSY', runtime.blockedReason)
      return Promise.resolve(options.controlTransport(action)).then(transport => ({ projectId: project.id, revision: snapshot.revision, transport }))
    }
    if (method === 'render_mix') {
      const request = parseRender(params, project.id)
      if (!options.renderMix) throw new DomainError('METHOD_NOT_SUPPORTED', '믹스 파일 내보내기는 데스크톱 앱의 오디오 엔진에서만 파일 경로를 반환합니다.')
      if (runtime.blockedReason) throw new DomainError('DAW_BUSY', runtime.blockedReason)
      return Promise.resolve(options.renderMix(request)).then(rendered => ({ projectId: project.id, revision: snapshot.revision, ...rendered }))
    }
    if (method === 'preview_edits') return options.session.preview(params as unknown as CommandRequest)
    if (method === 'apply_edits' || method === 'history') {
      if (!runtime.editsAllowed) throw new DomainError('READ_ONLY', 'AI 연결 창에서 편집 허용을 켜야 프로젝트를 바꿀 수 있습니다.')
      if (runtime.blockedReason) throw new DomainError('DAW_BUSY', runtime.blockedReason)
      const result = method === 'apply_edits' ? options.session.execute(params as unknown as CommandRequest) : options.session.history(params as unknown as HistoryRequest)
      const current = options.session.getSnapshot()
      const committed = current !== snapshot
      const warnings: string[] = []
      if (committed) {
        try { options.onMutation?.(result.summary) }
        catch { warnings.push('프로젝트 편집은 적용됐지만 후속 화면·오디오 갱신을 완료하지 못했습니다. 현재 상태를 다시 확인해주세요.') }
      }
      // A retry returns the original operation result. Report the current revision separately,
      // and do not repeat side effects or claim a new pending save for a cached response.
      return { ...result, currentRevision: current.revision, persistence: committed ? 'pending' : runtime.persistence, ...(warnings.length ? { warnings } : {}) }
    }
    throw new DomainError('METHOD_NOT_SUPPORTED', '지원하지 않는 DAW 명령입니다.')
  }
}

function parseTransport(params: BridgeParams, projectId: string): TransportControl {
  const query = object(params, ['action', 'beat', 'projectId'])
  const requested = identifier(query.projectId, 'projectId')
  if (requested !== undefined && requested !== projectId) throw new DomainError('PROJECT_MISMATCH', '현재 열린 프로젝트가 요청한 프로젝트와 다릅니다.', { projectId })
  const action = query.action
  if (action === 'seek') {
    const beat = query.beat
    if (typeof beat !== 'number' || !Number.isFinite(beat) || beat < 0 || beat > COMMAND_LIMITS.maxBeat) throw new DomainError('INVALID_ARGUMENT', `beat는 0–${COMMAND_LIMITS.maxBeat} 숫자여야 합니다.`)
    return { action: 'seek', beat }
  }
  if (action === 'play' || action === 'stop' || action === 'goToStart' || action === 'state') return { action }
  throw new DomainError('INVALID_ARGUMENT', 'action은 play, stop, goToStart, seek, state 중 하나여야 합니다.')
}

function parseRender(params: BridgeParams, projectId: string): { bitDepth: RenderBitDepth; fileName?: string } {
  const query = object(params, ['bitDepth', 'fileName', 'projectId'])
  const requested = identifier(query.projectId, 'projectId')
  if (requested !== undefined && requested !== projectId) throw new DomainError('PROJECT_MISMATCH', '현재 열린 프로젝트가 요청한 프로젝트와 다릅니다.', { projectId })
  const bitDepth = query.bitDepth === undefined ? 16 : query.bitDepth
  if (bitDepth !== 16 && bitDepth !== 24 && bitDepth !== 32) throw new DomainError('INVALID_ARGUMENT', 'bitDepth는 16, 24, 32 중 하나여야 합니다.')
  if (query.fileName === undefined) return { bitDepth }
  if (typeof query.fileName !== 'string' || !query.fileName.trim() || query.fileName.length > 80) throw new DomainError('INVALID_ARGUMENT', 'fileName은 1–80자여야 합니다.')
  return { bitDepth, fileName: query.fileName.trim() }
}
