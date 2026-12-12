import type { NativeAudioEngine } from '../audio/native/NativeAudioEngine'
import NativeAudioSettingsDialog, { type Tab } from './NativeAudioSettingsDialog'
import type { AudioSettings, SampleRate } from '../core/audioSettings'
import type { Project } from '../core/types'
import type { MidiInputService } from '../audio/MidiInput'

/** Settings tabs. The desktop dialog owns devices, channels, recording, plugins and appearance. */
export type SettingsTab = Tab

interface Props {
  engine: NativeAudioEngine
  settings: AudioSettings
  project: Project
  blockedReason: string | null
  onApply: (settings: AudioSettings, sampleRate: SampleRate) => Promise<{ persisted: boolean }>
  onClose: () => void
  initialTab?: SettingsTab
  midi?: MidiInputService | null
}

/** Audio settings for the desktop host. The browser device dialog was removed with the web engine. */
export default function AudioSettingsDialog(props: Props) {
  return <NativeAudioSettingsDialog {...props}/>
}
