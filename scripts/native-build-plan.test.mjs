import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  NATIVE_DEV_PROFILE, NATIVE_JOB_MEMORY_BYTES, nativeBuildIdentity, nativeBuildParallelism, nativeCargoEnvironment, nativeReuseEnabled, nativeStampMatches, resolveNativeBuild,
} from './build-native-audio.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const GiB = 1024 * 1024 * 1024

describe('native build plan', () => {
  it('keeps the release path on release, with tests and no reuse', () => {
    const plan = resolveNativeBuild([], {})
    expect(plan).toMatchObject({
      dev: false,
      skipTests: false,
      rustProfile: 'release',
      workRelative: 'build/native-work',
      reuse: false,
    })
  })

  it('uses a separate dev-native tree and reuses it unless reuse is turned off', () => {
    const plan = resolveNativeBuild(['--dev', '--no-tests'], {})
    expect(plan).toMatchObject({
      dev: true,
      skipTests: true,
      rustProfile: NATIVE_DEV_PROFILE,
      workRelative: 'build/native-work-dev-native',
      reuse: true,
    })
    expect(resolveNativeBuild(['--dev'], { GARAK_NATIVE_REUSE: '0' }).reuse).toBe(false)
    expect(nativeReuseEnabled(false, { GARAK_NATIVE_REUSE: '1' })).toBe(true)
    expect(resolveNativeBuild(['--no-tests'], { GARAK_NATIVE_REUSE: '1' })).toMatchObject({
      rustProfile: 'release',
      workRelative: 'build/native-work',
      skipTests: true,
      reuse: true,
    })
  })

  it('refuses to treat a dev-native stamp as a release host', () => {
    const shared = { platform: 'linux', arch: 'x64', cmakeVersion: 'cmake version 3.28.3\n' }
    const release = nativeBuildIdentity({ args: [], rustProfile: 'release', workRelative: 'build/native-work', ...shared })
    const dev = nativeBuildIdentity({ args: ['--no-tests', '--dev'], rustProfile: NATIVE_DEV_PROFILE, workRelative: 'build/native-work-dev-native', ...shared })
    expect(release).not.toEqual(dev)
    expect(nativeBuildIdentity({ args: ['--dev', '--no-tests'], rustProfile: NATIVE_DEV_PROFILE, workRelative: 'build/native-work-dev-native', ...shared })).toEqual(dev)
    expect(nativeStampMatches('abc\ndev-native\n', 'abc', 'dev-native')).toBe(true)
    expect(nativeStampMatches('abc\nrelease\n', 'abc', 'dev-native')).toBe(false)
    expect(nativeStampMatches('abc\n', 'abc', 'release')).toBe(false)
  })

  it('sizes cmake jobs from cores and memory, with an env override', () => {
    expect(nativeBuildParallelism({ env: {}, cores: 4, totalMemory: 16 * GiB })).toBe(4)
    expect(nativeBuildParallelism({ env: {}, cores: 16, totalMemory: 32 * GiB })).toBe(16)
    expect(nativeBuildParallelism({ env: {}, cores: 32, totalMemory: 16 * GiB })).toBe(8)
    expect(nativeBuildParallelism({ env: {}, cores: 8, totalMemory: NATIVE_JOB_MEMORY_BYTES - 1 })).toBe(1)
    expect(nativeBuildParallelism({ env: { GARAK_NATIVE_PARALLEL: '12' }, cores: 2, totalMemory: 1 })).toBe(12)
    expect(() => nativeBuildParallelism({ env: { GARAK_NATIVE_PARALLEL: '0' }, cores: 4, totalMemory: 16 * GiB })).toThrow(/positive integer/)
    expect(() => resolveNativeBuild(['--fast'], {})).toThrow(/Usage/)
  })

  it('leaves the release cargo environment untouched', () => {
    expect(nativeCargoEnvironment({ dev: false, parallel: 4 }, {})).toBe(null)
    const dev = nativeCargoEnvironment({ dev: true, parallel: 8 }, {})
    expect(dev).toMatchObject({ CARGO_BUILD_JOBS: '8', CARGO_INCREMENTAL: '1' })
    expect(nativeCargoEnvironment({ dev: false, parallel: 3 }, { GARAK_NATIVE_PARALLEL: '3' })).toMatchObject({ CARGO_BUILD_JOBS: '3' })
    expect(nativeCargoEnvironment({ dev: false, parallel: 3 }, { GARAK_NATIVE_PARALLEL: '3', CARGO_BUILD_JOBS: '2' }).CARGO_BUILD_JOBS).toBe('2')
  })
})

describe('release scripts stay on the full build', () => {
  it('splits only the local dev loop away from wasm, licenses, release rust and ctest', async () => {
    const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'))
    const scripts = pkg.scripts
    expect(scripts.dev).toBe('vite --host 0.0.0.0')
    expect(scripts.build).toBe('pnpm licenses:prepare && node scripts/rust.mjs web-build && tsc -b && vite build')
    expect(scripts['build:desktop-dev']).toBe('tsc -b && vite build')
    expect(scripts['desktop:prepare']).toBe('pnpm run native:build && pnpm run build && pnpm run mcp:build && pnpm run desktop:compile')
    expect(scripts['desktop:prepare:dev']).toBe('node scripts/build-native-audio.mjs --dev --no-tests && pnpm run build:desktop-dev && pnpm run mcp:build && pnpm run desktop:compile')
    expect(scripts['desktop:dev']).toBe('pnpm run desktop:prepare:dev && install-electron && electron .')
    expect(scripts['desktop:pack']).toContain('pnpm run desktop:prepare &&')
    expect(scripts['desktop:build']).toContain('pnpm run desktop:prepare &&')
    expect(scripts['desktop:pack']).not.toContain('desktop:prepare:dev')
    expect(scripts['desktop:build']).not.toContain('desktop:prepare:dev')
    const mac = await readFile(path.join(root, 'scripts/desktop-build-macos.mjs'), 'utf8')
    expect(mac).toContain("['run', 'desktop:prepare']")
    expect(mac).not.toContain('desktop:prepare:dev')
  })

  it('leaves the release cargo profile in place and adds dev-native beside it', async () => {
    const cargo = await readFile(path.join(root, 'rust/Cargo.toml'), 'utf8')
    const release = cargo.slice(cargo.indexOf('[profile.release]'), cargo.indexOf('[profile.dev-native]'))
    expect(release).toContain('opt-level = 3')
    expect(release).toContain('lto = "thin"')
    expect(release).toContain('codegen-units = 1')
    expect(release).toContain('incremental = false')
    const devNative = cargo.slice(cargo.indexOf('[profile.dev-native]'), cargo.indexOf('[profile.wasm]'))
    expect(devNative).toContain('inherits = "release"')
    expect(devNative).toContain('opt-level = 2')
    expect(devNative).toContain('lto = false')
    expect(devNative).toContain('codegen-units = 16')
    expect(devNative).toContain('incremental = true')
    const cmake = await readFile(path.join(root, 'native/cmake/GarakRust.cmake'), 'utf8')
    expect(cmake).toContain('"${GARAK_CARGO}" build --locked -p garak-ffi --release --target ${garak_rust_target}')
    expect(cmake).toContain('CMAKE_BINARY_DIR}/rust-target')
    expect(cmake).toContain('--profile ${GARAK_RUST_PROFILE}')
  })
})
