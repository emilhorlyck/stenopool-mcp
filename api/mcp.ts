/**
 * MCP server for Stenopool over Streamable HTTP, for a Vercel Function on the Bun runtime.
 * Served at /api/mcp (and /mcp through the rewrite in vercel.json).
 *
 * Demo mode only, whatever the environment says: there is no authentication in front of
 * this endpoint and no per-person session store, so live mode must never run here.
 * Stateless: each request gets its own server and transport.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { Session } from '../src/session.ts';
import { INSTRUCTIONS, registerTools } from '../src/tools.ts';

async function handleMcp(request: Request): Promise<Response> {
  const session = new Session({ mode: 'demo' });
  const mcp = new McpServer({ name: 'stenopool-mcp', version: '0.1.0' }, { instructions: INSTRUCTIONS });
  registerTools(mcp, session);
  // No sessionIdGenerator: stateless mode.
  const transport = new WebStandardStreamableHTTPServerTransport({
    enableJsonResponse: true,
  });
  await mcp.connect(transport);
  try {
    return await transport.handleRequest(request);
  } finally {
    session.dispose();
    await mcp.close().catch(() => {});
  }
}

Bun.serve({
  port: Number(process.env.PORT ?? 3000),
  fetch(request) {
    const { pathname } = new URL(request.url);
    if (pathname === '/api/mcp' || pathname === '/mcp') return handleMcp(request);
    return Response.json({ name: 'stenopool-mcp', mode: 'demo', endpoint: '/mcp' });
  },
});
