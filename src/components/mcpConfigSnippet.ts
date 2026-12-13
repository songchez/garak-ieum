/** Ready-to-paste mcpServers snippet for the current bridge address and connection key. */
export function mcpServersSnippet(input: { url: string; token: string }): string {
  let port: string | undefined
  try {
    const parsed = new URL(input.url)
    if (parsed.port) port = parsed.port
  } catch { /* the address field is validated on connect; the snippet still copies the token */ }
  const token = input.token.trim()
  return JSON.stringify({
    mcpServers: {
      'garak-ieum': {
        command: 'node',
        args: ['dist-mcp/mcp/server.js'],
        env: {
          GARAK_MCP_TOKEN: token || 'PASTE_THE_GENERATED_CONNECTION_KEY_HERE',
          ...(port ? { GARAK_MCP_PORT: port } : {}),
        },
      },
    },
  }, null, 2)
}
