import type { CSSProperties } from 'react'

/** Painted surface. Gradients only — no image files. */
export type SkinTexture =
  | 'tolex' | 'wood' | 'walnut' | 'brushed' | 'bamboo' | 'hanji'
  | 'lacquer' | 'velvet' | 'anodized' | 'plastic' | 'cassette'

/** Cap colour of the existing knob SVG. Behaviour stays in `Knob`. */
export type KnobStyle = 'chrome' | 'ivory' | 'bakelite' | 'rubber' | 'brass' | 'wood' | 'pearl' | 'bamboo'

export type SkinFamily = 'keys' | 'synth' | 'drums' | 'gugak' | 'piano'

/**
 * One instrument's faceplate. Add a row to `INSTRUMENT_SKINS` and, when the
 * drawing is new, an emblem under the same id. The device chain and the
 * vintage editor read this table — they do not special-case instruments.
 */
export interface InstrumentSkin {
  id: string
  plate: string
  plateDeep: string
  ink: string
  muted: string
  accent: string
  edge: string
  screw: string
  led: string
  texture: SkinTexture
  knob: KnobStyle
  /** Key in `EMBLEMS`. Unknown keys draw the generic mark. */
  emblem: string
  family: SkinFamily
  /** Coloured strip on the bottom edge, like a hardware status rail. */
  rail?: boolean
}

export function skinStyle(skin: InstrumentSkin): CSSProperties {
  return {
    '--ip-plate': skin.plate,
    '--ip-plate-deep': skin.plateDeep,
    '--ip-ink': skin.ink,
    '--ip-muted': skin.muted,
    '--ip-accent': skin.accent,
    '--ip-edge': skin.edge,
    '--ip-screw': skin.screw,
    '--ip-led': skin.led,
  } as CSSProperties
}

/** One row while the module stays narrow; two rows after that. */
export function faceColumns(count: number): number {
  if (count <= 5) return Math.max(1, count)
  return Math.ceil(count / 2)
}
