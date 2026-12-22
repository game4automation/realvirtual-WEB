// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * source-text-guards.mjs — which tests, scripts and configs name a large source file as a PATH.
 *
 * Many guards read a source file as text (`readFileSync('…/rv-viewer.ts')`, `import x from
 * '…/main.ts?raw'`). When code moves out of that file such a guard does not always fail: a guard
 * that asserts something is ABSENT keeps passing and has gone blind. plan-2364 splits four large
 * files, so the guards that name them are inventoried once and pinned
 * (`tests/fixtures/source-text-guard-inventory.json`, checked by
 * `tests/source-text-guard-inventory.node.test.ts`).
 *
 * Shared by the test and by `scripts/source-text-guard-inventory.mjs` (which writes the fixture),
 * so "what counts as a guard" has one definition. Path discovery is lexical; absence
 * attribution parses direct file reads so unrelated assertions do not govern a target.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { absenceReadFiles } from './source-text-absence.mjs';

/** The files whose guards are inventoried, with the pattern a path literal must match. */
export const TARGETS = [
  { id: 'src/main.ts', literal: /(^|[\\/])main\.ts$/ },
  { id: 'src/core/rv-viewer.ts', literal: /(^|[\\/])rv-viewer\.ts$/ },
  { id: 'src/core/hmi/ConnectPanel.tsx', literal: /(^|[\\/])ConnectPanel\.tsx$/ },
  { id: 'src/core/hmi/connect-store.ts', literal: /(^|[\\/])connect-store\.ts$/ },
  // plan-2555 phase 0: preserve visibility when robot bodies move out of MCP.
  ...[
    'src/plugins/mcp-bridge/rv-mcp-robot-tools.ts',
    'src/plugins/mcp-bridge/rv-mcp-robot-check.ts',
    'src/plugins/mcp-bridge/rv-mcp-robot-collision.ts',
    'src/plugins/mcp-bridge/rv-mcp-robot-external.ts',
    'src/plugins/mcp-bridge/rv-mcp-robot-pose.ts',
    'src/plugins/mcp-bridge/rv-mcp-robot-run.ts',
    'src/plugins/mcp-bridge/rv-mcp-robot-program-export.ts',
    'src/core/hmi/rv-ik-path-field-renderer.tsx',
    'src/core/hmi/session-overlay-commands.ts',
    'src/core/hmi/robot-path-command-descriptors.ts',
    'src/core/hmi/robot-reach-command.ts',
    'src/core/hmi/rv-component-create-via.ts',
    'src/core/hmi/robot-point-editor-persistence.ts',
    'src/core/hmi/robot-document-writer.ts',
    'src/core/engine/rv-ik-path.ts',
    'src/core/engine/rv-ik-path-blend.ts',
    'src/core/engine/rv-ik-path-external.ts',
    'src/core/engine/rv-collision-pose-check.ts',
    'src/core/robot-program/rv-robot-postprocessor.ts',
    'src/core/robot-program/rv-ik-path-to-program.ts',
    'src/core/robot-program/vendors/rv-abb-rapid.ts',
    'src/core/robot-program/vendors/rv-sew-srlprg.ts',
  ].map(id => ({ id, literal: new RegExp('(^|[\\\\/])' + id.split('/').pop().replaceAll('.', '\\.') + '$') })),
];

/**
 * Where the code of each target goes when it is split (plan-2364). A guard that asserts absence
 * over the whole target has to read every file here, or it has gone blind for the moved part.
 */
export const DESTINATIONS = {
  'src/main.ts': (p) => p.startsWith('src/boot/'),
  'src/core/rv-viewer.ts': (p) => p === 'src/core/rv-viewer-features.ts' || p.startsWith('src/core/viewer/'),
  'src/core/hmi/ConnectPanel.tsx': (p) => p.startsWith('src/core/hmi/connect/'),
  'src/core/hmi/connect-store.ts': (p) => /^src\/core\/hmi\/connect-(state|types|rest|config-ops|signal-ops|profiles)\.ts$/.test(p)
    || p === 'src/core/hmi/rv-connect-interface-normalize.ts',
};

/** The existing code files a target's code has been moved to (empty before the split). */
export function destinationFiles(root, target) {
  const match = DESTINATIONS[target];
  if (!match) return [];
  return srcFiles(root).filter((p) => match(p));
}

/** The code files under src/, walked once per root and process: every absence guard asks for its
 * target's destinations, and a fresh walk per guard (one stat per file, ~3000 files) made the
 * inventory test run into its timeout. Callers get a copy; the tree does not change during a run. */
const SRC_FILES = new Map();
function srcFiles(root) {
  let files = SRC_FILES.get(root);
  if (!files) {
    const out = [];
    if (existsSync(join(root, 'src'))) walk(join(root, 'src'), out);
    files = out.map((p) => norm(relative(root, p))).filter((p) => !/\.d\.ts$/.test(p)).sort();
    SRC_FILES.set(root, files);
  }
  return files;
}

