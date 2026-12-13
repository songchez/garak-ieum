import { McpServer, fromJsonSchema, type CallToolResult, type JSONValue } from '@modelcontextprotocol/server'
import { BridgeError, errorData, isBridgeId, type BridgeParams } from '../src/automation/protocol.js'
import { parseMidiFile } from '../src/core/midiImport.js'
import type { DawBridge } from './bridgeServer.js'
import { decodeMidiBase64, readMidiBytes, resolveMidiPath, writeMidiBytes } from './midiFiles.js'
import { planMidiImport } from './midiPlan.js'

const id = { type: 'string', minLength: 1, maxLength: 200 }
const instanceId = { type: 'string', pattern: '^[A-Za-z0-9._-]{1,128}$', description: 'list_instances에서 받은 탭 ID. 연결된 탭이 하나일 때만 생략할 수 있습니다.' }
const beat = { type: 'number', minimum: 0 }
const range = { type: 'object', additionalProperties: false, properties: { startBeat: beat, endBeat: beat }, required: ['startBeat', 'endBeat'] }
const ids = { type: 'array', minItems: 1, maxItems: 512, items: id }
/** Inline base64 stays out of the model context once the file is larger than this. */
const INLINE_MIDI_BYTES = 64 * 1024

function success(result: unknown): CallToolResult {
  const text = JSON.stringify(result ?? null)
  return { content: [{ type: 'text', text }], structuredContent: JSON.parse(text) as JSONValue }
}
function failure(error: unknown): CallToolResult {
  const text = JSON.stringify({ error: errorData(error) })
  return { isError: true, content: [{ type: 'text', text }], structuredContent: JSON.parse(text) as JSONValue }
}
function record(value: unknown, message: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new BridgeError('INVALID_RESPONSE', message)
  return value as Record<string, unknown>
}
function oneSource(source: { path?: unknown; base64?: unknown }): { path?: string; base64?: string } {
  const path = typeof source.path === 'string' ? source.path : undefined
  const base64 = typeof source.base64 === 'string' ? source.base64 : undefined
  if ((path === undefined) === (base64 === undefined)) throw new BridgeError('INVALID_ARGUMENT', 'path 또는 base64 중 하나만 지정해주세요.')
  return { path, base64 }
}
function loadMidi(source: { path?: string; base64?: string }): Uint8Array {
  try { return source.path !== undefined ? readMidiBytes(source.path) : decodeMidiBase64(source.base64!) }
  catch (error) {
    if (error instanceof BridgeError) throw error
    throw new BridgeError('INVALID_MIDI', error instanceof Error ? error.message : 'MIDI를 읽지 못했습니다.')
  }
}
function parseLoaded(bytes: Uint8Array) {
  try { return parseMidiFile(bytes) }
  catch (error) { throw new BridgeError('INVALID_MIDI', error instanceof Error ? error.message : 'MIDI를 읽지 못했습니다.') }
}
function summarize(parsed: ReturnType<typeof parseMidiFile>, byteSize: number) {
  return {
    byteSize, lengthBeats: parsed.lengthBeats, bpm: parsed.bpm ?? null,
    timeSignature: parsed.timeSignature ?? null,
    tempoChangeCount: parsed.tempoMap?.length ?? (parsed.bpm === undefined ? 0 : 1),
    meterChangeCount: parsed.meterMap?.length ?? 0,
    warnings: parsed.warnings,
    tracks: parsed.tracks.map((track, index) => {
      const pitches = track.notes.map(note => note.pitch)
      const lanes = Object.keys(track.controllers ?? {})
      return {
        index, name: track.name, channel: track.channel,
        ...(track.program === undefined ? {} : { program: track.program }),
        noteCount: track.notes.length,
        pitchMin: pitches.length ? Math.min(...pitches) : null,
        pitchMax: pitches.length ? Math.max(...pitches) : null,
        hasSustain: !!track.sustain?.length, sustainCount: track.sustain?.length ?? 0,
        hasPitchBend: lanes.includes('pitchBend'), hasControllers: lanes.length > 0,
        controllerLanes: lanes, bendRange: track.bendRange ?? 2,
      }
    }),
  }
}

async function midiClipIds(bridge: DawBridge, params: BridgeParams, target: string | undefined, signal: AbortSignal | undefined, projectId: string, trackId: string): Promise<string[]> {
  const ids: string[] = []
  let offset = 0
  for (let page = 0; page < 20; page += 1) {
    const state = record(await bridge.request('get_state', { projectId, trackId, clipOffset: offset, clipLimit: 100 }, target, signal), '트랙 상태를 읽지 못했습니다.')
    const clips = Array.isArray(state.clips) ? state.clips : []
    for (const clip of clips) {
      const item = record(clip, '리전 정보를 읽지 못했습니다.')
      if (item.kind === 'midi' && typeof item.id === 'string') ids.push(item.id)
    }
    if (typeof state.nextClipOffset !== 'number') break
    offset = state.nextClipOffset
  }
  return ids
}

