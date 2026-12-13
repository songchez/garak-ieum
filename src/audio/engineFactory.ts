import { getDesktopBridge } from '../platform/desktop'
import type { AudioSettings } from '../core/audioSettings'
import { NativeAudioEngine } from './native/NativeAudioEngine'
import type { NativeAudioBridge } from './native/contracts'

/**
 * The desktop app's only audio engine: garak-audio-host (C++ shell + Rust garak-ffi).
 * A missing preload or a page opened outside Electron fails closed. There is no browser renderer.
 */
export function createAudioEngine(settings: AudioSettings, desktop = getDesktopBridge()): NativeAudioEngine {
  if (desktop) {
    const bridge = (desktop as typeof desktop & { audio?: NativeAudioBridge }).audio
    return new NativeAudioEngine(bridge, desktop.platform, undefined, settings)
  }
  return new NativeAudioEngine(undefined, 'unavailable', undefined, settings)
}
