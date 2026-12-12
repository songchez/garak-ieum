import { describe, expect, it, vi } from 'vitest'
import { bindRecordingToTransport, pausePlaybackWithRecording, stopPlaybackWithRecording, togglePlaybackWithRecording } from './recordingTransport'

function harness() {
  let playing = false
  let beat = 4
  let active = false
  const listeners = new Set<() => void>()
  const publish = (next: boolean) => { playing = next; for (const listener of listeners) listener() }
  const stop = vi.fn()
  const engine = {
    getSnapshot: () => ({ playing, beat }),
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    pause: vi.fn(() => publish(false)),
    stop: vi.fn(() => { beat = 0; publish(false) }),
    togglePlayback: vi.fn(async () => publish(!playing)),
  }
  const controls = {
    cancelPreparation: vi.fn(() => false),
    finishRecording: vi.fn(() => {
      if (!active) return false
      stop()
      return true
    }),
  }
  return { engine, controls, stop, publish, begin: () => { active = true; publish(true) }, end: () => { active = false } }
}

describe('recording and transport integration', () => {
  it('pauses a play toggle while a take is still closing, then resumes ordinary playback', async () => {
    const h = harness()
    h.begin()
    await togglePlaybackWithRecording(h.engine, h.controls)
    expect(h.stop).toHaveBeenCalledTimes(1)
    expect(h.engine.pause).toHaveBeenCalledTimes(1)
    expect(h.engine.getSnapshot()).toEqual({ playing: false, beat: 4 })
    expect(h.engine.togglePlayback).not.toHaveBeenCalled()
    await togglePlaybackWithRecording(h.engine, h.controls)
    expect(h.engine.togglePlayback).not.toHaveBeenCalled()
    h.end()
    await togglePlaybackWithRecording(h.engine, h.controls)
    expect(h.engine.togglePlayback).toHaveBeenCalledTimes(1)
  })

  it.each(['pause', 'stop'] as const)('%s finalizes the same recording while preserving its own transport position', action => {
    const h = harness()
    h.begin()
    const command = action === 'pause' ? pausePlaybackWithRecording : stopPlaybackWithRecording
    command(h.engine, h.controls)
    expect(h.controls.cancelPreparation).toHaveBeenCalledTimes(1)
    expect(h.stop).toHaveBeenCalledTimes(1)
    expect(h.engine[action]).toHaveBeenCalledTimes(1)
    expect(h.engine.getSnapshot()).toEqual({ playing: false, beat: action === 'stop' ? 0 : 4 })
  })

  it('keeps ordinary playback toggling when there is no recording or preparation', async () => {
    const h = harness()
    await togglePlaybackWithRecording(h.engine, h.controls)
    expect(h.engine.getSnapshot().playing).toBe(true)
    await togglePlaybackWithRecording(h.engine, h.controls)
    expect(h.engine.getSnapshot().playing).toBe(false)
    expect(h.engine.togglePlayback).toHaveBeenCalledTimes(2)
    expect(h.engine.pause).not.toHaveBeenCalled()
    expect(h.stop).not.toHaveBeenCalled()
  })

  it('finishes automatic playback end only on true-to-false, including reentrant notifications', () => {
    const h = harness()
    const finish = vi.fn(() => {
      const stopped = h.controls.finishRecording()
      h.engine.pause()
      return stopped
    })
    const unbind = bindRecordingToTransport(h.engine, finish)
    h.publish(false)
    expect(finish).not.toHaveBeenCalled()
    h.begin()
    h.publish(true)
    expect(finish).not.toHaveBeenCalled()
    h.publish(false)
    expect(finish).toHaveBeenCalledTimes(1)
    expect(h.stop).toHaveBeenCalledTimes(1)
    unbind()
    h.publish(true)
    h.publish(false)
    expect(finish).toHaveBeenCalledTimes(1)
  })
})
