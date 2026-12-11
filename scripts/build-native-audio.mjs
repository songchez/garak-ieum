import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { access, copyFile, mkdir, readFile, readdir, chmod, writeFile } from 'node:fs/promises'
import { availableParallelism, totalmem } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { nativeRepository as root, nativeCache, prepareNativeDependencies } from './native-dependencies.mjs'

const USAGE = 'Usage: native:build [--core-only] [--no-tests] [--dev]'

/** Cargo profile for `pnpm desktop:dev` / `native:build --dev`. Packaging and CI stay on release. */
export const NATIVE_DEV_PROFILE = 'dev-native'

/**
 * About 2 GiB per concurrent native job. CMake's Ninja/MSBuild jobs and cargo's rustc children
 * share the machine; release thin-LTO rustc is the heavy one. `GARAK_NATIVE_PARALLEL` overrides this.
 */
export const NATIVE_JOB_MEMORY_BYTES = 2 * 1024 * 1024 * 1024

export function nativeBuildParallelism({
  env = process.env,
  cores = availableParallelism(),
  totalMemory = totalmem(),
} = {}) {
  const raw = env.GARAK_NATIVE_PARALLEL
  if (raw !== undefined && raw !== '') {
    if (!/^[1-9][0-9]*$/.test(raw)) throw new Error('GARAK_NATIVE_PARALLEL must be a positive integer (cmake --parallel / CARGO_BUILD_JOBS).')
    return Number(raw)
  }
  const memoryJobs = Math.max(1, Math.floor(totalMemory / NATIVE_JOB_MEMORY_BYTES))
  return Math.max(1, Math.min(cores, memoryJobs))
}

/** CI sets GARAK_NATIVE_REUSE=1. `--dev` turns it on unless GARAK_NATIVE_REUSE=0. */
export function nativeReuseEnabled(dev, env = process.env) {
  const flag = env.GARAK_NATIVE_REUSE
  if (flag === '1') return true
  if (flag === '0') return false
  return Boolean(dev) && (flag === undefined || flag === '')
}

export function resolveNativeBuild(argv, env = process.env) {
  const args = argv.filter(arg => arg !== '--')
  if (!args.every(arg => ['--core-only', '--no-tests', '--dev'].includes(arg))) throw new Error(USAGE)
  const dev = args.includes('--dev')
  const rustProfile = dev ? NATIVE_DEV_PROFILE : 'release'
  // Release stays in build/native-work: desktop.yml and macos.yml cache that path.
  // The dev profile has its own tree so incremental artifacts and the CMake cache cannot mix.
  const workRelative = rustProfile === 'release' ? 'build/native-work' : `build/native-work-${rustProfile}`
  return {
    args,
    dev,
    coreOnly: args.includes('--core-only'),
    skipTests: args.includes('--no-tests'),
    rustProfile,
    workRelative,
    reuse: nativeReuseEnabled(dev, env),
    parallel: nativeBuildParallelism({ env }),
  }
}

/** Mixed into the input hash so a dev-native host is never reused as a release host. */
export function nativeBuildIdentity({ args, platform, arch, cmakeVersion, rustProfile, workRelative }) {
  return {
    args: [...args].sort(),
    platform,
    arch,
    cmake: cmakeVersion,
    rustProfile,
    work: workRelative,
  }
}

export function nativeStampMatches(saved, digest, rustProfile) {
  const lines = saved.split('\n')
  return lines[0] === digest && lines[1] === rustProfile
}

