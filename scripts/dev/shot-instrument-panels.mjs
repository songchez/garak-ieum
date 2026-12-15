// Screenshots of the dev instrument gallery. Not part of the app build.
// Usage: node scripts/dev/shot-instrument-panels.mjs [baseUrl] [outDir]
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { chromium } from 'playwright'

const base = process.argv[2] ?? 'http://127.0.0.1:5173'
const outDir = process.argv[3] ?? 'instrument-panels'
await mkdir(outDir, { recursive: true })

const browser = await chromium.launch()
const page = await browser.newPage({ viewport: { width: 1680, height: 1200 }, deviceScaleFactor: 2 })
await page.goto(`${base}/instrument-gallery.html`, { waitUntil: 'networkidle' })
await page.locator('.ip-face').first().waitFor()

const shots = await page.locator('[data-shot]').evaluateAll(nodes => nodes.map(node => node.getAttribute('data-shot')).filter(Boolean))
const index = []
for (const id of shots) {
  const target = id.startsWith('editor-')
    ? page.locator(`[data-shot="${id}"]`)
    : page.locator(`[data-shot="${id}"] .dc-instrument`)
  const file = path.join(outDir, `${id}.png`)
  await target.screenshot({ path: file })
  index.push({ id, file })
}
await page.screenshot({ path: path.join(outDir, 'gallery.png'), fullPage: true })
await writeFile(path.join(outDir, 'index.json'), JSON.stringify(index, null, 2))
await browser.close()
console.log(`wrote ${index.length} panels to ${outDir}`)
