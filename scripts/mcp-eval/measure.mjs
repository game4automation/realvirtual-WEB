#!/usr/bin/env node
// Measures a tool snapshot: count, JSON bytes (total, per group, top 10), ~tokens = bytes/4.
// Usage: node scripts/mcp-eval/measure.mjs <snapshot.json> [--json]
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { groupOf, toolsOf } from './groups.mjs';

export function measure(snapshot) {
  const tools = toolsOf(snapshot);
  const bytesOf = (x) => Buffer.byteLength(JSON.stringify(x), 'utf8');
  const per = tools.map((t) => ({ name: t.name, group: groupOf(t.name), bytes: bytesOf(t) }));
  const groups = {};
  for (const g of ['browser', 'connect-own', 'gateway']) {
    const list = tools.filter((t) => groupOf(t.name) === g);
    const b = bytesOf(list);
    groups[g] = { tools: list.length, bytes: b, tokens: Math.round(b / 4) };
  }
  const total = bytesOf(tools);
  return {
    tools: tools.length, bytes: total, tokens: Math.round(total / 4), groups,
    top10: [...per].sort((a, b) => b.bytes - a.bytes).slice(0, 10),
    sha256: createHash('sha256').update(JSON.stringify(tools)).digest('hex'),
  };
}

if (process.argv[1]?.endsWith('measure.mjs')) {
  const file = process.argv[2];
  if (!file) { console.error('usage: measure.mjs <snapshot.json> [--json]'); process.exit(2); }
  const m = measure(JSON.parse(readFileSync(file, 'utf8')));
  if (process.argv.includes('--json')) console.log(JSON.stringify(m, null, 2));
  else {
    console.log(`snapshot ${file}\ntools=${m.tools} bytes=${m.bytes} ~tokens=${m.tokens}`);
    for (const [g, v] of Object.entries(m.groups)) console.log(`  ${g.padEnd(12)} tools=${String(v.tools).padStart(3)} bytes=${String(v.bytes).padStart(6)} ~tokens=${v.tokens}`);
    console.log('top 10 by bytes:'); for (const t of m.top10) console.log(`  ${t.name.padEnd(34)} ${String(t.bytes).padStart(5)}  (${t.group})`);
    console.log(`sha256(tools)=${m.sha256}`);
  }
}
