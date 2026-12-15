import { describe, expect, it } from 'vitest'
import { forgetMcpPairing, loadMcpPreferences, saveMcpPreferences, type McpPreferences } from './mcpPreferences'

function memory() {
  const values = new Map<string, string>()
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value) },
    removeItem: (key: string) => { values.delete(key) },
  }
}

const token = 'a'.repeat(32)
const url = 'ws://127.0.0.1:47831/bridge'

describe('remembered MCP pairing', () => {
  it('starts with edits off and no key', () => {
    expect(loadMcpPreferences(memory())).toEqual({ url: null, token: null, editsAllowed: false })
  })

  it('remembers a local pairing and the edit checkbox, and drops the key on disconnect', () => {
    const storage = memory()
    const saved: McpPreferences = { url, token, editsAllowed: true }
    saveMcpPreferences(saved, storage)
    expect(loadMcpPreferences(storage)).toEqual(saved)
    saveMcpPreferences({ url: null, token: null, editsAllowed: false }, storage)
    expect(loadMcpPreferences(storage).editsAllowed).toBe(false)
    saveMcpPreferences(saved, storage)
    expect(forgetMcpPairing(storage)).toEqual({ url: null, token: null, editsAllowed: true })
    expect(loadMcpPreferences(storage).token).toBeNull()
  })

  it('ignores a remote address or a short key', () => {
    const storage = memory()
    saveMcpPreferences({ url: 'wss://example.com/bridge', token, editsAllowed: true }, storage)
    expect(loadMcpPreferences(storage)).toEqual({ url: null, token: null, editsAllowed: true })
    saveMcpPreferences({ url, token: 'short', editsAllowed: true }, storage)
    expect(loadMcpPreferences(storage).token).toBeNull()
  })
})