// CI validation builds set GARAK_NATIVE_REUSE=1 with a restored build/ cache. When every
// input of the native host is byte-identical to the cached build, its configure, compile,
// ctest and install are skipped. Release builds never set it and always build from scratch.
// `--dev` (pnpm desktop:dev) enables reuse unless GARAK_NATIVE_REUSE=0, and builds dev-native
// into a separate work directory. Pass `--no-tests` to skip ctest; the release path still runs it.
async function filesUnder(directory, skipDirectoryNames = []) {
  const skip = new Set(skipDirectoryNames)
  const entries = await readdir(directory, { withFileTypes: true })
  const nested = await Promise.all(entries.map(entry => {
    if (!entry.isDirectory()) return [path.join(directory, entry.name)]
    // `rust/target` holds cargo outputs. Hashing it would make a cache hit walk gigabytes
    // and would mix profile artifacts into the input identity.
    if (skip.has(entry.name)) return []
    return filesUnder(path.join(directory, entry.name), skipDirectoryNames)
  }))
  return nested.flat()
}
async function inputsDigest(selection, cmake) {
  const hash = createHash('sha256')
  hash.update(JSON.stringify(nativeBuildIdentity({
    args: selection.args,
    platform: process.platform,
    arch: process.arch,
    cmakeVersion: execFileSync(cmake, ['--version'], { encoding: 'utf8' }),
    rustProfile: selection.rustProfile,
    workRelative: selection.workRelative,
  })))
  const rustFiles = await filesUnder(path.join(root, 'rust'), ['target'])
  const files = [...await filesUnder(path.join(root, 'native')), ...rustFiles, path.join(root, 'scripts/build-native-audio.mjs'), path.join(root, 'scripts/native-dependencies.mjs')]
  for (const file of files.map(file => path.relative(root, file).split(path.sep).join('/')).sort()) {
    hash.update(file + '\0'); hash.update(await readFile(path.join(root, file))); hash.update('\0')
  }
  return hash.digest('hex')
}

/**
 * Release builds inherit the parent environment unchanged. Copying it and setting
 * CARGO_BUILD_JOBS made the Windows MSVC link of garak-ffi crash native-engine, while the
 * same commit's direct cmake build (no extra cargo env) passed. Dev builds opt into a
 * copied environment so incremental compilation stays on, and an explicit
 * GARAK_NATIVE_PARALLEL also caps cargo's jobs.
 * Returns null when the caller should inherit process.env.
 */
export function nativeCargoEnvironment(selection, base = process.env) {
  const capJobs = selection.dev || (base.GARAK_NATIVE_PARALLEL !== undefined && base.GARAK_NATIVE_PARALLEL !== '')
  if (!capJobs) return null
  const env = { ...base }
  if (!env.CARGO_BUILD_JOBS) env.CARGO_BUILD_JOBS = String(selection.parallel)
  // The dev-native profile sets incremental = true. Force it on so a leftover CARGO_INCREMENTAL=0
  // (rust.yml sets that for release builds) cannot turn the local loop back into a full rebuild.
  if (selection.dev) env.CARGO_INCREMENTAL = '1'
  return env
}

