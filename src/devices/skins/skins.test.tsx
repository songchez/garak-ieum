import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { DeviceChain } from '../../components/DeviceChain'
import { INSTRUMENTS, type InstrumentDef } from '../../core/instruments'
import { createTrack } from '../../core/project'
import type { AudioEngine } from '../../core/types'
import { isVintageInstrument } from '../vintage/params'
import { EMBLEM_IDS } from './emblems'
import { FALLBACK_SKIN, INSTRUMENT_SKINS, instrumentSkin, skinSignature } from './catalog'
import { InstrumentFace } from './InstrumentFace'

const VINTAGE_CARD: Readonly<Record<string, readonly string[]>> = {
  'okgu-ep': ['tone', 'bark', 'bell', 'tremDepth', 'drive', 'level'],
  'hanbam-106': ['cutoff', 'resonance', 'envAmount', 'attack', 'release', 'level'],
  'ember-rb706': ['tone', 'phMix', 'phRate', 'cutoff', 'attack', 'level'],
}

function shownLabels(def: InstrumentDef): string[] {
  const ids = def.id === 'wavetable'
    ? def.params.filter(param => /^macro[1-4]$/.test(param.id))
    : isVintageInstrument(def.id)
      ? def.params.filter(param => VINTAGE_CARD[def.id].includes(param.id))
      : def.params
  return ids.map(param => param.label)
}

const noop = () => {}
const engine = {
  kind: 'native',
  subscribeSamples: () => noop,
  sampleStatus: () => 'idle',
  sampleAttribution: () => null,
} as unknown as AudioEngine

function chain(id: string) {
  return renderToStaticMarkup(<DeviceChain track={createTrack('instrument', id)} engine={engine}
    onInstrumentChange={noop} onInstrumentParam={noop} onWavetablePatch={noop}
    onDeviceParam={noop} onDeviceParams={noop} onAddDevice={noop} onRemoveDevice={noop}
    onMoveDevice={noop} onToggleDevice={noop} onTrackChange={noop} onPreview={noop}/>)
}

describe('instrument skins', () => {
  it('gives every catalog instrument its own face and a drawable emblem', () => {
    expect(INSTRUMENT_SKINS.map(skin => skin.id).sort()).toEqual(INSTRUMENTS.map(def => def.id).sort())
    const signatures = INSTRUMENT_SKINS.map(skinSignature)
    expect(new Set(signatures).size).toBe(signatures.length)
    expect(new Set(INSTRUMENT_SKINS.map(skin => skin.emblem)).size).toBe(INSTRUMENT_SKINS.length)
    for (const skin of INSTRUMENT_SKINS) expect(EMBLEM_IDS).toContain(skin.emblem)
    expect(EMBLEM_IDS).toContain(FALLBACK_SKIN.emblem)
  })

  it('falls back to the charcoal and brass plate for an instrument without a skin', () => {
    expect(instrumentSkin('future-bell')).toBe(FALLBACK_SKIN)
    const markup = renderToStaticMarkup(<InstrumentFace id="future-bell" name="미래 종" model="BELL"/>)
    expect(markup).toContain('<strong class="ip-name">미래 종</strong>')
    expect(markup).toContain('data-texture="brushed"')
    expect(markup).toContain('data-knob="brass"')
    expect(markup).toContain('class="ip-emblem"')
  })

  it('paints each device-chain panel without dropping its controls', () => {
    for (const def of INSTRUMENTS) {
      const markup = chain(def.id)
      const skin = instrumentSkin(def.id)
      expect(markup).toContain(`data-instrument="${def.id}"`)
      expect(markup).toContain(`<strong class="ip-name">${def.nameKo}</strong>`)
      expect(markup).toContain(`data-texture="${skin.texture}"`)
      expect(markup).toContain(`data-knob="${skin.knob}"`)
      expect(markup).toContain(`data-family="${skin.family}"`)
      expect(markup).toContain('class="dc-preview"')
      expect(markup).toContain('aria-label="악기 변경"')
      const knobs = [...markup.matchAll(/role="slider" tabindex="0" aria-label="([^"]+)"/g)].map(match => match[1])
      const labels = shownLabels(def)
      expect(knobs.slice(0, labels.length)).toEqual(labels)
      expect(knobs.slice(labels.length)).toEqual(['볼륨', '팬'])
      if (def.id === 'wavetable') expect(markup).toContain('aria-label="IEUM WAVE 편집기 열기"')
      if (isVintageInstrument(def.id)) expect(markup).toContain(`aria-label="${def.nameKo} 편집기 열기"`)
    }
  })
})
