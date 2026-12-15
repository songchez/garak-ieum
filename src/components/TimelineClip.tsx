import { memo, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { spanSeconds, tempoAt, type Tempo } from '../core/tempoMap'
import type { AudioAsset, Clip, Track } from '../core/types'
import { instrumentDef } from '../core/instruments'
import { sustainSpans, visibleSustain } from '../core/sustain'
import { clipOccurrences, isTrackEnabled, loopEnd } from '../core/playback'
import { regionDisplayName } from '../core/regionDisplay'
import { visibleMidiNotes } from '../core/midiRegions'
import { musicalSpan } from '../core/musicalGrid'
import type { MeterMap } from '../core/meterMap'
import { isShortcutSuppressed, isUnmodified } from '../core/input'
import { contrastTextColor } from '../core/colors'
import { getThemeSnapshot, subscribeTheme } from '../core/theme'
import { Icon } from './Icon'
import { Waveform } from './Waveform'
import { ClipEnvelope, type EnvelopeActions } from './ClipEnvelope'
import { RegionPitchBadge } from './RegionPitchBadge'
import type { TransposeSettings } from '../devices/region-pitch/state'
import './TimelineClip.css'

export type GestureMode = 'move'|'trimStart'|'trimEnd'
export type Preview = {start:number;length:number;dy:number;clip?:Clip;trackId?:string}
export type ClipActions = {
  beginClipGesture:(e:React.PointerEvent<HTMLElement>,track:Track,clip:Clip,mode:GestureMode,captureTarget?:HTMLElement|null)=>void
  clipMenu:(e:React.MouseEvent,track:Track,clip:Clip)=>void
  select:(trackId:string,clipId:string)=>void
  open:(trackId:string,clipId:string)=>void
  renameDone:(clipId:string,name:string|null)=>void
  loopHandle:(e:React.PointerEvent<HTMLElement>,track:Track,clip:Clip)=>void
  /** Region badge: warp on (fit the project tempo) / off (original timing). */
  warp:(trackId:string,clipId:string,enabled:boolean)=>void
  /** Region pitch badge/popover; applies to the selection when the region belongs to it. Absent hides the badge. */
  transpose?:(trackId:string,clipId:string,change:(current:TransposeSettings)=>TransposeSettings,label?:string,key?:string)=>void
  /** On-region gain line and fade handles; absent = drawn read-only. */
  envelope?:EnvelopeActions
}

/** Fades are only drawn once a beat is wide enough for the waveform to read (V-08). */
export const FADE_MIN_PPB = 20
/** At or below this, the MIDI thumbnail stays exact SVG rects. Denser regions paint a visible-slice canvas. */
export const MIDI_PREVIEW_DOM_LIMIT = 48

const previewRedraws = new Set<() => void>()
let previewScrollBound = false
let previewFrame = 0
function pokePreviews() {
  if (previewFrame) return
  previewFrame = requestAnimationFrame(() => {
    previewFrame = 0
    for (const redraw of previewRedraws) redraw()
  })
}
function bindPreviewScroll() {
  if (previewScrollBound || typeof document === 'undefined') return
  previewScrollBound = true
  document.addEventListener('scroll', pokePreviews, true)
  window.addEventListener('resize', pokePreviews)
}

/** Pitch range for the thumbnail. A narrow phrase is padded so it sits in the middle, not on the floor. */
function pitchBounds(notes: readonly { pitch: number }[]): { min: number; max: number } {
  if (!notes.length) return { min: 48, max: 72 }
  let min = notes[0].pitch, max = notes[0].pitch
  for (let index = 1; index < notes.length; index++) {
    const pitch = notes[index].pitch
    if (pitch < min) min = pitch
    if (pitch > max) max = pitch
  }
  const span = Math.max(12, max - min)
  const pad = (span - (max - min)) / 2
  return { min: min - pad, max: max + pad }
}

/**
 * MIDI region thumbnail. Only the slice inside the arrangement scrollport is rasterized, and when notes
 * are denser than the pixels they collapse into columns instead of one mark per note.
 */
function MidiPreviewCanvas({ notes, length, kit, appearanceKey }: { notes: readonly { id: string; pitch: number; start: number; duration: number; velocity: number }[]; length: number; kit: boolean; appearanceKey: string }) {
  const ref = useRef<HTMLCanvasElement>(null)
  const theme = useSyncExternalStore(subscribeTheme, getThemeSnapshot, getThemeSnapshot)
  const bounds = useMemo(() => pitchBounds(notes), [notes])
  useEffect(() => {
    const canvas = ref.current
    const host = canvas?.parentElement
    if (!canvas || !host) return
    let frame = 0
    let lastLeft = Number.NaN, lastWidth = Number.NaN, lastHeight = Number.NaN
    const paint = () => {
      const fullWidth = host.clientWidth, height = host.clientHeight
      const hostRect = host.getBoundingClientRect()
      const scroll = host.closest('.timeline-scroll')
      const port = scroll instanceof HTMLElement ? scroll.getBoundingClientRect() : { left: 0, right: window.innerWidth, top: 0, bottom: window.innerHeight }
      const visible = fullWidth >= 1 && height >= 1 && hostRect.bottom > port.top && hostRect.top < port.bottom && hostRect.right > port.left && hostRect.left < port.right
      if (!visible) {
        if (canvas.width) canvas.width = 0
        lastLeft = Number.NaN
        return
      }
      const sliceLeft = Math.max(0, port.left - hostRect.left)
      const sliceWidth = Math.min(fullWidth, port.right - hostRect.left) - sliceLeft
      if (Math.abs(sliceLeft - lastLeft) < 0.5 && Math.abs(sliceWidth - lastWidth) < 0.5 && Math.abs(height - lastHeight) < 0.5 && canvas.width) return
      lastLeft = sliceLeft; lastWidth = sliceWidth; lastHeight = height
      const dpr = Math.min(2, window.devicePixelRatio || 1)
      const bitmapWidth = Math.max(1, Math.ceil(sliceWidth * dpr)), bitmapHeight = Math.max(1, Math.ceil(height * dpr))
      canvas.style.left = `${sliceLeft}px`
      canvas.style.width = `${sliceWidth}px`
      if (canvas.width !== bitmapWidth || canvas.height !== bitmapHeight) { canvas.width = bitmapWidth; canvas.height = bitmapHeight }
      const ctx = canvas.getContext('2d')
      if (!ctx) return
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      ctx.clearRect(0, 0, sliceWidth, height)
      ctx.fillStyle = getComputedStyle(canvas).color
      const pxPerBeat = fullWidth / Math.max(length, 1e-6)
      const beat0 = sliceLeft / pxPerBeat, beat1 = (sliceLeft + sliceWidth) / pxPerBeat
      const range = Math.max(1, bounds.max - bounds.min)
      const noteHeight = (kit ? 4 : 2.5) / 32 * height
      const yOf = (pitch: number) => (3 + (1 - (pitch - bounds.min) / range) * 23) / 32 * height
      const hits: { pitch: number; start: number; duration: number; velocity: number }[] = []
      for (const note of notes) {
        if (note.start >= length) continue
        const end = Math.min(length, note.start + note.duration)
        if (end <= beat0 || note.start >= beat1) continue
        hits.push(note)
      }
      const dense = hits.length > Math.max(400, sliceWidth * 3)
      if (dense) {
        const columns = Math.max(1, Math.ceil(sliceWidth))
        const top = new Float32Array(columns).fill(height), bottom = new Float32Array(columns), alpha = new Float32Array(columns)
        for (const note of hits) {
          let x0 = Math.floor(note.start * pxPerBeat - sliceLeft)
          let x1 = Math.ceil(Math.min(length, note.start + note.duration) * pxPerBeat - sliceLeft)
          if (x1 <= x0) x1 = x0 + 1
          x0 = Math.max(0, x0); x1 = Math.min(columns, x1)
          const y = yOf(note.pitch), level = 0.45 + note.velocity * 0.5
          for (let x = x0; x < x1; x++) {
            if (y < top[x]) top[x] = y
            if (y + noteHeight > bottom[x]) bottom[x] = y + noteHeight
            if (level > alpha[x]) alpha[x] = level
          }
        }
        for (let x = 0; x < columns; x++) if (alpha[x] > 0) {
          ctx.globalAlpha = alpha[x]
          ctx.fillRect(x, top[x], 1, Math.max(1, bottom[x] - top[x]))
        }
      } else {
        for (const note of hits) {
          const x = note.start * pxPerBeat - sliceLeft
          const width = Math.max(pxPerBeat * 0.005, Math.min(note.duration, length - note.start) * pxPerBeat)
          ctx.globalAlpha = 0.45 + note.velocity * 0.5
          ctx.fillRect(x, yOf(note.pitch), width, noteHeight)
        }
      }
      ctx.globalAlpha = 1
    }
    const schedule = () => { if (!frame) frame = requestAnimationFrame(() => { frame = 0; paint() }) }
    previewRedraws.add(schedule)
    bindPreviewScroll()
    const observer = new ResizeObserver(schedule)
    observer.observe(host)
    schedule()
    return () => {
      previewRedraws.delete(schedule)
      observer.disconnect()
      if (frame) cancelAnimationFrame(frame)
    }
  }, [notes, length, kit, bounds, appearanceKey, theme])
  return <canvas ref={ref} className="midi-preview" aria-hidden="true" />
}

// Focus that comes from a pointer gesture must not re-run keyboard-focus selection.
let focusFromPointer=false
export function pointerFocus(el:HTMLElement){focusFromPointer=true;try{el.focus({preventScroll:true})}finally{focusFromPointer=false}}

export function InlineName({value,label,onDone}:{value:string;label:string;onDone:(name:string|null)=>void}){
  const [draft,setDraft]=useState(value)
  const done=useRef(false)
  const finish=(name:string|null)=>{if(done.current)return;done.current=true;const trimmed=name?.trim();onDone(trimmed&&trimmed!==value?name!.slice(0,512):null)}
  return <input className="inline-name" aria-label={label} value={draft} autoFocus onFocus={e=>e.currentTarget.select()} onPointerDown={e=>e.stopPropagation()} onClick={e=>e.stopPropagation()} onDoubleClick={e=>e.stopPropagation()} onContextMenu={e=>e.stopPropagation()} onChange={e=>setDraft(e.target.value)} onBlur={()=>finish(draft)} onKeyDown={e=>{e.stopPropagation();if(e.key==='Enter'&&!e.nativeEvent.isComposing){e.preventDefault();finish(draft)}else if(e.key==='Escape'){e.preventDefault();finish(null)}}}/>
}

/** Detected tempo on the region; a click switches warp on or off. */
function WarpBadge({on,sourceBpm,bpm,onToggle}:{on:boolean;sourceBpm:number;bpm:number;onToggle:()=>void}){
  const tempo=`${+sourceBpm.toFixed(2)}`
  const title=on?`워프 켬 · 원본 ${tempo} BPM → 프로젝트 ${bpm} BPM. 클릭하면 원래 박자로 돌아갑니다.`:`원본 ${tempo} BPM · 원래 박자로 재생 중. 클릭하면 프로젝트 템포에 맞춥니다.`
  return <button type="button" className={`clip-warp${on?' on':''}`} aria-pressed={on} aria-label={on?`워프 끄기, 원본 ${tempo} BPM`:`워프 켜기, 원본 ${tempo} BPM`} title={title}
    onPointerDown={e=>e.stopPropagation()} onDoubleClick={e=>e.stopPropagation()} onKeyDown={e=>e.stopPropagation()} onClick={e=>{e.stopPropagation();onToggle()}}>
    {on&&<b>W</b>}{tempo}
  </button>
}

export interface TimelineClipProps {
  clip:Clip; track:Track; asset?:AudioAsset; ppb:number; tempo:Tempo; projectEnd:number; beatsPerBar?:number; meters?:MeterMap
  selected:boolean; preview?:Preview; renaming:boolean; actions:React.RefObject<ClipActions>
  occurrenceTrack?:Track; silent?:boolean
}

/**
 * One region plus its loop repeats: muted = gray body with a dot before the name, looped = shaded
 * ghost repeats with notches, transposed MIDI = "(+N)" suffix, audio fades as triangles when zoomed in.
 */
export const TimelineClip=memo(function TimelineClip({clip,track,asset,ppb,tempo,projectEnd,beatsPerBar=4,meters,selected,preview,renaming,actions,occurrenceTrack=track,silent=false}:TimelineClipProps){
  const regionRef=useRef<HTMLDivElement>(null)
  const notePreviewId=useId()
  const onSelect=(trackId:string,clipId:string)=>actions.current.select(trackId,clipId)
  const displayClip=preview?{...(preview.clip??clip),startBeat:preview.start,lengthBeats:preview.length}:clip
  const notes=displayClip.kind==='midi'?visibleMidiNotes(displayClip):[]
  // Thin sustain-pedal (CC64) indicator along the region's bottom edge (docs/SUSTAIN_PEDAL.md).
  const pedalSpans=displayClip.kind==='midi'&&displayClip.sustain?.length?sustainSpans(visibleSustain(displayClip),0,displayClip.lengthBeats):[]
  const {min,max}=pitchBounds(notes)
  const kit=notes.length>0&&instrumentDef(track.instrument).isKit
  const densePreview=notes.length>MIDI_PREVIEW_DOM_LIMIT
  const start=displayClip.startBeat,length=displayClip.lengthBeats,dy=preview?.dy??0
  // Warp renders for the tempo at the region start (docs/TEMPO_MAP.md); the audio itself spans the map's real seconds.
  const bpm=Math.round(tempoAt(tempo,start)*100)/100
  const repeats=displayClip.loop?clipOccurrences(occurrenceTrack,displayClip,projectEnd).slice(1):[]
  const geometry=musicalSpan(start,length,ppb),widthPx=geometry.width
  const repeatEnd=displayClip.loop?loopEnd(occurrenceTrack,displayClip,projectEnd):start+length
  const hasRepeats=repeatEnd>start+length+1e-7
  const envelopeActions=useMemo(()=>({get current(){return actions.current.envelope??null}}),[actions])
  const cls=['timeline-clip',clip.kind]
  if(selected)cls.push('clip-selected');if(preview)cls.push('clip-moving');if(clip.mute)cls.push('clip-muted');if(displayClip.loop)cls.push('clip-looped')
  const label=regionDisplayName(displayClip)
  // Ancestor state changes also invalidate the canvas, whose color follows the same CSS as MIDI previews.
  const waveformAppearance=`${selected}:${!!clip.mute}:${silent}:${isTrackEnabled(track)}:${track.color}`
  const contents=(repeat=false)=><>
    <div className="clip-title"><Icon name={clip.kind==='audio'?'wave':'note'} size={11}/>{clip.mute&&<i className="clip-mute-dot" aria-hidden="true"/>}{!repeat&&clip.kind==='audio'&&clip.warp&&!clip.pitch&&<WarpBadge on={clip.warp.enabled} sourceBpm={clip.warp.sourceBpm} bpm={bpm} onToggle={()=>actions.current.warp(track.id,clip.id,!clip.warp!.enabled)}/>}{!repeat&&clip.kind==='audio'&&!clip.pitch&&actions.current.transpose&&<RegionPitchBadge clip={clip} bpm={bpm} selected={selected} onChange={(change,label,key)=>actions.current.transpose?.(track.id,clip.id,change,label,key)}/>}{!repeat&&renaming?<InlineName value={clip.name} label="클립 이름" onDone={name=>actions.current.renameDone(clip.id,name)}/>:<span>{label}</span>}</div>
    <div className="clip-preview">{displayClip.kind==='audio'&&asset?<Waveform peaks={asset.peaks} asset={asset} gain={displayClip.gain} fades={{fadeIn:displayClip.fadeIn,fadeOut:displayClip.fadeOut,inCurve:displayClip.fadeInCurve,outCurve:displayClip.fadeOutCurve}} color={repeat?'var(--loop-preview)':'var(--clip-preview-color)'} appearanceKey={waveformAppearance} sourceDuration={asset.duration} offsetSeconds={displayClip.offsetSeconds} durationSeconds={spanSeconds(tempo,start,start+length)}/>:densePreview?<MidiPreviewCanvas notes={notes} length={length} kit={kit} appearanceKey={waveformAppearance}/>:<svg width="100%" height="100%" preserveAspectRatio="none" viewBox={`0 0 ${Math.max(.01,length)*20} 32`} aria-hidden="true">{repeat?<use href={`#${notePreviewId}`}/>:<g id={notePreviewId}>{[8,16,24].map(y=><line key={y} x1={0} x2={Math.max(.01,length)*20} y1={y} y2={y} stroke="currentColor" strokeOpacity={.18} strokeWidth={.4}/>)}{notes.filter(n=>n.start<length).map(n=><rect key={n.id} x={n.start*20} y={3+(1-(n.pitch-min)/Math.max(1,max-min))*23} width={Math.max(.15,Math.min(n.duration,length-n.start)*20)} height={kit?4:3} rx=".4" fill="currentColor" opacity={.55+n.velocity*.4}/>)}</g>}</svg>}</div>
    {pedalSpans.length>0&&<div className="clip-pedal" aria-hidden="true" title="서스테인 페달">{pedalSpans.map(([a,b])=><i key={a} style={{left:`${a/length*100}%`,width:`${(b-a)/length*100}%`}}/>)}</div>}
    {displayClip.kind==='audio'&&<ClipEnvelope clip={displayClip} widthPx={widthPx} tempo={tempo} asset={asset} showFades={ppb>=FADE_MIN_PPB} readOnly={repeat||!!preview} actions={envelopeActions}/>}
  </>
  return <>
    <div ref={regionRef} className={cls.join(' ')} tabIndex={0} role="button" aria-pressed={selected} aria-label={`${label}, ${+((meters?meters.barAt(clip.startBeat):clip.startBeat/beatsPerBar)+1).toFixed(3)} 마디${clip.mute?', 뮤트됨':''}${clip.loop?', 루프':''}`} onFocus={()=>{if(!focusFromPointer&&!selected)onSelect(track.id,clip.id)}} onPointerDown={e=>actions.current.beginClipGesture(e,track,clip,'move')} onDoubleClick={e=>{if(!(e.target as Element).closest('input,.clip-loop-handle'))actions.current.open(track.id,clip.id)}} onContextMenu={e=>actions.current.clipMenu(e,track,clip)} onKeyDown={e=>{if(e.key==='Enter'&&isUnmodified(e.nativeEvent)&&!isShortcutSuppressed(e.nativeEvent,true)){e.preventDefault();e.stopPropagation();if(!e.repeat)onSelect(track.id,clip.id)}}} style={{...geometry,transform:dy?`translateY(${dy}px)`:undefined,'--clip-color':track.color,'--clip-selected-text':contrastTextColor(track.color,.2)} as React.CSSProperties}>
      {contents()}
      <div className="clip-resize-left" style={{width:Math.min(7,widthPx/3)}} title="드래그하여 시작 지점 자르기" onPointerDown={e=>actions.current.beginClipGesture(e,track,clip,'trimStart')}/>
      <div className="clip-resize" style={{width:Math.min(7,widthPx/3)}} title="드래그하여 클립 길이 조절" onPointerDown={e=>actions.current.beginClipGesture(e,track,clip,'trimEnd')}/>
      {!hasRepeats&&<div className="clip-loop-handle" title="드래그하여 반복 끝 조절 · 클릭: 루프 켬/끔" onPointerDown={e=>actions.current.loopHandle(e,track,clip)}>{displayClip.loop&&<Icon name="loop" size={9}/>}</div>}
    </div>
    {repeats.map(occ=><div key={`${clip.id}-loop-${occ.index}`} className={`clip-loop-ghost ${clip.kind}${selected?' clip-selected':''}${clip.mute?' clip-muted':''}${preview?' clip-moving':''}`} aria-hidden="true" title={`${label} · 루프 ${occ.index+1}회`} onPointerDown={e=>actions.current.beginClipGesture(e,track,clip,'move',regionRef.current)} onDoubleClick={e=>{if(!(e.target as Element).closest('.clip-loop-handle'))actions.current.open(track.id,clip.id)}} onContextMenu={e=>actions.current.clipMenu(e,track,clip)} style={{...musicalSpan(occ.start,occ.end-occ.start,ppb),transform:dy?`translateY(${dy}px)`:undefined,'--clip-color':track.color} as React.CSSProperties}>
      <div className="clip-loop-content" style={{width:Math.max(0,widthPx-2)}}>{contents(true)}</div><i className="clip-loop-notch top"/><i className="clip-loop-notch bottom"/>
      {Math.abs(occ.end-repeatEnd)<1e-7&&<div className="clip-loop-handle clip-loop-end" title="드래그하여 반복 끝 조절 · 클릭: 루프 끄기" onPointerDown={e=>actions.current.loopHandle(e,track,clip)}><Icon name="loop" size={9}/></div>}
    </div>)}
  </>
})
