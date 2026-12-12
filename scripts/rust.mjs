#!/usr/bin/env node
// Daily Rust commands (docs/RUST.md): `pnpm rust:test | rust:build | rust:check`.
// Runs cargo inside rust/, where rust-toolchain.toml pins the toolchain.
// The desktop app renders through the native host (garak-audio-host + garak-ffi), not a WASM module.
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const workspace = path.join(root, 'rust')

function findCargo() {
  const exe = process.platform === 'win32' ? 'cargo.exe' : 'cargo'
  const home = process.env.CARGO_HOME || path.join(os.homedir(), '.cargo')
  const local = path.join(home, 'bin', exe)
  const probe = spawnSync('cargo', ['--version'], { stdio: 'ignore', shell: false })
  if (probe.status === 0) return 'cargo'
  if (existsSync(local)) return local
  return null
}

function cargoBinary() {
  const found = findCargo()
  if (found) return found
  console.error([
    'Rust is not installed. One command sets it up (about a minute):',
    process.platform === 'win32' ? '  powershell -ExecutionPolicy Bypass -File scripts/setup-rust.ps1' : '  sh scripts/setup-rust.sh',
    'The desktop app links garak-ffi, so native builds need it.',
  ].join('\n'))
  process.exit(1)
}

let cargo = null
function run(args) {
  cargo ??= cargoBinary()
  console.log(`$ cargo ${args.join(' ')}`)
  const result = spawnSync(cargo, args, { cwd: workspace, stdio: 'inherit', windowsHide: true })
  if (result.status !== 0) process.exit(result.status ?? 1)
}

const command = process.argv[2]
const extra = process.argv.slice(3)
switch (command) {
  case 'test': run(['test', '--workspace', ...extra]); break
  // Native staticlib for the C++ host (its CMake build does this itself).
  case 'build': run(['build', '-p', 'garak-ffi', '--release', ...extra]); break
  case 'check':
    run(['fmt', '--all', '--check'])
    run(['clippy', '--workspace', '--all-targets', '--', '-D', 'warnings'])
    break
  case 'fmt': run(['fmt', '--all']); break
  default:
    console.error('Usage: node scripts/rust.mjs <test|build|check|fmt> [cargo args]')
    process.exit(2)
}