const SCAN_DIRS = ['tests', 'scripts', 'e2e'];
const SKIP_DIRS = new Set(['node_modules', 'dist', 'fixtures', '__snapshots__', 'out']);
const CODE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
/** This inventory's own files name the targets by design. */
const SELF = /(^|\/)(source-text-guard-inventory\.(node\.test\.ts|mjs)|lib\/source-text-guards\.mjs|helpers\/(viewer-source-files|connect-store-sources|connect-panel-sources|connect-panel-contract|main-boot-sources|main-boot-contract)\.ts)$/;

const norm = (p) => p.replace(/\\/g, '/');
const readLf = (file) => readFileSync(file, 'utf8').replace(/\r\n/g, '\n');

function walk(dir, out) {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, out);
    else if (CODE.test(name)) out.push(p);
  }
}

/** Every file that can hold a guard: tests/, scripts/, e2e/ and the code files at the repo root. */
export function candidateFiles(root) {
  const out = [];
  for (const d of SCAN_DIRS) if (existsSync(join(root, d))) walk(join(root, d), out);
  for (const name of readdirSync(root)) {
    const p = join(root, name);
    if (CODE.test(name) && statSync(p).isFile()) out.push(p);
  }
  return out.map((p) => norm(relative(root, p))).filter((p) => !SELF.test(p)).sort();
}

