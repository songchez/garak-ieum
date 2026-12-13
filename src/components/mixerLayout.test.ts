import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const root = join(dirname(fileURLToPath(import.meta.url)), '../..')
const read = (file: string) => readFile(join(root, file), 'utf8')

describe('mixer strip layout', () => {
  it('scrolls wrapped sends and shrinks the fader so the track name is not clipped', async () => {
    const styles = await read('src/styles.css')
    const inspector = await read('src/components/Inspector.css')
    expect(styles).toContain('.mixer-scroll{flex:1;min-width:0;min-height:0;display:flex;flex-direction:column;overflow-x:auto;overflow-y:hidden}')
    expect(styles).toContain('.mixer-row{')
    expect(styles).toContain('align-self:flex-start')
    expect(styles).toContain('min-height:24px')
    expect(inspector).toContain('.mixer .cstrip-sends{flex:0 1 auto;min-height:28px;max-height:min(120px,40%);overflow-x:hidden;overflow-y:auto;')
    expect(inspector).toContain('.cstrip .volume-slider--vertical .volume-track{width:6px;min-height:0;')
    expect(inspector).toContain('.mixer .cstrip-fader>.volume-slider--vertical{flex:1 1 auto;width:40px;height:auto;min-height:0}')
    expect(inspector).toContain('.mixer .cstrip-output{display:none}')
    expect(inspector).toContain('@container mixer (max-height:190px){.mixer .cstrip-pan,.mixer .cstrip-db{display:none}}')
    expect(inspector).toContain('@container mixer (max-height:160px){.mixer .cstrip-instrument{display:none}')
  })
})