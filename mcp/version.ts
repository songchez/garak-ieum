import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** package.json version, whether this file is running from src via Vitest or from dist-mcp. */
export function garakPackageVersion(): string {
  const require = createRequire(import.meta.url)
  let dir = dirname(fileURLToPath(import.meta.url))
  for (let depth = 0; depth < 8; depth += 1) {
    try {
      const pkg = require(join(dir, 'package.json')) as { name?: string; version?: string }
      if (pkg.name === 'garak-ieum' && typeof pkg.version === 'string' && pkg.version.length > 0) return pkg.version
    } catch { /* keep walking toward the repository root */ }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  throw new Error('가락이음 package.json 버전을 찾지 못했습니다.')
}
