import { describe, expect, it } from 'vitest'
import { ProjectSession } from '../src/core/ProjectSession'
import { createEmptyProject, createTrack } from '../src/core/project'
import { parseMidiFile } from '../src/core/midiImport'
import { writeMidiFile } from '../src/core/midiExport'
import type { MidiClip, Project } from '../src/core/types'
import { planMidiImport } from './midiPlan'

function song(): Project {
  const project = createEmptyProject()
  project.id = 'project'
  project.bpm = 120
  const track = createTrack('instrument', 'keys')
  track.id = 'keys'
  track.name = 'Keys'
  track.clips = [{
    id: 'phrase', kind: 'midi', name: 'Phrase', startBeat: 0, lengthBeats: 4, gain: 1,
    notes: [{ id: 'n1', pitch: 60, start: 0, duration: 1, velocity: 0.8 }, { id: 'n2', pitch: 64, start: 1, duration: 1, velocity: 0.6 }],
    sustain: [{ beat: 0, value: 127 }, { beat: 2, value: 0 }],
    controllers: { cc1: [{ beat: 0, value: 30 }], pitchBend: [{ beat: 0, value: 1000 }] },
    bendRange: 12,
  }]
  project.tracks = [track]
  return project
}

describe('MIDI import plans', () => {
  it('turns one file into a new track, notes, sustain and controller lanes in one undo', () => {
    const project = song()
    const parsed = parseMidiFile(writeMidiFile(project))
    const plan = planMidiImport({ mode: 'new', parsed, startBeat: 4 })
    expect(plan.partCount).toBe(1)
    expect(plan.noteCount).toBe(2)
    expect(plan.commands.map(command => command.type)).toEqual(['track.create', 'lane.set', 'lane.set', 'lane.set', 'clip.setBendRange'])
    const session = new ProjectSession(createEmptyProject())
    const empty = session.getSnapshot().history.present
    session.execute({ projectId: empty.id, expectedRevision: 0, operationId: 'import-1', label: 'MIDI 가져오기', commands: plan.commands })
    expect(session.getSnapshot().history.past).toHaveLength(1)
    const clip = session.getSnapshot().history.present.tracks[0].clips[0] as MidiClip
    expect(clip.startBeat).toBe(4)
    expect(clip.notes.map(note => note.pitch).sort()).toEqual([60, 64])
    expect(clip.sustain?.[0].value).toBeGreaterThanOrEqual(64)
    expect(clip.controllers?.cc1?.[0].value).toBe(30)
    expect(clip.bendRange).toBe(12)
  })

  it('replaces one clip by deleting it and adding the parsed part', () => {
    const parsed = parseMidiFile(writeMidiFile(song()))
    const plan = planMidiImport({ mode: 'replace', clipId: 'phrase', clipTrackId: 'keys', parsed, includeControllers: false })
    expect(plan.commands.map(command => command.type)).toEqual(['clip.delete', 'clip.addMidi'])
    expect(plan.commands.some(command => command.type === 'lane.set')).toBe(false)
  })
})
