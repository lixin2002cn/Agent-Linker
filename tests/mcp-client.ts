import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

// Never forward a fixture token to another host.
export async function mcpClient(base: string, token: string) {
  const url = new URL('/api/v1/mcp', base)
  if (!['localhost', '127.0.0.1'].includes(url.hostname)) throw new Error('Expected a local fixture')
  const client = new Client({ name: 'workspace-regression', version: '1' })
  try {
    await client.connect(
      new StreamableHTTPClientTransport(url, {
        requestInit: { headers: { Authorization: 'Bearer ' + token }, redirect: 'error' },
      }),
    )
    return client
  } catch (error) {
    await client.close()
    throw error
  }
}
