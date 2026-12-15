import type { InstrumentSkin } from './types'

/**
 * Visual identity for each built-in instrument. The app theme (charcoal chassis,
 * warm screws) stays outside the face; the plate, grain and emblem belong to
 * the instrument. To skin a future instrument, append one object whose `id`
 * matches `InstrumentDef.id` and add an emblem in `emblems.tsx` if none fits.
 * Missing ids use `FALLBACK_SKIN`.
 */
export const INSTRUMENT_SKINS: readonly InstrumentSkin[] = [
  { id: 'wavetable', plate: '#1a2428', plateDeep: '#10181c', ink: '#e7f4f1', muted: '#8eada8', accent: '#7edfd4', edge: '#3a5554', screw: '#d4ba7e', led: '#7edfd4', texture: 'brushed', knob: 'chrome', emblem: 'wavetable', family: 'synth' },
  { id: 'keys', plate: '#3c2428', plateDeep: '#28161a', ink: '#f7efe6', muted: '#c9aaa4', accent: '#e8c9a2', edge: '#6a3e38', screw: '#d4ba7e', led: '#e8c9a2', texture: 'velvet', knob: 'ivory', emblem: 'keys', family: 'keys' },
  { id: 'rhodes', plate: '#1a1c1a', plateDeep: '#0e100e', ink: '#f3efe4', muted: '#a6a698', accent: '#d4ba7e', edge: '#3c3e36', screw: '#c8c8c2', led: '#e6c56a', texture: 'tolex', knob: 'bakelite', emblem: 'rhodes', family: 'keys' },
  { id: 'bass', plate: '#261910', plateDeep: '#140e0a', ink: '#f4e6d2', muted: '#b89878', accent: '#e09840', edge: '#5c3c24', screw: '#d4ba7e', led: '#e07030', texture: 'walnut', knob: 'rubber', emblem: 'bass', family: 'synth', rail: true },
  { id: 'drums', plate: '#3c4246', plateDeep: '#2a3034', ink: '#f6f3ec', muted: '#b4bec2', accent: '#f0a060', edge: '#5e686e', screw: '#d8d4cc', led: '#ff7a3c', texture: 'brushed', knob: 'rubber', emblem: 'drums', family: 'drums', rail: true },
  { id: 'pad', plate: '#1a3232', plateDeep: '#102222', ink: '#e8f4f2', muted: '#8eb8b2', accent: '#b7e2d6', edge: '#3c6460', screw: '#d4ba7e', led: '#9ad4c8', texture: 'velvet', knob: 'pearl', emblem: 'pad', family: 'synth' },
  { id: 'pluck', plate: '#2c1c28', plateDeep: '#160e16', ink: '#f8eef4', muted: '#c4a0b4', accent: '#f0b4c8', edge: '#5c3850', screw: '#e8d8c4', led: '#f0b4c8', texture: 'lacquer', knob: 'chrome', emblem: 'pluck', family: 'synth' },
  { id: 'okgu-ep', plate: '#141816', plateDeep: '#0c100e', ink: '#f4f0e4', muted: '#9cbcac', accent: '#7dcea0', edge: '#2e4438', screw: '#d4ba7e', led: '#7dcea0', texture: 'lacquer', knob: 'brass', emblem: 'okgu-ep', family: 'keys' },
  { id: 'hanbam-106', plate: '#2a2c30', plateDeep: '#181a1e', ink: '#f2efe8', muted: '#a8a8b0', accent: '#e07040', edge: '#4a4038', screw: '#c8c4bc', led: '#ff4d32', texture: 'plastic', knob: 'bakelite', emblem: 'hanbam-106', family: 'synth', rail: true },
  { id: 'ember-rb706', plate: '#3a2618', plateDeep: '#22150e', ink: '#f8ecd8', muted: '#d4b48a', accent: '#f0a04c', edge: '#6a4428', screw: '#e0c080', led: '#ffb060', texture: 'wood', knob: 'brass', emblem: 'ember-rb706', family: 'keys' },
  { id: 'grand', plate: '#161412', plateDeep: '#0c0a08', ink: '#f6f0e4', muted: '#b4ac9c', accent: '#e4c878', edge: '#3a342c', screw: '#e4c878', led: '#e4c878', texture: 'lacquer', knob: 'ivory', emblem: 'grand', family: 'piano' },
  { id: 'concert-grand', plate: '#3a221c', plateDeep: '#241410', ink: '#f8efe4', muted: '#c8a898', accent: '#e8c090', edge: '#5c3830', screw: '#e0c898', led: '#f0d0a0', texture: 'walnut', knob: 'ivory', emblem: 'concert-grand', family: 'piano' },
  { id: 'wurlitzer', plate: '#8c2e24', plateDeep: '#681e18', ink: '#fff6ee', muted: '#f0c4b6', accent: '#f8e0b0', edge: '#4a1612', screw: '#f0d8a8', led: '#ffe08a', texture: 'tolex', knob: 'ivory', emblem: 'wurlitzer', family: 'keys', rail: true },
  { id: 'kit-acoustic', plate: '#c4a06a', plateDeep: '#a6844c', ink: '#2a1c10', muted: '#5c4030', accent: '#6a3018', edge: '#6a4a28', screw: '#f0e0c0', led: '#c45a28', texture: 'wood', knob: 'bakelite', emblem: 'kit-acoustic', family: 'drums' },
  { id: 'kit-808', plate: '#161618', plateDeep: '#0c0c0e', ink: '#f4f0e8', muted: '#a8a49c', accent: '#f07820', edge: '#3a3028', screw: '#c8c4bc', led: '#ff6a18', texture: 'anodized', knob: 'rubber', emblem: 'kit-808', family: 'drums', rail: true },
  { id: 'kit-lofi', plate: '#b9a48a', plateDeep: '#9a8670', ink: '#2c241c', muted: '#5c4c3c', accent: '#6a3828', edge: '#6a5844', screw: '#e8d8bc', led: '#c46a38', texture: 'cassette', knob: 'bakelite', emblem: 'kit-lofi', family: 'drums' },
  { id: 'samul', plate: '#6e241c', plateDeep: '#3c1410', ink: '#f8ecd8', muted: '#e8c8a8', accent: '#f0d080', edge: '#2a100c', screw: '#f0d080', led: '#f0d080', texture: 'hanji', knob: 'brass', emblem: 'samul', family: 'gugak' },
  { id: 'gayageum', plate: '#e6d2a4', plateDeep: '#d2b888', ink: '#2a2014', muted: '#5c4830', accent: '#1c1a16', edge: '#8a7048', screw: '#c4a060', led: '#8a3030', texture: 'wood', knob: 'wood', emblem: 'gayageum', family: 'gugak' },
  { id: 'haegeum', plate: '#5c2e24', plateDeep: '#3a1c16', ink: '#f8ecdf', muted: '#e0b8a4', accent: '#e8c090', edge: '#3a2018', screw: '#e8c090', led: '#e8c090', texture: 'lacquer', knob: 'wood', emblem: 'haegeum', family: 'gugak' },
  { id: 'daegeum', plate: '#667848', plateDeep: '#46562e', ink: '#f4f0dc', muted: '#d4d0ac', accent: '#f0e0a0', edge: '#384428', screw: '#e8d8a0', led: '#f0e0a0', texture: 'bamboo', knob: 'bamboo', emblem: 'daegeum', family: 'gugak' },
]

/** Charcoal and brass, in the same family as the 새벽 한옥 rack, until a skin is added. */
export const FALLBACK_SKIN: InstrumentSkin = {
  id: 'fallback',
  plate: '#2c3330',
  plateDeep: '#232926',
  ink: '#eee9dc',
  muted: '#b8beaf',
  accent: '#d4ba7e',
  edge: '#5b675a',
  screw: '#d4ba7e',
  led: '#9bc8b5',
  texture: 'brushed',
  knob: 'brass',
  emblem: 'generic',
  family: 'synth',
}

const byId = new Map(INSTRUMENT_SKINS.map(skin => [skin.id, skin]))

export function instrumentSkin(id: string): InstrumentSkin {
  return byId.get(id) ?? FALLBACK_SKIN
}

/** Everything that should differ when two instruments sit next to each other. */
export function skinSignature(skin: InstrumentSkin): string {
  return [skin.plate, skin.plateDeep, skin.ink, skin.accent, skin.texture, skin.knob, skin.emblem, skin.family, skin.rail ? 'rail' : ''].join('|')
}
