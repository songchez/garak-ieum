import { useEffect, useState } from 'react'
import type { DesktopUpdateStatus } from '../../desktop/contracts'
import { getDesktopBridge } from '../platform/desktop'
import './UpdateBanner.css'

export function updateBannerMessage(status: DesktopUpdateStatus): string | null {
  if (status.phase === 'downloading') {
    const percent = status.percent == null ? '' : ` · ${Math.round(status.percent)}%`
    return status.version ? `버전 ${status.version} 업데이트를 받는 중${percent}` : `업데이트를 받는 중${percent}`
  }
  if (status.phase === 'downloaded') return status.version ? `버전 ${status.version} 업데이트를 설치할 수 있습니다` : '업데이트를 설치할 수 있습니다'
  return null
}

export function UpdateBannerView({ status, installing = false, onInstall, onDismiss }: {
  status: DesktopUpdateStatus
  installing?: boolean
  onInstall(): void
  onDismiss(): void
}) {
  const message = updateBannerMessage(status)
  if (!message) return null
  const percent = status.phase === 'downloading' && status.percent != null ? Math.round(status.percent) : null
  return <div className="update-banner" role="status">
    <span>{message}</span>
    {percent != null && <meter min={0} max={100} value={percent} aria-label="다운로드 진행률"/>}
    {status.phase === 'downloaded' && <button type="button" className="update-banner-install" disabled={installing} onClick={onInstall}>재시작하여 업데이트</button>}
    <button type="button" className="update-banner-dismiss" onClick={onDismiss}>닫기</button>
  </div>
}

/** Windows desktop only. Downloading and ready-to-install are the only visible states. */
export function UpdateBanner() {
  const desktop = getDesktopBridge()
  const updates = desktop?.platform === 'win32' ? desktop.updates : undefined
  const [status, setStatus] = useState<DesktopUpdateStatus>({ phase: 'idle', version: null, percent: null })
  const [dismissed, setDismissed] = useState<string | null>(null)
  const [installing, setInstalling] = useState(false)
  useEffect(() => {
    if (!updates) return
    return updates.subscribe(setStatus)
  }, [updates])
  if (!updates) return null
  const key = `${status.phase}:${status.version ?? ''}`
  if (dismissed === key) return null
  return <UpdateBannerView status={status} installing={installing} onDismiss={() => setDismissed(key)} onInstall={() => {
    setInstalling(true)
    void updates.quitAndInstall().finally(() => setInstalling(false))
  }}/>
}
