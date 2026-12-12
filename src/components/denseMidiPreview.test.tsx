import { renderToStaticMarkup } from 'react-dom/server'
import type { RefObject } from 'react'
import { describe, expect, it } from 'vitest'
import { createTrack } from '../core/project'
import type { MidiClip } from '../core/types'
import PianoRoll from './PianoRoll'
import { MIDI_PREVIEW_DOM_LIMIT, TimelineClip, type ClipActions } from './TimelineClip'

const actions = { current: null } as unknown as RefObject<ClipActions>
const midi = (count: number): MidiClip => ({
  id: 'clip', kind: 'midi', name: 'clip', startBeat: 0, lengthBeats: 64, gain: 1,
  notes: Array.from({ length: count }, (_, index) => ({ id: `n${index}`, pitch: 60 + (index % 12), start: index * 0.25, duration: 0.2, velocity: 0.8 })),
})

describe('dense MIDI region preview', () => {
  it('keeps one SVG rect per note while the region is small', () => {
    const html = renderToStaticMarkup(<TimelineClip clip={midi(2)} track={createTrack('instrument')} ppb={40} tempo={120} projectEnd={64} selected={false} renaming={false} actions={actions} />)
    expect(html.match(/<rect /g)?.length).toBe(2)
    expect(html).not.toContain('midi-preview')
  })

  it('paints a canvas instead of a rect per note once the region is dense', () => {
    const html = renderToStaticMarkup(<TimelineClip clip={midi(MIDI_PREVIEW_DOM_LIMIT + 1)} track={createTrack('instrument')} ppb={40} tempo={120} projectEnd={64} selected={false} renaming={false} actions={actions} />)
    expect(html).toContain('midi-preview')
    expect(html).not.toContain('<rect ')
  })
})

describe('dense piano roll', () => {
  it('mounts note buttons only inside the visible window and keeps their accessible name', () => {
    const clip: MidiClip = {
      id: 'clip', kind: 'midi', name: 'clip', startBeat: 0, lengthBeats: 64, gain: 1,
      notes: [
        { id: 'near', pitch: 84, start: 1, duration: 1, velocity: 0.8 },
        { id: 'far', pitch: 84, start: 50, duration: 1, velocity: 0.8 },
      ],
    }
    const html = renderToStaticMarkup(<PianoRoll clip={clip} color="#69c" instrument="keys" onChange={() => {}} onPreview={() => {}} zoom={{ ppb: 40, rowHeight: 19 }} />)
    expect(html).toContain('data-note-id="near"')
    expect(html).toContain('aria-pressed="false"')
    expect(html).toContain('피아노롤 음표 편집기')
    expect(html).not.toContain('data-note-id="far"')
  })
})
