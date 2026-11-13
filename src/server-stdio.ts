#!/usr/bin/env bun
/**
 * MCP server for Stenopool, stdio transport. stdout is the JSON-RPC channel.
 * Logs go to stderr only when STENOPOOL_MCP_LOG=1, and never include responses.
 *
 * STENOPOOL_MODE            demo (default) or live
 * STENOPOOL_API_URL         live: base URL of the Tidepool-style API
 * STENOPOOL_LOGIN_URL       live: URL that starts the patient MitID login
 * STENOPOOL_MITID_USERNAME  live: MitID username (or pass it to `login`)
 * STENOPOOL_SESSION_TOKEN   live: optional token from your own browser session
 * STENOPOOL_USER_ID         live: optional user id, if /auth/user isn't available
 * STENOPOOL_MCP_DIR         session dir (default ~/.config/stenopool-mcp)
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { Session } from './session.ts';
import { INSTRUCTIONS, registerTools } from './tools.ts';
import { silentLogger, stderrLogger } from './vendor/aula-auth/logger.ts';

const logger = process.env.STENOPOOL_MCP_LOG === '1' ? stderrLogger('stenopool-mcp') : silentLogger;

const session = new Session({
  mode: process.env.STENOPOOL_MODE === 'live' ? 'live' : 'demo',
  apiUrl: process.env.STENOPOOL_API_URL,
  loginUrl: process.env.STENOPOOL_LOGIN_URL,
  sessionToken: process.env.STENOPOOL_SESSION_TOKEN,
  userId: process.env.STENOPOOL_USER_ID,
  dir: process.env.STENOPOOL_MCP_DIR,
  logger,
});

const mcp = new McpServer({ name: 'stenopool-mcp', version: '0.1.0' }, { instructions: INSTRUCTIONS });
registerTools(mcp, session);
await mcp.connect(new StdioServerTransport());

let closing = false;
async function shutdown(): Promise<void> {
  if (closing) return;
  closing = true;
  session.dispose();
  await mcp.close().catch(() => {});
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
