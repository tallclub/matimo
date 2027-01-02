/**
 * ============================================================================
 * MCP HTTP HARDENING — Origin allowlist, body cap, HITL fail-loud (B6)
 * ============================================================================
 *
 * Starts a real Matimo MCP server over HTTP on loopback and shows:
 *   1. enableHITL: true with no onHITL handler refuses to start (fail loud,
 *      instead of silently denying quarantined calls);
 *   2. a browser Origin that is not allowlisted gets 403 — even on /health —
 *      so a malicious web page cannot drive this server (DNS rebinding);
 *   3. an allowlisted origin gets an exact CORS echo, never a wildcard;
 *   4. a POST body over maxBodyBytes gets 413;
 *   5. a non-browser client (no Origin) with the bearer token is unaffected.
 *
 * No API keys needed. Mirrors mcp_http_hardening_demo.py.
 *
 * Run: pnpm policy:mcp-http-hardening
 * ============================================================================
 */

import { MCPServer } from '@matimo/core';

const TOKEN = 'demo-token'; // demo only; real servers use MATIMO_MCP_TOKEN

async function main(): Promise<void> {
  console.log('1. enableHITL: true with no onHITL handler:');
  try {
    new MCPServer({ policyConfig: { enableHITL: true } });
    console.log('   UNEXPECTED: server constructed');
  } catch (error) {
    console.log(`   refused to start: ${error instanceof Error ? error.message : error}`);
  }

  const server = new MCPServer({
    transport: 'http',
    port: 0, // OS assigns a free port
    autoDiscover: false,
    mcpToken: TOKEN,
    policyConfig: { enableHITL: true },
    onHITL: async () => true,
    allowedOrigins: ['https://app.example.com'],
    maxBodyBytes: 64,
  });
  await server.start();
  try {
    const httpServer = (server as unknown as { httpServer: { address(): { port: number } | null } })
      .httpServer;
    const port = httpServer.address()!.port;
    const base = `http://127.0.0.1:${port}`;

    const health = await fetch(`${base}/health`);
    console.log(`2. non-browser GET /health (no Origin): ${health.status}`);

    const evil = await fetch(`${base}/health`, {
      headers: { Origin: 'https://evil.example.com' },
    });
    console.log(
      `3. evil Origin GET /health: ${evil.status} ` +
        `(CORS grant: ${evil.headers.get('access-control-allow-origin') ?? 'none'})`
    );

    const preflight = await fetch(`${base}/mcp`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://app.example.com' },
    });
    console.log(
      `4. allowlisted preflight: ${preflight.status}, ` +
        `Access-Control-Allow-Origin: ${preflight.headers.get('access-control-allow-origin')}`
    );

    const oversized = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
      body: 'x'.repeat(65),
    });
    console.log(`5. POST body over the 64-byte cap: ${oversized.status}`);
  } finally {
    await server.stop();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
