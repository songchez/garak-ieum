import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { encodeSnapshotFrame, writeSnapshotEnvelope, type SnapshotFrame } from './snapshotFrame'

vi.mock('node:child_process', () => ({ spawn: vi.fn() }))
const { spawn } = await import('node:child_process')
const { NativeAudioService } = await import('./native-audio')

type Request = { id: number; method: string; params: Record<string, unknown>; binary?: Buffer }
type Handler = (params: Record<string, unknown>) => unknown | Promise<unknown>

const BINARY = Symbol('garakBinaryFrame')
function binaryFrame(bytes: Uint8Array, split = false) { return { [BINARY]: bytes, split } }
function isBinary(value: unknown): value is { [BINARY]: Uint8Array; split: boolean } {
  return !!value && typeof value === 'object' && BINARY in value
}

/** A stand-in host process: JSON lines in, JSON lines out, as the native protocol. */
function fakeHost(handlers: Record<string, Handler>) {
  const requests: Request[] = []
  const lines: string[] = []
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), killed: false, kill: () => { child.killed = true; child.emit('exit', null, 'SIGTERM') } })
  let buffered = Buffer.alloc(0), frame: Buffer | undefined
  const stdin = new Writable({
    write(chunk, _encoding, done) {
      buffered = Buffer.concat([buffered, Buffer.from(chunk)])
      for (let newline = buffered.indexOf(10); newline >= 0; newline = buffered.indexOf(10)) {
        const line = buffered.subarray(0, newline).toString()
        // A binary frame: "#<bytes>" then the raw bytes, for the next request (docs/RENDER_DIFF_PROTOCOL.md).
        if (line.startsWith('#')) {
          const size = Number(line.slice(1))
          if (buffered.length < newline + 1 + size) break
          frame = Buffer.from(buffered.subarray(newline + 1, newline + 1 + size)); buffered = buffered.subarray(newline + 1 + size)
          continue
        }
        const request = JSON.parse(line) as Request; buffered = buffered.subarray(newline + 1)
        lines.push(line)
        if (frame) { request.binary = frame; frame = undefined }
        requests.push(request)
        void (async () => {
          try {
            const handler = handlers[request.method] ?? (request.method === 'hello' ? () => ({ protocol: 1 }) : () => ({}))
            const produced = await handler(request.params)
            if (isBinary(produced)) {
              const packet = Buffer.from(writeSnapshotEnvelope(request.id, produced[BINARY]))
              if (produced.split) { child.stdout.write(packet.subarray(0, 13)); child.stdout.write(packet.subarray(13)) }
              else child.stdout.write(packet)
            } else child.stdout.write(JSON.stringify({ id: request.id, ok: true, result: produced }) + '\n')
          } catch (error) { child.stdout.write(JSON.stringify({ id: request.id, ok: false, error: { message: (error as Error).message } }) + '\n') }
        })()
      }
      done()
    },
    final(done) { done(); setImmediate(() => child.emit('exit', 0, null)) },
  })
  Object.assign(child, { stdin })
  return { child, requests, lines, calls: (method: string) => requests.filter(request => request.method === method).map(request => request.params) }
}

const wav = (frames: number) => { const data = Buffer.alloc(44 + frames * 4); data.write('RIFF', 0, 'ascii'); return data }
const take = (item: Record<string, unknown>) => ({ trackId: item.trackId, takeId: item.takeId, path: item.path, channels: 1, startFrame: 10, rawStartFrame: 10, compensationFrames: 0, compensationKnown: false })

let directory = ''
let services: InstanceType<typeof NativeAudioService>[] = []
beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), 'garak-native-audio-test-')) })
afterEach(async () => {
  for (const service of services.splice(0)) await service.dispose()
  await rm(directory, { recursive: true, force: true })
  vi.mocked(spawn).mockReset()
})

async function service(handlers: Record<string, Handler>, allowInput = vi.fn(async () => true), onState: (event: Record<string, unknown>) => void = () => undefined, exportsDirectory?: string) {
  const executable = join(directory, 'garak-audio-host.exe')
  await writeFile(executable, '')
  const host = fakeHost(handlers)
  vi.mocked(spawn).mockReturnValue(host.child as never)
  const value = new NativeAudioService({ executable, profileDirectory: directory, onState, selectPlugin: async () => null, allowInput, ...(exportsDirectory ? { exportsDirectory } : {}) })
  services.push(value)
  return { service: value, host, allowInput }
}

