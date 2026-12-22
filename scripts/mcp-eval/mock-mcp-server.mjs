#!/usr/bin/env node
// Mock MCP server (stdio, newline-delimited JSON-RPC, no dependencies).
// Serves exactly the tools of a snapshot file, executes NOTHING, logs every tools/call as JSONL.
//   RV_EVAL_SNAPSHOT  snapshot file (or first CLI argument)
//   RV_EVAL_CALL_LOG  JSONL file the calls are appended to
import { readFileSync, appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const snapPath = process.argv[2] || process.env.RV_EVAL_SNAPSHOT;
const logPath = process.env.RV_EVAL_CALL_LOG;
if (!snapPath) { console.error('snapshot path missing'); process.exit(2); }
const snap = JSON.parse(readFileSync(snapPath, 'utf8'));
const tools = (Array.isArray(snap) ? snap : snap.tools).map((t) => ({
  name: t.name, description: t.description, inputSchema: t.inputSchema, ...(t.annotations ? { annotations: t.annotations } : {}),
}));
const names = new Set(tools.map((t) => t.name));

const send = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let m; try { m = JSON.parse(line); } catch { return; }
  const { id, method, params } = m;
  if (id === undefined) return; // notification
  if (method === 'initialize') {
    return send({ jsonrpc: '2.0', id, result: { protocolVersion: params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'rv-eval-mock', version: '1' } } });
  }
  if (method === 'tools/list') return send({ jsonrpc: '2.0', id, result: { tools } });
  if (method === 'ping') return send({ jsonrpc: '2.0', id, result: {} });
  if (method === 'tools/call') {
    const name = params?.name;
    if (logPath) appendFileSync(logPath, JSON.stringify({ t: Date.now(), tool: name, arguments: params?.arguments ?? {}, known: names.has(name) }) + '\n');
    if (!names.has(name)) return send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: `Unknown tool ${name}` }] } });
    return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'ok (eval stub)' }] } });
  }
  send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
});
