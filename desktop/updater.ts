import { WINDOWS_UPDATE_ARGUMENT, type DesktopUpdateStatus } from './contracts.js'

/** How long after launch before the first update check. It must not delay the window. */
export const UPDATE_CHECK_DELAY_MS = 4_000

const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*))?$/

export interface UpdateFeed {
  autoDownload: boolean
  autoInstallOnAppQuit: boolean
  /**
   * GitHub provider only. When false, electron-updater 6 reads `/releases/latest`,
   * which skips prereleases. Preview builds must set this; their versions have no
   * SemVer prerelease suffix, so the library default stays false.
   */
  allowPrerelease: boolean
  /**
   * Leave unset. electron-updater treats a set channel as a SemVer prerelease
   * identifier (`0.3.9-preview.1`). Our preview tags are plain versions
   * (`v0.3.8`) published with GitHub `prerelease: true`. With this unset and
   * `allowPrerelease` set, a stable current version takes the first
   * `releases.atom` entry — including that preview — and downloads `latest.yml`
   * from its tag. Assigning `channel` also forces `allowDowngrade`.
   */
  channel?: string | null
  /** Must stay false. The channel setter turns this on; we never assign channel. */
  allowDowngrade?: boolean
  logger: { info?(message: string): void; warn?(message: string): void; error?(message: string): void; debug?(message: string): void } | null
  on(event: string, listener: (...args: unknown[]) => void): void
  removeListener?(event: string, listener: (...args: unknown[]) => void): void
  checkForUpdates(): Promise<unknown>
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void
  /** Present on electron-updater 7. Unsigned NSIS builds must leave it unset. */
  publisherName?: string | string[] | null
}

export interface UpdateController {
  status(): DesktopUpdateStatus
  check(): Promise<DesktopUpdateStatus>
  /** Remember that the user asked to restart. Does not quit or spawn an installer. */
  requestRestart(): boolean
  cancelRestart(): void
  readonly restartRequested: boolean
  /** Silent install and relaunch, only after the project save/close was approved. */
  installApproved(): boolean
  dispose(): void
}

const IDLE: DesktopUpdateStatus = { phase: 'idle', version: null, percent: null, message: null }

function reported(phase: DesktopUpdateStatus['phase'], version: string | null, percent: number | null, message: string | null = null): DesktopUpdateStatus {
  return { phase, version, percent, message }
}

export function updatesEnabled(input: { platform: string; packaged: boolean; smokeTest: boolean }): boolean {
  return input.platform === 'win32' && input.packaged && !input.smokeTest
}

/** Renderer argv flag. Empty unless this process should offer Windows updates. */
export function windowsUpdateArguments(input: { platform: string; packaged: boolean; smokeTest: boolean }): string[] {
  return updatesEnabled(input) ? [WINDOWS_UPDATE_ARGUMENT] : []
}

/**
 * A short reason safe to show in the renderer. URLs, paths, and tokens stay here.
 * Unknown failures get a generic retry line rather than the updater's raw text.
 */
export function updateErrorText(error: unknown): string {
  const raw = error instanceof Error ? error.message
    : typeof error === 'string' ? error
      : error && typeof error === 'object' && 'message' in error && typeof error.message === 'string' ? error.message
        : ''
  const text = raw.replace(/\s+/g, ' ').trim()
  if (/ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|ERR_INTERNET|ERR_NETWORK|ERR_NAME_NOT_RESOLVED|ERR_CONNECTION|getaddrinfo|offline|network/i.test(text)) {
    return '인터넷 연결을 확인해 주세요.'
  }
  if (/sha512|checksum|signature|digest mismatch/i.test(text)) return '업데이트 파일이 손상되었습니다.'
  if (/ENOSPC|no space|disk full/i.test(text)) return '디스크 공간을 확인해 주세요.'
  if (/EACCES|EPERM|permission denied/i.test(text)) return '업데이트 파일을 저장할 권한이 없습니다.'
  if (/404|No published versions|not found/i.test(text)) return '게시된 업데이트를 찾지 못했습니다.'
  if (/timeout|timed out/i.test(text)) return '업데이트 서버 응답이 없습니다.'
  return '잠시 후 다시 시도해 주세요.'
}

/** electron-updater 6 verifies Authenticode only when a publisher name is configured. */
export function assertUnsignedUpdateFeed(feed: { publisherName?: unknown }): void {
  if (feed.publisherName != null) throw new Error('Unsigned Windows updates cannot set publisherName.')
}