const LITERAL = /(['"`])([^'"`\n]*?)\1/g;
const VIEWER_HELPER = /from\s+['"][^'"]*helpers\/viewer-source-files['"]/;
const VIEWER_GLOB = /import\.meta\.glob(?:<string>)?\(\s*(?:\[\s*)?['"][^'"]*src\/core\/viewer\/\*\.ts['"]/;
const CONNECT_HELPER = /from\s+['"][^'"]*helpers\/connect-store-sources['"]/;
const CONNECT_GLOB = /import\.meta\.glob(?:<string>)?\(['"][^'"]*src\/core\/hmi\/connect-\*\.ts['"]/;
const PANEL_HELPER = /from\s+['"][^'"]*helpers\/connect-panel-sources['"]/;
const PANEL_GLOB = /import\.meta\.glob(?:<string>)?\(['"][^'"]*src\/core\/hmi\/connect\/\*\*\/\*\.\{ts,tsx\}['"]/;
const BOOT_HELPER = /from\s+['"][^'"]*helpers\/main-boot-sources['"]/;
const BOOT_GLOB = /import\.meta\.glob(?:<string>)?\(['"][^'"]*src\/boot\/\*\.ts['"]/;

/** Shared readers and globs name every split source at runtime. */
export function guardNamesScan(source, file) {
  return source.includes(file.split('/').pop())
    || (file === 'src/core/hmi/ConnectPanel.tsx' && (PANEL_HELPER.test(source) || PANEL_GLOB.test(source)))
    || (file.startsWith('src/core/hmi/connect/') && (PANEL_HELPER.test(source) || PANEL_GLOB.test(source)))
    || (file === 'src/main.ts' && BOOT_HELPER.test(source))
    || (file.startsWith('src/boot/') && (BOOT_HELPER.test(source) || BOOT_GLOB.test(source)))
    || (['src/core/rv-viewer.ts', 'src/core/rv-viewer-features.ts'].includes(file) && VIEWER_HELPER.test(source))
    || (file.startsWith('src/core/viewer/') && (VIEWER_HELPER.test(source) || VIEWER_GLOB.test(source)))
    || (/^src\/core\/hmi\/connect-.*\.ts$/.test(file) && (CONNECT_HELPER.test(source) || CONNECT_GLOB.test(source)))
    || (file === 'src/core/hmi/rv-connect-interface-normalize.ts' && CONNECT_HELPER.test(source));
}

/**
 * The path literals of one source text that name a target, as `{ target, literal, raw }`.
 * A `?raw` suffix marks a text import. A literal with an explicit extension is a path; module
 * specifiers (`from '../src/core/rv-viewer'`) carry none and are not guards.
 */
export function targetLiterals(source) {
  // Whole-line comments name files in prose (`main.ts` in backticks); they are not guards.
  const text = source.split('\n').filter((l) => !/^\s*(\/\/|\/\*|\*)/.test(l)).join('\n');
  const hits = [];
  if (PANEL_HELPER.test(text) || PANEL_GLOB.test(text)) hits.push({ target: 'src/core/hmi/ConnectPanel.tsx', literal: 'src/core/hmi/ConnectPanel.tsx', raw: PANEL_GLOB.test(text) });
  if (BOOT_HELPER.test(text) || BOOT_GLOB.test(text)) hits.push({ target: 'src/main.ts', literal: 'src/main.ts', raw: BOOT_GLOB.test(text) });
  if (VIEWER_HELPER.test(text) || VIEWER_GLOB.test(text)) hits.push({ target: 'src/core/rv-viewer.ts', literal: 'src/core/rv-viewer.ts', raw: VIEWER_GLOB.test(text) });
  if (CONNECT_HELPER.test(text) || CONNECT_GLOB.test(text)) hits.push({ target: 'src/core/hmi/connect-store.ts', literal: 'src/core/hmi/connect-store.ts', raw: CONNECT_GLOB.test(text) });
  for (const t of TARGETS) {
    const base = t.id.split('/').pop();
    if (!text.includes(base)) continue;
    LITERAL.lastIndex = 0;
    for (let m; (m = LITERAL.exec(text)) !== null;) {
      const raw = m[2].endsWith('?raw');
      const lit = raw ? m[2].slice(0, -4) : m[2];
      if (t.literal.test(lit)) hits.push({ target: t.id, literal: m[2], raw });
    }
  }
  return hits;
}

/** `[{ guard, target, raw }]` for every candidate file that names a target as a path. */
export function discoverGuards(root) {
  const out = [];
  for (const file of candidateFiles(root)) {
    const hits = targetLiterals(readLf(resolve(root, file)));
    for (const t of TARGETS) {
      const mine = hits.filter((h) => h.target === t.id);
      if (mine.length) out.push({ guard: file, target: t.id, raw: mine.some((h) => h.raw) });
    }
  }
  return out;
}

const CONTAIN = /\.(?:toContain|indexOf|lastIndexOf|includes)\(\s*(['"`])((?:(?!\1)[^\\\n]|\\.)*)\1\s*[,)]/g;
const ABSENCE = /\.not\.(toContain|toMatch)\(/;

/**
 * Positive anchors of one guard for one target: the string literals the guard passes to
 * `toContain(…)`, `indexOf(…)` or `includes(…)` that occur verbatim in the target file. They are what the guard pins there —
 * when the construct moves to another file, the anchor is no longer found and the inventory
 * test says so, whether or not the guard itself went red.
 */
export function anchorsOf(guardText, targetText) {
  const out = new Set();
  CONTAIN.lastIndex = 0;
  for (let m; (m = CONTAIN.exec(guardText)) !== null;) {
    // Only the escapes a quote needs; a literal with any other escape is not taken as an anchor.
    const s = m[2].replace(/\\(['"`\\])/g, '$1');
    if (s.includes('\\') || s.includes('${')) continue;
    if (s.length >= 12 && targetText.includes(s)) out.add(s);
  }
  return [...out].sort();
}

/** Unknown assertion inputs remain conservative; proven unrelated file reads do not count. */
export function assertsAbsence(guardText, target) {
  if (/\bconnectPanelAbsenceViolations\s*\(/.test(guardText)) return true;
  if (!ABSENCE.test(guardText)) return false;
  if (!target) return true;
  const reads = absenceReadFiles(guardText);
  return reads.some(file => file === null || file === target || DESTINATIONS[target]?.(file));
}

/** The inventory as the fixture stores it (anchors measured against today's target files). */
export function buildInventory(root, previous = []) {
  const prev = new Map(previous.map((g) => [`${g.guard}|${g.target}`, g]));
  return discoverGuards(root).map(({ guard, target, raw }) => {
    const guardText = readLf(resolve(root, guard));
    const old = prev.get(`${guard}|${target}`);
    const scans = (target === 'src/core/rv-viewer.ts' && (VIEWER_HELPER.test(guardText) || VIEWER_GLOB.test(guardText)))
      || (target === 'src/main.ts' && (BOOT_HELPER.test(guardText) || BOOT_GLOB.test(guardText)))
      || (target === 'src/core/hmi/ConnectPanel.tsx' && (PANEL_HELPER.test(guardText) || PANEL_GLOB.test(guardText)))
      ? [target, ...destinationFiles(root, target)]
      : old?.scans ?? [target];
    const targetText = scans.filter((f) => existsSync(resolve(root, f))).map((f) => readLf(resolve(root, f))).join('\n');
    return {
      guard, target,
      reads: raw ? 'raw-import' : 'path',
      // Kept by hand: `fixture` = the guard only writes a file of that name into a temp tree.
      role: old?.role ?? 'guard',
      scans,
      assertsAbsence: assertsAbsence(guardText, target),
      // Kept by hand: positive strings that mark the block an absence guard governs. Empty means
      // the guard governs the whole target and must scan every file its code moves to.
      governs: old?.governs ?? [],
      anchors: (old?.role ?? 'guard') === 'guard' ? anchorsOf(guardText, targetText) : [],
    };
  });
}
