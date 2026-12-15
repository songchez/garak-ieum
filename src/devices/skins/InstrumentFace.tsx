import type { ReactNode } from 'react'
import { instrumentSkin } from './catalog'
import { InstrumentEmblem } from './emblems'
import { skinStyle } from './types'
import './skins.css'

/** Hardware face shared by every built-in instrument. Pass the real controls as children. */
export function InstrumentFace({ id, name, model, toolbar, children }: {
  id: string
  name: string
  model: string
  toolbar?: ReactNode
  children?: ReactNode
}) {
  const skin = instrumentSkin(id)
  return <div className="ip-face" data-instrument={id} data-texture={skin.texture} data-knob={skin.knob} data-family={skin.family} data-rail={skin.rail ? 'on' : undefined} style={skinStyle(skin)}>
    <span className="ip-screws" aria-hidden="true"><i/><i/><i/><i/></span>
    {toolbar}
    <div className="ip-crest">
      <InstrumentEmblem id={skin.emblem}/>
      <span className="ip-titles">
        <strong className="ip-name">{name}</strong>
        <small className="ip-model">{model}</small>
      </span>
      <i className="ip-led" aria-hidden="true"/>
    </div>
    {children}
  </div>
}
