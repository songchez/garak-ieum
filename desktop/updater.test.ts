import { readFile } from 'node:fs/promises'
import { describe, expect, it, vi } from 'vitest'
import { UPDATE_CHECK_DELAY_MS, assertUnsignedUpdateFeed, createUpdateController, displayPercent, displayVersion, updatesEnabled, type UpdateFeed } from './updater'

function feed(patch: Partial<UpdateFeed> = {}): UpdateFeed & { emit(event: string, payload?: unknown): void; quitAndInstall: ReturnType<typeof vi.fn> } {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>()
  const value: UpdateFeed & { emit(event: string, payload?: unknown): void; quitAndInstall: ReturnType<typeof vi.fn> } = {
    autoDownload: false,
    autoInstallOnAppQuit: false,
    logger: console,
    on(event, listener) {
      const group = listeners.get(event) ?? new Set()
      group.add(listener)
      listeners.set(event, group)
    },
    removeListener(event, listener) { listeners.get(event)?.delete(listener) },
    checkForUpdates: vi.fn(async () => null),
    quitAndInstall: vi.fn(),
    emit(event, payload) { for (const listener of listeners.get(event) ?? []) listener(payload) },
    ...patch,
  }
  return value
}

describe('where automatic updates run', () => {
  it('runs only for a packaged Windows app outside smoke tests and dev mode', () => {
    expect(updatesEnabled({ platform: 'win32', packaged: true, smokeTest: false })).toBe(true)
    for (const input of [
      { platform: 'win32', packaged: false, smokeTest: false },
      { platform: 'win32', packaged: true, smokeTest: true },
      { platform: 'darwin', packaged: true, smokeTest: false },
      { platform: 'linux', packaged: true, smokeTest: false },
    ]) expect(updatesEnabled(input)).toBe(false)
  })

  it('rejects a publisher name so an unsigned installer is not failed by Authenticode checks', () => {
    expect(() => assertUnsignedUpdateFeed({})).not.toThrow()
    expect(() => assertUnsignedUpdateFeed({ publisherName: null })).not.toThrow()
    expect(() => assertUnsignedUpdateFeed({ publisherName: 'CN=Example' })).toThrow(/publisherName/)
  })

  it('pins electron-updater 6 and keeps Windows signature checks disabled in the builder config', async () => {
    const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as { dependencies: Record<string, string>; scripts: Record<string, string> }
    expect(pkg.dependencies['electron-updater']).toBe('6.8.11')
    expect(pkg.scripts['desktop:build']).toContain('--publish never')
    expect(pkg.scripts['desktop:pack']).toContain('--publish never')
    const builder = await readFile(new URL('../electron-builder.yml', import.meta.url), 'utf8')
    expect(builder).toMatch(/provider:\s*github/)
    expect(builder).toMatch(/owner:\s*songchez/)
    expect(builder).toMatch(/repo:\s*garak-ieum/)
    expect(builder).toMatch(/verifyUpdateCodeSignature:\s*false/)
    expect(builder).not.toMatch(/^\s*publisherName\s*:/m)
    expect(builder).toMatch(/mac:[\s\S]*?\n {2}publish:\s*null/)
    const mac = await readFile(new URL('../scripts/desktop-build-macos.mjs', import.meta.url), 'utf8')
    expect(mac).toContain("'--publish', 'never'")
  })
})

describe('update status', () => {
  it('keeps version and percent values the renderer is allowed to show', () => {
    expect(displayVersion('1.2.3')).toBe('1.2.3')
    expect(displayVersion('1.2.3-rc.1')).toBe('1.2.3-rc.1')
    for (const value of ['01.2.3', '../1.2.3', 'https://evil.example/1.2.3', '1.2.3+build', '']) expect(displayVersion(value)).toBeNull()
    expect(displayPercent(41.24)).toBe(41.2)
    expect(displayPercent(-4)).toBe(0)
    expect(displayPercent(140)).toBe(100)
    expect(displayPercent(Number.NaN)).toBeNull()
  })

  it('reports download progress and never restarts when the download finishes', async () => {
    const source = feed()
    const seen: string[] = []
    const controller = createUpdateController(source, { onStatus: status => { seen.push(status.phase) }, schedule: () => () => {} })
    expect(source.autoDownload).toBe(true)
    expect(source.autoInstallOnAppQuit).toBe(true)
    expect(source.logger).toBeNull()
    source.emit('update-available', { version: '1.2.4' })
    source.emit('download-progress', { percent: 42 })
    source.emit('update-downloaded', { version: '1.2.4' })
    expect(controller.status()).toEqual({ phase: 'downloaded', version: '1.2.4', percent: null })
    expect(seen).toEqual(['available', 'downloading', 'downloaded'])
    expect(source.quitAndInstall).not.toHaveBeenCalled()
    expect(controller.requestRestart()).toBe(true)
    expect(source.quitAndInstall).not.toHaveBeenCalled()
    expect(controller.installApproved()).toBe(true)
    expect(source.quitAndInstall).toHaveBeenCalledExactlyOnceWith(true, true)
    controller.dispose()
  })

  it('drops a restart request when the user keeps working', () => {
    const source = feed()
    const controller = createUpdateController(source, { schedule: () => () => {} })
    source.emit('update-downloaded', { version: '2.0.0' })
    expect(controller.requestRestart()).toBe(true)
    controller.cancelRestart()
    expect(controller.installApproved()).toBe(false)
    expect(controller.restartRequested).toBe(false)
    expect(source.quitAndInstall).not.toHaveBeenCalled()
    source.emit('update-available', { version: '../evil' })
    expect(controller.status()).toEqual({ phase: 'downloaded', version: '2.0.0', percent: null })
  })

  it('swallows offline and network failures without installing', async () => {
    const source = feed({ checkForUpdates: vi.fn(async () => { throw new Error('net::ERR_INTERNET_DISCONNECTED https://secret.example/token') }) })
    const controller = createUpdateController(source, { schedule: () => () => {} })
    await expect(controller.check()).resolves.toMatchObject({ phase: 'error', version: null })
    expect(JSON.stringify(controller.status())).not.toContain('secret.example')
    expect(source.quitAndInstall).not.toHaveBeenCalled()
    source.emit('update-downloaded', { version: '3.0.0' })
    source.emit('error', new Error('offline again'))
    expect(controller.status().phase).toBe('downloaded')
    controller.dispose()
  })

  it('checks once, shortly after startup, and skips the check when updates are disabled', async () => {
    vi.useFakeTimers()
    const source = feed()
    const controller = createUpdateController(source)
    expect(source.checkForUpdates).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(UPDATE_CHECK_DELAY_MS)
    expect(source.checkForUpdates).toHaveBeenCalledOnce()
    controller.dispose()
    await vi.advanceTimersByTimeAsync(UPDATE_CHECK_DELAY_MS)
    expect(source.checkForUpdates).toHaveBeenCalledOnce()
    const disabled = createUpdateController(null)
    await expect(disabled.check()).resolves.toEqual({ phase: 'idle', version: null, percent: null })
    expect(disabled.requestRestart()).toBe(false)
    expect(disabled.installApproved()).toBe(false)
    vi.useRealTimers()
  })
})
