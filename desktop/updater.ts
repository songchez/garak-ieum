import type { DesktopUpdateStatus } from './contracts.js'

/** How long after launch before the first update check. It must not delay the window. */
export const UPDATE_CHECK_DELAY_MS = 4_000

const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*))?$/

export interface UpdateFeed {
  autoDownload: boolean
  autoInstallOnAppQuit: boolean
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

const IDLE: DesktopUpdateStatus = { phase: 'idle', version: null, percent: null }

export function updatesEnabled(input: { platform: string; packaged: boolean; smokeTest: boolean }): boolean {
  return input.platform === 'win32' && input.packaged && !input.smokeTest
}

/** electron-updater 6 verifies Authenticode only when a publisher name is configured. */
export function assertUnsignedUpdateFeed(feed: { publisherName?: unknown }): void {
  if (feed.publisherName != null) throw new Error('Unsigned Windows updates cannot set publisherName.')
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
  assertUnsignedUpdateFeed(feed)
  // Download in the background, and let electron-updater install on a normal quit
  // (silent, no relaunch). An in-session restart happens only through installApproved.
  feed.autoDownload = true
  feed.autoInstallOnAppQuit = true
  feed.logger = null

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
    publish({ phase: 'available', version, percent: null })
  })
  listen('download-progress', progress => {
    const percent = displayPercent(progress && typeof progress === 'object' ? (progress as { percent?: unknown }).percent : null)
    publish({ phase: 'downloading', version, percent })
  })
  listen('update-downloaded', info => {
    const next = versionOf(info)
    if (next) version = next
    publish({ phase: 'downloaded', version, percent: null })
  })
  listen('update-not-available', () => {
    if (status.phase === 'downloaded' || status.phase === 'downloading') return
    version = null
    publish(IDLE)
  })
  listen('error', () => {
    if (status.phase === 'downloaded') return
    publish({ phase: 'error', version: null, percent: null })
  })

  async function check(): Promise<DesktopUpdateStatus> {
    if (disposed) return status
    try { await feed!.checkForUpdates() }
    catch {
      if (!disposed && status.phase !== 'downloaded') publish({ phase: 'error', version: null, percent: null })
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
  assertUnsignedUpdateFeed(feed)
  return feed
}
