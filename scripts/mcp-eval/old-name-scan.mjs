#!/usr/bin/env node
// Counts occurrences of the old web_* tool names (those that plan-2471 removes/bundles) in the consumer locations of plan 2.1.
// Usage: node scripts/mcp-eval/old-name-scan.mjs [--snapshot tests/fixtures/mcp-eval/tools-before.json] [--json] [--names] [--top N]
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve, relative, dirname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SURVIVING_NAMES, toolsOf } from './groups.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const WEB = resolve(here, '..', '..');                 // Assets/realvirtual-WebViewer~
const ASSETS = resolve(WEB, '..');
const ROOT = resolve(ASSETS, '..');                    // Unity project root
const TEXT_EXT = new Set(['.ts', '.tsx', '.mjs', '.js', '.cjs', '.json', '.md', '.mdx', '.cs', '.astro', '.yml', '.yaml', '.txt', '.html', '.ps1']);
const SKIP_DIR = new Set(['node_modules', 'dist', '.git', 'bin', 'obj', '.astro', 'playwright-report', 'test-results', 'coverage', 'mcp-eval']);

// Places per plan 2.1. `include` are directories/files, `exclude` path prefixes (relative, '/').
const PLACES = [
  { name: 'WEB src+tests+scripts', roots: ['src', 'tests', 'scripts'].map((d) => join(WEB, d)), exclude: [join(WEB, 'src/plugins/mcp-bridge/help')] },
  { name: 'help/*.md + webviewer.mcp.md', roots: [join(WEB, 'src/plugins/mcp-bridge/help'), join(WEB, 'webviewer.mcp.md')], exclude: [] },
  { name: 'CONNECT', roots: [join(ASSETS, 'realvirtual-Connect~/src'), join(ASSETS, 'realvirtual-Connect~/tests'), join(ASSETS, 'realvirtual-Connect~/doc-connect.md')], exclude: [] },
  { name: 'Documentation/web (src)', roots: [join(ROOT, 'Documentation/web/src')], exclude: [] },
  { name: 'Private', roots: [join(ASSETS, 'realvirtual-WebViewer-Private~')], exclude: [] },
  { name: '.claude/skills', roots: [join(ROOT, '.claude/skills')], exclude: [] },
  { name: '.claude/commands', roots: [join(ROOT, '.claude/commands')], exclude: [] },
];

function* walk(p, exclude) {
  let st; try { st = statSync(p); } catch { return; }
  if (exclude.some((e) => p === e || p.startsWith(e + sep))) return;
  if (st.isDirectory()) {
    for (const n of readdirSync(p)) { if (SKIP_DIR.has(n)) continue; yield* walk(join(p, n), exclude); }
  } else if (st.isFile()) {
    const dot = p.lastIndexOf('.');
    if (TEXT_EXT.has(dot >= 0 ? p.slice(dot).toLowerCase() : '') && st.size < 8_000_000) yield p;
  }
}

export function oldNames(snapshot) {
  return toolsOf(snapshot).map((t) => t.name).filter((n) => n.startsWith('web_') && !SURVIVING_NAMES.has(n));
}

export function scan(names) {
  // longest first; boundaries: no [A-Za-z0-9_] directly before/after (no prefix or suffix hits like web_camera_get_foo)
  const re = new RegExp(`(?<![A-Za-z0-9_])(${[...names].sort((a, b) => b.length - a.length).join('|')})(?![A-Za-z0-9_])`, 'g');
  const out = [];
  for (const pl of PLACES) {
    const byName = {}; const byFile = {}; let hits = 0; let files = 0;
    for (const root of pl.roots) for (const f of walk(root, pl.exclude)) {
      let text; try { text = readFileSync(f, 'utf8'); } catch { continue; }
      let n = 0; re.lastIndex = 0;
      for (const m of text.matchAll(re)) { n++; byName[m[1]] = (byName[m[1]] ?? 0) + 1; }
      if (n) { files++; hits += n; byFile[relative(ROOT, f).split(sep).join('/')] = n; }
    }
    out.push({ place: pl.name, hits, files, byName, topFiles: Object.entries(byFile).sort((a, b) => b[1] - a[1]).slice(0, 5) });
  }
  return out;
}

if (process.argv[1]?.endsWith('old-name-scan.mjs')) {
  const a = process.argv.slice(2);
  const snapFile = a.includes('--snapshot') ? a[a.indexOf('--snapshot') + 1] : join(WEB, 'tests/fixtures/mcp-eval/tools-before.json');
  const names = oldNames(JSON.parse(readFileSync(snapFile, 'utf8')));
  const res = scan(names);
  const total = { hits: res.reduce((s, r) => s + r.hits, 0), files: res.reduce((s, r) => s + r.files, 0) };
  if (a.includes('--json')) console.log(JSON.stringify({ snapshot: snapFile, oldNames: names.length, total, places: res }, null, 2));
  else {
    console.log(`old names: ${names.length} (from ${snapFile})`);
    for (const r of res) {
      console.log(`${r.place.padEnd(32)} hits=${String(r.hits).padStart(5)} files=${String(r.files).padStart(4)}`);
      for (const [f, n] of r.topFiles) console.log(`    ${String(n).padStart(4)}  ${f}`);
    }
    console.log(`TOTAL hits=${total.hits} files=${total.files}`);
    const sum = {}; for (const r of res) for (const [k, v] of Object.entries(r.byName)) sum[k] = (sum[k] ?? 0) + v;
    const top = Number(a.includes('--top') ? a[a.indexOf('--top') + 1] : 15);
    console.log(`top names:`); for (const [k, v] of Object.entries(sum).sort((x, y) => y[1] - x[1]).slice(0, top)) console.log(`  ${String(v).padStart(5)}  ${k}`);
    if (a.includes('--names')) console.log(JSON.stringify(sum, null, 1));
  }
}