async function main() {
  const selection = resolveNativeBuild(process.argv.slice(2))
  const desktop = process.platform === 'win32' || process.platform === 'darwin'
  if (process.platform === 'darwin') assert.equal(process.arch, 'arm64', 'The macOS desktop engine supports native Apple Silicon only.')
  // Every build links the unified Rust render engine (rust/garak-ffi, docs/RUST_ENGINE.md 10): since 0.3.3 it renders
  // every track, so CMake builds it with cargo (scripts/setup-rust.ps1 / setup-rust.sh install the pinned toolchain).
  const cmake = process.env.CMAKE || 'cmake'
  const ctest = process.env.CTEST || (path.isAbsolute(cmake) ? path.join(path.dirname(cmake), process.platform === 'win32' ? 'ctest.exe' : 'ctest') : 'ctest')
  const build = path.join(root, selection.workRelative)
  const output = path.join(root, 'build/native-audio')
  const run = (command, values) => {
    const env = nativeCargoEnvironment(selection)
    execFileSync(command, values, { cwd: root, stdio: 'inherit', windowsHide: true, ...(env ? { env } : {}) })
  }
  const executable = process.platform === 'win32' ? 'garak-audio-host.exe' : 'garak-audio-host'
  const stamp = path.join(output, '.garak-native-inputs')
  const digest = await inputsDigest(selection, cmake)
  if (selection.reuse) {
    const saved = await readFile(stamp, 'utf8').catch(() => '')
    const reusable = nativeStampMatches(saved, digest, selection.rustProfile)
      && await access(path.join(output, executable)).then(() => true, () => false)
      && (selection.skipTests || await access(path.join(build, 'vst3-fixture-Release.txt')).then(() => true, () => false))
    if (reusable) {
      console.log(`Reusing the cached native audio host (${selection.rustProfile}): sources, scripts, options and CMake are unchanged (${digest.slice(0, 12)}).`)
      return
    }
    console.log(`Native host cache is missing or stale for profile ${selection.rustProfile}; building from source.`)
  }
  console.log(`Native audio host: profile ${selection.rustProfile}, work ${selection.workRelative}, parallel ${selection.parallel}${selection.skipTests ? ', CTest skipped' : ''}.`)
  const { paths, archives } = await prepareNativeDependencies(cmake)
  const { coreOnly } = selection
  const options = [
    '-S', path.join(root, 'native'), '-B', build, '-DCMAKE_BUILD_TYPE=Release',     '-DCMAKE_INSTALL_PREFIX=' + output,
    '-DGARAK_ENABLE_DEVICES=' + (desktop && !coreOnly ? 'ON' : 'OFF'),
    '-DGARAK_ENABLE_ASIO=' + (process.platform === 'win32' && !coreOnly ? 'ON' : 'OFF'),
    '-DGARAK_ENABLE_VST3=' + (coreOnly ? 'OFF' : 'ON'),
    '-DGARAK_DESKTOP_BUILD=' + (desktop && !coreOnly ? 'ON' : 'OFF'),
    '-DGARAK_BUILD_TESTS=ON',
    '-DGARAK_DEPENDENCY_CACHE=' + path.join(nativeCache, 'archives'),
    '-DGARAK_VST3_SDK_ROOT=' + paths.vst3sdk,
    '-DGARAK_MINIAUDIO_ROOT=' + paths.miniaudio,
    '-DGARAK_ASIO_SDK_ROOT=' + paths.asio,
    '-DGARAK_NLOHMANN_INCLUDE_DIR=' + path.join(paths.nlohmann, 'single_include'),
  ]
  // Omit the flag on the release path so CI configures the same way it did before this profile existed.
  // `dev` tells CMake to override release settings in this tree only. It is not a Cargo.toml profile.
  if (selection.dev) options.push('-DGARAK_RUST_PROFILE=dev')
  if (process.platform === 'darwin') options.push('-DCMAKE_OSX_ARCHITECTURES=arm64')
  if (process.platform === 'win32') options.push('-A', 'x64')
  run(cmake, options)
  run(cmake, ['--build', build, '--config', 'Release', '--parallel', String(selection.parallel)])
  if (!selection.skipTests) run(ctest, ['--test-dir', build, '-C', 'Release', '--output-on-failure'])
  run(cmake, ['--install', build, '--config', 'Release'])
  // The packaging boundary is explicit: only the host and notices belong in the app.
  // Test plugins, SDK sources and build directories are never installed as plugins.
  await mkdir(output, { recursive: true })
  await copyFile(path.join(build, 'bin', executable), path.join(output, executable))
  await chmod(path.join(output, executable), 0o755)
  const licenseRoot = path.join(output, 'licenses')
  for (const dependency of archives) {
    for (const relative of dependency.licenseFiles ?? []) {
      const target = path.join(licenseRoot, dependency.id, relative)
      await mkdir(path.dirname(target), { recursive: true })
      await copyFile(path.join(paths[dependency.id], relative), target)
    }
  }
  await copyFile(path.join(root, 'native/dependencies.lock.json'), path.join(licenseRoot, 'dependencies.lock.json'))
  if (process.platform === 'darwin') run('/usr/bin/codesign', ['--force', '--sign', '-', path.join(output, executable)])
  await writeFile(stamp, `${digest}\n${selection.rustProfile}\n`)
  const manifest = JSON.parse(await readFile(path.join(root, 'native/dependencies.lock.json'), 'utf8'))
  console.log('Built native audio host (' + selection.rustProfile + ') with ' + (coreOnly ? 'offline core only (not distributable)' : 'VST3 and ' + (desktop ? 'platform audio devices' : 'offline Linux test support')) + '; ' + manifest.dependencies.length + ' pinned source packages.')
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
if (isMain) await main()
