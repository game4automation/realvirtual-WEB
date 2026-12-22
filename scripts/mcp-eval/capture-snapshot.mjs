#!/usr/bin/env node
// Captures the tool list a client sees (MCP tools/list against CONNECT) into a snapshot file.
// Usage: node scripts/mcp-eval/capture-snapshot.mjs [--url http://127.0.0.1:5100/mcp] --out tests/fixtures/mcp-eval/tools-before.json [--note "..."]
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { listToolsHttp } from './mcp-client.mjs';

const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const url = opt('--url', 'http://127.0.0.1:5100/mcp');
const out = opt('--out');
if (!out) { console.error('--out required'); process.exit(2); }

const { serverInfo, tools } = await listToolsHttp(url);
const slim = tools.map((t) => ({ name: t.name, description: t.description ?? '', inputSchema: t.inputSchema ?? { type: 'object' }, ...(t.annotations ? { annotations: t.annotations } : {}) }));
const body = JSON.stringify(slim);
const snapshot = {
  _meta: {
    source: `live MCP tools/list against ${url}`,
    capturedAt: new Date().toISOString(),
    server: serverInfo,
    toolCount: slim.length,
    toolsSha256: createHash('sha256').update(body).digest('hex'),
    note: opt('--note', 'Viewer tab with AI control on was connected, so web_* browser tools are included.'),
  },
  tools: slim,
};
writeFileSync(out, JSON.stringify(snapshot, null, 1) + '\n');
console.log(`wrote ${out}: ${slim.length} tools, ${Buffer.byteLength(body)} bytes`);
