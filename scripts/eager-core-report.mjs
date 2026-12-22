// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** CLI for plan-2641. Measuring is remote; --from-log only reads completed measurements. */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import {
  MeasureError, assertChecks, attributeBuild, buildReport, buildSourceModel, emitRecords, exclusiveForEdges,
  loadClassMaps, loadStaticImportGraphHelper, mergeParts, moduleId, parseLog, protectedEdges, writeReport,
} from './lib/eager-core-report.mjs';
import { PROTECTED_FILES } from './lib/core-plugin-boundary.mjs';
import { PIN_METRIC, eagerMetric } from './lib/eager-metric.mjs';

const ROOT = process.env.RV_EAGER_ROOT ? resolve(process.env.RV_EAGER_ROOT)
  : resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PRIVATE_ROOT = resolve(ROOT, '../realvirtual-WebViewer-Private~');
const require = createRequire(import.meta.url);
const USAGE = 'Usage: node scripts/eager-core-report.mjs [--source] [--edges] [--bundle main,demo] [--ndjson]\n'
  + '       [--from-log <run.log> ...] [--classes <json> ...] [--groups <json>] [--out <dir>]\n'
  + '       [--max-unmapped 0.03] [--keep] [--metric pin|full]';

function parseArgs(argv) {
  const args = { source: false, edges: false, bundle: [], ndjson: false, logs: [], classes: [],
    groups: null, out: null, maxUnmapped: 0.03, keep: false, help: false, metric: PIN_METRIC };
  const value = index => {
    if (!argv[index + 1] || argv[index + 1].startsWith('--')) throw new Error(`${argv[index]} requires a value`);
    return argv[index + 1];
  };
  for (let i = 0; i < argv.length; i++) {
    switch (argv[i]) {
      case '--source': args.source = true; break;
      case '--edges': args.edges = true; break;
      case '--ndjson': args.ndjson = true; break;
      case '--keep': args.keep = true; break;
      case '--help': case '-h': args.help = true; break;
      case '--bundle': args.bundle.push(...value(i++).split(',')); break;
      case '--from-log': args.logs.push(resolve(value(i++))); break;
      case '--classes': args.classes.push(resolve(value(i++))); break;
      case '--groups': args.groups = resolve(value(i++)); break;
      case '--out': args.out = resolve(value(i++)); break;
      case '--max-unmapped': args.maxUnmapped = Number(value(i++)); break;
      case '--metric': args.metric = eagerMetric(value(i++)); break;
      default: throw new Error(`Unknown argument: ${argv[i]}`);
    }
  }
  if (!Number.isFinite(args.maxUnmapped) || args.maxUnmapped < 0 || args.maxUnmapped > 1) {
    throw new Error('--max-unmapped must be between 0 and 1');
  }
  if (args.bundle.some(name => !['main', 'demo'].includes(name))) throw new Error('--bundle accepts main,demo');
  args.bundle = [...new Set(args.bundle)];
  const measuring = args.source || args.edges || args.bundle.length;
  if (args.logs.length && measuring) throw new Error('--from-log cannot be combined with a measuring run');
  if (args.logs.length && !args.out) throw new Error('--from-log requires --out');
  if (!args.help && !args.logs.length && !measuring) throw new Error('Choose --source, --edges, --bundle or --from-log');
  return args;
}

