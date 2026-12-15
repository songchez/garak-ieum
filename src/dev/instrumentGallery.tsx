/**
 * Dev-only gallery of every built-in instrument face. Not imported by the app.
 * Open instrument-gallery.html, or screenshot it with scripts/dev/shot-instrument-panels.mjs.
 */
import { StrictMode, useMemo, useState } from 'react'
import type { CSSProperties } from 'react'
import { createRoot } from 'react-dom/client'
import { DeviceChain } from '../components/DeviceChain'
import { INSTRUMENTS } from '../core/instruments'
import { createTrack } from '../core/project'
import { initializeTheme } from '../core/theme'
import type { AudioEngine } from '../core/types'
import { instrumentSkin } from '../devices/skins/catalog'
import { skinStyle } from '../devices/skins/types'
import { isVintageInstrument, type VintageInstrumentId } from '../devices/vintage/params'
import { VintageEditorPanel } from '../devices/vintage/ui/VintageEditor'
import '../styles.css'
import './instrumentGallery.css'

initializeTheme()

const noop = () => {}
const engine = {
  kind: 'native',
  subscribeSamples: () => noop,
  sampleStatus: () => 'ready',
  sampleAttribution: () => ({ title: '샘플 라이브러리', author: '저작자', license: '공개' }),
  getTrackLevel: () => 0.35,
} as unknown as AudioEngine

function Panel({ id }: { id: string }) {
  const track = useMemo(() => createTrack('instrument', id), [id])
  const [params, setParams] = useState(track.instrumentParams)
  return <div className="shot" data-shot={id}>
    <DeviceChain track={{ ...track, instrumentParams: params }} engine={engine}
      onInstrumentChange={noop} onInstrumentParam={(key, value) => setParams(current => ({ ...current, [key]: value }))} onWavetablePatch={noop}
      onDeviceParam={noop} onDeviceParams={noop} onAddDevice={noop} onRemoveDevice={noop}
      onMoveDevice={noop} onToggleDevice={noop} onTrackChange={noop} onPreview={noop}/>
  </div>
}

function Editor({ id }: { id: VintageInstrumentId }) {
  const skin = instrumentSkin(id)
  return <div className="vt-editor" data-shot={`editor-${id}`} data-texture={skin.texture} data-knob={skin.knob} data-family={skin.family}
    style={{ ...skinStyle(skin), '--vt-accent': skin.accent } as CSSProperties}>
    <VintageEditorPanel instrument={id} params={{}} onParam={noop} onParams={noop} onClose={noop} titleId={`${id}-title`} announce="" onAnnounce={noop}/>
  </div>
}

function Gallery() {
  return <>
    <div className="gallery">{INSTRUMENTS.map(def => <Panel key={def.id} id={def.id}/>)}</div>
    <div className="editors">{INSTRUMENTS.map(def => def.id).filter(isVintageInstrument).map(id => <Editor key={id} id={id}/>)}</div>
  </>
}

createRoot(document.getElementById('root')!).render(<StrictMode><Gallery/></StrictMode>)