/**
 * Packaged Windows feed. Downloads in the background and installs on a normal
 * quit. Preview releases are included; the update channel stays unset so a
 * plain SemVer tag published as a GitHub prerelease is still found.
 */
export function configureWindowsUpdateFeed(feed: UpdateFeed): void {
  assertUnsignedUpdateFeed(feed)
  feed.autoDownload = true
  feed.autoInstallOnAppQuit = true
  feed.logger = null
  feed.allowPrerelease = true
}

export function displayVersion(value: unknown): string | null {
  return typeof value === 'string' && value.length <= 64 && VERSION.test(value) ? value : null
}

export function displayPercent(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  return Math.min(100, Math.max(0, Math.round(value * 10) / 10))
}

function scheduleStartupCheck(run: () => void): () => void {
  const timer = setTimeout(run, UPDATE_CHECK_DELAY_MS)
  if (typeof timer === 'object' && timer && 'unref' in timer) timer.unref()
  return () => clearTimeout(timer)
}

export function createUpdateController(feed: UpdateFeed | null, options: {
  onStatus?: (status: DesktopUpdateStatus) => void
  schedule?: (run: () => void) => () => void
} = {}): UpdateController {
  if (!feed) {
    return {
      status: () => IDLE,
      check: async () => IDLE,
      requestRestart: () => false,
      cancelRestart: () => {},
      get restartRequested() { return false },
      installApproved: () => false,
      dispose: () => {},
    }
  }
  configureWindowsUpdateFeed(feed)
  // An in-session restart happens only through installApproved. Quit installs
  // silently and does not relaunch.

  let status: DesktopUpdateStatus = IDLE
  let restartRequested = false
  let disposed = false
  let version: string | null = null
  const listeners: [string, (...args: unknown[]) => void][] = []

  function publish(next: DesktopUpdateStatus): void {
    if (disposed) return
    status = next
    options.onStatus?.(status)
  }
  function listen(event: string, listener: (...args: unknown[]) => void): void {
    feed!.on(event, listener)
    listeners.push([event, listener])
  }
  function versionOf(info: unknown): string | null {
    return displayVersion(info && typeof info === 'object' ? (info as { version?: unknown }).version : null)
  }

  listen('update-available', info => {
    const next = versionOf(info)
    if (!next) return
    version = next
    publish(reported('available', version, null))
  })
  listen('download-progress', progress => {
    const percent = displayPercent(progress && typeof progress === 'object' ? (progress as { percent?: unknown }).percent : null)
    publish(reported('downloading', version, percent))
  })
  listen('update-downloaded', info => {
    const next = versionOf(info)
    if (next) version = next
    publish(reported('downloaded', version, null))
  })
  listen('update-not-available', () => {
    if (status.phase === 'downloaded' || status.phase === 'downloading') return
    version = null
    publish(IDLE)
  })
  listen('error', error => {
    if (status.phase === 'downloaded') return
    publish(reported('error', null, null, updateErrorText(error)))
  })

  async function check(): Promise<DesktopUpdateStatus> {
    if (disposed) return status
    try { await feed!.checkForUpdates() }
    catch (error) {
      if (!disposed && status.phase !== 'downloaded') publish(reported('error', null, null, updateErrorText(error)))
    }
    return status
  }

  const cancelScheduled = (options.schedule ?? scheduleStartupCheck)(() => { void check() })

  return {
    status: () => status,
    check,
    requestRestart() {
      if (disposed || status.phase !== 'downloaded') return false
      restartRequested = true
      return true
    },
    cancelRestart() { restartRequested = false },
    get restartRequested() { return restartRequested },
    installApproved() {
      if (disposed || !restartRequested || status.phase !== 'downloaded') return false
      restartRequested = false
      try {
        feed!.quitAndInstall(true, true)
        return true
      } catch { return false }
    },
    dispose() {
      if (disposed) return
      disposed = true
      restartRequested = false
      cancelScheduled()
      for (const [event, listener] of listeners) feed!.removeListener?.(event, listener)
    },
  }
}

/** Load electron-updater only for a packaged Windows app. Other platforms never import it. */
export async function loadWindowsUpdateFeed(): Promise<UpdateFeed> {
  const imported = await import('electron-updater')
  const feed = imported.autoUpdater as UpdateFeed
  configureWindowsUpdateFeed(feed)
  return feed
}