describe('native take files', () => {
  it('creates one recovery file per take, never takes a renderer path, and returns every take on stop', async () => {
    const recorded = new Map<string, number>()
    const { service: audio, host } = await service({
      'record.start': params => ({ sampleRate: 48000, takes: (params.takes as Record<string, unknown>[]).map(take) }),
      'record.stop': async () => {
        const takes = host.calls('record.start')[0].takes as Record<string, unknown>[]
        for (const [index, item] of takes.entries()) { recorded.set(String(item.trackId), 10 + index); await writeFile(String(item.path), wav(10 + index)) }
        return { sampleRate: 48000, takes: takes.map(item => ({ ...take(item), frames: recorded.get(String(item.trackId)), sampleRate: 48000 })) }
      },
    })
    const started = await audio.request('record.start', { takes: [{ trackId: 'drums', path: '/untrusted' }, { trackId: 'bass' }] }) as { takes: Record<string, unknown>[] }
    const sent = host.calls('record.start')[0].takes as Record<string, unknown>[]
    expect(sent.map(item => item.trackId)).toEqual(['drums', 'bass'])
    expect(new Set(sent.map(item => item.path)).size).toBe(2)
    for (const item of sent) { expect(String(item.path)).toContain(join(directory, 'native-audio', 'recovery')); expect(String(item.path)).toContain(String(item.takeId)) }
    expect(started.takes.map(item => [item.trackId, item.takeId, 'path' in item])).toEqual([['drums', sent[0].takeId, false], ['bass', sent[1].takeId, false]])
    await expect(audio.request('record.start', { takes: [{ trackId: 'keys' }] })).rejects.toThrow(/이미 녹음/)

    const stopped = await audio.request('record.stop') as { takes: (Record<string, unknown> & { data: Uint8Array })[] }
    expect(stopped.takes.map(item => [item.trackId, item.takeId, item.data.byteLength, 'path' in item])).toEqual([
      ['drums', sent[0].takeId, 44 + 40, false], ['bass', sent[1].takeId, 44 + 44, false],
    ])
    // Files survive until the project commits each take.
    await audio.request('record.commit', { takeId: sent[0].takeId })
    await expect(stat(String(sent[0].path))).rejects.toThrow()
    expect((await readFile(String(sent[1].path))).byteLength).toBe(88)
  })

  it('rejects duplicate, empty and oversized take lists before asking for input or contacting the host', async () => {
    const { service: audio, host, allowInput } = await service({})
    await expect(audio.request('record.start', { takes: [{ trackId: 'a' }, { trackId: 'a' }] })).rejects.toThrow(/하나만/)
    await expect(audio.request('record.start', { takes: [] })).rejects.toThrow(/takes/)
    await expect(audio.request('record.start', { takes: Array.from({ length: 65 }, (_, index) => ({ trackId: `t${index}` })) })).rejects.toThrow(/takes/)
    expect(allowInput).not.toHaveBeenCalled()
    expect(host.calls('record.start')).toHaveLength(0)
  })

  it('removes the created files when the host refuses the takes', async () => {
    const { service: audio, host } = await service({
      'record.start': async params => {
        for (const item of params.takes as Record<string, unknown>[]) await writeFile(String(item.path), wav(0))
        throw new Error('input is not open')
      },
    })
    await expect(audio.request('record.start', { takes: [{ trackId: 'a' }, { trackId: 'b' }] })).rejects.toThrow(/not open/)
    for (const item of host.calls('record.start')[0].takes as Record<string, unknown>[]) await expect(stat(String(item.path))).rejects.toThrow()
    await expect(audio.request('record.stop')).rejects.toThrow(/녹음이 없습니다/)
  })

  it('keeps the former single-take request and reply shape', async () => {
    const { service: audio, host } = await service({
      'record.start': params => ({ sampleRate: 48000, startFrame: 10, rawStartFrame: 10, compensationFrames: 0, compensationKnown: false, channels: 1, takes: [take(params)] }),
      'record.stop': async () => {
        const params = host.calls('record.start')[0]
        await writeFile(String(params.path), wav(4))
        return { path: params.path, startFrame: 10, frames: 4, sampleRate: 48000, channels: 1, takes: [{ ...take(params), frames: 4 }] }
      },
    })
    const started = await audio.request('record.start', { trackId: 'vocal' }) as Record<string, unknown>
    const sent = host.calls('record.start')[0]
    expect(sent).toMatchObject({ trackId: 'vocal', takeId: started.takeId })
    expect(started).toEqual({ sampleRate: 48000, startFrame: 10, rawStartFrame: 10, compensationFrames: 0, compensationKnown: false, channels: 1, takeId: sent.takeId })
    const stopped = await audio.request('record.stop') as Record<string, unknown>
    expect(stopped).toMatchObject({ startFrame: 10, frames: 4, takeId: sent.takeId, name: `Recording-${sent.takeId}.wav` })
    expect('path' in stopped || 'takes' in stopped).toBe(false)
    expect((stopped.data as Uint8Array).byteLength).toBe(60)
  })

  it('forwards the device and latency methods, asking for input permission before a measurement', async () => {
    const allowInput = vi.fn(async () => false)
    const { service: audio, host } = await service({ 'latency.measure': () => ({ roundTripFrames: 128, confidence: 1, attempts: 5 }), 'devices.probe': () => ({ id: 'x' }) }, allowInput)
    await expect(audio.request('latency.measure', { inputChannel: 0 })).rejects.toThrow(/허용되지/)
    expect(host.calls('latency.measure')).toHaveLength(0)
    allowInput.mockResolvedValue(true)
    await expect(audio.request('latency.measure', { inputChannel: 0 })).resolves.toMatchObject({ roundTripFrames: 128 })
    for (const method of ['devices.probe', 'device.suspend', 'device.resume', 'device.clockSource', 'device.directMonitor']) await audio.request(method, {})
    expect(host.requests.map(request => request.method)).toEqual(expect.arrayContaining(['devices.probe', 'device.suspend', 'device.resume', 'device.clockSource', 'device.directMonitor']))
  })
})

