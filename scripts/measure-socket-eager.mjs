// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// Run the ratchet's actual walker without starting Vitest or a browser.
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gitTreeFs, loadEagerWalker, privateRootFor, readGitTree } from './lib/eager-git-tree.mjs';
import { PIN_METRIC, eagerMetric } from './lib/eager-metric.mjs';

const targets = process.argv.slice(2);
let metric = PIN_METRIC;
const metricOption = targets.indexOf('--metric');
if (metricOption !== -1) {
  if (!targets[metricOption + 1]) throw new Error('--metric requires pin or full');
  metric = eagerMetric(targets[metricOption + 1]);
  targets.splice(metricOption, 2);
}

const root = process.env.RV_EAGER_ROOT ? resolve(process.env.RV_EAGER_ROOT)
  : resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { eagerGraph, codeBytes, norm } = await loadEagerWalker({ root });
const graph = eagerGraph(resolve(root, 'src/main.ts'), { metric });
const pin = JSON.parse(readFileSync(resolve(root, 'tests/bundle-budgets.json'), 'utf8')).pins['eager-source-graph'];
const bytes = [...graph].reduce((sum, file) => sum + codeBytes(file), 0);
console.log(JSON.stringify({ metric, bytes, files: graph.size,
  budget: metric === PIN_METRIC ? pin.budgetBytes : null,
  deltaFromPin: metric === PIN_METRIC ? bytes - pin.measuredBytes : null }));
const privateCompare = targets.indexOf('--compare-private');
let privateRef;
if (privateCompare !== -1) {
  privateRef = targets[privateCompare + 1];
  if (!privateRef || privateRef.startsWith('--')) throw new Error('--compare-private requires a git reference');
  targets.splice(privateCompare, 2);
  if (!targets.includes('--compare')) throw new Error('--compare-private requires --compare');
}
const compare = targets.indexOf('--compare');
if (compare !== -1) {
  const ref = targets[compare + 1];
  if (!ref) throw new Error('--compare requires a git reference');
  targets.splice(compare, 2);
  const trees = [readGitTree(root, ref)];
  if (privateRef) trees.push(readGitTree(privateRootFor(root), privateRef));
  else console.warn('[measure-socket-eager] Private files come from disk; use --compare-private to pin their reference.');
  // Without --compare-private, preserve the original comparison behavior:
  // Inject a git-tree view into the SAME helper; external/private files still use disk.
  const baseline = await loadEagerWalker({ root, fs: gitTreeFs(trees, { strict: Boolean(privateRef) }), strict: Boolean(privateRef) });
  const baselineGraph = baseline.eagerGraph(resolve(root, 'src/main.ts'), { metric });
  const baselineBytes = [...baselineGraph].reduce((sum, file) => sum + baseline.codeBytes(file), 0);
  console.log(JSON.stringify({ metric, compare: ref, bytes: baselineBytes, files: baselineGraph.size, eagerDelta: bytes - baselineBytes }));
}
// Include every branch addition, plus the new extraction targets in this worktree.
const changed = execFileSync('git', ['diff', '--name-only', 'origin/main', '--', 'src'], { cwd: root, encoding: 'utf8' });
const added = execFileSync('git', ['ls-files', '--others', '--exclude-standard', '--', 'src'], { cwd: root, encoding: 'utf8' });
const files = targets.length ? targets : [...new Set(`${changed}\n${added}`.trim().split(/\r?\n/))]
  .filter(file => (metric === 'full' ? /\.(ts|tsx|mjs)$/ : /\.(ts|tsx)$/).test(file)).sort();
for (const file of files) {
  try { console.log(`${graph.has(resolve(root, file)) ? 'eager' : 'lazy '} ${String(codeBytes(resolve(root, file))).padStart(8)} ${norm(file)}`); }
  catch { /* Future extraction target does not exist yet. */ }
}
if (process.env.RV_EAGER_ENFORCE === '1' && metric === PIN_METRIC && bytes >= pin.budgetBytes) process.exitCode = 1;
