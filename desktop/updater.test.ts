import { readFile } from 'node:fs/promises'
import { describe, expect, it, vi } from 'vitest'
import { UPDATE_CHECK_DELAY_MS, assertUnsignedUpdateFeed, configureWindowsUpdateFeed, createUpdateController, displayPercent, displayVersion, updateErrorText, updatesEnabled, windowsUpdateArguments, type UpdateFeed } from './updater'

function feed(patch: Partial<UpdateFeed> = {}): UpdateFeed & { emit(event: string, payload?: unknown): void; quitAndInstall: ReturnType<typeof vi.fn> } {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>()
  const value: UpdateFeed & { emit(event: string, payload?: unknown): void; quitAndInstall: ReturnType<typeof vi.fn> } = {
    autoDownload: false,
    autoInstallOnAppQuit: false,
    allowPrerelease: false,
    channel: null,
    allowDowngrade: false,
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
  it('runs only for a packaged Windows app outside smoke tests and dev mode', async () => {
    expect(updatesEnabled({ platform: 'win32', packaged: true, smokeTest: false })).toBe(true)
    expect(windowsUpdateArguments({ platform: 'win32', packaged: true, smokeTest: false })).toEqual(['--garak-updates'])
    const preload = await readFile(new URL('./preload.cts', import.meta.url), 'utf8')
    expect(preload).toContain("process.argv.includes('--garak-updates')")
    const main = await readFile(new URL('./main.ts', import.meta.url), 'utf8')
    expect(main).toContain('windowsUpdateArguments(')
    for (const input of [
      { platform: 'win32', packaged: false, smokeTest: false },
      { platform: 'win32', packaged: true, smokeTest: true },
      { platform: 'darwin', packaged: true, smokeTest: false },
      { platform: 'linux', packaged: true, smokeTest: false },
    ]) {
      expect(updatesEnabled(input)).toBe(false)
      expect(windowsUpdateArguments(input)).toEqual([])
    }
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

describe('preview releases', () => {
  it('allows GitHub prereleases and does not set a channel or allow a downgrade', () => {
    const source = feed()
    configureWindowsUpdateFeed(source)
    expect(source.allowPrerelease).toBe(true)
    // A channel of "preview" or "latest" would skip plain tags such as v0.3.9.
    expect(source.channel).toBeNull()
    expect(source.allowDowngrade).toBe(false)
  })

  it('reads a plain SemVer preview tag from the release list when prereleases are allowed', async () => {
    const { GitHubProvider } = await import('electron-updater/out/providers/GitHubProvider.js') as {
      GitHubProvider: new (options: { owner: string; repo: string; provider: 'github' }, updater: object, runtime: { executor: { request(options: Record<string, unknown>): Promise<string> }; platform: string }) => {
        getLatestVersion(): Promise<{ version: string; path: string }>
      }
    }
    const atom = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <title>가락이음 0.3.9 Preview</title>
    <link rel="alternate" href="https://github.com/songchez/garak-ieum/releases/tag/v0.3.9"/>
    <content></content>
  </entry>
  <entry>
    <title>가락이음 0.3.0</title>
    <link rel="alternate" href="https://github.com/songchez/garak-ieum/releases/tag/v0.3.0"/>
    <content></content>
  </entry>
</feed>`
    const yml = (version: string) => `version: ${version}\nfiles:\n  - url: Garak-Ieum-Setup-${version}-x64.exe\n    sha512: AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=\n    size: 10\npath: Garak-Ieum-Setup-${version}-x64.exe\nsha512: AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=\nreleaseDate: '2026-12-12T00:00:00.000Z'\n`
    const requested: string[] = []
    function target(options: Record<string, unknown>): string {
      const href = typeof options.href === 'string' ? options.href : ''
      const path = typeof options.path === 'string' ? options.path : ''
      const hostname = typeof options.hostname === 'string' ? options.hostname : ''
      return href || `${hostname}${path}`
    }
    function provider(allowPrerelease: boolean, channel: string | null) {
      return new GitHubProvider(
        { provider: 'github', owner: 'songchez', repo: 'garak-ieum' },
        { allowPrerelease, channel, currentVersion: '0.3.8', fullChangelog: false },
        {
          platform: 'win32',
          executor: {
            async request(options) {
              const url = target(options)
              requested.push(url)
              if (url.includes('.atom')) return atom
              if (url.endsWith('/releases/latest') || url.includes('/releases/latest?')) return JSON.stringify({ tag_name: 'v0.3.0' })
              const version = url.includes('/v0.3.9/') ? '0.3.9' : '0.3.0'
              if (url.includes('latest.yml')) return yml(version)
              throw new Error(`unexpected updater request: ${url}`)
            },
          },
        },
      )
    }

    requested.length = 0
    const preview = await provider(true, null).getLatestVersion()
    expect(preview.version).toBe('0.3.9')
    expect(preview.path).toBe('Garak-Ieum-Setup-0.3.9-x64.exe')
    expect(requested.some(url => url.includes('releases.atom'))).toBe(true)
    expect(requested.some(url => url.includes('/download/v0.3.9/latest.yml'))).toBe(true)
    expect(requested.some(url => url.includes('/releases/latest'))).toBe(false)

    requested.length = 0
    const stableOnly = await provider(false, null).getLatestVersion()
    expect(stableOnly.version).toBe('0.3.0')
    expect(requested.some(url => url.includes('/releases/latest'))).toBe(true)
    expect(requested.some(url => url.includes('/download/v0.3.9/'))).toBe(false)

    await expect(provider(true, 'preview').getLatestVersion()).rejects.toThrow(/No published versions on GitHub/)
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
    expect(source.allowPrerelease).toBe(true)
    expect(source.channel).toBeNull()
    expect(source.allowDowngrade).toBe(false)
    expect(source.logger).toBeNull()
    source.emit('update-available', { version: '1.2.4' })
    source.emit('download-progress', { percent: 42 })
    source.emit('update-downloaded', { version: '1.2.4' })
    expect(controller.status()).toEqual({ phase: 'downloaded', version: '1.2.4', percent: null, message: null })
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
    expect(controller.status()).toEqual({ phase: 'downloaded', version: '2.0.0', percent: null, message: null })
  })

  it('swallows offline and network failures without installing', async () => {
    const source = feed({ checkForUpdates: vi.fn(async () => { throw new Error('net::ERR_INTERNET_DISCONNECTED https://secret.example/token') }) })
    const controller = createUpdateController(source, { schedule: () => () => {} })
    await expect(controller.check()).resolves.toEqual({ phase: 'error', version: null, percent: null, message: '인터넷 연결을 확인해 주세요.' })
    expect(JSON.stringify(controller.status())).not.toContain('secret.example')
    expect(JSON.stringify(controller.status())).not.toContain('ERR_INTERNET')
    expect(source.quitAndInstall).not.toHaveBeenCalled()
    source.emit('update-downloaded', { version: '3.0.0' })
    source.emit('error', new Error('offline again https://secret.example/token'))
    expect(controller.status()).toEqual({ phase: 'downloaded', version: '3.0.0', percent: null, message: null })
    controller.dispose()
  })

  it('keeps a readable error reason and drops urls, paths, and tokens', () => {
    expect(updateErrorText(new Error('net::ERR_INTERNET_DISCONNECTED https://secret.example/token'))).toBe('인터넷 연결을 확인해 주세요.')
    expect(updateErrorText(new Error('sha512 checksum mismatch for C:\\Users\\me\\update.exe'))).toBe('업데이트 파일이 손상되었습니다.')
    expect(updateErrorText(new Error('ENOSPC: no space left on device'))).toBe('디스크 공간을 확인해 주세요.')
    expect(updateErrorText({ message: 'No published versions on GitHub' })).toBe('게시된 업데이트를 찾지 못했습니다.')
    expect(updateErrorText(new Error('boom https://secret.example/token?key=abc'))).toBe('잠시 후 다시 시도해 주세요.')
    expect(updateErrorText(undefined)).toBe('잠시 후 다시 시도해 주세요.')
    for (const text of [
      updateErrorText(new Error('https://user:token@updates.example/path?sig=secret')),
      updateErrorText('EACCES: permission denied, open /tmp/secret-token'),
    ]) {
      expect(text).not.toMatch(/https?:|secret|token|\/tmp/i)
    }
    const source = feed()
    const controller = createUpdateController(source, { schedule: () => () => {} })
    source.emit('error', new Error('net::ERR_CONNECTION_RESET https://secret.example/latest.yml'))
    expect(controller.status()).toEqual({ phase: 'error', version: null, percent: null, message: '인터넷 연결을 확인해 주세요.' })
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
    await expect(disabled.check()).resolves.toEqual({ phase: 'idle', version: null, percent: null, message: null })
    expect(disabled.requestRestart()).toBe(false)
    expect(disabled.installApproved()).toBe(false)
    vi.useRealTimers()
  })
})