describe('mix export files', () => {
  it('copies a rendered WAV into the exports folder and does not return the bytes or a renderer path', async () => {
    const { service: audio, host } = await service({
      'render.wav': async params => {
        await writeFile(String(params.path), wav(8))
        return { sampleRate: 48000, frames: 8, channels: 2, bitDepth: 16 }
      },
    }, vi.fn(async () => true), () => undefined, join(directory, 'exports'))
    const saved = await audio.request('render.wav', { deliver: 'file', fileName: '../밤 산책.wav', path: '/etc/passwd' }).catch(error => error) as Record<string, unknown> | Error
    expect(saved).toBeInstanceOf(Error)
    const file = await audio.request('render.wav', { deliver: 'file', fileName: '../밤 산책.wav', timeline: { tracks: [] } }) as { path: string; data?: Uint8Array; fileName: string }
    expect(file.data).toBeUndefined()
    expect(file.fileName).toBe('밤 산책.wav')
    expect(file.path.startsWith(join(directory, 'exports'))).toBe(true)
    expect((await readFile(file.path)).byteLength).toBe(44 + 32)
    expect(host.calls('render.wav')[0]).not.toHaveProperty('deliver')
    expect(String(host.calls('render.wav')[0].path)).not.toContain('exports')
  })
})

describe('incremental project sync', () => {
  it('sends a binary frame right before the project.patch that references it and resolves patched VST3 paths', async () => {
    const { service: audio, host } = await service({})
    const binary = new Uint8Array(48).map((_, i) => i)
    await audio.request('project.patch', { revision: 2, header: { projectId: 'p' }, order: ['a'], tracks: [{ id: 'a', source: { kind: 'audio' }, inserts: [], notesBinary: { offset: 0, count: 2 } }], binary })
    const request = host.requests.find(item => item.method === 'project.patch')!
    expect(request.params).toMatchObject({ revision: 2, order: ['a'], tracks: [{ id: 'a', notesBinary: { offset: 0, count: 2 } }] })
    expect(request.params.binary).toBeUndefined()
    expect([...request.binary!]).toEqual([...binary])
    await audio.request('project.set', { timeline: { tracks: [] } })
    expect(host.requests.find(item => item.method === 'project.set')!.binary).toBeUndefined()
  })

  it('refuses binary frames on other methods and non-byte payloads', async () => {
    const { service: audio } = await service({})
    await expect(audio.request('transport.play', { binary: new Uint8Array(4) })).rejects.toThrow(/binary/)
    await expect(audio.request('project.patch', { tracks: [], binary: [1, 2, 3] })).rejects.toThrow(/binary/)
  })
})

