import { useEffect, useMemo, useRef, useState } from 'react'
import type { ProjectSummary } from '../core/storage'
import { Brand } from './Brand'
import ContextMenu, { type ContextMenuItem } from './ContextMenu'
import { Icon } from './Icon'
import { isDesktopApp } from '../platform/desktop'
import './ProjectLauncher.css'

export interface ProjectLauncherProps {
  projects: readonly ProjectSummary[]
  loading: boolean
  busy: boolean
  error?: string
  notice?: string
  onOpen(id: string): void
  onNew(): void
  onImport(): void
  onRetry(): void
  onRename(id: string, name: string): Promise<void> | void
  onDuplicate(id: string): Promise<void> | void
  onDelete(id: string): Promise<void> | void
}

type ChooserItem = {
  key: string
  name: string
  bpm: number
  trackCount: number
  lengthBeats: number
  beatsPerBar: number
  project: ProjectSummary
}

const normalizeSearch = (value: string) => value.normalize('NFKC').toLocaleLowerCase('ko-KR').trim()
const compactDate = new Intl.DateTimeFormat('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })
const fullDate = new Intl.DateTimeFormat('ko-KR', { dateStyle: 'long', timeStyle: 'short' })
const barCount = new Intl.NumberFormat('ko-KR', { maximumFractionDigits: 2 })
const barsText = (beats: number, beatsPerBar: number) => `${barCount.format(beats / beatsPerBar)}마디`

function durationText(beats: number, bpm: number): string {
  const seconds = Math.max(0, Math.round(beats * 60 / Math.max(1, bpm)))
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

function ProjectTime({ value, full = false }: { value: number; full?: boolean }) {
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return <span>저장일 정보 없음</span>
  return <time dateTime={date.toISOString()} title={fullDate.format(date)}>{(full ? fullDate : compactDate).format(date)}</time>
}

/** Saved summaries have no artwork; the tile is metadata only. */
function ProjectTile({ item, selected, disabled, onSelect, onOpen, onContextMenu }: {
  item: ChooserItem
  selected: boolean
  disabled: boolean
  onSelect(key: string): void
  onOpen(item: ChooserItem): void
  onContextMenu(item: ChooserItem, point: { x: number; y: number }): void
}) {
  return <li className="pl-project-cell">
    <button type="button" className={`pl-project-tile${selected ? ' is-selected' : ''}`} disabled={disabled}
      aria-pressed={selected} aria-label={`${item.name}, ${item.bpm} BPM, ${item.trackCount}트랙, ${barsText(item.lengthBeats, item.beatsPerBar)}, ${durationText(item.lengthBeats, item.bpm)}`}
      title={`${item.name} — 더블 클릭하거나 Enter를 눌러 열기 · 우클릭으로 이름 바꾸기, 복제, 삭제`}
      onFocus={() => onSelect(item.key)} onClick={() => onSelect(item.key)} onDoubleClick={() => onOpen(item)}
      onContextMenu={event => { event.preventDefault(); onContextMenu(item, { x: event.clientX, y: event.clientY }) }}
      onKeyDown={event => {
        if (event.key === 'Enter' && !event.nativeEvent.isComposing && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
          event.preventDefault()
          if (!event.repeat) onOpen(item)
        }
        if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
          event.preventDefault()
          const rect = event.currentTarget.getBoundingClientRect()
          onContextMenu(item, { x: rect.left + 16, y: rect.bottom - 8 })
        }
      }}>
      <span className="pl-tile-cover" aria-hidden="true"><span className="pl-document-mark"><Icon name="track" size={29}/></span>{selected && <span className="pl-tile-check"><Icon name="check" size={11}/></span>}</span>
      <strong className="pl-tile-name">{item.name}</strong>
      <span className="pl-tile-subtitle"><ProjectTime value={item.project.updatedAt}/> 수정</span>
      <span className="pl-tile-meta"><span>{item.bpm} <small>BPM</small></span><span>{item.trackCount}트랙</span></span>
      <span className="pl-tile-meta pl-tile-length"><span>{barsText(item.lengthBeats, item.beatsPerBar)}</span><span>{durationText(item.lengthBeats, item.bpm)}</span></span>
    </button>
  </li>
}

export function ProjectLauncher({ projects, loading, busy, error, notice, onOpen, onNew, onImport, onRetry, onRename, onDuplicate, onDelete }: ProjectLauncherProps) {
  const desktop = isDesktopApp()
  const [search, setSearch] = useState('')
  const [selectedKey, setSelectedKey] = useState<string | null>(null)
  const [detailsOpen, setDetailsOpen] = useState(false)
  const [menu, setMenu] = useState<{ x: number; y: number; item: ChooserItem } | null>(null)
  const [prompt, setPrompt] = useState<{ kind: 'rename' | 'delete'; item: ChooserItem } | null>(null)
  const [draftName, setDraftName] = useState('')
  const [promptError, setPromptError] = useState('')
  const nameInput = useRef<HTMLInputElement>(null)
  const locked = loading || busy
  const items = useMemo<ChooserItem[]>(() => [...projects].sort((a, b) => b.updatedAt - a.updatedAt).map(project => ({
    key: `project:${project.id}`, name: project.name, bpm: project.bpm,
    trackCount: project.trackCount, lengthBeats: project.lengthBeats, beatsPerBar: project.beatsPerBar ?? 4, project,
  })), [projects])
  const query = normalizeSearch(search)
  const filtered = useMemo(() => items.filter(item => !query || normalizeSearch(item.name).includes(query)), [items, query])
  const selected = filtered.find(item => item.key === selectedKey)

  useEffect(() => { if (prompt?.kind === 'rename') nameInput.current?.focus() }, [prompt])

  function changeSearch(value: string) {
    setSearch(value)
    setSelectedKey(null)
  }

  function openItem(item: ChooserItem | undefined) {
    if (locked || !item || !filtered.some(visible => visible.key === item.key)) return
    onOpen(item.project.id)
  }

  function openMenu(item: ChooserItem, point: { x: number; y: number }) {
    if (locked) return
    setSelectedKey(item.key)
    setMenu({ x: point.x, y: point.y, item })
  }

  function menuItems(item: ChooserItem): ContextMenuItem[] {
    return [
      { label: '이름 바꾸기', icon: 'rename', onSelect: () => { setDraftName(item.name); setPromptError(''); setPrompt({ kind: 'rename', item }) } },
      { label: '복제', icon: 'copy', onSelect: () => { void onDuplicate(item.project.id) } },
      { type: 'separator' },
      { label: '삭제', icon: 'trash', danger: true, onSelect: () => { setPromptError(''); setPrompt({ kind: 'delete', item }) } },
    ]
  }

  async function submitPrompt() {
    if (!prompt || busy) return
    setPromptError('')
    try {
      if (prompt.kind === 'rename') await onRename(prompt.item.project.id, draftName)
      else await onDelete(prompt.item.project.id)
      setPrompt(null)
    } catch (value) {
      setPromptError(value instanceof Error ? value.message : '작업을 완료하지 못했습니다.')
    }
  }

  return <div className="project-launcher">
    <header className="pl-topbar"><div className="pl-topbar-inner"><div className="pl-brand">{!desktop && <Brand/>}<span className="pl-nav-label">프로젝트</span></div><span className="pl-local-badge"><Icon name="folder" size={13}/>{desktop ? '이 컴퓨터의 작업실' : '이 브라우저의 작업실'}</span></div></header>
    <main className="pl-main" aria-labelledby="pl-title">
      <section className="pl-chooser" aria-label="프로젝트 선택">
        <aside className="pl-sidebar">
          <h1 id="pl-title" tabIndex={-1}>프로젝트 선택</h1>
          <nav className="pl-categories" aria-label="프로젝트 분류">
            <button type="button" className="pl-category" aria-pressed="true" disabled={busy}><Icon name="folder" size={16}/><span>내 프로젝트</span><small>{projects.length}</small></button>
          </nav>
          <p className="pl-keyboard-hint"><Icon name="keyboard" size={15}/><span>클릭하여 선택<br/>더블 클릭 또는 Enter로 열기<br/>우클릭으로 이름 바꾸기, 복제, 삭제</span></p>
        </aside>
        <div className="pl-browser">
          <header className="pl-browser-header">
            <div className="pl-browser-heading"><h2 id="pl-category-title">내 프로젝트<span>{query ? `${filtered.length} / ${items.length}` : items.length}</span></h2><p>최근 수정한 순서로 표시합니다.</p></div>
            <div className="pl-search"><Icon name="search" size={14}/><input type="search" aria-label="내 프로젝트 이름 검색" value={search} onChange={event => changeSearch(event.target.value)} placeholder="프로젝트 이름 검색" disabled={busy} autoComplete="off"/>{search && <button type="button" onClick={() => changeSearch('')} aria-label="검색어 지우기" disabled={busy}><Icon name="close" size={13}/></button>}</div>
          </header>
          <div className="pl-browser-content" aria-busy={loading || busy}>
            {busy && <div className="pl-notice" role="status"><span className="pl-spinner" aria-hidden="true"/><span>프로젝트를 준비하고 있습니다.</span></div>}
            {notice && <div className="pl-notice" role="status"><Icon name="info" size={15}/><p data-selectable-text="">{notice}</p></div>}
            {error && <div className="pl-error" role="alert"><Icon name="info" size={16}/><div><strong>작업을 완료하지 못했습니다</strong><p data-selectable-text="" tabIndex={0}>{error}</p><small>저장된 작업을 보존한 상태로 다시 확인할 수 있습니다.</small></div><button type="button" className="pl-button" onClick={onRetry} disabled={locked}><Icon name="refresh" size={13}/>다시 시도</button></div>}
            {loading && !projects.length ? <div className="pl-empty" role="status"><span className="pl-spinner" aria-hidden="true"/><strong>저장한 프로젝트를 불러오고 있습니다</strong><p>{desktop ? '이 컴퓨터에 보관된 작업을 확인합니다.' : '이 브라우저에 보관된 작업을 확인합니다.'}</p></div>
              : error && !projects.length ? <div className="pl-empty"><Icon name="folder" size={26}/><strong>프로젝트 목록을 확인할 수 없습니다</strong><p>위의 안내를 확인한 뒤 다시 시도해 주세요.</p></div>
              : !items.length ? <div className="pl-empty"><Icon name="file-plus" size={28}/><strong>저장한 프로젝트가 없습니다</strong><p>빈 프로젝트로 첫 곡을 시작해 보세요.</p></div>
              : !filtered.length ? <div className="pl-empty"><Icon name="search" size={25}/><strong>찾는 프로젝트가 없습니다</strong><p>다른 이름으로 검색해 보세요.</p><button type="button" className="pl-button" onClick={() => changeSearch('')} disabled={busy}>전체 내 프로젝트 보기</button></div>
              : <ul className="pl-project-grid" aria-labelledby="pl-category-title">{filtered.map(item => <ProjectTile key={item.key} item={item} selected={item.key === selected?.key} disabled={locked} onSelect={setSelectedKey} onOpen={openItem} onContextMenu={openMenu}/>)}</ul>}
          </div>
          <section className="pl-selection" aria-label="선택한 프로젝트 정보">
            <div className="pl-selection-summary">
              <div className="pl-selection-caption" aria-live="polite" aria-atomic="true"><strong title={selected?.name}>{selected?.name ?? '프로젝트를 선택하세요'}</strong><span>{selected ? '저장한 작업을 이어서 편집합니다. 우클릭하면 이름 바꾸기, 복제, 삭제를 고를 수 있습니다.' : '목록에서 선택한 뒤 아래 열기 버튼을 누르세요.'}</span></div>
              <button type="button" className="pl-details-toggle" aria-expanded={Boolean(selected && detailsOpen)} aria-controls="pl-selection-details" disabled={!selected || busy} onClick={() => setDetailsOpen(value => !value)}>상세 정보<Icon name="chevron" size={14}/></button>
            </div>
            <div id="pl-selection-details" className="pl-selection-details" hidden={!selected || !detailsOpen} data-selectable-text="" tabIndex={selected && detailsOpen ? 0 : -1}>
              {selected && <><dl className="pl-detail-values"><div><dt>템포</dt><dd>{selected.bpm} BPM</dd></div><div><dt>트랙</dt><dd>{selected.trackCount}트랙</dd></div><div><dt>마디</dt><dd>{barsText(selected.lengthBeats, selected.beatsPerBar)}</dd></div><div><dt>길이</dt><dd>{durationText(selected.lengthBeats, selected.bpm)}</dd></div></dl>
                <dl className="pl-detail-notes"><div><dt>만든 날짜</dt><dd><ProjectTime value={selected.project.createdAt} full/></dd></div><div><dt>최근 수정</dt><dd><ProjectTime value={selected.project.updatedAt} full/></dd></div></dl>
              </>}
            </div>
          </section>
        </div>
        <footer className="pl-actions"><div className="pl-secondary-actions"><button type="button" className="pl-button" disabled={locked} onClick={onImport}><Icon name="folder" size={15}/><span>.garak 불러오기</span></button><button type="button" className="pl-button" disabled={locked} onClick={onNew}><Icon name="plus" size={16}/><span>새 빈 프로젝트</span></button></div><button type="button" className="pl-button pl-button--primary pl-open-button" disabled={locked || !selected} onClick={() => openItem(selected)} aria-label={selected ? `${selected.name}, 열기` : '선택한 프로젝트 열기'}>열기<Icon name="right" size={15}/></button></footer>
      </section>
      <p className="pl-local-note"><Icon name="info" size={12}/><span>{desktop ? '프로젝트와 원본 음원은 이 컴퓨터에 저장됩니다. 다른 기기로 옮길 때는 .garak 파일을 사용하세요.' : '프로젝트 주소는 이 브라우저에 저장된 작업을 엽니다. 다른 기기로 옮길 때는 .garak 파일을 사용하세요.'}</span></p>
    </main>
    {menu && <ContextMenu x={menu.x} y={menu.y} items={menuItems(menu.item)} label={`${menu.item.name} 메뉴`} onClose={() => setMenu(null)}/>}
    {prompt && <div className="pl-dialog-backdrop"><form className="pl-dialog" role="dialog" aria-modal="true" aria-labelledby="pl-dialog-title" onSubmit={event => { event.preventDefault(); void submitPrompt() }}
      onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); setPrompt(null) } }}>
      <h2 id="pl-dialog-title">{prompt.kind === 'rename' ? '프로젝트 이름 바꾸기' : '프로젝트를 삭제할까요?'}</h2>
      {prompt.kind === 'rename'
        ? <label className="pl-dialog-field"><span>이름</span><input ref={nameInput} value={draftName} maxLength={512} onChange={event => setDraftName(event.target.value)} aria-label="프로젝트 이름"/></label>
        : <p>「{prompt.item.name}」을 이 컴퓨터에서 삭제합니다. 삭제한 프로젝트는 되돌릴 수 없습니다.</p>}
      {promptError && <p className="pl-dialog-error" role="alert">{promptError}</p>}
      <div className="pl-dialog-actions">
        <button type="button" className="pl-button" disabled={busy} onClick={() => setPrompt(null)}>취소</button>
        <button type="submit" className={`pl-button ${prompt.kind === 'delete' ? 'pl-button--danger' : 'pl-button--primary'}`} disabled={busy}>{prompt.kind === 'rename' ? '바꾸기' : '삭제'}</button>
      </div>
    </form></div>}
  </div>
}

export default ProjectLauncher
