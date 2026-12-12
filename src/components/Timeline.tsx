import { Fragment, memo, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { freezeStatus } from '../core/freeze'
import { TempoTrack, TEMPO_ROW_HEIGHT } from './TempoTrack'
import { MeterTrack, METER_ROW_HEIGHT } from './MeterTrack'
import { meterMapOf } from '../core/meterMap'
import { spanBeats, tempoMapOf } from '../core/tempoMap'
import type { AudioAsset, AudioClip, AudioEngine, Clip, InputChoice, Marker, Project, Track, TrackInput, TrackInputRoute } from '../core/types'
import { MIN_CLIP_BEATS, setClipLoopEnd, trimClipEnd, trimClipStart, visibleTracks, type ClipStartTrim } from '../core/project'
import { audibleTracks, effectiveArm, type TrackButtonKind } from '../core/trackActions'
import { isTrackEnabled, loopEnd } from '../core/playback'
import { previewRegionTracks, type RegionPlacement } from '../core/regionDisplay'
import { meterGridStyle, meterRulerMarks, musicalSpan } from '../core/musicalGrid'
import { quarterNotesPerBeat } from '../core/meter'
import { snapToEdges } from '../core/edgeSnap'
import { recordingDraftPlacement, type RecordingDraft } from '../core/recording'
import { DEFAULT_HEADER_WIDTH, DRAG_MODES, DRAG_MODE_LABELS, HEADER_WIDTH_LIMITS, SNAP_MODE_LABELS, TRACK_ZOOM_LIMITS, resolveSnap, type DragMode, type SnapMode, type TrackHeaderConfig } from '../core/trackUi'
import { Icon } from './Icon'
import { HeaderMenus } from './HeaderMenus'
import ContextMenu, { type ContextMenuItem } from './ContextMenu'
import { crossedDragThreshold, dragModifiers, isShortcutSuppressed, isUnmodified, shortcutLabel, shortcutPlatform, type ProjectShortcut } from '../core/input'
import { ZOOM_LIMITS, zoomAround, zoomBy } from '../core/zoom'
import { getThemeSnapshot, subscribeTheme } from '../core/theme'
import { useZoomWheel } from './useZoomWheel'
import { ZoomControls } from './ZoomControls'
import { TrackHeader } from './TrackHeader'
import { RecordingRegion, formatRecordingElapsed } from './RecordingRegion'
import { MidiRecordingRegion } from './MidiRecordingRegion'
import type { MidiRecordingPreview } from './useMidiPerformance'
import { InlineName, TimelineClip, pointerFocus, type ClipActions, type GestureMode, type Preview } from './TimelineClip'
import { envelopeMenuItems, type ClipsEdit, type EnvelopeActions } from './ClipEnvelope'
import { draggedLibraryRole, readLibraryDrag, type LibraryItem } from '../core/libraryDrag'
import { formatTranspose, isDefaultTranspose, shiftTranspose, transposeSettings, type TransposeSettings } from '../devices/region-pitch/state'
import { AutomationLanes } from './AutomationLanes'
import type { AutomationMode } from '../core/types'
import './Timeline.css'

/** Default header column width; the live value is `ui.headerWidth`. */
export const HEADER_WIDTH = DEFAULT_HEADER_WIDTH
export const MIN_PPB = ZOOM_LIMITS.timelineX.min, MAX_PPB = ZOOM_LIMITS.timelineX.max
const RULER_HEIGHT = 38, GLOBAL_ROW_HEIGHT = 22
const ROW_LIMITS = { min: 36, max: 320 }
const FOCUS_ZOOM = 2.5
const RETURN_ROW_ZOOM = 0.6
/** Legacy six-colour set; the palette (core/colors.ts) replaces it. */
export const TRACK_COLORS = [['#6f9fd0','하늘'],['#7fb59a','숲'],['#e38457','노을'],['#8cc7c0','물빛'],['#d98a9f','꽃잎'],['#d9b45a','황금']] as const
const CYCLE_BAND = 16
const EDGE = 24, EDGE_STEP = 10

export type { GestureMode, Preview } from './TimelineClip'
type DragState = {mode:GestureMode;ids:Set<string>;dBeat:number;dRow:number;copy:boolean;rowTops:number[]}
type MenuState = {x:number;y:number;items:ContextMenuItem[];label:string;trigger?:Element|null}
type ClickMods = {range:boolean;toggle:boolean;trackOnly:boolean}
type Point = {x:number;y:number}

export interface TimelineUi {
  headerWidth:number; headerConfig:TrackHeaderConfig; hideView:boolean; recording:boolean; catch:boolean; scrollInPlay:boolean
  snap:{on:boolean;mode:SnapMode;relative:boolean}; dragMode:DragMode; globalTracks:boolean; gridLines:boolean
  trackZoom:Record<string,number>; zoomFocused:boolean; soloRecall:string[]|null; renamingTrackId:string|null
}
export interface TimelineProps {
  project:Project; assets:Map<string,AudioAsset>; engine:AudioEngine
  /** One draft per take; a multi-track pass shows a growing region on every recording track. */
  recordingDrafts?:readonly RecordingDraft[]
  /** MIDI takes being recorded (docs/MIDI_RECORDING.md). */
  midiRecordings?:readonly MidiRecordingPreview[]
  inputChoices?:readonly InputChoice[]
  onTrackInput?(trackId:string,input:TrackInput|null):void
  onTrackRoute?(trackId:string,route:TrackInputRoute|null,input?:TrackInput|null):void
  focusedTrackId:string; selectedTrackIds:ReadonlySet<string>; selectedClipIds:ReadonlySet<string>; anchorClipId:string|null
  ui:TimelineUi
  zoom:{ppb:number;rowHeight:number}
  onUiChange(patch:Partial<TimelineUi>):void
  onZoomChange(patch:Partial<{ppb:number;rowHeight:number}>):void
  onTrackClick(id:string,mods:ClickMods):void
  onTrackFocus(id:string):void
  onTrackButton(trackId:string,kind:TrackButtonKind,mods:{alt:boolean;mod:boolean;soloSafe:boolean}):void
  onTrackSweep(trackId:string,kind:TrackButtonKind,value:boolean):void
  onTracksChange(patches:{id:string;patch:Partial<Track>}[],key?:string):void
  onTracksReorder(ids:string[],afterId:string|null):void
  /** kind 'return' adds an empty return track; with effectReturns, the 대청 Hall + 메아리 Echo returns (docs/SENDS_RETURNS.md). */
  onNewTrack(opts:{kind?:Track['kind'];sameAsFocused?:boolean;empty?:boolean;dialog?:boolean;afterId?:string|null;effectReturns?:boolean}):void
  onDuplicateTracks(ids:string[],mode:'settings'|'content'):void
  /** Bounce in place, freeze and unfreeze (docs/BOUNCE_FREEZE_STEMS.md). */
  onRenderAction?(action:'bounceTrack'|'bounceRegions'|'freeze'|'unfreeze',trackIds:string[],clipIds:string[]):void
  onDeleteTracks(ids:string[]):void
  onRenameTracks(ids:string[],name:string|null):void
  onOpenLibrary(id:string):void
  onOpenColorPalette(ids:string[],e:Point):void
  onIconMenu(id:string,e:Point):void
  onConfigureHeader(e:Point):void
  onClearRecallSolo():void
  /** Tracks whose automation lanes are shown under them (docs/AUTOMATION.md). */
  automationTracks?:ReadonlySet<string>
  onAutomationToggle?(trackId:string):void
  onAutomationEdit?(trackId:string,edit:(track:Track)=>Track,label:string):void
  onAutomationMode?(trackId:string,mode:AutomationMode):void
  onSeek(beat:number):void; onSeekPlay(beat:number):void
  onLoopChange(loop:{enabled:boolean;startBeat:number;endBeat:number}):void
  onSelectClips(ids:string[],anchor:string|null,trackId?:string):void
  onClipMove(moves:{trackId:string;clipId:string;start:number;length?:number;toTrackId?:string}[],copy:boolean):void
  onClipTrimStart(trims:readonly ClipStartTrim[]):void
  onClipLoopToggle(trackId:string,clipId:string):void
  onClipLoopEnd?(trackId:string,clipId:string,endBeat:number):void
  onAddClip(trackId:string,beat:number):void
  onAudioDrop(files:FileList,trackId?:string,beat?:number):void
  onImportFiles?(trackId?:string,beat?:number):void
  /** A library item dropped on a track (beat set when it landed on the lane) or on the empty area (no trackId). */
  onLibraryDrop?(item:LibraryItem,target:{trackId?:string;beat?:number}):void
  onCommand(command:ProjectShortcut,ctx?:{trackIds?:string[];clipIds?:string[];times?:number}):void
  onMenuFocus?():void
  menusDisabled?:boolean
  /** Window-level entries (zoom, full screen) appended to the 보기 menu by the host frame. */
  viewMenuExtras?():ContextMenuItem[]
  onMarker(action:'add'|'move'|'rename'|'delete',payload:{id?:string;beat?:number;name?:string}):void
  /** 템포 global track edits (docs/TEMPO_MAP.md); one call = one undo step. Absent = no tempo row. */
  onTempoChange?(edit:(project:Project)=>Project,label:string):void
  /** Optional extras outside the §3.1 contract: clip double-click opens its editor; inline clip rename state. Without them a double-click only selects. */
  onClipOpen?(trackId:string,clipId:string):void
  renamingClipId?:string|null
  onClipRename?(clipId:string,name:string|null):void
  /** Warp on/off for audio regions that know their tempo (region badge, context menu). */
  onClipWarp?(clipIds:string[],enabled:boolean):void
  /** Region pitch (badge popover, region menu); key merges a drag into one undo step. */
  onClipTranspose?(clipIds:string[],change:(current:TransposeSettings)=>TransposeSettings,label?:string,key?:string):void
  /** Region gain/fade edits from the on-region handles and region menu (one history step per gesture). */
  onClipsEdit?:ClipsEdit
  /** "크로스페이드 만들기" for the given audio regions. */
  onClipCrossfade?(clipIds:string[]):void
}

const clamp=(v:number,min:number,max:number)=>Math.min(max,Math.max(min,v))
const MAC=shortcutPlatform()==='mac'
const ALT=MAC?'⌥':'Alt+', MOD=MAC?'⌘':'Ctrl+'
const SEP:ContextMenuItem={type:'separator'}
const COMMAND_ICONS:Partial<Record<ProjectShortcut,string>>={
  undo:'undo',redo:'redo',cut:'scissors',copy:'copy',paste:'paste',deleteClip:'trash',
  split:'scissors',join:'merge',repeat:'copy',selectAll:'select-all',muteClip:'volume-off',
  loopClip:'loop',moveToPlayhead:'locate',renameClip:'rename',toggleInspector:'inspector',
  toggleBrowser:'library',globalTracks:'flag',toggleHideView:'eye-off',
  zoomFocusedTrack:'fit',
}

/** Scrolls the timeline while a gesture's pointer rests near an edge. */
function edgeScroller(scroll:HTMLElement,headerWidth:()=>number,onScroll:()=>void){
  let x=0,y=0,armed=false,raf=0
  const tick=()=>{
    if(armed){const r=scroll.getBoundingClientRect();const dx=x<r.left+headerWidth()+EDGE?-EDGE_STEP:x>r.right-EDGE?EDGE_STEP:0;const dy=y<r.top+RULER_HEIGHT+EDGE?-EDGE_STEP:y>r.bottom-EDGE?EDGE_STEP:0
      if(dx||dy){const left=scroll.scrollLeft,top=scroll.scrollTop;scroll.scrollLeft+=dx;scroll.scrollTop+=dy;if(scroll.scrollLeft!==left||scroll.scrollTop!==top)onScroll()}}
    raf=requestAnimationFrame(tick)
  }
  raf=requestAnimationFrame(tick)
  return{update(cx:number,cy:number){x=cx;y=cy;armed=true},stop(){cancelAnimationFrame(raf)}}
}

/** Shared cleanup for window-level pointer gestures: Escape, blur, hidden page and lost capture cancel. */
function trackPointer(target:HTMLElement,pointerId:number,kind:string,handlers:{move:(e:PointerEvent)=>void;end:(commit:boolean,e?:PointerEvent)=>void}){
  let active=true
  const finish=(commit:boolean,event?:PointerEvent)=>{
    if(!active)return
    active=false
    window.removeEventListener('pointermove',move);window.removeEventListener('pointerup',up)
    window.removeEventListener('pointercancel',cancelPointer);window.removeEventListener('blur',cancel)
    window.removeEventListener('keydown',key,true);document.removeEventListener('visibilitychange',visibility)
    target.removeEventListener('lostpointercapture',cancelPointer);delete target.dataset.dawGesture
    if(target.hasPointerCapture(pointerId))target.releasePointerCapture(pointerId)
    handlers.end(commit,event)
  }
  const move=(event:PointerEvent)=>{if(active&&event.pointerId===pointerId)handlers.move(event)}
  const up=(event:PointerEvent)=>{if(event.pointerId!==pointerId)return;handlers.move(event);finish(true,event)}
  const cancel=()=>finish(false)
  const cancelPointer=(event:PointerEvent)=>{if(event.pointerId===pointerId)finish(false)}
  const visibility=()=>{if(document.hidden)finish(false)}
  const key=(event:KeyboardEvent)=>{if(event.key==='Escape'&&isUnmodified(event)&&!isShortcutSuppressed(event)){event.preventDefault();event.stopPropagation();finish(false)}}
  target.dataset.dawGesture=kind
  window.addEventListener('pointermove',move);window.addEventListener('pointerup',up)
  window.addEventListener('pointercancel',cancelPointer);window.addEventListener('blur',cancel)
  window.addEventListener('keydown',key,true);document.addEventListener('visibilitychange',visibility)
  target.addEventListener('lostpointercapture',cancelPointer)
  try{target.setPointerCapture(pointerId)}catch{/* Blur/cancel listeners remain a fallback if capture is unavailable. */}
  return()=>finish(false)
}

const isToggleClick=(e:{shiftKey:boolean;ctrlKey:boolean;metaKey:boolean})=>e.shiftKey||(MAC?e.metaKey:e.ctrlKey)
const plainMods:ClickMods={range:false,toggle:false,trackOnly:false}

/** Memoized so App state that is not a timeline input (dialogs, toasts, piano zoom) does not rebuild every region. */
export const Timeline=memo(function Timeline(props:TimelineProps){
  const {project,assets,engine,focusedTrackId,selectedTrackIds,selectedClipIds,ui}=props
  const beatsPerBar=project.beatsPerBar,beatUnit=quarterNotesPerBeat(project.timeSignature)
  // Time-signature changes (docs/METER_MAP.md): bar lines, bar numbers and bar snapping go through the meter map.
  const meters=meterMapOf(project)
  const ppb=props.zoom.ppb,rowHeight=Math.round(props.zoom.rowHeight),headerWidth=ui.headerWidth
  const scrollRef=useRef<HTMLDivElement>(null)
  const sheetRef=useRef<HTMLDivElement>(null)
  const rulerPlayhead=useRef<HTMLDivElement>(null)
  /** Where the playhead is being dragged to while playing; the seek waits for release so the drag is silent. */
  const scrubBeat=useRef<number|null>(null)
  const latest=useRef(props);latest.current=props
  const viewMenuButton=useRef<HTMLButtonElement>(null)
  const [fileOver,setFileOver]=useState(false)
  const [libraryOver,setLibraryOver]=useState<string|null>(null)
  const [drag,setDrag]=useState<DragState|null>(null)
  const [marquee,setMarquee]=useState<{x:number;y:number;w:number;h:number;ids:Set<string>;add:boolean}|null>(null)
  const [loopDraft,setLoopDraft]=useState<{start:number;end:number}|null>(null)
  const [clipLoopDraft,setClipLoopDraft]=useState<{id:string;end:number}|null>(null)
  const [alignmentBeat,setAlignmentBeat]=useState<number|null>(null)
  const [rulerViewport,setRulerViewport]=useState({left:0,width:1200})
  const [recordingNow,setRecordingNow]=useState(()=>performance.now())
  const [trackDrop,setTrackDrop]=useState<{ids:Set<string>;index:number;y:number}|null>(null)
  const [markerDrag,setMarkerDrag]=useState<{id:string;beat:number}|null>(null)
  const [markerState,setMarkerState]=useState<{selected:string|null;renaming:string|null}>({selected:null,renaming:null})
  const [menu,setMenu]=useState<MenuState|null>(null)
  useEffect(()=>{if(props.menusDisabled)setMenu(null)},[props.menusDisabled])
  const cancelGesture=useRef<(()=>void)|null>(null)
  const zoomAnchor=useRef<{beat:number;px:number}|null>(null)
  const prevPpb=useRef(ppb)
  const rowAnchor=useRef<number|null>(null)
  const prevRow=useRef(rowHeight)
  const expectedScroll=useRef<number|null>(null)
  const lastScrollLeft=useRef(0)
  const revealedRecording=useRef<string|null>(null)
  useEffect(()=>()=>cancelGesture.current?.(),[])
  useEffect(()=>{
    const scroll=scrollRef.current;if(!scroll)return
    const update=()=>setRulerViewport({left:scroll.scrollLeft,width:scroll.clientWidth})
    update();const observer=new ResizeObserver(update);observer.observe(scroll)
    return()=>observer.disconnect()
  },[])

  // A final region with the same ID replaces its preview even if the parent's
  // project and draft updates arrive in separate renders.
  const pendingTakes=props.recordingDrafts??[]
  const recordingDrafts=pendingTakes.length?pendingTakes.filter(d=>!project.tracks.some(t=>t.clips.some(c=>c.id===d.id))):pendingTakes
  // Takes of one pass share their clock and status; the first drives the status line and the reveal.
  const recordingDraft=recordingDrafts[0]??null
  useEffect(()=>{
    if(recordingDraft?.status!=='recording')return
    const tick=()=>setRecordingNow(performance.now())
    tick();const timer=window.setInterval(tick,100)
    return()=>window.clearInterval(timer)
  },[recordingDraft?.id,recordingDraft?.status])
  const recordingView=recordingDraft?recordingDraftPlacement(recordingDraft,recordingNow):null
  const recordingTakes=new Map(recordingDrafts.map(d=>[d.trackId,{draft:d,view:d===recordingDraft?recordingView!:recordingDraftPlacement(d,recordingNow)}]))
  const snapBeats=resolveSnap(ui.snap,ppb,.25,beatsPerBar,beatUnit)
  const projectTrackIds=new Set(project.tracks.map(t=>t.id))
  const rows=recordingDraft?project.tracks.filter(t=>ui.hideView||!t.hidden||recordingTakes.has(t.id)):visibleTracks(project,ui.hideView)
  // A reserved track is only a display row until capture has been decoded.
  // If its original was deleted mid-take, do not resurrect the old regions.
  for(const d of recordingDrafts)if(!projectTrackIds.has(d.trackId))rows.push({...d.track,id:d.trackId,clips:[]})
  const rowIndex=new Map(rows.map((t,i)=>[t.id,i]))
  const trackNumber=new Map(project.tracks.map((t,i)=>[t.id,i+1]))
  const clipTrack=new Map(rows.flatMap(t=>t.clips.map(c=>[c.id,t] as const)))
  const audible=audibleTracks(project)
  const contentEnd=Math.max(project.lengthBeats,recordingView?recordingView.startBeat+recordingView.lengthBeats:0,...project.tracks.flatMap(t=>t.clips.map(c=>c.startBeat+Math.max(c.lengthBeats,c.loopLengthBeats??0))),...project.markers.map(m=>m.startBeat))
  const width=(contentEnd+beatsPerBar*2)*ppb
  // Return tracks have no regions: a compact row unless the user zooms it (docs/SENDS_RETURNS.md).
  const heightOf=(track:Track)=>{let f=ui.trackZoom[track.id]??(track.kind==='return'?RETURN_ROW_ZOOM:1);if(ui.zoomFocused&&track.id===focusedTrackId)f=Math.max(f,FOCUS_ZOOM);return Math.round(clamp(rowHeight*f,ROW_LIMITS.min,ROW_LIMITS.max))}
  const sheetPoint=(clientX:number,clientY:number)=>{const r=sheetRef.current!.getBoundingClientRect();return{x:clientX-r.left,y:clientY-r.top}}
  const rowEls=()=>Array.from(sheetRef.current?.querySelectorAll<HTMLElement>(':scope > .track-row')??[])
  const rowTops=()=>rowEls().map(row=>row.offsetTop)
  const rowHeights=()=>rowEls().map(row=>row.offsetHeight)
  const rowAt=(tops:number[],y:number)=>{let index=0;for(let i=0;i<tops.length;i++)if(y>=tops[i])index=i;return index}
  const markScroll=(left:number)=>{expectedScroll.current=left}
  const laneBeat=(lane:Element,clientX:number)=>Math.max(0,(clientX-lane.getBoundingClientRect().left)/ppb)
  /** Grid snap: bar-sized steps snap in bars (each meter's own bar length), finer steps restart at each meter change. */
  const snapBeat=(beat:number,unit=snapBeats)=>{
    if(!(unit>0))return beat
    if(meters.isConstant)return Math.round(beat/unit)*unit
    const bars=unit/beatsPerBar
    if(bars>=1-1e-9&&Math.abs(bars-Math.round(bars))<1e-9){const n=Math.round(bars);return meters.beatAtBar(Math.round(meters.barAt(beat)/n)*n)}
    return meters.snap(beat,unit)
  }
  /** Grid unit for a gesture: Ctrl = quarter grid, Ctrl+Shift = none. */
  const unitFor=(e:{altKey:boolean;ctrlKey:boolean;metaKey:boolean;shiftKey:boolean})=>{const m=dragModifiers(e);return m.noSnap?0:m.fine?snapBeats/4:snapBeats}
  /** Absolute snap lands the dragged edge on the grid; relative keeps the original offset. */
  const deltaFor=(raw:number,origin:number,e:{altKey:boolean;ctrlKey:boolean;metaKey:boolean;shiftKey:boolean})=>{const u=unitFor(e);if(!(u>0))return raw;return ui.snap.relative?Math.round(raw/u)*u:snapBeat(origin+raw,u)-origin}

  // Ctrl/⌘ + wheel zooms time, Ctrl/⌘ + Shift (or Alt) + wheel zooms track height, both around the pointer.
  useZoomWheel(scrollRef,{
    onZoomX:(factor,x)=>{
      const scroll=scrollRef.current!,current=latest.current.zoom.ppb,hw=latest.current.ui.headerWidth,px=Math.max(hw,x)
      const next=zoomBy(current,factor,ZOOM_LIMITS.timelineX)
      if(Math.abs(next-current)<.01)return
      zoomAnchor.current={beat:(scroll.scrollLeft+px-hw)/current,px}
      latest.current.onZoomChange({ppb:next})
    },
    onZoomY:(factor,y)=>{
      const current=latest.current.zoom.rowHeight,next=zoomBy(current,factor,ZOOM_LIMITS.timelineY)
      if(Math.abs(next-current)<.01)return
      rowAnchor.current=Math.max(RULER_HEIGHT,y)
      latest.current.onZoomChange({rowHeight:next})
    },
  })
  // Track height zoom keeps the row under the pointer (or the top visible row) in place.
  useLayoutEffect(()=>{
    const previous=prevRow.current;prevRow.current=rowHeight
    const scroll=scrollRef.current,py=rowAnchor.current??RULER_HEIGHT;rowAnchor.current=null
    if(!scroll||previous===rowHeight)return
    scroll.scrollTop=zoomAround(scroll.scrollTop,py-RULER_HEIGHT,previous,rowHeight)
  })
  // Keep the zoom anchor fixed: the pointer for wheel zoom, otherwise a visible playhead or the left edge.
  useLayoutEffect(()=>{
    const previous=prevPpb.current;prevPpb.current=ppb
    const scroll=scrollRef.current;if(!scroll||previous===ppb)return
    const hw=latest.current.ui.headerWidth
    let anchor=zoomAnchor.current;zoomAnchor.current=null
    if(!anchor){const beat=engine.getSnapshot().beat,px=beat*previous+hw-scroll.scrollLeft;anchor=px>=hw&&px<=scroll.clientWidth?{beat,px}:{beat:scroll.scrollLeft/previous,px:hw}}
    markScroll(scroll.scrollLeft=Math.max(0,anchor.beat*ppb+hw-anchor.px))
  },[ppb,engine])

  // Reveal the armed/reserved row once when a take starts, without repeatedly
  // pulling the view away from a user who scrolls during recording.
  useLayoutEffect(()=>{
    if(!recordingDraft||!recordingView){revealedRecording.current=null;return}
    if(revealedRecording.current===recordingDraft.id)return
    const scroll=scrollRef.current,row=rowEls().find(el=>el.dataset.trackRowId===recordingDraft.trackId)
    if(!scroll||!row)return
    revealedRecording.current=recordingDraft.id
    cancelGesture.current?.();setMenu(null)
    const stickyHeight=RULER_HEIGHT+(ui.globalTracks?GLOBAL_ROW_HEIGHT+(props.onTempoChange?TEMPO_ROW_HEIGHT+METER_ROW_HEIGHT:0):0)
    if(row.offsetTop<scroll.scrollTop+stickyHeight||row.offsetHeight>scroll.clientHeight-stickyHeight)scroll.scrollTop=Math.max(0,row.offsetTop-stickyHeight)
    else if(row.offsetTop+row.offsetHeight>scroll.scrollTop+scroll.clientHeight)scroll.scrollTop=row.offsetTop+row.offsetHeight-scroll.clientHeight
    const start=recordingView.startBeat*ppb,visible=scroll.clientWidth-headerWidth
    if(visible>0&&(start<scroll.scrollLeft+8||start>scroll.scrollLeft+visible-40)){
      scroll.scrollLeft=Math.max(0,start-24);markScroll(scroll.scrollLeft)
    }
  })

  /** A user horizontal scroll during playback turns Catch off (R-06); programmatic scrolls are marked first. */
  function onScroll(e:React.UIEvent<HTMLDivElement>){
    const left=e.currentTarget.scrollLeft
    if(Math.abs(left-lastScrollLeft.current)<.5)return
    setRulerViewport({left,width:e.currentTarget.clientWidth})
    lastScrollLeft.current=left
    const programmatic=expectedScroll.current!==null&&Math.abs(left-expectedScroll.current)<1
    expectedScroll.current=null
    if(programmatic||!latest.current.ui.catch||!engine.getSnapshot().playing||document.querySelector('[data-daw-gesture]'))return
    latest.current.onUiChange({catch:false})
  }

  function openMenu(e:React.MouseEvent,items:ContextMenuItem[],label:string,trigger?:Element|null){e.preventDefault();e.stopPropagation();cancelGesture.current?.();setMenu({x:e.clientX,y:e.clientY,items,label,trigger})}
  function openMenuAt(x:number,y:number,items:ContextMenuItem[],label:string,trigger?:Element|null){cancelGesture.current?.();setMenu({x,y,items,label,trigger})}
  const cmd=(label:string,command:ProjectShortcut,extra:Partial<Extract<ContextMenuItem,{label:string}>>={},ctx?:{trackIds?:string[];clipIds?:string[]}):ContextMenuItem=>({label,icon:COMMAND_ICONS[command],shortcut:shortcutLabel(command)||undefined,onSelect:()=>latest.current.onCommand(command,ctx),...extra})
  /** Tracks a header action applies to: the whole selection when the clicked track belongs to it. */
  const targetIds=(trackId:string)=>{const sel=latest.current.selectedTrackIds;return sel.has(trackId)?latest.current.project.tracks.filter(t=>sel.has(t.id)).map(t=>t.id):[trackId]}

  /** Warp switch in the region menu; follows the clicked region's state. */
  function warpItems(clip:Clip,ids:string[]):ContextMenuItem[]{
    if(clip.kind!=='audio'||!props.onClipWarp)return[]
    const on=!!clip.warp?.enabled,warpIds=new Set(ids)
    const targets=project.tracks.flatMap(t=>t.clips).filter(c=>warpIds.has(c.id)&&c.kind==='audio'&&c.warp&&!c.pitch).map(c=>c.id)
    const label=clip.warp?`워프 (원본 ${+clip.warp.sourceBpm.toFixed(2)} BPM → 프로젝트 템포)`:'워프 (인스펙터에서 템포 분석 필요)'
    return[{label,checked:on,disabled:!targets.length,onSelect:()=>props.onClipWarp?.(targets,!on)}]
  }
  /** Region pitch submenu (docs/REGION_PITCH.md); applies to every selected audio region. */
  function pitchItems(clip:Clip,ids:string[]):ContextMenuItem[]{
    if(clip.kind!=='audio'||!props.onClipTranspose)return[]
    const chosen=new Set(ids),targets=project.tracks.flatMap(t=>t.clips).filter(c=>chosen.has(c.id)&&c.kind==='audio'&&!c.pitch).map(c=>c.id)
    const on=(change:(t:TransposeSettings)=>TransposeSettings,label:string)=>()=>props.onClipTranspose?.(targets,change,label)
    const current=transposeSettings(clip),disabled=!targets.length
    const shift=(n:number):ContextMenuItem=>({label:`${n>0?'+':'−'}${Math.abs(n)} 반음`,disabled,onSelect:on(t=>shiftTranspose(t,n),`피치 ${n>0?'+':'−'}${Math.abs(n)}`)})
    return[{label:`피치 (${formatTranspose(current)})`,disabled,items:[shift(1),shift(-1),shift(12),shift(-12),SEP,
      {label:'템포 유지',checked:current.mode==='keep',disabled,onSelect:on(t=>({...t,mode:'keep'}),'피치 모드: 템포 유지')},
      {label:'자연스럽게 (속도 함께)',checked:current.mode==='varispeed',disabled,onSelect:on(t=>({...t,mode:'varispeed'}),'피치 모드: 자연스럽게')},
      SEP,{label:'피치 초기화',disabled:disabled||isDefaultTranspose(current),onSelect:on(t=>({...t,semitones:0,cents:0}),'피치 초기화')}]}]
  }
  /** Region gain/fade/crossfade entries (docs/REGION_GAIN_FADES.md). */
  function envelopeItems(clip:Clip,ids:string[]):ContextMenuItem[]{
    if(clip.kind!=='audio'||!props.onClipsEdit)return[]
    const chosen=new Set(ids),targets=project.tracks.flatMap(t=>t.clips).filter((c):c is AudioClip=>c.kind==='audio'&&chosen.has(c.id))
    return[SEP,...envelopeMenuItems(clip,targets.length?targets:[clip],assets,tempoMapOf(project),props.onClipsEdit,props.onClipCrossfade?()=>props.onClipCrossfade?.(targets.map(c=>c.id)):undefined)]
  }
  function clipMenu(e:React.MouseEvent,track:Track,clip:Clip){
    const selected=selectedClipIds.has(clip.id)
    if(!selected)props.onSelectClips([clip.id],clip.id,track.id)
    const ids=selected?[...selectedClipIds]:[clip.id],count=ids.length,ctx={clipIds:ids,trackIds:[track.id]}
    const renderItems:ContextMenuItem[]=props.onRenderAction&&track.kind!=='return'?[SEP,{label:count>1?`선택한 리전 ${count}개 제자리 바운스…`:'리전 제자리 바운스…',icon:'wave',disabled:!!track.freeze,onSelect:()=>latest.current.onRenderAction?.('bounceRegions',[track.id],ids)}]:[]
    openMenu(e,[cmd('잘라내기','cut',{},ctx),cmd('복사','copy',{},ctx),cmd('붙여넣기','paste',{},ctx),SEP,cmd('반복','repeat',{},ctx),{label:'여러 번 반복',icon:'copy',items:[2,3,4,8,16].map(times=>({label:`×${times}`,onSelect:()=>latest.current.onCommand('repeat',{...ctx,times})}))},cmd('재생 위치에서 분할','split',{},ctx),cmd('합치기','join',{disabled:count<2},ctx),SEP,cmd('루프','loopClip',{checked:!!clip.loop},ctx),cmd('뮤트','muteClip',{checked:!!clip.mute},ctx),cmd('이름 바꾸기','renameClip',{},ctx),...warpItems(clip,ids),...pitchItems(clip,ids),...envelopeItems(clip,ids),...renderItems,SEP,cmd(count>1?`클립 ${count}개 삭제`:'삭제','deleteClip',{danger:true},ctx)],'클립 메뉴')
  }
  /** 제자리 바운스 · 얼리기 entries for the selected tracks (returns have nothing to render in place). */
  function renderTrackItems(track:Track,ids:string[]):ContextMenuItem[]{
    if(!props.onRenderAction)return[]
    const chosen=project.tracks.filter(t=>ids.includes(t.id)&&t.kind!=='return')
    if(!chosen.length)return[]
    const frozen=chosen.filter(t=>t.freeze),live=chosen.filter(t=>!t.freeze&&t.clips.length&&t.enabled)
    const stale=frozen.filter(t=>freezeStatus(project,t,assets)==='stale')
    return[SEP,
      {label:chosen.length>1?`트랙 ${chosen.length}개 제자리 바운스…`:'트랙 제자리 바운스…',icon:'wave',disabled:track.kind==='return'||!chosen.some(t=>t.clips.length),onSelect:()=>latest.current.onRenderAction?.('bounceTrack',chosen.map(t=>t.id),[])},
      ...(live.length?[{label:live.length>1?`트랙 ${live.length}개 얼리기`:'트랙 얼리기',icon:'snowflake',onSelect:()=>latest.current.onRenderAction?.('freeze',live.map(t=>t.id),[])} as ContextMenuItem]:[]),
      ...(stale.length?[{label:'다시 얼리기',icon:'snowflake',onSelect:()=>latest.current.onRenderAction?.('freeze',stale.map(t=>t.id),[])} as ContextMenuItem]:[]),
      ...(frozen.length?[{label:frozen.length>1?`트랙 ${frozen.length}개 얼림 해제`:'얼림 해제',icon:'snowflake',onSelect:()=>latest.current.onRenderAction?.('unfreeze',frozen.map(t=>t.id),[])} as ContextMenuItem]:[]),
    ]
  }
  function trackMenu(e:React.MouseEvent,track:Track){
    if(!selectedTrackIds.has(track.id))props.onTrackClick(track.id,plainMods)
    const ids=targetIds(track.id),n=ids.length,at={x:e.clientX,y:e.clientY}
    const unused=project.tracks.filter(t=>!t.clips.length).map(t=>t.id)
    const cfgItem=(key:keyof TrackHeaderConfig,label:string):ContextMenuItem=>({label,checked:ui.headerConfig[key],onSelect:()=>{const cfg=latest.current.ui.headerConfig;latest.current.onUiChange({headerConfig:{...cfg,[key]:!cfg[key]}})}})
    openMenu(e,[
      {label:n>1?`${n}개 트랙 이름 변경`:'트랙 이름 변경',icon:'rename',shortcut:shortcutLabel('renameTrack')||undefined,onSelect:()=>latest.current.onUiChange({renamingTrackId:track.id})},
      SEP,
      {label:'새 오디오 트랙',icon:'wave',shortcut:shortcutLabel('newAudioTrack')||undefined,onSelect:()=>latest.current.onNewTrack({kind:'audio',afterId:track.id})},
      {label:'새 소프트웨어 악기 트랙',icon:'keys',shortcut:shortcutLabel('newInstrumentTrack')||undefined,onSelect:()=>latest.current.onNewTrack({kind:'instrument',afterId:track.id})},
      ...returnItems(track.id),
      {label:'설정을 복제한 새로운 트랙',icon:'copy',shortcut:shortcutLabel('duplicateTrack')||undefined,onSelect:()=>latest.current.onDuplicateTracks(ids,'settings')},
      {label:'설정 및 콘텐츠를 복제한 새로운 트랙',icon:'copy',shortcut:shortcutLabel('duplicateTrackContent')||undefined,onSelect:()=>latest.current.onDuplicateTracks(ids,'content')},
      ...renderTrackItems(track,ids),
      SEP,
      {label:'트랙 색상 지정…',icon:'palette',shortcut:shortcutLabel('colorPalette')||undefined,onSelect:()=>latest.current.onOpenColorPalette(ids,at)},
      {label:'트랙 아이콘…',icon:'note',onSelect:()=>latest.current.onIconMenu(track.id,at)},
      SEP,
      {label:n>1?`트랙 ${n}개 삭제`:'트랙 삭제',icon:'trash',shortcut:shortcutLabel('deleteTrack')||undefined,danger:true,onSelect:()=>latest.current.onDeleteTracks(ids)},
      ...(unused.length?[{label:'사용하지 않는 트랙 삭제',icon:'trash',onSelect:()=>latest.current.onDeleteTracks(unused)} as ContextMenuItem]:[]),
      SEP,
      {label:'선택한 트랙 가리기',icon:'eye-off',shortcut:shortcutLabel('hideSelectedTracks')||undefined,onSelect:()=>latest.current.onCommand('hideSelectedTracks',{trackIds:ids})},
      {label:'보기 가리기 토글',icon:'eye-off',shortcut:shortcutLabel('toggleHideView')||undefined,checked:ui.hideView,onSelect:()=>latest.current.onUiChange({hideView:!latest.current.ui.hideView})},
      {label:'트랙 가리기 모두 해제',icon:'eye',shortcut:shortcutLabel('unhideAllTracks')||undefined,disabled:!project.tracks.some(t=>t.hidden),onSelect:()=>latest.current.onCommand('unhideAllTracks')},
      SEP,
      {label:'트랙 헤더 구성 요소',icon:'inspector',items:[cfgItem('mute','음소거'),cfgItem('solo','솔로'),cfgItem('record','녹음 가능'),cfgItem('monitor','입력 모니터링'),cfgItem('onOff','켬/끔'),cfgItem('hide','가리기'),SEP,cfgItem('volume','볼륨'),cfgItem('pan','팬'),SEP,cfgItem('trackNumber','트랙 번호'),cfgItem('colorBar','색상 막대'),cfgItem('icon','트랙 아이콘')]},
      {label:'트랙 헤더 구성…',icon:'inspector',shortcut:shortcutLabel('configureTrackHeader')||undefined,onSelect:()=>latest.current.onConfigureHeader(at)},
    ],'트랙 메뉴')
  }
  /** "리턴 트랙 추가" and the "리버브 리턴 추가" quick action (대청 Hall + 메아리 Echo, 100% wet). */
  function returnItems(afterId:string|null):ContextMenuItem[]{
    return[{label:'리턴 트랙 추가',icon:'return',onSelect:()=>latest.current.onNewTrack({kind:'return',afterId})},{label:'리버브 리턴 추가',icon:'reverb',onSelect:()=>latest.current.onNewTrack({kind:'return',effectReturns:true,afterId})}]
  }
  function laneMenu(e:React.MouseEvent,track:Track){
    const bar=meters.barStart(laneBeat(e.currentTarget,e.clientX))
    if(!selectedTrackIds.has(track.id))props.onTrackClick(track.id,{...plainMods,trackOnly:true})
    if(track.kind==='return'){openMenu(e,[{label:'리턴 트랙: 다른 트랙의 센드로 소리를 받습니다',disabled:true,onSelect:()=>{}},SEP,...returnItems(track.id),{label:'새 트랙…',icon:'track',shortcut:shortcutLabel('newTracksDialog')||undefined,onSelect:()=>latest.current.onNewTrack({dialog:true,afterId:track.id})}],'레인 메뉴');return}
    openMenu(e,[cmd('붙여넣기','paste',{},{trackIds:[track.id]}),SEP,track.kind==='audio'?{label:'오디오·MIDI 가져오기…',icon:'upload',onSelect:()=>latest.current.onAddClip(track.id,bar)}:{label:'MIDI 클립 만들기',icon:'region',onSelect:()=>latest.current.onAddClip(track.id,bar)},...(track.kind==='instrument'&&props.onImportFiles?[{label:'MIDI 파일 가져오기…',icon:'upload',onSelect:()=>latest.current.onImportFiles?.(track.id,bar)} as ContextMenuItem]:[]),SEP,{label:'새 트랙…',icon:'track',shortcut:shortcutLabel('newTracksDialog')||undefined,onSelect:()=>latest.current.onNewTrack({dialog:true,afterId:track.id})}],'레인 메뉴')
  }
  function emptyAreaMenu(e:React.MouseEvent){
    openMenu(e,[{label:'새 오디오 트랙',icon:'wave',shortcut:shortcutLabel('newAudioTrack')||undefined,onSelect:()=>latest.current.onNewTrack({kind:'audio',afterId:null})},{label:'새 소프트웨어 악기 트랙',icon:'keys',shortcut:shortcutLabel('newInstrumentTrack')||undefined,onSelect:()=>latest.current.onNewTrack({kind:'instrument',afterId:null})},...returnItems(null),...(props.onImportFiles?[SEP,{label:'오디오·MIDI 가져오기…',icon:'upload',onSelect:()=>latest.current.onImportFiles?.()} as ContextMenuItem]:[]),SEP,{label:'새 트랙…',icon:'track',shortcut:shortcutLabel('newTracksDialog')||undefined,onSelect:()=>latest.current.onNewTrack({dialog:true,afterId:null})}],'트랙 추가 메뉴')
  }
  function markerMenu(e:React.MouseEvent,marker:Marker){
    setMarkerState({selected:marker.id,renaming:null})
    openMenu(e,[{label:'마커 이름 변경',icon:'rename',onSelect:()=>setMarkerState({selected:marker.id,renaming:marker.id})},{label:'재생 위치로 이동',icon:'locate',onSelect:()=>latest.current.onSeek(marker.startBeat)},SEP,{label:'마커 삭제',icon:'trash',danger:true,onSelect:()=>latest.current.onMarker('delete',{id:marker.id})}],'마커 메뉴')
  }

  // Menu bar popups (편집 · 기능 · 보기 · Catch · Snap · Drag)
  function barMenu(e:React.MouseEvent<HTMLButtonElement>,items:ContextMenuItem[],label:string){
    if(menu?.trigger===e.currentTarget){setMenu(null);return}
    const r=e.currentTarget.getBoundingClientRect();openMenuAt(r.left,r.bottom+2,items,label,e.currentTarget)
  }
  const selCtx=()=>({clipIds:[...latest.current.selectedClipIds],trackIds:[...latest.current.selectedTrackIds]})
  const editMenu=():ContextMenuItem[]=>[cmd('실행 취소','undo'),cmd('다시 실행','redo'),SEP,cmd('잘라내기','cut',{},selCtx()),cmd('복사','copy',{},selCtx()),cmd('붙여넣기','paste',{},selCtx()),cmd('삭제','deleteClip',{},selCtx()),SEP,cmd('재생 위치에서 분할','split',{},selCtx()),cmd('합치기','join',{disabled:selectedClipIds.size<2},selCtx()),cmd('반복','repeat',{},selCtx()),SEP,cmd('모두 선택','selectAll')]
  const functionsMenu=():ContextMenuItem[]=>[cmd('리전 뮤트','muteClip',{disabled:!selectedClipIds.size},selCtx()),cmd('루프','loopClip',{disabled:!selectedClipIds.size},selCtx()),cmd('재생 위치로 이동','moveToPlayhead',{disabled:!selectedClipIds.size},selCtx()),cmd('이름 변경','renameClip',{disabled:!selectedClipIds.size},selCtx())]
  const uiToggle=(label:string,key:'globalTracks'|'hideView'|'scrollInPlay'|'gridLines'|'zoomFocused'|'catch',command?:ProjectShortcut):ContextMenuItem=>({label,checked:ui[key],shortcut:command?shortcutLabel(command)||undefined:undefined,onSelect:()=>latest.current.onUiChange({[key]:!latest.current.ui[key]} as Partial<TimelineUi>)})
  const viewMenu=():ContextMenuItem[]=>[cmd('인스펙터 보기','toggleInspector'),cmd('라이브러리 보기','toggleBrowser'),SEP,uiToggle('글로벌 트랙 보기','globalTracks','globalTracks'),uiToggle('보기 가리기 토글','hideView','toggleHideView'),{label:'트랙 헤더 구성…',icon:'inspector',shortcut:shortcutLabel('configureTrackHeader')||undefined,onSelect:()=>{const b=viewMenuButton.current?.getBoundingClientRect();latest.current.onConfigureHeader({x:b?.left??0,y:b?.bottom??0})}},SEP,uiToggle('재생 중 스크롤','scrollInPlay'),uiToggle('그리드 선','gridLines'),uiToggle('포커스된 트랙 확대/축소','zoomFocused','zoomFocusedTrack'),...(latest.current.viewMenuExtras?.()??[])]
  const snapMenu=():ContextMenuItem[]=>{
    const set=(patch:Partial<TimelineUi['snap']>)=>latest.current.onUiChange({snap:{...latest.current.ui.snap,...patch}})
    const modes:SnapMode[]=['smart','bar','beat','division','ticks']
    return [{label:'그리드에 스냅',checked:ui.snap.on,shortcut:shortcutLabel('snapToggle')||undefined,onSelect:()=>set({on:!latest.current.ui.snap.on})},SEP,...modes.map(mode=>({label:SNAP_MODE_LABELS[mode],checked:ui.snap.mode===mode,onSelect:()=>set({mode,on:true})} as ContextMenuItem)),SEP,{label:'절대값 스냅',checked:!ui.snap.relative,onSelect:()=>set({relative:false})},{label:'상대값 스냅',checked:ui.snap.relative,onSelect:()=>set({relative:true})}]
  }
  const dragMenu=():ContextMenuItem[]=>DRAG_MODES.map(mode=>({label:DRAG_MODE_LABELS[mode],checked:ui.dragMode===mode,onSelect:()=>latest.current.onUiChange({dragMode:mode})}))

  /** Move or trim every selected clip together. The grabbed clip decides the row origin. */
  function beginClipGesture(e:React.PointerEvent<HTMLElement>,track:Track,clip:Clip,mode:GestureMode,captureTarget?:HTMLElement|null){
    if(e.button!==0)return
    // macOS Ctrl-click is the secondary click; the contextmenu event follows.
    if(MAC&&e.ctrlKey)return
    e.stopPropagation();e.preventDefault();cancelGesture.current?.()
    // A loop repeat may disappear as its region moves. Capture the stable original in that case.
    const target=captureTarget??e.currentTarget.closest<HTMLElement>('.timeline-clip')??e.currentTarget
    const scroll=scrollRef.current,sheet=sheetRef.current;if(!scroll||!sheet)return
    const wasSelected=selectedClipIds.has(clip.id),toggle=isToggleClick(e)
    let ids:Set<string>
    if(!wasSelected){ids=toggle?new Set([...selectedClipIds,clip.id]):new Set([clip.id]);props.onSelectClips([...ids],clip.id,track.id)}
    else ids=new Set([...selectedClipIds].filter(id=>clipTrack.has(id)))
    if(!ids.size)ids=new Set([clip.id])
    pointerFocus(target)
    const tops=rowTops(),originRow=rowIndex.get(track.id)??0
    const origin={x:e.clientX,y:e.clientY,left:scroll.scrollLeft,top:scroll.scrollTop}
    const group=[...ids].map(id=>{const t=clipTrack.get(id)!;return{clip:t.clips.find(c=>c.id===id)!,row:rowIndex.get(t.id)!,kind:t.kind,track:t}})
    const minStart=Math.min(...group.map(g=>g.clip.startBeat))
    const snapOrigin=mode==='trimEnd'?clip.startBeat+clip.lengthBeats:clip.startBeat
    let state:DragState={mode,ids,dBeat:0,dRow:0,copy:false,rowTops:tops},started=false,last:PointerEvent|null=null
    const validRow=(d:number)=>group.every(g=>{const t=rows[g.row+d];return!!t&&projectTrackIds.has(t.id)&&t.kind===g.kind})
    const compute=(event:PointerEvent)=>{
      last=event
      const dx=event.clientX-origin.x+scroll.scrollLeft-origin.left,dy=event.clientY-origin.y+scroll.scrollTop-origin.top
      if(!started&&!crossedDragThreshold(dx,dy))return
      if(!started){started=true;sheet.closest('.arrangement')?.classList.add('clip-gesture')}
      scroller.update(event.clientX,event.clientY)
      const mods=dragModifiers(event)
      let dBeat=deltaFor(dx/ppb,snapOrigin,event),dRow=0
      if(mode==='move'){
        const pointerRow=rowAt(tops,sheetPoint(event.clientX,event.clientY).y)
        dRow=pointerRow-originRow
        if(mods.axisLock){if(Math.abs(dx)>=Math.abs(dy))dRow=0;else dBeat=0}
        while(dRow!==0&&!validRow(dRow))dRow+=dRow>0?-1:1
      }
      // A track-only move must keep a humanized, off-grid start exactly where it was.
      const verticalOnly=mode==='move'&&((mods.axisLock&&Math.abs(dy)>Math.abs(dx))||Math.abs(dx)<4)
      const destinations=new Set(group.map(g=>rows[g.row+dRow]?.id??g.track.id))
      const targetEdges=rows.filter(t=>destinations.has(t.id)).flatMap(t=>t.clips.filter(c=>(mode==='move'&&mods.copy)||!ids.has(c.id)).flatMap(c=>[c.startBeat,c.startBeat+c.lengthBeats,...(c.loop?[loopEnd(t,c,project.lengthBeats)]:[])]))
      const movingEdges=group.flatMap(g=>mode==='move'?[g.clip.startBeat,g.clip.startBeat+g.clip.lengthBeats]:[g.clip.startBeat+(mode==='trimEnd'?g.clip.lengthBeats:0)])
      const minDelta=mode==='move'?-minStart:mode==='trimEnd'?Math.max(...group.map(g=>MIN_CLIP_BEATS-g.clip.lengthBeats)):Math.max(...group.map(g=>trimClipStart(g.clip,0,tempoMapOf(project)).startBeat-g.clip.startBeat))
      const maxDelta=mode==='move'?Infinity:mode==='trimStart'?Math.min(...group.map(g=>g.clip.lengthBeats-MIN_CLIP_BEATS)):Math.min(...group.map(g=>trimEndLength(g.clip,Infinity)-g.clip.lengthBeats))
      const snapped=snapToEdges({rawDelta:dx/ppb,gridDelta:dBeat,movingEdges,targetEdges,ppb,enabled:snapBeats>0&&!mods.noSnap&&!verticalOnly,minDelta,maxDelta})
      dBeat=verticalOnly?0:snapped.delta
      setAlignmentBeat(verticalOnly?null:snapped.guide)
      state={mode,ids,dBeat,dRow,copy:mode==='move'&&mods.copy,rowTops:tops}
      setDrag(state)
    }
    const scroller=edgeScroller(scroll,()=>latest.current.ui.headerWidth,()=>{if(last)compute(last)})
    const stop=trackPointer(target,e.pointerId,mode==='move'?'move':'resize',{move:compute,end:(commit,event)=>{
      scroller.stop();cancelGesture.current=null;setDrag(null);setAlignmentBeat(null);sheet.closest('.arrangement')?.classList.remove('clip-gesture')
      if(!commit)return
      if(!started){
        // A click without movement: modifier toggles a selected clip off, a plain click narrows to it.
        if(wasSelected){
          if(toggle){const rest=[...latest.current.selectedClipIds].filter(id=>id!==clip.id);latest.current.onSelectClips(rest,rest.includes(latest.current.anchorClipId??'')?latest.current.anchorClipId:rest[0]??null,track.id)}
          else latest.current.onSelectClips([clip.id],clip.id,track.id)
        }
        return
      }
      if(event&&mode==='move')state={...state,copy:dragModifiers(event).copy}
      if(Math.abs(state.dBeat)<1e-9&&state.dRow===0&&!state.copy)return
      if(mode==='move')latest.current.onClipMove(group.map(g=>{const to=rows[g.row+state.dRow];return{trackId:g.track.id,clipId:g.clip.id,start:g.clip.startBeat+state.dBeat,toTrackId:to&&to.id!==g.track.id?to.id:undefined}}),state.copy)
      else if(mode==='trimEnd')latest.current.onClipMove(group.map(g=>({trackId:g.track.id,clipId:g.clip.id,start:g.clip.startBeat,length:trimEndLength(g.clip,state.dBeat)})),false)
      else latest.current.onClipTrimStart(group.map(g=>({trackId:g.track.id,clipId:g.clip.id,newStart:g.clip.startBeat+state.dBeat})))
    }})
    cancelGesture.current=stop
  }
  function trimEndLength(clip:Clip,dBeat:number){
    const asset=clip.kind==='audio'?assets.get(clip.assetId):undefined
    const max=asset&&clip.kind==='audio'?Math.max(MIN_CLIP_BEATS,spanBeats(tempoMapOf(project),clip.startBeat,asset.duration-clip.offsetSeconds)):Infinity
    return Math.min(max,Math.max(MIN_CLIP_BEATS,clip.lengthBeats+dBeat))
  }

  /** The top-right handle drags the real repeat end; a click keeps the familiar loop toggle. */
  function loopHandle(e:React.PointerEvent<HTMLElement>,track:Track,clip:Clip){
    if(e.button!==0||(MAC&&e.ctrlKey))return
    e.stopPropagation();e.preventDefault();cancelGesture.current?.()
    const scroll=scrollRef.current;if(!scroll)return
    // A repeat can disappear while shortening. The lane is stable throughout that gesture.
    const target=e.currentTarget.closest<HTMLElement>('.track-lane')??e.currentTarget,startX=e.clientX,startScroll=scroll.scrollLeft
    const originalEnd=clip.loop?loopEnd(track,clip,project.lengthBeats):clip.startBeat+clip.lengthBeats
    const maximumEnd=loopEnd(track,{...clip,loop:true,loopLengthBeats:undefined},project.lengthBeats)
    const targetEdges=track.clips.filter(c=>c.id!==clip.id).flatMap(c=>[c.startBeat,c.startBeat+c.lengthBeats])
    let dx=0,started=false,end=originalEnd,last:PointerEvent|null=null
    const compute=(event:PointerEvent)=>{
      last=event;dx=event.clientX-startX+scroll.scrollLeft-startScroll
      if(!started&&!crossedDragThreshold(dx))return
      started=true;scroller.update(event.clientX,event.clientY)
      const modifiers=dragModifiers(event)
      const snapped=snapToEdges({rawDelta:dx/ppb,gridDelta:deltaFor(dx/ppb,originalEnd,event),movingEdges:[originalEnd],targetEdges,ppb,enabled:snapBeats>0&&!modifiers.noSnap,minDelta:clip.startBeat+clip.lengthBeats-originalEnd,maxDelta:maximumEnd-originalEnd})
      end=originalEnd+snapped.delta;setAlignmentBeat(snapped.guide);setClipLoopDraft({id:clip.id,end})
    }
    const scroller=edgeScroller(scroll,()=>latest.current.ui.headerWidth,()=>{if(last)compute(last)})
    cancelGesture.current=trackPointer(target,e.pointerId,'loop',{move:compute,end:commit=>{
      scroller.stop();cancelGesture.current=null;setClipLoopDraft(null);setAlignmentBeat(null)
      if(!commit)return
      if(!started)latest.current.onClipLoopToggle(track.id,clip.id)
      else if(Math.abs(end-originalEnd)>1e-9)latest.current.onClipLoopEnd?.(track.id,clip.id,end)
    }})
  }

  /** Rubber-band selection across tracks and time, started on an empty lane. ⇧click without movement seeks. */
  function beginMarquee(e:React.PointerEvent<HTMLElement>,track:Track){
    if(e.button!==0||e.target!==e.currentTarget)return
    const scroll=scrollRef.current,sheet=sheetRef.current;if(!scroll||!sheet)return
    cancelGesture.current?.()
    const lane=e.currentTarget,downBeat=laneBeat(lane,e.clientX)
    const start=sheetPoint(e.clientX,e.clientY),tops=rowTops(),heights=rowHeights(),add=e.shiftKey
    const hw=headerWidth
    let started=false,last:PointerEvent|null=null,ids=new Set<string>()
    const compute=(event:PointerEvent)=>{
      last=event
      const p=sheetPoint(event.clientX,event.clientY)
      if(!started&&!crossedDragThreshold(p.x-start.x,p.y-start.y))return
      started=true;scroller.update(event.clientX,event.clientY)
      const x0=Math.min(start.x,p.x),x1=Math.max(start.x,p.x),y0=Math.min(start.y,p.y),y1=Math.max(start.y,p.y)
      const b0=(x0-hw)/ppb,b1=(x1-hw)/ppb
      ids=new Set(rows.flatMap((t,i)=>tops[i]<y1&&tops[i]+heights[i]>y0?t.clips.filter(c=>c.startBeat<b1&&c.startBeat+c.lengthBeats>b0).map(c=>c.id):[]))
      setMarquee({x:Math.max(hw,x0),y:y0,w:x1-Math.max(hw,x0),h:y1-y0,ids,add})
    }
    const scroller=edgeScroller(scroll,()=>latest.current.ui.headerWidth,()=>{if(last)compute(last)})
    cancelGesture.current=trackPointer(lane,e.pointerId,'marquee',{move:compute,end:commit=>{
      scroller.stop();cancelGesture.current=null;setMarquee(null)
      if(!commit)return
      const cur=latest.current
      if(started){const all=add?new Set([...cur.selectedClipIds,...ids]):ids;const anchor=add&&cur.anchorClipId&&all.has(cur.anchorClipId)?cur.anchorClipId:[...ids][0]??null;cur.onSelectClips([...all],anchor,track.id)}
      else if(e.shiftKey)cur.onSeek(Math.min(cur.project.lengthBeats,snapBeat(downBeat)))
      else{cur.onTrackClick(track.id,{...plainMods,trackOnly:true});cur.onSelectClips([],null,track.id)}
    }})
  }

  /** Top band: cycle (click = toggle, drag = create/move/resize, ⇧click = extend). Lower band: seek/scrub. */
  function beginRuler(e:React.PointerEvent<HTMLElement>,scrub?:HTMLElement){
    if(e.button!==0||(MAC&&e.ctrlKey))return
    const ruler=scrub??e.currentTarget,rect=ruler.getBoundingClientRect(),y=e.clientY-rect.top
    const beatAt=(clientX:number)=>Math.max(0,(clientX-ruler.getBoundingClientRect().left)/ppb)
    const scroll=scrollRef.current!
    cancelGesture.current?.()
    if(scrub||y>=CYCLE_BAND){
      e.preventDefault();e.stopPropagation()
      const target=(event:{clientX:number;shiftKey:boolean;altKey:boolean;ctrlKey:boolean;metaKey:boolean})=>{let beat=beatAt(event.clientX);const noSnap=dragModifiers(event).noSnap||event.shiftKey;if(!noSnap)beat=snapBeat(beat);return Math.min(latest.current.project.lengthBeats,beat)}
      latest.current.onSeek(target(e))
      // While playing, dragging only moves the playhead; one seek on release keeps the drag from stuttering audio.
      const move=(event:PointerEvent)=>{const beat=target(event);if(engine.getSnapshot().playing)scrubBeat.current=beat;else latest.current.onSeek(beat)}
      cancelGesture.current=trackPointer(ruler,e.pointerId,'seek',{move,end:commit=>{const beat=scrubBeat.current;scrubBeat.current=null;cancelGesture.current=null;if(commit&&beat!==null)latest.current.onSeek(beat)}})
      return
    }
    const loop=project.loop,down=beatAt(e.clientX),x=down*ppb
    const gridUnit=dragModifiers(e).noSnap?0:(snapBeats||.25)
    const q=(b:number)=>Math.max(0,gridUnit>0?snapBeat(b,gridUnit):b)
    const minLen=gridUnit||.25
    if(e.shiftKey){
      // ⇧click extends the nearer edge to the pointer and turns the cycle on.
      const b=q(down);let start=loop.startBeat,end=loop.endBeat
      if(b<start)start=b;else if(b>end)end=b;else if(b-start<end-b)start=b;else end=b
      if(end-start<minLen)end=start+minLen
      props.onLoopChange({enabled:true,startBeat:start,endBeat:end});return
    }
    const kind=Math.abs(x-loop.startBeat*ppb)<=6?'start':Math.abs(x-loop.endBeat*ppb)<=6?'end':down>loop.startBeat&&down<loop.endBeat?'move':'create'
    let started=false,draft={start:loop.startBeat,end:loop.endBeat},last:PointerEvent|null=null
    const compute=(event:PointerEvent)=>{
      last=event
      if(!started&&!crossedDragThreshold(event.clientX-e.clientX))return
      if(!started){started=true;ruler.classList.add(kind==='move'?'cycle-grabbing':'cycle-sizing')}
      const box=scroll.getBoundingClientRect();scroller.update(event.clientX,box.top+box.height/2)
      const beat=beatAt(event.clientX)
      if(kind==='move'){const d=q(beat-down);const len=loop.endBeat-loop.startBeat;const start=Math.max(0,loop.startBeat+d);draft={start,end:start+len}}
      else if(kind==='start')draft={start:Math.min(q(beat),loop.endBeat-minLen),end:loop.endBeat}
      else if(kind==='end')draft={start:loop.startBeat,end:Math.max(q(beat),loop.startBeat+minLen)}
      else{const a=gridUnit>0?Math.floor(down/gridUnit)*gridUnit:down,b=q(beat);draft=b>a?{start:a,end:Math.max(b,a+minLen)}:{start:Math.min(b,a),end:a+minLen}}
      setLoopDraft(draft)
    }
    const scroller=edgeScroller(scroll,()=>latest.current.ui.headerWidth,()=>{if(last)compute(last)})
    cancelGesture.current=trackPointer(ruler,e.pointerId,'cycle',{move:compute,end:commit=>{
      scroller.stop();cancelGesture.current=null;setLoopDraft(null);ruler.classList.remove('cycle-grabbing','cycle-sizing')
      if(!commit)return
      if(started)latest.current.onLoopChange({enabled:true,startBeat:draft.start,endBeat:draft.end})
      else latest.current.onLoopChange({...loop,enabled:!loop.enabled})
    }})
  }
  function rulerHover(e:React.PointerEvent<HTMLDivElement>){
    if(e.buttons)return
    const r=e.currentTarget.getBoundingClientRect(),x=e.clientX-r.left,y=e.clientY-r.top,loop=project.loop
    e.currentTarget.style.cursor=y>=CYCLE_BAND?'':Math.abs(x-loop.startBeat*ppb)<=6||Math.abs(x-loop.endBeat*ppb)<=6?'ew-resize':x>loop.startBeat*ppb&&x<loop.endBeat*ppb?'grab':'pointer'
  }

  /** Track reorder from the header background (TrackHeader.onReorderStart). Moves the whole selection when the grabbed track is selected. */
  function beginReorder(e:React.PointerEvent,track:Track){
    if(e.button!==0||!projectTrackIds.has(track.id))return
    cancelGesture.current?.()
    const target=e.currentTarget as HTMLElement,tops=rowTops(),heights=rowHeights(),origin=e.clientY
    const from=rowIndex.get(track.id)??0
    let started=false,index=from
    let moving=new Set([track.id])
    const compute=(event:PointerEvent)=>{
      if(!started&&!crossedDragThreshold(0,event.clientY-origin))return
      if(!started){started=true;const sel=latest.current.selectedTrackIds;if(sel.has(track.id))moving=new Set(sel)}
      const y=sheetPoint(event.clientX,event.clientY).y
      index=tops.findIndex((top,i)=>y<top+heights[i]/2);if(index<0)index=tops.length
      index=Math.min(index,rows.filter(t=>projectTrackIds.has(t.id)).length)
      const last=tops.length-1
      setTrackDrop({ids:moving,index,y:index<tops.length?tops[index]:tops[last]+heights[last]})
    }
    cancelGesture.current=trackPointer(target,e.pointerId,'reorder',{move:compute,end:commit=>{
      cancelGesture.current=null;setTrackDrop(null)
      if(!commit||!started)return
      const all=latest.current.project.tracks
      const ids=all.filter(t=>moving.has(t.id)).map(t=>t.id)
      let afterId:string|null=null
      for(let i=index-1;i>=0;i--){if(!moving.has(rows[i].id)&&all.some(t=>t.id===rows[i].id)){afterId=rows[i].id;break}}
      // Unchanged order: the first moved track already follows afterId.
      const firstMoved=all.findIndex(t=>moving.has(t.id)),prev=firstMoved>0?all[firstMoved-1].id:null
      if(prev===afterId&&ids.length===1)return
      latest.current.onTracksReorder(ids,afterId)
    }})
  }

  /** Individual track height from the header corner; ⌘ changes the shared row height, ⇧ resets. */
  function beginResize(e:React.PointerEvent,track:Track,all:boolean,reset:boolean){
    cancelGesture.current?.()
    if(reset){
      if(all)props.onUiChange({trackZoom:{}})
      else{const next={...ui.trackZoom};delete next[track.id];props.onUiChange({trackZoom:next})}
      return
    }
    const target=e.currentTarget as HTMLElement,startY=e.clientY,startRow=props.zoom.rowHeight,startHeight=heightOf(track)
    cancelGesture.current=trackPointer(target,e.pointerId,'resize',{move:ev=>{
      const dy=ev.clientY-startY
      if(all)latest.current.onZoomChange({rowHeight:clamp(startRow+dy,ZOOM_LIMITS.timelineY.min,ZOOM_LIMITS.timelineY.max)})
      else{const h=clamp(startHeight+dy,ROW_LIMITS.min,ROW_LIMITS.max),f=clamp(h/latest.current.zoom.rowHeight,TRACK_ZOOM_LIMITS.min,TRACK_ZOOM_LIMITS.max);latest.current.onUiChange({trackZoom:{...latest.current.ui.trackZoom,[track.id]:Math.round(f*1000)/1000}})}
    },end:()=>{cancelGesture.current=null}})
  }

  /** Header column width from the header/lane boundary handle. */
  function beginHeaderResize(e:React.PointerEvent<HTMLElement>){
    if(e.button!==0)return
    e.preventDefault();cancelGesture.current?.()
    const startX=e.clientX,startW=headerWidth
    cancelGesture.current=trackPointer(e.currentTarget,e.pointerId,'resize',{move:ev=>latest.current.onUiChange({headerWidth:Math.round(clamp(startW+ev.clientX-startX,HEADER_WIDTH_LIMITS.min,HEADER_WIDTH_LIMITS.max))}),end:()=>{cancelGesture.current=null}})
  }

  /** Marker flag: drag moves (bar grid, ⇧ = beat), click selects and seeks. */
  function beginMarker(e:React.PointerEvent<HTMLElement>,marker:Marker){
    if(e.button!==0||(MAC&&e.ctrlKey))return
    e.stopPropagation();e.preventDefault();cancelGesture.current?.()
    const target=e.currentTarget,startX=e.clientX
    let started=false,beat=marker.startBeat
    cancelGesture.current=trackPointer(target,e.pointerId,'marker',{move:ev=>{
      const dx=ev.clientX-startX
      if(!started&&!crossedDragThreshold(dx))return
      started=true
      const raw=marker.startBeat+dx/ppb
      beat=Math.max(0,ev.shiftKey?meters.snap(raw,meters.beatUnitAt(raw)):meters.nearestBarStart(raw))
      setMarkerDrag({id:marker.id,beat})
    },end:commit=>{
      cancelGesture.current=null;setMarkerDrag(null)
      if(!commit)return
      if(started){if(beat!==marker.startBeat)latest.current.onMarker('move',{id:marker.id,beat})}
      else{setMarkerState({selected:marker.id,renaming:null});latest.current.onSelectClips([],null);latest.current.onSeek(marker.startBeat);pointerFocus(target)}
    }})
  }
  function addMarkerAt(beat:number){const n=latest.current.project.markers.length+1;latest.current.onMarker('add',{beat:Math.max(0,beat),name:`마커 ${n}`})}

  function previewFor(track:Track,clip:Clip):Preview|undefined{
    if(clipLoopDraft?.id===clip.id){const looped=setClipLoopEnd(clip,clipLoopDraft.end);return{start:looped.startBeat,length:looped.lengthBeats,dy:0,clip:looped,trackId:track.id}}
    if(!drag||!drag.ids.has(clip.id))return undefined
    if(drag.mode==='move'){const row=rowIndex.get(track.id)!,moved={...clip,startBeat:clip.startBeat+drag.dBeat};return{start:moved.startBeat,length:moved.lengthBeats,dy:(drag.rowTops[row+drag.dRow]??0)-(drag.rowTops[row]??0),clip:moved,trackId:rows[row+drag.dRow]?.id??track.id}}
    if(drag.mode==='trimEnd'){const trimmed=trimClipEnd(clip,clip.startBeat+trimEndLength(clip,drag.dBeat));return{start:trimmed.startBeat,length:trimmed.lengthBeats,dy:0,clip:trimmed,trackId:track.id}}
    const trimmed=trimClipStart(clip,clip.startBeat+drag.dBeat,tempoMapOf(project));return{start:trimmed.startBeat,length:trimmed.lengthBeats,dy:0,clip:trimmed,trackId:track.id}
  }
  const clipPreviews=new Map<string,Preview>(),placements=new Map<string,RegionPlacement>()
  if(drag||clipLoopDraft)for(const track of rows)for(const clip of track.clips){const preview=previewFor(track,clip);if(preview){clipPreviews.set(clip.id,preview);placements.set(clip.id,{clip:preview.clip!,trackId:preview.trackId!})}}
  const projected=drag||clipLoopDraft?previewRegionTracks(rows,placements,drag?.copy??false):undefined
  // A copied region needs a temporary distinct ID so its original can stop the new loop.
  if(projected)for(const [id,placement]of projected.placements){const preview=clipPreviews.get(id);if(preview)clipPreviews.set(id,{...preview,clip:placement.clip})}
  const envelopeActions:EnvelopeActions={
    targets:clip=>{const sel=latest.current.selectedClipIds;if(!sel.has(clip.id))return[clip];return latest.current.project.tracks.flatMap(t=>t.clips).filter((c):c is AudioClip=>c.kind==='audio'&&sel.has(c.id))},
    edit:(ids,fn,label)=>latest.current.onClipsEdit?.(ids,fn,label),
    touch:clip=>{if(latest.current.selectedClipIds.has(clip.id))return;const track=latest.current.project.tracks.find(t=>t.clips.some(c=>c.id===clip.id));if(track)props.onSelectClips([clip.id],clip.id,track.id)},
  }
  const clipActions:ClipActions={beginClipGesture,clipMenu,loopHandle,select:(trackId,clipId)=>props.onSelectClips([clipId],clipId,trackId),open:(trackId,clipId)=>{if(!selectedClipIds.has(clipId))props.onSelectClips([clipId],clipId,trackId);props.onClipOpen?.(trackId,clipId)},renameDone:(clipId,name)=>props.onClipRename?.(clipId,name),warp:(trackId,clipId,enabled)=>{if(!selectedClipIds.has(clipId))props.onSelectClips([clipId],clipId,trackId);props.onClipWarp?.([clipId],enabled)},transpose:props.onClipTranspose?(trackId,clipId,change,label,key)=>{const sel=latest.current.selectedClipIds;if(!sel.has(clipId))props.onSelectClips([clipId],clipId,trackId);const ids=sel.has(clipId)?latest.current.project.tracks.flatMap(t=>t.clips).filter(c=>sel.has(c.id)&&c.kind==='audio'&&!c.pitch).map(c=>c.id):[clipId];latest.current.onClipTranspose?.(ids,change,label,key)}:undefined,envelope:props.onClipsEdit?envelopeActions:undefined}
  const actions=useRef(clipActions);actions.current=clipActions
  const loopView=loopDraft?{startBeat:loopDraft.start,endBeat:loopDraft.end}:project.loop
  const gridStyle=meterGridStyle(meters,ppb,snapBeats,width)
  const laneGrid=ui.gridLines?gridStyle:{backgroundImage:'none'}
  const returnNames=new Map(project.tracks.filter(track=>track.kind==='return').map(track=>[track.id,track.name] as [string,string]))
  const rulerMarks=meterRulerMarks(meters,ppb,snapBeats,Math.max(0,rulerViewport.left/ppb-beatsPerBar),(rulerViewport.left+Math.max(0,rulerViewport.width-headerWidth))/ppb+beatsPerBar)
  const anyHidden=project.tracks.some(t=>t.hidden),anySolo=project.tracks.some(t=>t.solo)
  const focused=project.tracks.find(t=>t.id===focusedTrackId)
  const multi=selectedTrackIds.size>1
  const markers=project.markers
  const markerBeat=(m:Marker)=>markerDrag?.id===m.id?markerDrag.beat:m.startBeat
  const playheadUi=useRef({catch:ui.catch,scrollInPlay:ui.scrollInPlay,headerWidth});playheadUi.current={catch:ui.catch,scrollInPlay:ui.scrollInPlay,headerWidth}

  return <div className={`arrangement ${fileOver?'file-over':''} ${ui.gridLines?'':'no-grid'}`} data-keyboard-scope="timeline" tabIndex={-1} style={{'--header-width':`${headerWidth}px`} as React.CSSProperties} onPointerDown={e=>{if(e.target instanceof Element&&!e.target.closest('button,input,textarea,select,a[href]'))e.currentTarget.focus({preventScroll:true})}} onDragOver={e=>{if(e.dataTransfer.types.includes('Files')){e.preventDefault();setFileOver(true)}}} onDragLeave={e=>{if(!e.currentTarget.contains(e.relatedTarget as Node)){setFileOver(false);setLibraryOver(null)}}} onDrop={e=>{if(e.dataTransfer.files.length){e.preventDefault();setFileOver(false);props.onAudioDrop(e.dataTransfer.files)}}}>
    <HeaderMenus><div className="workspace-header-menus" role="group" aria-label="프로젝트 편집 메뉴" inert={props.menusDisabled||undefined} onPointerDownCapture={()=>props.onMenuFocus?.()} onFocusCapture={()=>props.onMenuFocus?.()}>
        <button type="button" className="menubar-button" data-menu="edit" aria-haspopup="menu" aria-expanded={menu?.label==='편집'} onClick={e=>barMenu(e,editMenu(),'편집')}>편집 <Icon name="chevron" size={10}/></button>
        <button type="button" className="menubar-button" data-menu="functions" aria-haspopup="menu" aria-expanded={menu?.label==='기능'} onClick={e=>barMenu(e,functionsMenu(),'기능')}>기능 <Icon name="chevron" size={10}/></button>
        <button ref={viewMenuButton} type="button" className="menubar-button" data-menu="view" aria-haspopup="menu" aria-expanded={menu?.label==='보기'} onClick={e=>barMenu(e,viewMenu(),'보기')}>보기 <Icon name="chevron" size={10}/></button>
    </div></HeaderMenus>
    <div className="arrangement-title tracks-menubar">
      <div className="menubar-left">
        <button type="button" className={`icon-button small follow-toggle catch-toggle ${ui.catch?'active':''}`} aria-pressed={ui.catch} onClick={e=>{props.onUiChange({catch:!ui.catch});if(e.detail)e.currentTarget.blur()}} title={`Catch · 재생 위치 따라가기${ui.scrollInPlay?' (재생 중 스크롤)':''}`} aria-label="재생 위치 따라가기"><Icon name="locate" size={14}/></button>
        <span className="menubar-divider"/>
        <button type="button" className={`menubar-button menubar-popup ${ui.snap.on?'':'off'}`} data-menu="snap" aria-haspopup="menu" aria-expanded={menu?.label==='스냅'} onClick={e=>barMenu(e,snapMenu(),'스냅')} title={`스냅 · ${ui.snap.on?SNAP_MODE_LABELS[ui.snap.mode]:'끔'} · ${ui.snap.relative?'상대값':'절대값'}`}><small>Snap:</small> {ui.snap.on?SNAP_MODE_LABELS[ui.snap.mode]:'끔'} <Icon name="chevron" size={10}/></button>
        <button type="button" className="menubar-button menubar-popup" data-menu="drag" aria-haspopup="menu" aria-expanded={menu?.label==='드래그'} onClick={e=>barMenu(e,dragMenu(),'드래그')} title="드래그 모드"><small>Drag:</small> {DRAG_MODE_LABELS[ui.dragMode]} <Icon name="chevron" size={10}/></button>
      </div>
      <div className="arrangement-title-actions">
        {recordingDraft&&recordingView?<span className={`timeline-recording-status ${recordingDraft.status==='processing'?'is-processing':''}`} title={recordingDraft.name}><i className="recording-indicator" aria-hidden="true"/><span role="status">{recordingDraft.status==='processing'?'녹음 처리 중':'녹음 중'}</span><time aria-hidden="true">{formatRecordingElapsed(recordingView.elapsedSeconds)}</time></span>:<span className="subtle-count">{project.tracks.length} tracks{multi?` · 트랙 ${selectedTrackIds.size}개`:''}{selectedClipIds.size>1?` · 클립 ${selectedClipIds.size}개 선택`:''}</span>}
        <ZoomControls area="어레인지먼트" onZoom={command=>latest.current.onCommand(command)}/>
      </div>
    </div>
    <div className="timeline-body">
    <div className="timeline-scroll" ref={scrollRef} onScroll={onScroll}>
      <div className="timeline-sheet" ref={sheetRef} style={{width:width+headerWidth,minWidth:'100%','--row-h':`${rowHeight}px`,'--header-width':`${headerWidth}px`} as React.CSSProperties}>
        <div className="timeline-ruler-row">
          <div className="timeline-corner" role="toolbar" aria-label="트랙 도구">
            <button type="button" className="corner-button" title={`트랙 추가 · 클릭: 새 트랙 창 · ${ALT}클릭: 포커스 트랙과 같은 종류 · ${ALT}⇧: 빈 트랙 · ${MOD}클릭: 다른 종류`} aria-label="트랙 추가" onClick={e=>{const mod=MAC?e.metaKey:e.ctrlKey;if(e.altKey)props.onNewTrack({sameAsFocused:true,empty:e.shiftKey,afterId:focusedTrackId});else if(mod)props.onNewTrack({kind:focused?.kind==='audio'?'instrument':'audio',afterId:focusedTrackId});else props.onNewTrack({dialog:true,afterId:focusedTrackId});if(e.detail)e.currentTarget.blur()}}><Icon name="plus" size={13}/></button>
            <button type="button" className="corner-button" title={`트랙 복제 · 클릭: 설정 복제 (${shortcutLabel('duplicateTrack')}) · ${ALT}클릭: 콘텐츠 포함`} aria-label="트랙 복제" disabled={!focused} onClick={e=>{props.onDuplicateTracks(targetIds(focusedTrackId),e.altKey?'content':'settings');if(e.detail)e.currentTarget.blur()}}><Icon name="copy" size={12}/></button>
            <span className="corner-spacer"/>
            {(anyHidden||ui.hideView)&&<button type="button" className={`corner-button corner-letter ${ui.hideView?'hide-view-on':'hidden-exist'}`} aria-pressed={ui.hideView} title={ui.hideView?'보기 가리기 끄기 (가려진 트랙 표시 중)':'보기 가리기 켜기 (가려진 트랙 있음)'} aria-label="보기 가리기 토글" onClick={e=>{props.onUiChange({hideView:!ui.hideView});if(e.detail)e.currentTarget.blur()}}>H</button>}
            {(anySolo||ui.soloRecall)&&<button type="button" className={`corner-button corner-letter ${anySolo?'solo-on':'solo-recall'}`} title={anySolo?`모든 솔로 해제 (${shortcutLabel('clearRecallSolo')})`:`솔로 복구 (${shortcutLabel('clearRecallSolo')})`} aria-label="솔로 해제/복구" onClick={e=>{props.onClearRecallSolo();if(e.detail)e.currentTarget.blur()}}>S</button>}
            <span className="corner-spacer"/>
            <button type="button" className={`corner-button corner-letter ${ui.globalTracks?'active':''}`} aria-pressed={ui.globalTracks} title={`글로벌 트랙 보기 (${shortcutLabel('globalTracks')})`} aria-label="글로벌 트랙 보기" onClick={e=>{props.onUiChange({globalTracks:!ui.globalTracks});if(e.detail)e.currentTarget.blur()}}>G</button>
            <button type="button" className="corner-button" title={`트랙 헤더 구성 (${shortcutLabel('configureTrackHeader')})`} aria-label="트랙 헤더 구성" onClick={e=>{const r=e.currentTarget.getBoundingClientRect();props.onConfigureHeader({x:r.left,y:r.bottom});if(e.detail)e.currentTarget.blur()}}><Icon name="settings" size={12}/></button>
          </div>
          <div className="timeline-ruler" style={{width}} onPointerDown={e=>beginRuler(e)} onPointerMove={rulerHover} title={`위쪽 띠: 클릭 = 사이클 켬/끔 · 드래그 = 사이클 만들기 · ⇧클릭 = 확장 / 아래: 재생 위치 이동 (${MOD}⇧ = 스냅 무시)`}>
            {rulerMarks.map(mark=><div className={`timeline-ruler-mark timeline-ruler-mark--${mark.kind}`} key={mark.beat} style={{left:mark.beat*ppb}} aria-hidden="true">{mark.label&&<span>{mark.label}</span>}</div>)}
            <div className={`loop-region ${project.loop.enabled||loopDraft?'':'disabled'}`} style={{left:loopView.startBeat*ppb,width:(loopView.endBeat-loopView.startBeat)*ppb}}><span/><span/></div>
            <div className="ruler-playhead" ref={rulerPlayhead} title="드래그하여 재생 위치 이동" onPointerDown={e=>beginRuler(e,e.currentTarget.parentElement as HTMLElement)}><i/></div>
          </div>
        </div>
        {ui.globalTracks&&<div className="timeline-global-row">
          <div className="global-header"><span className="global-name">마커</span><button type="button" className="corner-button" title={`재생 위치에 마커 추가 (${shortcutLabel('createMarker')})`} aria-label="마커 추가" onClick={e=>{addMarkerAt(Math.round(engine.getSnapshot().beat*16)/16);if(e.detail)e.currentTarget.blur()}}><Icon name="plus" size={11}/></button></div>
          <div className="global-lane marker-lane" style={{width,...laneGrid}} onDoubleClick={e=>{if(e.target!==e.currentTarget)return;addMarkerAt(meters.barStart(laneBeat(e.currentTarget,e.clientX)))}} onPointerDown={e=>{if(e.target===e.currentTarget&&e.button===0)setMarkerState({selected:null,renaming:null})}}>
            {markers.map((m,i)=>{const b=markerBeat(m),next=markers[i+1];const end=next?Math.max(b+.5,next.startBeat):Math.max(b+beatsPerBar,contentEnd);const sel=markerState.selected===m.id
              return <div key={m.id} className={`marker ${sel?'selected':''} ${markerDrag?.id===m.id?'dragging':''}`} tabIndex={0} role="button" aria-label={`마커 ${m.name}, ${meters.barIndexAt(b)+1} 마디`} aria-pressed={sel} style={{left:b*ppb,width:Math.max(12,(end-b)*ppb-1)}} onPointerDown={e=>beginMarker(e,m)} onDoubleClick={e=>{e.stopPropagation();setMarkerState({selected:m.id,renaming:m.id})}} onContextMenu={e=>markerMenu(e,m)} onFocus={()=>{if(markerState.selected!==m.id)setMarkerState(s=>({...s,selected:m.id}))}} onKeyDown={e=>{if(e.nativeEvent.isComposing)return;if((e.key==='Delete'||e.key==='Backspace')&&isUnmodified(e.nativeEvent)){e.preventDefault();e.stopPropagation();latest.current.onMarker('delete',{id:m.id})}else if(e.key==='Enter'&&isUnmodified(e.nativeEvent)){e.preventDefault();e.stopPropagation();setMarkerState({selected:m.id,renaming:m.id})}}}>
                <i className="marker-flag"/>{markerState.renaming===m.id?<InlineName value={m.name} label="마커 이름" onDone={name=>{setMarkerState({selected:m.id,renaming:null});if(name!==null)latest.current.onMarker('rename',{id:m.id,name})}}/>:<span className="marker-name">{m.name}</span>}
              </div>})}
            {!markers.length&&<span className="marker-hint">더블 클릭하여 마커 추가</span>}
          </div>
        </div>}
        {ui.globalTracks&&props.onTempoChange&&<TempoTrack project={project} width={width} ppb={ppb} laneStyle={laneGrid} snapBeat={beat=>snapBeat(beat)} playheadBeat={()=>engine.getSnapshot().beat}
          onChange={(edit,label)=>latest.current.onTempoChange?.(edit,label)} onSeek={beat=>latest.current.onSeek(beat)} openMenu={(e,items,label)=>openMenu(e,items,label)}/>}
        {ui.globalTracks&&props.onTempoChange&&<MeterTrack project={project} width={width} ppb={ppb} laneStyle={laneGrid} playheadBeat={()=>engine.getSnapshot().beat}
          onChange={(edit,label)=>latest.current.onTempoChange?.(edit,label)} onSeek={beat=>latest.current.onSeek(beat)} openMenu={(e,items,label)=>openMenu(e,items,label)}/>}
        {rows.map(track=>{const temporary=!projectTrackIds.has(track.id),take=recordingTakes.get(track.id),recordingTarget=!!take
          const h=heightOf(track),selected=selectedTrackIds.has(track.id),isFocused=track.id===focusedTrackId,enabled=isTrackEnabled(track),silent=!temporary&&!audible.has(track.id)&&enabled,hiddenNow=track.hidden&&ui.hideView&&!recordingTarget
          const cls=['track-row',h<48?'row-compact':h>=110?'row-large':'']
          if(selected)cls.push('selected','selected-track');if(isFocused)cls.push('focused');if(silent)cls.push('track-silent');if(!enabled)cls.push('track-off');if(hiddenNow)cls.push('track-hidden');if(trackDrop?.ids.has(track.id))cls.push('track-dragging');if(libraryOver===track.id)cls.push('library-drop')
          if(recordingTarget)cls.push('track-recording-target')
          const showAutomation=!temporary&&!!props.automationTracks?.has(track.id)&&!!props.onAutomationEdit
          return <Fragment key={track.id}><div className={cls.join(' ')} data-track-row-id={track.id} style={{'--track-color':track.color,'--row-h':`${h}px`,height:h} as React.CSSProperties}
            onDragOver={e=>{if(temporary||!props.onLibraryDrop||!draggedLibraryRole(e.dataTransfer))return;e.preventDefault();e.stopPropagation();e.dataTransfer.dropEffect='copy';if(libraryOver!==track.id)setLibraryOver(track.id)}}
            onDrop={e=>{if(temporary||!draggedLibraryRole(e.dataTransfer))return;const item=readLibraryDrag(e.dataTransfer);e.preventDefault();e.stopPropagation();setLibraryOver(null);if(!item)return;const lane=e.target instanceof Element?e.target.closest('.track-lane'):null;latest.current.onLibraryDrop?.(item,{trackId:track.id,beat:lane?meters.barStart(laneBeat(lane,e.clientX)):undefined})}}>
          {temporary?<div className={`track-header recording-track-header ${ui.headerConfig.colorBar?'with-color-bar':''}`} data-track-id={track.id} title="녹음 완료 후 편집할 수 있습니다" onContextMenu={e=>e.preventDefault()}
            onDragOver={e=>{if(e.dataTransfer.types.includes('Files')){e.preventDefault();e.stopPropagation();e.dataTransfer.dropEffect='none'}}}
            onDrop={e=>{if(e.dataTransfer.files.length){e.preventDefault();e.stopPropagation();setFileOver(false)}}}>
            {ui.headerConfig.colorBar&&<span className="track-color-bar"/>}
            {ui.headerConfig.trackNumber&&<span className="track-number">{project.tracks.length+1}</span>}
            {ui.headerConfig.icon&&<span className="track-icon"><Icon name="wave" size={16}/></span>}
            <div className="track-main"><span className="track-name">{track.name}</span><span className="recording-track-caption">{recordingDraft?.status==='processing'?'녹음 처리 중':'새 트랙에 녹음 중'}</span></div>
          </div>:<TrackHeader track={track} index={(trackNumber.get(track.id)??1)-1} focused={isFocused} selected={selected} multi={multi} height={h} config={ui.headerConfig} ui={{hideView:ui.hideView,recording:ui.recording}} arm={effectiveArm(track,focusedTrackId,project.tracks)} implicitMute={silent&&!track.mute} renaming={ui.renamingTrackId===track.id} engine={engine} inputChoices={props.inputChoices} onInputChange={props.onTrackInput&&(input=>props.onTrackInput!(track.id,input))} routeTracks={project.tracks} onRouteChange={props.onTrackRoute&&((route,input)=>props.onTrackRoute!(track.id,route,input))}
            onClick={mods=>props.onTrackClick(track.id,mods)} onFocus={()=>props.onTrackFocus(track.id)} onButton={props.onTrackButton} onSweep={props.onTrackSweep} onChange={(patch,key)=>props.onTracksChange([{id:track.id,patch}],key)} onRename={name=>latest.current.onRenameTracks(targetIds(track.id),name)} onOpenLibrary={()=>props.onOpenLibrary(track.id)} onIconMenu={e=>props.onIconMenu(track.id,{x:e.clientX,y:e.clientY})} onContextMenu={e=>trackMenu(e,track)} onReorderStart={e=>beginReorder(e,track)} onResizeStart={(e,all,reset)=>beginResize(e,track,all,reset)}
            automation={props.onAutomationToggle?{visible:showAutomation,active:!!track.automation?.some(lane=>lane.points.length>0&&lane.enabled!==false),onToggle:()=>props.onAutomationToggle!(track.id)}:undefined}
            freeze={track.freeze?freezeStatus(project,track,assets)==='frozen'?'frozen':'stale':undefined}/>}
          <div className={`track-lane ${ui.gridLines?'':'no-grid'}${track.kind==='return'?' return-lane':''}${track.freeze?' frozen-lane':''}`} style={{width,...laneGrid}}
            onPointerDown={e=>{if(!recordingTarget&&!temporary)beginMarquee(e,track)}}
            onContextMenu={e=>{if(e.target!==e.currentTarget)return;if(recordingTarget||temporary){e.preventDefault();return}laneMenu(e,track)}}
            onDoubleClick={e=>{if(e.target!==e.currentTarget||recordingTarget||temporary||track.kind==='return')return;const beat=laneBeat(e.currentTarget,e.clientX);if(e.shiftKey)props.onSeekPlay(beat);else props.onAddClip(track.id,meters.barStart(beat))}}
            onDragOver={e=>{if(e.dataTransfer.files||e.dataTransfer.types.includes('Files')){e.preventDefault();if(temporary){e.stopPropagation();e.dataTransfer.dropEffect='none'}}}}
            onDrop={e=>{if(e.dataTransfer.files.length){e.preventDefault();e.stopPropagation();setFileOver(false);if(temporary)return;const beat=meters.barStart(laneBeat(e.currentTarget,e.clientX));props.onAudioDrop(e.dataTransfer.files,track.id,Math.max(0,beat))}}}>
            {drag?.copy&&track.clips.filter(c=>drag.ids.has(c.id)).map(c=><div key={`ghost-${c.id}`} className="clip-ghost" style={musicalSpan(c.startBeat,c.lengthBeats,ppb)}/>)}
            {track.clips.map(clip=><TimelineClip key={clip.id} clip={clip} track={track} asset={clip.kind==='audio'?assets.get(clip.assetId):undefined} ppb={ppb} tempo={tempoMapOf(project)} beatsPerBar={beatsPerBar} meters={meters} projectEnd={project.lengthBeats} selected={marquee?(marquee.ids.has(clip.id)||(marquee.add&&selectedClipIds.has(clip.id))):selectedClipIds.has(clip.id)} preview={clipPreviews.get(clip.id)} occurrenceTrack={projected?.tracks.get(clipPreviews.get(clip.id)?.trackId??track.id)} silent={silent} renaming={props.renamingClipId===clip.id} actions={actions}/>)}
            {take&&<RecordingRegion key={take.draft.id} draft={take.draft} placement={take.view} ppb={ppb}/>}
            {props.midiRecordings?.filter(midi=>midi.trackId===track.id).map(midi=><MidiRecordingRegion key={`midi-${midi.trackId}`} take={midi} ppb={ppb}/>)}
            {!track.clips.length&&!recordingTarget&&<span className="empty-lane-hint">{track.kind==='return'?'리턴 트랙 · 다른 트랙의 센드로 소리를 받습니다':track.kind==='audio'?'오디오 파일을 여기에 놓으세요':'MIDI 파일 놓기 · 더블 클릭하여 클립 만들기'}</span>}
          </div>
        </div>
        {showAutomation&&<AutomationLanes track={track} returnNames={returnNames} width={width} ppb={ppb} laneHeight={Math.round(Math.min(120,Math.max(44,h*.8)))} snapBeats={snapBeats} lengthBeats={project.lengthBeats} gridClass={ui.gridLines?'':'no-grid'} laneStyle={laneGrid}
          onEdit={(edit,label)=>latest.current.onAutomationEdit?.(track.id,edit,label)} onModeChange={mode=>latest.current.onAutomationMode?.(track.id,mode)} onSeek={beat=>latest.current.onSeek(beat)}/>}
        </Fragment>})}
        <div className={`tracks-empty-area${libraryOver===''?' library-drop':''}`} onDragOver={e=>{const role=draggedLibraryRole(e.dataTransfer);if(!props.onLibraryDrop||!role||role==='effect')return;e.preventDefault();e.stopPropagation();e.dataTransfer.dropEffect='copy';if(libraryOver!=='')setLibraryOver('')}} onDrop={e=>{if(!draggedLibraryRole(e.dataTransfer))return;const item=readLibraryDrag(e.dataTransfer);e.preventDefault();e.stopPropagation();setLibraryOver(null);if(!item)return;const lane=e.currentTarget.querySelector('.empty-lane');latest.current.onLibraryDrop?.(item,{beat:lane&&e.clientX>=lane.getBoundingClientRect().left?meters.barStart(laneBeat(lane,e.clientX)):undefined})}} title={`더블 클릭: ${focused?.kind==='audio'?'오디오':'소프트웨어 악기'} 트랙 추가 · 우클릭: 트랙 종류 선택`} onDoubleClick={e=>{if(!(e.target instanceof Element)||e.target.closest('button'))return;props.onNewTrack({sameAsFocused:true,afterId:null})}} onContextMenu={emptyAreaMenu}>
          <div className="empty-header"/><div className="empty-lane" style={{width,...laneGrid}}/>
        </div>
        {marquee&&<div className="marquee" style={{left:marquee.x,top:marquee.y,width:marquee.w,height:marquee.h}}/>}
        {trackDrop&&<div className="track-drop-indicator" style={{top:trackDrop.y-1}}/>}
        {alignmentBeat!==null&&<div className="region-alignment-guide" style={{left:headerWidth+alignmentBeat*ppb}} aria-hidden="true"><span>경계 맞춤</span></div>}
        <Playhead engine={engine} ppb={ppb} scrollRef={scrollRef} uiRef={playheadUi} expectedScroll={expectedScroll} markerRef={rulerPlayhead} scrubBeat={scrubBeat}/>
      </div>
    </div>
    <div className="header-resize-handle" role="separator" aria-orientation="vertical" aria-label="헤더 너비" title="드래그하여 헤더 너비 조절" onPointerDown={beginHeaderResize} onDoubleClick={()=>props.onUiChange({headerWidth:DEFAULT_HEADER_WIDTH})}/>
    </div>
    {fileOver&&<div className="drop-overlay"><Icon name="wave" size={32}/><strong>오디오·MIDI를 프로젝트에 추가합니다</strong><span>MIDI는 편집 가능한 음표로 가져옵니다</span></div>}
    {menu&&<ContextMenu x={menu.x} y={menu.y} items={menu.items} label={menu.label} trigger={menu.trigger} onClose={()=>setMenu(null)}/>}
  </div>
})

function Playhead({engine,ppb,scrollRef,uiRef,expectedScroll,markerRef,scrubBeat}:{engine:AudioEngine;ppb:number;scrollRef:React.RefObject<HTMLDivElement|null>;uiRef:React.RefObject<{catch:boolean;scrollInPlay:boolean;headerWidth:number}>;expectedScroll:React.RefObject<number|null>;markerRef:React.RefObject<HTMLDivElement|null>;scrubBeat:React.RefObject<number|null>}){
  const ref=useRef<HTMLDivElement>(null)
  useEffect(()=>{let raf=0,lastBeat=NaN,seeked=false;const frame=()=>{const s=engine.getSnapshot(),x=(scrubBeat.current??s.beat)*ppb;if(ref.current)ref.current.style.transform=`translateX(${x}px)`;if(markerRef.current)markerRef.current.style.transform=`translateX(${x}px)`
    // Catch: with "scroll in play" the playhead stays centred; otherwise the view flips when the playhead leaves it.
    // A seek (also one made during a gesture) catches once no gesture is active.
    if(Number.isFinite(lastBeat)&&s.beat!==lastBeat)seeked=true
    lastBeat=s.beat
    const scroll=scrollRef.current,ui=uiRef.current
    // Scrolled past the playhead: it would otherwise show through the empty header column below the last track.
    if(ref.current&&scroll)ref.current.style.visibility=x<scroll.scrollLeft-.5?'hidden':''
    if(scroll&&!document.querySelector('[data-daw-gesture]')){
      const visible=scroll.clientWidth-ui.headerWidth
      if(ui.catch&&(s.playing||seeked)&&visible>40){
        if(ui.scrollInPlay&&s.playing){const target=Math.max(0,x-visible*.5);if(Math.abs(scroll.scrollLeft-target)>=.5){expectedScroll.current=target;scroll.scrollLeft=target}}
        else if(x<scroll.scrollLeft||x>scroll.scrollLeft+visible-8){const target=Math.max(0,x);expectedScroll.current=target;scroll.scrollLeft=target}
      }
      seeked=false
    }
    raf=requestAnimationFrame(frame)};frame();return()=>cancelAnimationFrame(raf)},[engine,ppb,scrollRef,uiRef,expectedScroll,markerRef,scrubBeat])
  return <div className="playhead" ref={ref}><i/></div>
}
export function MiniMeter({engine,trackId,color='var(--meter-low)',vertical=false}:{engine:AudioEngine;trackId?:string;color?:string;vertical?:boolean}){
  const ref=useRef<HTMLCanvasElement>(null)
  const theme=useSyncExternalStore(subscribeTheme,getThemeSnapshot,getThemeSnapshot)
  useEffect(()=>{
    const canvas=ref.current;if(!canvas)return
    const styles=getComputedStyle(canvas),empty=styles.getPropertyValue('--meter-empty').trim(),high=styles.getPropertyValue('--meter-high').trim(),low=styles.color
    let raf=0,held=0,last=0
    const frame=(now:number)=>{
      if(now-last>33){
        last=now;const ctx=canvas.getContext('2d')
        if(ctx){
          const value=trackId?engine.getTrackLevel(trackId):engine.getMasterLevel();held=Math.max(value,held*.88)
          const fill=Math.min(1,Math.sqrt(held)*1.6)
          ctx.clearRect(0,0,canvas.width,canvas.height);ctx.fillStyle=empty;ctx.fillRect(0,0,canvas.width,canvas.height)
          ctx.fillStyle=held>.85?high:low
          if(vertical)ctx.fillRect(0,canvas.height*(1-fill),canvas.width,canvas.height*fill);else ctx.fillRect(0,0,canvas.width*fill,canvas.height)
        }
      }
      raf=requestAnimationFrame(frame)
    }
    raf=requestAnimationFrame(frame);return()=>cancelAnimationFrame(raf)
  },[engine,trackId,color,vertical,theme])
  return <canvas ref={ref} width={vertical?5:38} height={vertical?120:4} className={vertical?'meter-vertical':'mini-meter'} style={{color}} aria-label="실시간 오디오 레벨"/>
}
