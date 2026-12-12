/** Horizontal key column and ruler, shared by the piano roll and its note window. */
export const PIANO_KEY_WIDTH = 70
export const PIANO_RULER_HEIGHT = 24
/**
 * Buttons mounted for one view. Past this, extra notes in the window are painted on a canvas.
 * A zoomed-in edit stays well under the cap; a zoomed-out clip of tens of thousands of notes does not.
 */
export const PIANO_NOTE_DOM_CAP = 1200

export interface PianoView {
  beat0: number
  beat1: number
  row0: number
  row1: number
}

export interface PianoWindowMetrics {
  beatWidth: number
  rowHeight: number
  paneHeight: number
  keyWidth: number
  rulerHeight: number
  pitchCount: number
}

/** The beats and pitch rows that intersect the scrollport, plus overscan so a scroll does not pop notes in. */
export function pianoNoteWindow(view: { left: number; top: number; width: number; height: number }, metrics: PianoWindowMetrics): PianoView {
  const beatWidth = Math.max(1, metrics.beatWidth)
  const rowHeight = Math.max(1, metrics.rowHeight)
  const gridWidth = Math.max(1, view.width - metrics.keyWidth)
  const gridHeight = Math.max(rowHeight, view.height - metrics.rulerHeight - Math.min(Math.max(0, metrics.paneHeight), view.height * 0.6))
  const beats = gridWidth / beatWidth
  const rows = gridHeight / rowHeight
  const beatOverscan = Math.max(1, beats * 0.5)
  const rowOverscan = 4
  const beatOrigin = view.left / beatWidth
  const rowOrigin = view.top / rowHeight
  const lastRow = Math.max(0, metrics.pitchCount - 1)
  return {
    beat0: beatOrigin - beatOverscan,
    beat1: beatOrigin + beats + beatOverscan,
    row0: Math.max(0, Math.floor(rowOrigin) - rowOverscan),
    row1: Math.min(lastRow, Math.ceil(rowOrigin + rows) + rowOverscan),
  }
}

export function noteHitsWindow(note: { start: number; duration: number }, row: number | undefined, view: PianoView): boolean {
  if (row === undefined || row < view.row0 || row > view.row1) return false
  return note.start < view.beat1 && note.start + note.duration > view.beat0
}

export function noteHitsBeatRange(note: { start: number; duration: number }, beat0: number, beat1: number): boolean {
  return note.start < beat1 && note.start + note.duration > beat0
}

/**
 * Notes that need a real button (visible, or pinned for focus/drag) and notes the canvas may paint instead.
 * Wide notes are kept as buttons first so a zoomed-in edit stays draggable when the cap is reached.
 */
export function partitionPianoNotes<T extends { id: string; start: number; duration: number; pitch: number }>(
  notes: readonly T[], rows: ReadonlyMap<number, number>, view: PianoView, beatWidth: number, clipLength: number,
  pinned: ReadonlySet<string>, cap = PIANO_NOTE_DOM_CAP,
): { buttons: T[]; shaded: T[] } {
  const buttons: T[] = []
  const shaded: T[] = []
  const candidates: T[] = []
  for (const note of notes) {
    const row = rows.get(note.pitch)
    if (row === undefined) continue
    if (pinned.has(note.id)) { buttons.push(note); continue }
    if (noteHitsWindow(note, row, view)) candidates.push(note)
  }
  if (buttons.length + candidates.length <= cap) {
    buttons.push(...candidates)
    return { buttons, shaded }
  }
  const wide: T[] = []
  const narrow: T[] = []
  for (const note of candidates) {
    const width = Math.min(note.duration, Math.max(0, clipLength - note.start)) * beatWidth
    if (width >= 6) wide.push(note)
    else narrow.push(note)
  }
  for (const note of [...wide, ...narrow]) {
    if (buttons.length < cap) buttons.push(note)
    else shaded.push(note)
  }
  return { buttons, shaded }
}
