import type { ReactNode } from 'react'

/**
 * Small faceplate marks. Stroke and fill come from `currentColor` (the skin accent)
 * plus a few classes in skins.css. Keep these as a handful of shapes — no bitmaps.
 */
const EMBLEMS: Record<string, ReactNode> = {
  generic: <><circle cx="32" cy="20" r="8"/><path d="M32 12v4M32 24v4M24 20h4M36 20h4"/></>,
  wavetable: <><path d="M14 24V14M22 28V10M30 22v-6M38 30V8M46 23v-8" /><path d="M12 31h40" className="ip-dim"/></>,
  keys: <><rect className="ip-key" x="16" y="9" width="9" height="22" rx="1"/><rect className="ip-key" x="27" y="9" width="9" height="22" rx="1"/><rect className="ip-key" x="38" y="9" width="9" height="22" rx="1"/><rect className="ip-key-black" x="22.5" y="9" width="5" height="13"/><rect className="ip-key-black" x="33.5" y="9" width="5" height="13"/></>,
  rhodes: <><path d="M26 27V16c0-5-6-7-6-7M26 16c0-5 6-7 6-7"/><path d="M16 29h24"/><circle cx="44" cy="18" r="5"/><path d="M44 15v6M41 18h6" className="ip-dim"/></>,
  bass: <><path d="M14 26l7-14v14l7-14v14l7-14v14"/><path d="M42 28c7 0 10-5 10-10" className="ip-dim"/></>,
  drums: <><circle cx="24" cy="22" r="8"/><circle cx="40" cy="15" r="5"/><circle cx="44" cy="28" r="3.5"/><path d="M18 22h12M24 16v12" className="ip-dim"/></>,
  pad: <><ellipse className="ip-soft" cx="26" cy="20" rx="12" ry="8"/><ellipse className="ip-soft" cx="38" cy="22" rx="11" ry="7"/><ellipse className="ip-soft" cx="30" cy="16" rx="8" ry="5"/></>,
  pluck: <><path d="M32 8l14 13-14 13L18 21z"/><path d="M32 8v26M22 21h20" className="ip-dim"/><circle className="ip-dot" cx="48" cy="11" r="1.6"/></>,
  'okgu-ep': <><circle cx="32" cy="20" r="9"/><circle className="ip-dot" cx="32" cy="20" r="3.2"/><path d="M12 20h8M44 20h8"/></>,
  'hanbam-106': <><path className="ip-fill" fillRule="evenodd" d="M10 15a7 7 0 1 0 14 0 7 7 0 1 0-14 0zM14.5 15a5.4 5.4 0 1 0 10.8 0 5.4 5.4 0 1 0-10.8 0z"/><text className="ip-emblem-text" x="30" y="20">106</text><circle className="ip-dot" cx="12" cy="30" r="1.5"/><circle cx="18" cy="30" r="1.5"/><circle cx="24" cy="30" r="1.5"/></>,
  'ember-rb706': <><path d="M14 28c4-12 8-12 12 0s8 12 12 0 8-12 12 0"/><circle className="ip-dot" cx="48" cy="12" r="2.4"/></>,
  grand: <><path d="M16 28h24c8 0 12-5 12-11s-4-8-12-8H24c-5 0-8 3-8 7z"/><path d="M24 9v19" className="ip-dim"/></>,
  'concert-grand': <><path d="M14 29h28c8 0 12-5 12-12S50 8 42 8H22c-5 0-8 3-8 8z"/><path d="M22 8v21" className="ip-dim"/><circle className="ip-dot" cx="22" cy="33" r="1.3"/><circle className="ip-dot" cx="28" cy="33" r="1.3"/><circle className="ip-dot" cx="34" cy="33" r="1.3"/></>,
  wurlitzer: <><rect x="15" y="10" width="34" height="20" rx="2"/><path d="M32 10v20M22 15v8M26 13v12" className="ip-dim"/></>,
  'kit-acoustic': <><ellipse cx="32" cy="18" rx="14" ry="6"/><path d="M18 18v8c0 4 6 7 14 7s14-3 14-7v-8"/><path d="M18 22h28M22 14v4M42 14v4" className="ip-dim"/></>,
  'kit-808': <><rect x="16" y="11" width="6" height="6" rx="1"/><rect x="26" y="11" width="6" height="6" rx="1"/><rect className="ip-dot" x="36" y="11" width="6" height="6" rx="1"/><rect x="46" y="11" width="6" height="6" rx="1"/><rect x="16" y="21" width="6" height="6" rx="1"/><rect x="26" y="21" width="6" height="6" rx="1"/><rect x="36" y="21" width="6" height="6" rx="1"/><rect x="46" y="21" width="6" height="6" rx="1"/></>,
  'kit-lofi': <><rect x="12" y="12" width="40" height="16" rx="2"/><circle cx="24" cy="20" r="4"/><circle cx="40" cy="20" r="4"/><path d="M29 16h6v8h-6z" className="ip-dim"/></>,
  samul: <><circle cx="18" cy="13" r="4.2"/><circle cx="34" cy="14" r="6.2"/><path className="ip-fill" d="M12 23h12l-6 5 6 5H12l6-5z"/><rect x="40" y="23" width="13" height="10" rx="1.5"/><path d="M42 26h9M42 30h9" className="ip-dim"/></>,
  gayageum: <><path d="M10 26c14-16 30-16 44 0"/><path d="M12 28c14-12 26-12 40 0" className="ip-dim"/><path className="ip-fill" d="M24 20l3 6h-6zM34 18l3 6h-6zM44 20l3 6h-6z"/></>,
  haegeum: <><path d="M28 8v18M34 8v18"/><ellipse cx="31" cy="28" rx="7" ry="4"/><path d="M14 12c16 6 18 10 2 18"/></>,
  daegeum: <><rect x="8" y="15" width="48" height="10" rx="5"/><path d="M22 15v10M46 15v10" className="ip-dim"/><circle className="ip-dot" cx="30" cy="20" r="1.3"/><circle className="ip-dot" cx="36" cy="20" r="1.3"/><circle className="ip-dot" cx="42" cy="20" r="1.3"/><ellipse className="ip-fill" cx="16" cy="15" rx="3.2" ry="2.2"/></>,
}

export const EMBLEM_IDS: readonly string[] = Object.keys(EMBLEMS)

export function InstrumentEmblem({ id }: { id: string }) {
  return <svg className="ip-emblem" viewBox="0 0 64 40" aria-hidden="true">
    <rect className="ip-emblem-plate" x="0.5" y="0.5" width="63" height="39" rx="7"/>
    {EMBLEMS[id] ?? EMBLEMS.generic}
  </svg>
}
