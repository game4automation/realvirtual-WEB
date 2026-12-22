// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { resolve } from 'node:path';
import { TOOL_ROOT, fileDeltas, measureGitState } from './lib/eager-git-tree.mjs';
import { PIN_METRIC, eagerMetric } from './lib/eager-metric.mjs';

function pair(value) {
  const fields = value?.split(',') ?? [];
  if (fields.length !== 2) throw new Error('Expected web=<ref>,private=<ref>');
  const result = {};
  for (const field of fields) {
    const match = /^(web|private)=(.+)$/.exec(field);
    if (!match || result[match[1]] || match[2].startsWith('-')) throw new Error('Invalid repository reference pair');
    result[match[1]] = match[2];
  }
  if (!result.web || !result.private) throw new Error('Both repository references are required');
  return result;
}

async function main(argv) {
  const options = { root: TOOL_ROOT, base: null, head: { web: 'HEAD', private: 'HEAD' }, upstream: null, max: 2000, metric: PIN_METRIC };
  const seen = new Set();
  for (let index = 0; index < argv.length; index += 2) {
    const name = argv[index];
    const value = argv[index + 1];
    if (!['--root', '--base', '--head', '--upstream', '--max', '--metric'].includes(name) || !value || seen.has(name)) {
      throw new Error('Expected --base pair, with optional --head pair, --upstream pair, --max bytes, --root directory and --metric pin|full');
    }
    seen.add(name);
    if (name === '--root') options.root = resolve(value);
    else if (name === '--metric') options.metric = eagerMetric(value);
    else if (name === '--max') {
      if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error('Invalid maximum');
      options.max = Number(value);
    } else options[name.slice(2)] = pair(value);
  }
  if (!options.base) throw new Error('--base requires both repository references');
  const measurement = { metric: options.metric };
  const base = await measureGitState(options.root, options.base, measurement);
  const head = await measureGitState(options.root, options.head, measurement);
  const upstream = options.upstream ? await measureGitState(options.root, options.upstream, measurement) : null;
  const totalDelta = head.bytes - base.bytes;
  const upstreamDelta = upstream ? upstream.bytes - base.bytes : null;
  const ownDelta = totalDelta - (upstreamDelta ?? 0);
  const files = fileDeltas(base, head);
  const result = { metric: options.metric, base: { ...base.refs, bytes: base.bytes }, head: { ...head.refs, bytes: head.bytes },
    upstream: upstream ? { ...upstream.refs, bytes: upstream.bytes } : null,
    totalDelta, ownDelta, upstreamDelta, max: options.max,
    topFiles: files.filter(({ eagerDelta }) => eagerDelta !== 0)
      .sort((a, b) => Math.abs(b.eagerDelta) - Math.abs(a.eagerDelta)
        || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0))
      .slice(0, 10).map(({ file, eagerDelta }) => ({ file, delta: eagerDelta })) };
  // Emit only after every measurement has succeeded: error exits carry no partial numbers.
  console.log(`Total eager delta: ${totalDelta} B`);
  if (upstream) console.log(`Upstream eager delta: ${upstreamDelta} B; own eager delta: ${ownDelta} B`);
  console.log('Per-file code delta / eager contribution (B):');
  console.log(options.metric === 'pin' ? 'Files outside the TypeScript metric have zero code delta.'
    : 'Files outside the full .ts/.tsx/.mjs metric have zero code delta.');
  for (const row of files) console.log(`${row.delta >= 0 ? '+' : ''}${row.delta}\t${row.eagerDelta >= 0 ? '+' : ''}${row.eagerDelta}\t${row.file}`);
  console.log(`RV-EAGER-DELTA ${JSON.stringify(result)}`);
  process.exitCode = ownDelta <= options.max ? 0 : 1;
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  const message = (error instanceof Error ? error.message : String(error)).replace(/[\r\n\u2028\u2029]+/g, ' ');
  console.error(`Eager delta measurement failed: ${message}`);
  process.exitCode = 2;
}
