/** A finished take. Native recording fills this from the host's WAV file. */
export interface AudioRecordingResult {
  blob: Blob
  durationSeconds: number
  error: Error | null
}

export interface AudioRecordingCallbacks {
  onComplete(result: AudioRecordingResult): void
  onError?(error: Error): void
}
