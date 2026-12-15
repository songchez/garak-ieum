// @vitest-environment happy-dom
import { act, type ComponentProps } from 'react'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ProjectSummary } from '../core/storage'
import { ProjectLauncher } from './ProjectLauncher'

const project = (patch: Partial<ProjectSummary> = {}): ProjectSummary => ({
  id: 'song', name: '밤 산책', bpm: 92, trackCount: 4, lengthBeats: 32, beatsPerBar: 4,
  createdAt: 1_700_000_000_000, updatedAt: 1_700_000_100_000, ...patch,
})

function mount(props: Partial<ComponentProps<typeof ProjectLauncher>> = {}) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root: Root = createRoot(host)
  const onRename = vi.fn(async () => {})
  const onDuplicate = vi.fn(async () => {})
  const onDelete = vi.fn(async () => {})
  const render = (extra: Partial<ComponentProps<typeof ProjectLauncher>> = {}) => {
    act(() => {
      root.render(<ProjectLauncher projects={[project()]} loading={false} busy={false} onOpen={() => {}} onNew={() => {}} onImport={() => {}} onRetry={() => {}}
        onRename={onRename} onDuplicate={onDuplicate} onDelete={onDelete} {...props} {...extra}/>)
    })
  }
  render()
  return {
    host, onRename, onDuplicate, onDelete, render,
    unmount() { act(() => root.unmount()); host.remove() },
  }
}

afterEach(() => { document.body.innerHTML = '' })

describe('project launcher context menu', () => {
  it('does not offer bundled sample projects on an empty list', () => {
    const view = mount({ projects: [] })
    expect(document.body.textContent).toContain('저장한 프로젝트가 없습니다')
    expect(document.body.textContent).not.toContain('샘플 프로젝트')
    view.unmount()
  })

  it('renames, duplicates and deletes from the right-click menu, and asks before deleting', async () => {
    const view = mount()
    const tile = document.querySelector<HTMLButtonElement>('.pl-project-tile')!
    act(() => { tile.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 50 })) })
    const labels = [...document.querySelectorAll('.context-menu-item')].map(item => item.textContent)
    expect(labels).toEqual(expect.arrayContaining(['이름 바꾸기', '복제', '삭제']))
    const duplicate = [...document.querySelectorAll('button')].find(button => button.textContent === '복제')!
    act(() => { duplicate.click() })
    expect(view.onDuplicate).toHaveBeenCalledWith('song')

    act(() => { tile.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 50 })) })
    const remove = [...document.querySelectorAll('button')].find(button => button.textContent === '삭제')!
    act(() => { remove.click() })
    expect(document.body.textContent).toContain('프로젝트를 삭제할까요?')
    expect(view.onDelete).not.toHaveBeenCalled()
    const confirm = [...document.querySelectorAll('button')].find(button => button.textContent === '삭제' && button.closest('.pl-dialog'))!
    await act(async () => { confirm.click() })
    expect(view.onDelete).toHaveBeenCalledWith('song')

    act(() => { tile.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 12, clientY: 18 })) })
    const rename = [...document.querySelectorAll('button')].find(button => button.textContent === '이름 바꾸기')!
    act(() => { rename.click() })
    const input = document.querySelector<HTMLInputElement>('input[aria-label="프로젝트 이름"]')!
    expect(input.value).toBe('밤 산책')
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!
      setter.call(input, '새벽 산책')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const apply = [...document.querySelectorAll('button')].find(button => button.textContent === '바꾸기')!
    await act(async () => { apply.click() })
    expect(view.onRename).toHaveBeenCalledWith('song', '새벽 산책')
    view.unmount()
  })
})
