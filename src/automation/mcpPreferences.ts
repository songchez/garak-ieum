import { DEFAULT_BRIDGE_URL, isBridgeToken, validateBridgeUrl } from './protocol'

const STORAGE_KEY = 'garak-ieum:mcp-pairing'

export interface McpPreferences {
  /** Null until a pairing has been remembered on this device. */
  url: string | null
  token: string | null
  /** The last AI-edit checkbox. New devices start off. */
  editsAllowed: boolean
}

const empty: McpPreferences = { url: null, token: null, editsAllowed: false }

type KeyValueStore = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

function store(): KeyValueStore | undefined {
  try { return globalThis.localStorage } catch { return undefined }
}

/** A remembered pairing reconnects without pasting the key again. A bad record is ignored. */
export function loadMcpPreferences(storage: KeyValueStore | undefined = store()): McpPreferences {
  if (!storage) return { ...empty }
  try {
    const raw = JSON.parse(storage.getItem(STORAGE_KEY) ?? 'null') as unknown
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...empty }
    const record = raw as Record<string, unknown>
    const editsAllowed = record.editsAllowed === true
    let url: string | null = null
    let token: string | null = null
    if (typeof record.url === 'string' && isBridgeToken(record.token)) {
      try { url = validateBridgeUrl(record.url); token = record.token }
      catch { url = null; token = null }
    }
    return { url, token, editsAllowed }
  } catch {
    return { ...empty }
  }
}

export function saveMcpPreferences(preferences: McpPreferences, storage: KeyValueStore | undefined = store()): void {
  if (!storage) return
  const next: McpPreferences = {
    url: null,
    token: null,
    editsAllowed: preferences.editsAllowed === true,
  }
  if (preferences.url && preferences.token && isBridgeToken(preferences.token)) {
    try { next.url = validateBridgeUrl(preferences.url); next.token = preferences.token }
    catch { next.url = null; next.token = null }
  }
  storage.setItem(STORAGE_KEY, JSON.stringify(next))
}

/** Forget the key so the next launch does not reconnect. The edit checkbox stays. */
export function forgetMcpPairing(storage: KeyValueStore | undefined = store()): McpPreferences {
  const current = loadMcpPreferences(storage)
  const next = { url: null, token: null, editsAllowed: current.editsAllowed }
  saveMcpPreferences(next, storage)
  return next
}
