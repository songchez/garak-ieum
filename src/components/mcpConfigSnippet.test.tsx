import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { DawBridgeClient } from '../automation/bridgeClient'
import { DEFAULT_AI_EDITS_ALLOWED } from '../automation/protocol'
import McpConnectionDialog from './McpConnectionDialog'
import { mcpServersSnippet } from './mcpConfigSnippet'

describe('MCP connection config snippet', () => {
  it('fills the token and bridge port into a pasteable mcpServers document', () => {
    const text = mcpServersSnippet({ url: 'ws://127.0.0.1:47831/bridge', token: '  abcdefghijklmnopqrstuvwxyz012345  ' })
    expect(JSON.parse(text)).toEqual({
      mcpServers: {
        'garak-ieum': {
          command: 'node',
          args: ['dist-mcp/mcp/server.js'],
          env: { GARAK_MCP_TOKEN: 'abcdefghijklmnopqrstuvwxyz012345', GARAK_MCP_PORT: '47831' },
        },
      },
    })
    expect(mcpServersSnippet({ url: 'not a url', token: '' })).toContain('PASTE_THE_GENERATED_CONNECTION_KEY_HERE')
    expect(DEFAULT_AI_EDITS_ALLOWED).toBe(false)
  })

  it('shows a copy button and starts with AI edits unchecked', () => {
    const client = new DawBridgeClient(() => {})
    const markup = renderToStaticMarkup(<McpConnectionDialog client={client} instanceId="tab" projectName="곡" editsAllowed={false} onEditsAllowed={() => {}} onClose={() => {}} />)
    expect(markup).toContain('설정 JSON 복사')
    expect(markup).toContain('GARAK_MCP_TOKEN')
    expect(markup).toContain('AI 편집 허용')
    expect(markup).not.toContain('checked=""')
  })
})