function commit(root) {
  const result = spawnSync('git', ['log', '-1', '--format=%H%n%cI'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const [sha, date] = result.status === 0 ? result.stdout.trim().split(/\r?\n/) : [];
  return { sha: sha ?? null, date: date ?? null };
}

function runMainBuild(sourcemap) {
  const env = { ...process.env };
  env.NODE_OPTIONS = `${env.NODE_OPTIONS ?? ''} --max-old-space-size=8192`.trim();
  delete env.RV_SOURCEMAP;
  if (sourcemap) env.RV_SOURCEMAP = '1';
  const candidates = [process.env.npm_execpath, resolve(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'),
    resolve(dirname(process.execPath), '../lib/node_modules/npm/bin/npm-cli.js')];
  const npm = candidates.find(path => path && /npm-cli\.js$/.test(path) && existsSync(path));
  const result = npm ? spawnSync(process.execPath, [npm, 'run', 'build'], { cwd: ROOT, env, stdio: 'inherit' })
    : spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'build'], {
      cwd: ROOT, env, stdio: 'inherit', shell: process.platform === 'win32',
    });
  if (result.error || result.status !== 0) throw new MeasureError(`Main build failed: ${result.error?.message ?? result.status}`);
}

function entryOf(outDir) {
  const html = readFileSync(resolve(outDir, 'index.html'), 'utf8');
  const entry = html.match(/<script[^>]+type="module"[^>]+src="[^"]*?(assets\/[^"]+\.js)"/)?.[1];
  if (!entry) throw new MeasureError('Entry chunk not found in dist/index.html');
  return entry;
}

function recordBundle(parts, name, attribution) {
  const { entry } = attribution;
  parts[`bundle-${name}`] = [{ fileBytes: entry.fileBytes, gzip: entry.gzip, mappedBytes: entry.mappedBytes,
    unmappedBytes: entry.unmappedBytes, chunkCount: attribution.chunkCount }];
  parts[`bundle-${name}-module`] = [...entry.modules];
  // Keep the wrapper visible in the table, but out of mappedBytes.
  if (entry.unmappedBytes) parts[`bundle-${name}-module`].push({ id: '(unmapped)', bytes: entry.unmappedBytes,
    gzipAlone: entry.unmappedGzipAlone,
    gzipShare: entry.fileBytes ? Math.round(entry.gzip * entry.unmappedBytes / entry.fileBytes) : 0 });
  // Text spans stay local to attribution, never copied into the transport.
  parts[`bundle-${name}-module`].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  parts[`bundle-${name}-allchunks`] = attribution.allChunks;
  if (name === 'demo') parts['bundle-demo-boot'] = attribution.boot;
  (parts['bundle-check'] ??= []).push(...attribution.checks.map(item => ({ ...item, bundle: name })));
}

function summary(report) {
  console.log('Eager core measurement (bytes; gzip shares are estimates)');
  for (const [part, total] of Object.entries(report.totals)) {
    if (!total) continue;
    console.log(`${part}: ${total.files} modules, ${total.bytes} bytes, gzip ${total.gzip}, mapped ${total.mappedPercent.toFixed(2)}%`
      + (total.pin ? `; pin delta ${total.pin.deltaFromPin}, budget delta ${total.pin.deltaFromBudget}` : ''));
  }
  for (const [name, rows] of [['source', report.topContributors.source], ['demo', report.topContributors.demo]]) {
    console.log(`Top 40 ${name} modules:`);
    for (const row of rows) console.log(`  ${row[`${name}Bytes`]} ${row.id}`);
  }
  console.log('Top 30 edges (single-edge values are not additive):');
  for (const edge of [...report.edges].sort((a, b) => b.bytes - a.bytes || a.from.localeCompare(b.from) || a.to.localeCompare(b.to)).slice(0, 30)) {
    console.log(`  ${edge.bytes} bytes / ${edge.gzip} gzip: ${edge.from} -> ${edge.to}`);
  }
  console.log(`notInPin (${report.notInPin.length}):`);
  for (const item of report.notInPin) console.log(`  ${item.id}: ${item.kind} ${item.spec}`);
  for (const item of report.checks) console.log(`[${item.ok ? 'OK' : 'FAIL'}] ${item.bundle ?? 'source'} ${item.id}: ${item.message}`);
  for (const id of report.classification.conflicts) console.log(`[FAIL] dead-or-duplicate has bundle bytes: ${id}`);
}

async function main(args) {
  const classes = args.classes.length ? loadClassMaps(args.classes) : undefined;
  const groupData = args.groups ? JSON.parse(readFileSync(args.groups, 'utf8')) : [];
  const groups = Array.isArray(groupData) ? groupData : groupData.groups;
  if (!Array.isArray(groups)) throw new Error('--groups must contain an array or { groups: [...] }');
  let parts;
  if (args.logs.length) {
    parts = mergeParts(...args.logs.map(path => parseLog(readFileSync(path, 'utf8'))));
  } else {
    const helper = await loadStaticImportGraphHelper(ROOT);
    if (!helper.HAS_PRIVATE) throw new MeasureError('HAS_PRIVATE is false; a full private sibling is required');
    const roots = { webRoot: ROOT, privateRoot: PRIVATE_ROOT };
    const entryId = moduleId(resolve(ROOT, 'src/main.ts'), roots);
    const web = commit(ROOT);
    const privateCommit = commit(PRIVATE_ROOT);
    // Commit time is reproducible across separate source/bundle runs, so identical meta parts merge.
    parts = { meta: [{ metric: args.metric, pinMetric: PIN_METRIC, webCommit: web.sha, privateCommit: privateCommit.sha, hasPrivate: helper.HAS_PRIVATE,
      node: process.version, date: web.date, dateKind: 'web-commit', entryId, protectedFiles: [...PROTECTED_FILES],
      pins: JSON.parse(readFileSync(resolve(ROOT, 'tests/bundle-budgets.json'), 'utf8')).pins }] };
    if (args.source || args.edges) {
      const model = buildSourceModel(resolve(ROOT, 'src/main.ts'), helper, roots, { metric: args.metric });
      parts['source-module'] = model.modules;
      parts['source-check'] = model.checks;
      if (args.edges || args.groups) parts.edge = protectedEdges(model, PROTECTED_FILES).map(edge => {
        const saving = exclusiveForEdges(model, model.entryId, [edge]);
        return { ...edge, bytes: saving.bytes, gzip: saving.gzip, removedCount: saving.removedIds.length };
      });
    }
    if (args.bundle.includes('main')) {
      const outDir = resolve(ROOT, 'dist');
      runMainBuild(false);
      const firstEntry = entryOf(outDir);
      const firstBytes = statSync(resolve(outDir, firstEntry)).size;
      runMainBuild(true);
      const secondEntry = entryOf(outDir);
      const secondBytes = statSync(resolve(outDir, secondEntry)).size;
      (parts['bundle-check'] ??= []).push({ id: 'main-sourcemap-parity', ok: firstBytes === secondBytes,
        message: `Entry without sourcemap ${firstBytes}; with sourcemap ${secondBytes}` });
      const { SourceMapConsumer } = require('source-map-js');
      recordBundle(parts, 'main', attributeBuild(outDir, secondEntry, SourceMapConsumer,
        { ...roots, maxUnmapped: args.maxUnmapped }));
    }
    if (args.bundle.includes('demo')) {
      const { analyzeDemoEntry } = await import('./analyze-demo-entry.mjs');
      const demo = analyzeDemoEntry({ keep: args.keep, top: 40, eagerAttribution: true, maxUnmapped: args.maxUnmapped });
      recordBundle(parts, 'demo', demo.eagerAttribution);
    }
  }
  const report = buildReport(parts, { classes, groups });
  summary(report);
  if (args.ndjson) for (const [part, records] of Object.entries(parts)) emitRecords(part, records, line => process.stdout.write(line));
  assertChecks(report.checks);
  if (report.classification.conflicts.length || (parts.meta ?? []).some(row => row.hasPrivate === false)) {
    throw new MeasureError(`${report.classification.conflicts.length} class conflict(s); private checkout must be present`);
  }
  if (args.out) {
    writeReport(report, args.out, { groups: !!args.groups });
    console.log(`Report written to ${args.out}`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let args;
  try { args = parseArgs(process.argv.slice(2)); }
  catch (error) { console.log(`${error.message}\n${USAGE}`); process.exitCode = 1; }
  if (args?.help) console.log(USAGE);
  else if (args) {
    try { await main(args); }
    catch (error) {
      console.log(`[eager-core] ${error?.message ?? error}`);
      process.exitCode = 2;
    }
  }
}
