// @vitest-environment happy-dom
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { bindTransportShortcuts, isTransportTextTarget } from './transportShortcuts'
import { shortcutScope } from './input'
import { musicalTypingSuppressed, transportDialogBlocks } from './auditionDialog'

function press(target: Element, key: string, code: string) {
  const event = new KeyboardEvent('keydown', { key, code, bubbles: true, cancelable: true })
  target.dispatchEvent(event)
  return event
}

afterEach(() => { document.body.replaceChildren() })

function studio() {
  document.body.innerHTML = `
    <div class="studio-app">
      <div data-audition-dialog="" role="dialog" aria-modal="true" id="editor">
        <div class="knob" tabindex="0">노브</div>
        <input class="rename" type="text" value="음색"/>
        <input class="number" type="number" value="3"/>
        <textarea class="notes"></textarea>
        <select class="patch"><option>A</option></select>
        <div class="editable" contenteditable="true"></div>
        <button type="button" class="save">저장</button>
        <input class="slider" type="range" value="1"/>
        <div class="rp-popover" role="dialog">
          <input class="search" type="text"/>
          <div class="option" role="option">프리셋</div>
        </div>
      </div>
      <div class="quantize" role="dialog"><button type="button">적용</button></div>
    </div>`
  const q = <T extends Element>(selector: string) => document.querySelector<T>(selector)!
  const settings = document.createElement('section')
  settings.className = 'modal'
  settings.setAttribute('role', 'dialog')
  settings.setAttribute('aria-modal', 'true')
  settings.innerHTML = '<button type="button" class="ok">확인</button><div class="body">설정</div>'
  return {
    knob: q('.knob'), rename: q<HTMLInputElement>('.rename'), number: q('.number'), notes: q('.notes'),
    patch: q('.patch'), editable: q('.editable'), save: q('.save'), slider: q('.slider'),
    search: q('.search'), option: q('.option'), settings, ok: settings.querySelector<HTMLButtonElement>('.ok')!,
    settingsBody: settings.querySelector<HTMLElement>('.body')!, quantize: q('.quantize'),
  }
}

describe('musical typing inside instrument editors', () => {
  it('plays from an audition dialog and still protects text, select, and contenteditable', () => {
    const ui = studio()
    expect(shortcutScope(ui.knob)).toBe('dialog')
    expect(musicalTypingSuppressed(ui.knob)).toBe(false)
    expect(musicalTypingSuppressed(ui.slider)).toBe(false)
    expect(musicalTypingSuppressed(ui.option)).toBe(false)
    expect(musicalTypingSuppressed(ui.save)).toBe(false)
    for (const field of [ui.rename, ui.number, ui.notes, ui.patch, ui.editable, ui.search]) {
      expect(musicalTypingSuppressed(field), field.className).toBe(true)
    }
    document.body.append(ui.settings)
    expect(musicalTypingSuppressed(ui.settingsBody)).toBe(true)
    expect(musicalTypingSuppressed(ui.ok)).toBe(true)
    expect(musicalTypingSuppressed(ui.knob)).toBe(false)
    ui.settings.remove()
    expect(musicalTypingSuppressed(ui.quantize)).toBe(true)
    expect(musicalTypingSuppressed(document.body)).toBe(false)
  })

  it('keeps Space for playback on knobs and gives it back to buttons and text fields', () => {
    const ui = studio()
    const run = vi.fn()
    const stop = bindTransportShortcuts(window, event => ({
      modalOpen: transportDialogBlocks(event.target),
      textEditing: isTransportTextTarget(event.target),
      enabled: true,
    }), run, { held: false })
    expect(transportDialogBlocks(ui.knob)).toBe(false)
    expect(transportDialogBlocks(ui.slider)).toBe(false)
    expect(press(ui.knob, ' ', 'Space').defaultPrevented).toBe(true)
    ui.knob.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', code: 'Space', bubbles: true, cancelable: true }))
    expect(run).toHaveBeenCalledExactlyOnceWith('playback')
    for (const field of [ui.rename, ui.number, ui.notes, ui.patch, ui.editable, ui.save, ui.search]) {
      run.mockClear()
      const event = press(field, ' ', 'Space')
      expect(event.defaultPrevented, field.className).toBe(false)
      expect(run, field.className).not.toHaveBeenCalled()
    }
    document.body.append(ui.settings)
    run.mockClear()
    expect(transportDialogBlocks(ui.knob)).toBe(true)
    expect(press(ui.knob, ' ', 'Space').defaultPrevented).toBe(false)
    expect(run).not.toHaveBeenCalled()
    ui.settings.remove()
    const blocking = document.createElement('dialog')
    blocking.open = true
    document.body.append(blocking)
    expect(transportDialogBlocks(ui.slider)).toBe(true)
    expect(press(ui.quantize, ' ', 'Space').defaultPrevented).toBe(false)
    stop()
  })

  it('marks device editors for audition and leaves file, render, and settings dialogs blocking', async () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), '../..')
    const read = (file: string) => readFile(join(root, file), 'utf8')
    for (const file of [
      'src/devices/wavetable-synth/WavetableSynth.tsx',
      'src/devices/vintage/ui/VintageEditor.tsx',
      'src/components/GuitarRig.tsx',
      'src/components/sigimsae/eq/EditorDialog.tsx',
      'src/components/sigimsae/dynamics/DynamicsEditor.tsx',
      'src/components/sigimsae/space/ui.tsx',
    ]) expect(await read(file), file).toContain('data-audition-dialog')
    for (const file of [
      'src/components/RenderDialogs.tsx',
      'src/components/NativeAudioSettingsDialog.tsx',
      'src/components/NewTracksDialog.tsx',
      'src/components/McpConnectionDialog.tsx',
      'src/components/InputRemapDialog.tsx',
    ]) expect(await read(file), file).not.toContain('data-audition-dialog')
    const hook = await read('src/components/useMidiPerformance.ts')
    const app = await read('src/App.tsx')
    expect(hook).toContain('musicalTypingSuppressed')
    expect(app).toContain('transportDialogBlocks')
  })
})