const played = (): SnapshotFrame => ({
  hasEngine: true, ready: true, playing: true, sampleRate: 48000, frame: 960, masterLevel: 0.25,
  levels: [{ id: 'drums', peak: 0.5 }],
  dynamics: [{ id: 'comp', input: 0.25, gain: 0.5 }],
  midi: [{ source: 'keys', status: 0x90, data1: 60, data2: 100, frame: 900 }],
  tracksMissingInput: [],
})

describe('binary engine.snapshot', () => {
  it('decodes a split snapshot frame into the state object and keeps the poll request on one JSON line', async () => {
    const states: Record<string, unknown>[] = []
    const { service: audio, host } = await service({ 'engine.snapshot': () => binaryFrame(encodeSnapshotFrame(played()), true) }, undefined, event => { if (event.levels) states.push(event) })
    await audio.request('engine.capabilities')
    await vi.waitFor(() => expect(states.length).toBeGreaterThan(0))
    expect(states[0]).toMatchObject({
      type: 'state', playing: true, frame: 960, sampleRate: 48000, masterLevel: 0.25,
      levels: { drums: 0.5 }, dynamics: { comp: { input: 0.25, gain: 0.5 } },
      midi: [{ source: 'keys', data: [0x90, 60, 100], frame: 900 }], tracksMissingInput: [],
    })
    const line = host.lines.find(item => item.includes('"engine.snapshot"'))
    expect(line).toBe(`{"id":${JSON.parse(line!).id},"method":"engine.snapshot","params":{}}`)
  })

  it('still accepts a JSON snapshot from a test host', async () => {
    const states: Record<string, unknown>[] = []
    const { service: audio } = await service({ 'engine.snapshot': () => ({ playing: false, frame: 3, levels: { a: 1 } }) }, undefined, event => { if (event.levels) states.push(event) })
    await audio.request('engine.capabilities')
    await vi.waitFor(() => expect(states[0]).toMatchObject({ type: 'state', frame: 3, levels: { a: 1 } }))
  })

  it('rejects a corrupt frame without dropping the host, and drops the host when the envelope length is illegal', async () => {
    const errors: string[] = []
    const corrupt = await service({ 'engine.snapshot': () => binaryFrame(new Uint8Array(120)) }, undefined, event => { if (event.type === 'error') errors.push(String(event.error)) })
    await corrupt.service.request('engine.capabilities')
    await vi.waitFor(() => expect(errors.some(message => message.includes('스냅샷'))).toBe(true))
    expect(corrupt.host.child.killed).toBe(false)

    const bad = Buffer.alloc(13)
    bad[0] = 0x1e
    bad.writeUInt32LE(0xffffffff, 9)
    const killed = await service({
      'engine.snapshot': () => { killed.host.child.stdout.write(bad); return { ignored: true } },
    })
    await killed.service.request('engine.capabilities').catch(() => undefined)
    await vi.waitFor(() => expect(killed.host.child.killed).toBe(true))
  })
})

describe('live MIDI methods', () => {
  it('forwards MIDI device, route, inject and panic requests without asking for audio input', async () => {
    const { service: audio, host, allowInput } = await service({ 'midi.devices': () => ({ supported: true, devices: [{ id: 'Keys', name: 'Keys', enabled: false, open: false }] }) })
    expect(await audio.request('midi.devices')).toEqual({ supported: true, devices: [{ id: 'Keys', name: 'Keys', enabled: false, open: false }] })
    await audio.request('midi.enable', { ids: ['Keys'] })
    await audio.request('midi.routes', { routes: [{ trackId: 't', device: null, channel: 0 }] })
    await audio.request('midi.inject', { messages: [{ source: 'keyboard', data: [0x90, 60, 100] }] })
    await audio.request('midi.panic')
    expect(host.calls('midi.enable')).toEqual([{ ids: ['Keys'] }])
    expect(host.calls('midi.inject')[0].messages).toEqual([{ source: 'keyboard', data: [0x90, 60, 100] }])
    expect(host.requests.some(request => request.method === 'midi.panic')).toBe(true)
    expect(allowInput).not.toHaveBeenCalled()
  })
})
