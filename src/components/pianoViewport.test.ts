import { describe, expect, it } from 'vitest'
import { noteHitsWindow, partitionPianoNotes, pianoNoteWindow, PIANO_NOTE_DOM_CAP, type PianoView } from './pianoViewport'

const note = (id: string, start: number, pitch = 60, duration = 0.25) => ({ id, start, pitch, duration })
const rows = new Map([[60, 10], [64, 6], [48, 22]])
const view: PianoView = { beat0: 0, beat1: 16, row0: 4, row1: 14 }

describe('piano note window', () => {
  it('keeps an overscan around the scrollport and clips to the pitch range', () => {
    const window = pianoNoteWindow(
      { left: 400, top: 190, width: 770, height: 300 },
      { beatWidth: 40, rowHeight: 19, paneHeight: 80, keyWidth: 70, rulerHeight: 24, pitchCount: 40 },
    )
    expect(window.beat0).toBeLessThan(400 / 40)
    expect(window.beat1).toBeGreaterThan(400 / 40 + (770 - 70) / 40)
    expect(window.row0).toBeGreaterThanOrEqual(0)
    expect(window.row1).toBeLessThan(40)
    expect(window.row1).toBeGreaterThan(window.row0)
  })

  it('drops notes outside the beat or pitch window', () => {
    expect(noteHitsWindow(note('in', 4), 10, view)).toBe(true)
    expect(noteHitsWindow(note('late', 20), 10, view)).toBe(false)
    expect(noteHitsWindow(note('high', 4, 64), 6, view)).toBe(true)
    expect(noteHitsWindow(note('low', 4, 48), 22, view)).toBe(false)
    expect(noteHitsWindow(note('folded', 4, 72), undefined, view)).toBe(false)
    // A note that started earlier still shows while it sounds inside the window.
    expect(noteHitsWindow(note('held', -1, 60, 2), 10, view)).toBe(true)
  })

  it('mounts only the visible window, and paints the overflow past the button cap', () => {
    const notes = [
      note('far', 40),
      note('near', 2),
      note('pinned', 40),
    ]
    const placed = partitionPianoNotes(notes, rows, view, 40, 64, new Set(['pinned']))
    expect(placed.buttons.map(item => item.id).sort()).toEqual(['near', 'pinned'])
    expect(placed.shaded).toEqual([])

    const dense = Array.from({ length: PIANO_NOTE_DOM_CAP + 80 }, (_, index) => note(`n${index}`, index * 0.01, 60, 0.01))
    const capped = partitionPianoNotes(dense, rows, { ...view, beat1: 10_000 }, 4, 10_000, new Set())
    expect(capped.buttons.length).toBe(PIANO_NOTE_DOM_CAP)
    expect(capped.shaded.length).toBe(80)
    expect(capped.buttons.length + capped.shaded.length).toBe(dense.length)
  })
})
