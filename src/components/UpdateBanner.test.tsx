import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { DesktopUpdateStatus } from '../../desktop/contracts'
import { UpdateBanner, UpdateBannerView, updateBannerMessage } from './UpdateBanner'

const status = (patch: Partial<DesktopUpdateStatus>): DesktopUpdateStatus => ({ phase: 'idle', version: null, percent: null, ...patch })

describe('Windows update banner', () => {
  it('shows download progress and the explicit restart action in Korean', () => {
    expect(updateBannerMessage(status({ phase: 'downloading', version: '1.2.4', percent: 41.2 }))).toBe('버전 1.2.4 업데이트를 받는 중 · 41%')
    expect(updateBannerMessage(status({ phase: 'downloaded', version: '1.2.4' }))).toBe('버전 1.2.4 업데이트를 설치할 수 있습니다')
    expect(updateBannerMessage(status({ phase: 'downloaded' }))).toBe('업데이트를 설치할 수 있습니다')
    for (const phase of ['idle', 'available', 'error'] as const) expect(updateBannerMessage(status({ phase, version: '1.2.4' }))).toBeNull()
    const downloading = renderToStaticMarkup(<UpdateBannerView status={status({ phase: 'downloading', version: '1.2.4', percent: 41.2 })} onInstall={() => {}} onDismiss={() => {}}/>)
    expect(downloading).toContain('버전 1.2.4 업데이트를 받는 중 · 41%')
    expect(downloading).toContain('aria-label="다운로드 진행률"')
    expect(downloading).not.toContain('재시작하여 업데이트')
    const ready = renderToStaticMarkup(<UpdateBannerView status={status({ phase: 'downloaded', version: '1.2.4' })} onInstall={() => {}} onDismiss={() => {}}/>)
    expect(ready).toContain('재시작하여 업데이트')
    expect(ready).toContain('닫기')
    expect(renderToStaticMarkup(<UpdateBannerView status={status({ phase: 'error', version: '1.2.4' })} onInstall={() => {}} onDismiss={() => {}}/>)).toBe('')
  })

  it('stays empty in the browser and on non-Windows desktops', () => {
    vi.stubGlobal('window', {})
    expect(renderToStaticMarkup(<UpdateBanner/>)).toBe('')
    vi.stubGlobal('window', { garakDesktop: { isDesktop: true, platform: 'darwin', updates: { subscribe: () => () => {}, check: async () => status({}), quitAndInstall: async () => false } } })
    expect(renderToStaticMarkup(<UpdateBanner/>)).toBe('')
    vi.unstubAllGlobals()
  })
})
