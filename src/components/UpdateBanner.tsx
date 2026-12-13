import { useEffect, useState, useSyncExternalStore } from 'react'
import type { DesktopBridge, DesktopUpdateStatus } from '../../desktop/contracts'
import { getDesktopBridge } from '../platform/desktop'
import './UpdateBanner.css'

export type ManualUpdatePhase = 'idle' | 'checking' | 'current' | 'found' | 'error'

interface ManualSnapshot { phase: ManualUpdatePhase; generation: number }

let manualSnapshot: ManualSnapshot = { phase: 'idle', generation: 0 }
const manualListeners = new Set<() => void>()

export function getManualUpdateSnapshot(): ManualSnapshot { return manualSnapshot }

export function subscribeManualUpdate(listener: () => void): () => void {
  manualListeners.add(listener)
  return () => { manualListeners.delete(listener) }
}

function publishManual(phase: ManualUpdatePhase, bump: boolean): void {
  const generation = manualSnapshot.generation + (bump ? 1 : 0)
  if (manualSnapshot.phase === phase && manualSnapshot.generation === generation) return
  manualSnapshot = { phase, generation }
  for (const listener of manualListeners) listener()
}

/** Test hook. Production checks only move the snapshot forward. */
export function resetManualUpdatePrompt(): void {
  manualSnapshot = { phase: 'idle', generation: 0 }
  for (const listener of manualListeners) listener()
}

export function updatesMenuAvailable(desktop: Pick<DesktopBridge, 'platform' | 'updates'> | undefined = getDesktopBridge()): boolean {
  return desktop?.platform === 'win32' && desktop.updates?.supported === true
}

/** Help-menu check. Bumps the prompt generation so a dismissed banner can show again. */
export async function checkForUpdatesManually(): Promise<DesktopUpdateStatus | null> {
  const desktop = getDesktopBridge()
  if (!updatesMenuAvailable(desktop) || !desktop?.updates) return null
  publishManual('checking', true)
  try {
    const status = await desktop.updates.check()
    publishManual(status.phase === 'error' ? 'error' : status.phase === 'idle' ? 'current' : 'found', false)
    return status
  } catch {
    publishManual('error', false)
    return null
  }
}

export function updateBannerDismissKey(input: { generation: number; phase: ManualUpdatePhase; status: DesktopUpdateStatus; installFailed: boolean }): string {
  return `${input.generation}:${input.phase}:${input.status.phase}:${input.status.version ?? ''}:${input.status.message ?? ''}:${input.installFailed ? 1 : 0}`
}

export function updateBannerMessage(status: DesktopUpdateStatus): string | null {
  if (status.phase === 'downloading') {
    const percent = status.percent == null ? '' : ` · ${Math.round(status.percent)}%`
    return status.version ? `버전 ${status.version} 업데이트를 받는 중${percent}` : `업데이트를 받는 중${percent}`
  }
  if (status.phase === 'downloaded') return status.version ? `버전 ${status.version} 업데이트를 설치할 수 있습니다` : '업데이트를 설치할 수 있습니다'
  if (status.phase === 'available') return status.version ? `버전 ${status.version} 업데이트를 찾았습니다` : '새 업데이트를 찾았습니다'
  if (status.phase === 'error') {
    const reason = status.message?.trim()
    return reason ? `업데이트를 확인하지 못했습니다. ${reason}` : '업데이트를 확인하지 못했습니다.'
  }
  return null
}

export interface UpdateBannerModel {
  message: string | null
  /** Rounded 0–100 while a download is visible; null otherwise. */
  percent: number | null
  install: boolean
  tone: 'info' | 'error'
}

const INSTALL_FAILED = '업데이트를 설치하지 못했습니다. 다시 시도해 주세요.'
const CHECKING = '업데이트를 확인하는 중…'
const CURRENT = '최신 버전을 사용 중입니다.'

export function updateBannerModel(input: {
  status: DesktopUpdateStatus
  manual?: ManualUpdatePhase
  installFailed?: boolean
}): UpdateBannerModel {
  const manual = input.manual ?? 'idle'
  const empty: UpdateBannerModel = { message: null, percent: null, install: false, tone: 'info' }
  if (input.installFailed) {
    return { message: INSTALL_FAILED, percent: null, install: input.status.phase === 'downloaded', tone: 'error' }
  }
  if (manual === 'checking') return { message: CHECKING, percent: null, install: false, tone: 'info' }
  if (input.status.phase === 'error' || manual === 'error') {
    return { message: updateBannerMessage({ ...input.status, phase: 'error' }) ?? '업데이트를 확인하지 못했습니다.', percent: null, install: false, tone: 'error' }
  }
  if (input.status.phase === 'downloading') {
    const percent = input.status.percent == null ? null : Math.round(input.status.percent)
    return { message: updateBannerMessage(input.status), percent, install: false, tone: 'info' }
  }
  if (input.status.phase === 'downloaded') {
    return { message: updateBannerMessage(input.status), percent: null, install: true, tone: 'info' }
  }
  if (manual === 'current' || (manual === 'found' && input.status.phase === 'idle')) {
    return { message: CURRENT, percent: null, install: false, tone: 'info' }
  }
  if (manual === 'found' && input.status.phase === 'available') {
    return { message: updateBannerMessage(input.status), percent: null, install: false, tone: 'info' }
  }
  return empty
}

export function UpdateBannerView({ model, installing = false, onInstall, onDismiss }: {
  model: UpdateBannerModel
  installing?: boolean
  onInstall(): void
  onDismiss(): void
}) {
  if (!model.message) return null
  const alert = model.tone === 'error'
  return <div className={`update-banner${alert ? ' is-error' : ''}`} role={alert ? 'alert' : 'status'}>
    <span>{model.message}</span>
    {model.percent != null && <meter min={0} max={100} value={model.percent} aria-label="다운로드 진행률"/>}
    {model.install && <button type="button" className="update-banner-install" disabled={installing} onClick={onInstall}>재시작하여 업데이트</button>}
    <button type="button" className="update-banner-dismiss" onClick={onDismiss}>닫기</button>
  </div>
}

const INITIAL_STATUS: DesktopUpdateStatus = { phase: 'idle', version: null, percent: null, message: null }

/** Windows desktop only. Download progress, a ready install, errors, and a manual check. */
export function UpdateBanner() {
  const desktop = getDesktopBridge()
  const updates = desktop?.platform === 'win32' ? desktop.updates : undefined
  const prompt = useSyncExternalStore(subscribeManualUpdate, getManualUpdateSnapshot, getManualUpdateSnapshot)
  const [status, setStatus] = useState<DesktopUpdateStatus>(INITIAL_STATUS)
  const [dismissed, setDismissed] = useState<string | null>(null)
  const [installing, setInstalling] = useState(false)
  const [installFailed, setInstallFailed] = useState(false)
  useEffect(() => {
    if (!updates) return
    return updates.subscribe(setStatus)
  }, [updates])
  useEffect(() => subscribeManualUpdate(() => { setDismissed(null); setInstallFailed(false) }), [])
  if (!updates) return null
  const key = updateBannerDismissKey({ generation: prompt.generation, phase: prompt.phase, status, installFailed })
  if (dismissed === key) return null
  const model = updateBannerModel({ status, manual: prompt.phase, installFailed })
  return <UpdateBannerView model={model} installing={installing} onDismiss={() => setDismissed(key)} onInstall={() => {
    setInstalling(true)
    setInstallFailed(false)
    void updates.quitAndInstall().then(ok => { if (!ok) setInstallFailed(true) }).finally(() => setInstalling(false))
  }}/>
}