export function registerMidiTools(server: McpServer, bridge: DawBridge): void {
  server.registerTool('midi_export', {
    description: '현재 프로젝트를 Standard MIDI 파일로 내보냅니다. trackIds, clipIds, range로 범위를 줄일 수 있습니다. path를 주면 MCP 서버가 GARAK_MCP_FILE_ROOTS 안에 .mid/.midi/.smf로 저장하고 트랙 수·음표 수·바이트·경로만 반환합니다. path가 없고 64 KiB 이하일 때만 base64를 포함합니다. 프로젝트를 바꾸지 않습니다.',
    inputSchema: fromJsonSchema<BridgeParams>({
      type: 'object', additionalProperties: false,
      properties: {
        instanceId, projectId: id, trackIds: ids, clipIds: ids, range, path: { type: 'string', minLength: 1, maxLength: 1024 },
        includeBase64: { type: 'boolean', description: 'path로 저장한 뒤에도 64 KiB 이하이면 base64를 함께 반환합니다.' },
      },
    }),
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  }, async (args, context) => {
    try {
      const target = args.instanceId
      if (target !== undefined && !isBridgeId(target)) throw new BridgeError('INVALID_INSTANCE_ID', '올바른 DAW 인스턴스 ID가 필요합니다.')
      const path = typeof args.path === 'string' ? args.path : undefined
      if (path) resolveMidiPath(path, 'write')
      const { path: _path, includeBase64: _inline, instanceId: _instance, ...params } = args
      const exported = record(await bridge.request('midi_export', params, target as string | undefined, context.mcpReq.signal), 'MIDI 내보내기 응답이 올바르지 않습니다.')
      if (typeof exported.base64 !== 'string') throw new BridgeError('INVALID_RESPONSE', 'MIDI 바이트가 없습니다.')
      const bytes = decodeMidiBase64(exported.base64)
      const saved = path ? writeMidiBytes(path, bytes) : undefined
      const inline = args.includeBase64 === true || !path
      if (!path && bytes.byteLength > INLINE_MIDI_BYTES) {
        throw new BridgeError('PAYLOAD_TOO_LARGE', 'MIDI가 64 KiB보다 커서 응답에 넣지 않습니다. path로 저장해 주세요.', { byteSize: bytes.byteLength, limit: INLINE_MIDI_BYTES })
      }
      return success({
        trackCount: exported.trackCount, noteCount: exported.noteCount, byteSize: exported.byteSize,
        ...(saved ? { path: saved } : {}),
        ...(inline && bytes.byteLength <= INLINE_MIDI_BYTES ? { base64: exported.base64 } : {}),
        ...(args.includeBase64 === true && bytes.byteLength > INLINE_MIDI_BYTES ? { warning: 'base64는 64 KiB 이하만 반환합니다.' } : {}),
      })
    } catch (error) { return failure(error) }
  })

  server.registerTool('midi_inspect', {
    description: 'MIDI 파일을 프로젝트를 바꾸지 않고 읽습니다. path(GARAK_MCP_FILE_ROOTS 안의 .mid/.midi/.smf) 또는 base64 중 하나를 넘기면 트랙·채널 요약(음표 수, 음역, 컨트롤러·피치 벤드, 템포, 박자, 경고)을 반환합니다.',
    inputSchema: fromJsonSchema<BridgeParams>({
      type: 'object', additionalProperties: false,
      properties: { path: { type: 'string', minLength: 1, maxLength: 1024 }, base64: { type: 'string', minLength: 1 } },
    }),
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  }, async args => {
    try {
      const source = oneSource(args)
      const bytes = loadMidi(source)
      return success(summarize(parseLoaded(bytes), bytes.byteLength))
    } catch (error) { return failure(error) }
  })

  server.registerTool('midi_import', {
    description: 'MIDI 파일을 MCP 서버에서 파싱한 뒤 clip.addMidi와 컨트롤러 레인 명령으로 원자 적용합니다. mode new는 새 트랙(trackId가 있으면 그 트랙의 새 리전)을 만들고, replace는 clipId 또는 trackId의 MIDI를 바꿉니다. sourceTrack·channel로 파일 안 파트를 고릅니다. includeControllers 기본값은 true입니다. apply_edits와 같이 instanceId, projectId, expectedRevision, operationId가 필요합니다.',
    inputSchema: fromJsonSchema<BridgeParams>({
      type: 'object', additionalProperties: false,
      required: ['projectId', 'expectedRevision', 'operationId', 'source', 'mode', 'instanceId'],
      properties: {
        instanceId, projectId: id, expectedRevision: { type: 'integer', minimum: 0 }, operationId: { type: 'string', minLength: 1, maxLength: 128 },
        label: { type: 'string', minLength: 1, maxLength: 200 },
        source: { type: 'object', additionalProperties: false, properties: { path: { type: 'string', minLength: 1, maxLength: 1024 }, base64: { type: 'string', minLength: 1 } } },
        mode: { type: 'string', enum: ['new', 'replace'] },
        trackId: id, clipId: id, instrument: id, name: { type: 'string', minLength: 1, maxLength: 512 },
        sourceTrack: { type: 'integer', minimum: 0 }, channel: { type: 'integer', minimum: 0, maximum: 15 },
        startBeat: beat, includeControllers: { type: 'boolean' },
      },
    }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  }, async (args, context) => {
    try {
      const target = args.instanceId
      if (!isBridgeId(target)) throw new BridgeError('INSTANCE_REQUIRED', 'MIDI 가져오기에는 list_instances로 확인한 instanceId가 필요합니다.')
      const source = oneSource(record(args.source, 'source는 { path } 또는 { base64 }여야 합니다.'))
      const bytes = loadMidi(source)
      const parsed = parseLoaded(bytes)
      const projectId = args.projectId
      const trackId = typeof args.trackId === 'string' ? args.trackId : undefined
      const clipId = typeof args.clipId === 'string' ? args.clipId : undefined
      let clipTrackId: string | undefined
      let replaceClipIds: string[] | undefined
      if (args.mode === 'replace' && clipId) {
        const state = record(await bridge.request('get_state', { projectId, clipId }, target, context.mcpReq.signal), '리전 상태를 읽지 못했습니다.')
        const track = record(state.track, '리전의 트랙을 읽지 못했습니다.')
        if (typeof track.id !== 'string') throw new BridgeError('INVALID_RESPONSE', '리전의 트랙 ID가 없습니다.')
        const clip = record(state.clip, '리전을 읽지 못했습니다.')
        if (clip.kind !== 'midi') throw new BridgeError('TYPE_MISMATCH', 'MIDI는 MIDI 리전만 바꿀 수 있습니다.')
        clipTrackId = track.id
      } else if (args.mode === 'replace' && trackId && typeof projectId === 'string') {
        replaceClipIds = await midiClipIds(bridge, args, target, context.mcpReq.signal, projectId, trackId)
      }
      const plan = planMidiImport({
        mode: args.mode === 'replace' ? 'replace' : 'new',
        trackId, clipId, clipTrackId, replaceClipIds,
        instrument: typeof args.instrument === 'string' ? args.instrument : undefined,
        name: typeof args.name === 'string' ? args.name : undefined,
        sourceTrack: typeof args.sourceTrack === 'number' ? args.sourceTrack : undefined,
        channel: typeof args.channel === 'number' ? args.channel : undefined,
        startBeat: typeof args.startBeat === 'number' ? args.startBeat : undefined,
        includeControllers: args.includeControllers === false ? false : undefined,
        parsed,
      })
      const applied = await bridge.request('apply_edits', {
        projectId, expectedRevision: args.expectedRevision, operationId: args.operationId,
        ...(typeof args.label === 'string' ? { label: args.label } : { label: 'MIDI 가져오기' }),
        commands: plan.commands,
      }, target, context.mcpReq.signal)
      return success({ ...record(applied, '편집 결과를 읽지 못했습니다.'), import: { warnings: plan.warnings, partCount: plan.partCount, noteCount: plan.noteCount, byteSize: bytes.byteLength } })
    } catch (error) { return failure(error) }
  })

  server.registerTool('lane_get', {
    description: 'MIDI 리전의 컨트롤러 레인을 읽습니다. lanes를 생략하면 있는 레인만, range와 maxPoints로 반환 크기를 제한합니다. cc64는 서스테인 페달입니다. 프로젝트를 바꾸지 않습니다.',
    inputSchema: fromJsonSchema<BridgeParams>({
      type: 'object', additionalProperties: false, required: ['clipId'],
      properties: {
        instanceId, projectId: id, clipId: id,
        lanes: { type: 'array', minItems: 1, maxItems: 32, items: { type: 'string', minLength: 2, maxLength: 16 } },
        range, maxPoints: { type: 'integer', minimum: 1, maximum: 2048 },
      },
    }),
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  }, async (args, context) => {
    const target = args.instanceId
    try {
      if (target !== undefined && !isBridgeId(target)) throw new BridgeError('INVALID_INSTANCE_ID', '올바른 DAW 인스턴스 ID가 필요합니다.')
      const { instanceId: _instance, ...params } = args
      return success(await bridge.request('lane_get', params, target as string | undefined, context.mcpReq.signal))
    } catch (error) { return failure(error) }
  })
}
