// @vitest-environment happy-dom
import { act } from 'react'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
import { createRoot, type Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DesktopUpdateStatus } from '../../desktop/contracts'
import { UpdateBanner, UpdateBannerView, checkForUpdatesManually, getManualUpdateSnapshot, resetManualUpdatePrompt, updateBannerDismissKey, updateBannerMessage, updateBannerModel, updatesMenuAvailable } from './UpdateBanner'

const status = (patch: Partial<DesktopUpdateStatus> = {}): DesktopUpdateStatus => ({ phase: 'idle', version: null, percent: null, message: null, ...patch })

function markup(model = updateBannerModel({ status: status() })) {
  return renderToStaticMarkup(<UpdateBannerView model={model} onInstall={() => {}} onDismiss={() => {}}/>)
}

afterEach(() => {
  resetManualUpdatePrompt()
  vi.unstubAllGlobals()
})

describe('Windows update banner', () => {
  it('shows download progress and the explicit restart action in Korean', () => {
    expect(updateBannerMessage(status({ phase: 'downloading', version: '1.2.4', percent: 41.2 }))).toBe('버전 1.2.4 업데이트를 받는 중 · 41%')
    expect(updateBannerMessage(status({ phase: 'downloaded', version: '1.2.4' }))).toBe('버전 1.2.4 업데이트를 설치할 수 있습니다')
    expect(updateBannerMessage(status({ phase: 'downloaded' }))).toBe('업데이트를 설치할 수 있습니다')
    expect(updateBannerMessage(status({ phase: 'available', version: '1.2.4' }))).toBe('버전 1.2.4 업데이트를 찾았습니다')
    expect(updateBannerMessage(status({ phase: 'error', message: '인터넷 연결을 확인해 주세요.' }))).toBe('업데이트를 확인하지 못했습니다. 인터넷 연결을 확인해 주세요.')
    expect(updateBannerMessage(status({ phase: 'idle' }))).toBeNull()
    const downloading = markup(updateBannerModel({ status: status({ phase: 'downloading', version: '1.2.4', percent: 41.2 }) }))
    expect(downloading).toContain('버전 1.2.4 업데이트를 받는 중 · 41%')
    expect(downloading).toContain('aria-label="다운로드 진행률"')
    expect(downloading).not.toContain('재시작하여 업데이트')
    const ready = markup(updateBannerModel({ status: status({ phase: 'downloaded', version: '1.2.4' }) }))
    expect(ready).toContain('재시작하여 업데이트')
    expect(ready).toContain('닫기')
    expect(markup(updateBannerModel({ status: status({ phase: 'available', version: '1.2.4' }) }))).toBe('')
    expect(markup(updateBannerModel({ status: status({ phase: 'available', version: '1.2.4' }), manual: 'found' }))).toContain('버전 1.2.4 업데이트를 찾았습니다')
  })

  it('surfaces check errors and a failed install without hiding the retry', () => {
    const error = markup(updateBannerModel({ status: status({ phase: 'error', message: '인터넷 연결을 확인해 주세요.' }) }))
    expect(error).toContain('role="alert"')
    expect(error).toContain('업데이트를 확인하지 못했습니다. 인터넷 연결을 확인해 주세요.')
    expect(error).toContain('is-error')
    expect(markup(updateBannerModel({ status: status({ phase: 'error', message: null }) }))).toContain('업데이트를 확인하지 못했습니다.')
    const failed = markup(updateBannerModel({ status: status({ phase: 'downloaded', version: '0.3.9' }), installFailed: true }))
    expect(failed).toContain('업데이트를 설치하지 못했습니다. 다시 시도해 주세요.')
    expect(failed).toContain('재시작하여 업데이트')
    expect(failed).toContain('role="alert"')
    expect(markup(updateBannerModel({ status: status(), manual: 'checking' }))).toContain('업데이트를 확인하는 중…')
    expect(markup(updateBannerModel({ status: status(), manual: 'current' }))).toContain('최신 버전을 사용 중입니다.')
  })

  it('offers a manual check only on a packaged Windows build and clears dismissal when it runs', async () => {
    expect(updatesMenuAvailable(undefined)).toBe(false)
    expect(updatesMenuAvailable({ platform: 'darwin', updates: { supported: true, subscribe: () => () => {}, check: async () => status(), quitAndInstall: async () => false } })).toBe(false)
    expect(updatesMenuAvailable({ platform: 'win32', updates: { supported: false, subscribe: () => () => {}, check: async () => status(), quitAndInstall: async () => false } })).toBe(false)
    const check = vi.fn(async () => status())
    const desktop = { platform: 'win32' as const, updates: { supported: true, subscribe: () => () => {}, check, quitAndInstall: async () => false } }
    expect(updatesMenuAvailable(desktop)).toBe(true)
    const dismissed = updateBannerDismissKey({ generation: 0, phase: 'idle', status: status({ phase: 'downloaded', version: '0.3.9' }), installFailed: false })
    vi.stubGlobal('window', { garakDesktop: { isDesktop: true, ...desktop } })
    await expect(checkForUpdatesManually()).resolves.toMatchObject({ phase: 'idle' })
    expect(check).toHaveBeenCalledOnce()
    expect(getManualUpdateSnapshot()).toEqual({ phase: 'current', generation: 1 })
    const next = updateBannerDismissKey({ generation: getManualUpdateSnapshot().generation, phase: 'current', status: status(), installFailed: false })
    expect(next).not.toBe(dismissed)
    await expect(checkForUpdatesManually()).resolves.toMatchObject({ phase: 'idle' })
    expect(getManualUpdateSnapshot().generation).toBe(2)
  })

  it('stays empty in the browser and on non-Windows desktops', () => {
    vi.stubGlobal('window', {})
    expect(renderToStaticMarkup(<UpdateBanner/>)).toBe('')
    vi.stubGlobal('window', { garakDesktop: { isDesktop: true, platform: 'darwin', updates: { supported: false, subscribe: () => () => {}, check: async () => status(), quitAndInstall: async () => false } } })
    expect(renderToStaticMarkup(<UpdateBanner/>)).toBe('')
  })

  it('tells the user when install returns false and shows a dismissed banner again after a manual check', async () => {
    const host = document.createElement('div')
    document.body.append(host)
    let root: Root | null = null
    const quitAndInstall = vi.fn(async () => false)
    let push: (next: DesktopUpdateStatus) => void = () => {}
    const check = vi.fn(async () => {
      const next = status()
      push(next)
      return next
    })
    vi.stubGlobal('window', {
      garakDesktop: {
        isDesktop: true, platform: 'win32',
        updates: {
          supported: true,
          subscribe: (callback: (next: DesktopUpdateStatus) => void) => {
            push = callback
            callback(status({ phase: 'downloaded', version: '0.3.9' }))
            return () => {}
          },
          check,
          quitAndInstall,
        },
      },
    })
    await act(async () => { root = createRoot(host); root.render(<UpdateBanner/>) })
    expect(host.textContent).toContain('버전 0.3.9 업데이트를 설치할 수 있습니다')
    const install = host.querySelector<HTMLButtonElement>('.update-banner-install')
    expect(install).not.toBeNull()
    await act(async () => { install!.click() })
    expect(quitAndInstall).toHaveBeenCalledOnce()
    expect(host.textContent).toContain('업데이트를 설치하지 못했습니다. 다시 시도해 주세요.')
    expect(host.querySelector('.update-banner-install')).not.toBeNull()
    await act(async () => { host.querySelector<HTMLButtonElement>('.update-banner-dismiss')!.click() })
    expect(host.textContent).toBe('')
    await act(async () => { await checkForUpdatesManually() })
    expect(check).toHaveBeenCalledOnce()
    expect(host.textContent).toContain('최신 버전을 사용 중입니다.')
    await act(async () => { root?.unmount() })
    host.remove()
  })
})
