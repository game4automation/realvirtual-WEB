// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * core-plugin-boundary (plan-2617, contract-plugins Rule 10): the core stops growing.
 *
 * Thirteen protected entry files and every `src/features/*.register.ts` are frozen against the
 * IMMUTABLE anchor `tests/fixtures/core-plugin-anchor.json` (its canonical sha256 is pinned
 * below and in scripts/lib/core-plugin-boundary.mjs): import targets (static and dynamic, as
 * module identities), feature switches (string-list constants) and their mutation sites, logic
 * lines per file, the register-file form and the closed grandfathered-plan list. Everything only
 * shrinks; the mutable allowlist `tests/fixtures/core-plugin-allowlist.json` records what was
 * removed (`--write`, including removed approvals) and the approvals (`approvedBy: "thomas"` or
 * `"grandfathered:plan-NNNN"`). The plugin-first path stays free: a host may import a THIN
 * register file (types + `import()` in the body of `load`) without an approval.
 *
 * Two parts:
 *   - the real tree: the complete guard (`guard()`, the same function `--check` runs) is green,
 *     the anchor is intact, the allowlist is monotonic against the merge base (only in a tree with
 *     `.git`; an export tree without history skips that one comparison, everything else still runs);
 *   - every negative case of plan §9 (and of the post-implementation review) on a SYNTHETIC
 *     mini tree with its own anchor, so a legitimate shrink of the real tree never breaks them.
 * Logic: scripts/lib/core-plugin-boundary.mjs.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
// @ts-expect-error — plain .mjs script, no type declarations
import * as boundary from '../scripts/lib/core-plugin-boundary.mjs';
import { renderCoreIndex } from '../scripts/lib/feature-index.mjs';

/** Canonical sha256 of the anchor (sorted keys, no whitespace). A changed anchor is a contract exception. */
const ANCHOR_SHA256 = '33668e662a4d91e5e89a2596b93b74687e60affa42c7e9a737f4f4ffc33e4063';
const GRANDFATHERED_COUNT = 259;

type KeyLists = Record<string, string[]>;
interface FileMeasure {
  import: string[]; dynamicImport: string[]; computed: string[]; switch: string[]; mutation: string[];
  lines: number; cleanRegisterImports: string[]; indexProblems: string[];
}
interface Measured { files: Record<string, FileMeasure>; registerFiles: Record<string, { registerImport: string[]; deviation: string[] }> }
interface Approval { file?: string; kind?: string; value?: string | number; approvedBy?: string; reason?: string; date?: string }
interface Allowlist {
  $note?: string[]; removed: Record<string, KeyLists>; linePins: Record<string, number>;
  grandfatheredRemoved: number[]; removedApprovals?: Approval[]; approvals: Approval[]; [extra: string]: unknown;
}
interface Anchor {
  takenAt: { commit: string; date: string }; tolerance: number; grandfatheredPlans: number[];
  files: Record<string, { import: string[]; dynamicImport: string[]; computed: string[]; switch: string[]; mutation: string[]; lines: number }>;
  registerFiles: Record<string, KeyLists>;
}
interface Violation { group: string; message: string }
interface BaseResult { status: 'ok' | 'absent' | 'no-repo' | 'error' | 'git-unavailable'; ref?: string | null; json?: Allowlist; error?: string }
type Sources = Record<string, string | null>;

const lib = boundary as {
  ANCHOR_SHA256: string;
  measureTree(opts?: { root?: string; overrides?: Sources }): Measured;
  check(m: Measured, a: Anchor, l: Allowlist): Violation[];
  guard(opts?: { root?: string; anchorText?: string; allowlist?: Allowlist; measured?: Measured; mergeBase?: BaseResult; git?: string; onNote?: (note: string) => void }): Violation[];
  writeAllowlist(a: Anchor, l: Allowlist, m: Measured, prev?: Allowlist | null): Allowlist;
  compareMonotonic(prev: Allowlist | null, cur: Allowlist): string[];
  allowlistAtMergeBase(root?: string, rel?: string, opts?: { git?: string }): BaseResult;
  anchorSha256(text: string): string;
  buildAnchor(m: Measured, meta: { commit: string; date: string; grandfatheredPlans: number[] }): Anchor;
  emptyAllowlist(): Allowlist;
  registerDeviations(rel: string, text: string): string[];
  PROTECTED_FILES: readonly string[];
};

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ANCHOR_REL = 'tests/fixtures/core-plugin-anchor.json';
const ALLOWLIST_REL = 'tests/fixtures/core-plugin-allowlist.json';
const ANCHOR_TEXT = readFileSync(resolve(ROOT, ANCHOR_REL), 'utf8');
const ANCHOR = JSON.parse(ANCHOR_TEXT) as Anchor;
const CLI = resolve(ROOT, 'scripts/core-plugin-boundary.mjs');
const SLOW = 60_000;
/** The tree has history (a git checkout or worktree); a community export / precheck copy has none. */
const HAS_GIT = existsSync(resolve(ROOT, '.git'));

const APP = 'src/core/hmi/App.tsx';
const BOOT = 'src/boot/boot-core-plugins.ts';
const FEATURES = 'src/core/rv-viewer-features.ts';
const MESSAGES = 'src/core/hmi/MessagePanel.tsx';
const TOPBAR = 'src/core/hmi/TopBar.tsx';
const LOADER = 'src/core/engine/rv-scene-loader.ts';
const GATES = 'src/core/hmi/left-panel-visibility.ts';
const CART = 'src/core/hmi/cart-gate.ts';
const EXISTING_REGISTER = 'src/features/existing.register.ts';

const groups = (v: Violation[]) => [...new Set(v.map(x => x.group))].sort();
const text = (v: Violation[]) => v.map(x => `[${x.group}] ${x.message}`).join('\n');
const replaceOnce = (needle: string, by: string) => (t: string) => {
  expect(t.includes(needle), `fixture text not found: ${needle}`).toBe(true);
  return t.replace(needle, by);
};

const NEW_APP_IMPORT = "import { MyFeature } from '../../plugins/my-feature-plugin';\n";
const NEW_APP_TARGET = 'src/plugins/my-feature-plugin';

function thinRegister(id: string, fn: string, extra = ''): string {
  return [
    '// SPDX-License-Identifier: AGPL-3.0-only',
    "import type { FeatureLoader } from '../core/rv-feature-loader';",
    `const ACTIVATION = ['component:${fn}Thing'] as const;`,
    `export function ${fn}(features: FeatureLoader): void {`,
    `  features.define({ id: '${id}', label: '${id}', activation: [...ACTIVATION], origin: 'core', load: () => import('./${id}.body') });`,
    '}',
    extra,
  ].join('\n');
}

// ---------------------------------------------------------------------------------------------
// Synthetic mini tree (finding 8): stable sources and an anchor built from them in the test.
// ---------------------------------------------------------------------------------------------

function syntheticSources(): Record<string, string> {
  const loader: string[] = [];
  for (let i = 0; i < 120; i++) loader.push(`export const L${i} = ${i};`, '');
  return {
    [MESSAGES]: [
      "import { useState } from 'react';",
      "import { useDropAlert } from './drop-alert-store';",
      "import { useOldThing } from './old-thing-store';",
      '',
      "const ALWAYS_SHOWN_PLUGINS = new Set(['collision-alert', 'drop-alert', 'web-error']);",
      '',
      'export function MessagePanel(): null {',
      '  const [x] = useState(0);',
      '  useDropAlert(x);',
      '  useOldThing(x);',
      '  return ALWAYS_SHOWN_PLUGINS.has(String(x)) ? null : null;',
      '}',
      '',
    ].join('\n'),
    'src/core/hmi/drop-alert-store.ts': 'export const useDropAlert = (n: number): number => n;\n',
    'src/core/hmi/old-thing-store.ts': 'export const useOldThing = (n: number): number => n;\n',
    [GATES]: [
      "export const ORDER_PANEL_GATE = { id: 'order-panel', slot: 'orders' };",
      "export const PROPERTY_INSPECTOR_GATE = { id: 'property-inspector', slot: 'inspector' };",
      'export const LEFT_PANEL_GATES = [ORDER_PANEL_GATE, PROPERTY_INSPECTOR_GATE];',
      '',
    ].join('\n'),
    [CART]: [
      "import { ORDER_PANEL_GATE } from './left-panel-visibility';",
      'export const cartSlot = (): string => ORDER_PANEL_GATE.slot;',
      '',
    ].join('\n'),
    [FEATURES]: [
      "import type { FeatureLoader } from './rv-feature-loader';",
      "import { defineExistingFeature } from '../features/existing.register';",
      '',
      'export function createViewerFeatures(features: FeatureLoader): FeatureLoader {',
      '  defineExistingFeature(features);',
      '  return features;',
      '}',
      '',
    ].join('\n'),
    [EXISTING_REGISTER]: thinRegister('existing', 'defineExistingFeature'),
    [BOOT]: [
      "import { registerPlugins } from '../core/rv-plugin-registry';",
      '',
      'export async function bootCorePlugins(): Promise<void> {',
      "  await import('../plugins/existing-plugin');",
      '  registerPlugins();',
      '}',
      '',
    ].join('\n'),
    [APP]: ["import { TopBar } from './TopBar';", 'export function App(): unknown { return TopBar; }', ''].join('\n'),
    [TOPBAR]: [
      "import { useState } from 'react';",
      '',
      'export function TopBar(): null {',
      '  const [open] = useState(false);',
      '',
      '  if (open) return null;',
      '  return null;',
      '}',
      '',
    ].join('\n'),
    [LOADER]: loader.join('\n'),
  };
}

const SYN_ROOT = mkdtempSync(join(tmpdir(), 'core-plugin-boundary-syn-'));
interface Ctx { label: string; base: Sources; anchor: Anchor; allowlist: Allowlist }
const measureIn = (ctx: Ctx, edits: Sources = {}) => lib.measureTree({ root: SYN_ROOT, overrides: { ...ctx.base, ...edits } });
const runIn = (ctx: Ctx, edits: Sources = {}, allowlist: Allowlist = ctx.allowlist) => lib.check(measureIn(ctx, edits), ctx.anchor, allowlist);
const editIn = (ctx: Ctx, rel: string, fn: (t: string) => string): Sources => {
  const before = ctx.base[rel] ?? '';
  const after = fn(before);
  expect(after, `the in-memory edit of ${rel} must change the file`).not.toBe(before);
  return { [rel]: after };
};
const pinOf = (ctx: Ctx, file: string) => Math.min(ctx.anchor.files[file].lines, ctx.allowlist.linePins?.[file] ?? Infinity);
const withApprovals = (ctx: Ctx, ...approvals: Approval[]): Allowlist => ({ ...structuredClone(ctx.allowlist), approvals });

// The generated core index in the synthetic tree (plan-2703): one entry, the existing register file.
const INDEX = 'src/features/core-features.index.ts';
const INDEX_IMPORT = "import { CORE_FEATURES } from '../features/core-features.index';\n";
const INDEX_TEXT = renderCoreIndex([{ rel: EXISTING_REGISTER, module: './existing.register', binding: 'defineExistingFeature', order: 1, origin: null }]);
/** The synthetic host switched to the index (hand list replaced by the loop), plus the index file. */
const onIndex = (ctx: Ctx): Sources => ({
  [INDEX]: INDEX_TEXT,
  [FEATURES]: replaceOnce('  defineExistingFeature(features);\n',
    "  for (const entry of CORE_FEATURES) {\n    if (typeof entry === 'function') entry(features); else entry[0](features, entry[1]);\n  }\n")(
    replaceOnce("import { defineExistingFeature } from '../features/existing.register';\n", INDEX_IMPORT)(ctx.base[FEATURES]!)),
});
const indexApproved = (ctx: Ctx) => withApprovals(ctx, { file: FEATURES, kind: 'import', value: INDEX, approvedBy: 'thomas', reason: 'probe', date: '2026-12-08' });

function primaryCtx(): Ctx {
  const base = syntheticSources();
  const anchor = lib.buildAnchor(lib.measureTree({ root: SYN_ROOT, overrides: base }),
    { commit: '0'.repeat(40), date: '2026-12-03', grandfatheredPlans: [390, 2572] });
  return { label: 'synthetic', base, anchor, allowlist: lib.emptyAllowlist() };
}

/** A legitimate shrink as in the review's reproduction: one blank line in TopBar, one import gone, then --write. */
function shrunkCtx(from: Ctx): Ctx {
  const base: Sources = { ...from.base };
  base[TOPBAR] = replaceOnce("from 'react';\n\n", "from 'react';\n")(from.base[TOPBAR]!);
  base[MESSAGES] = replaceOnce('  useOldThing(x);\n', '')(replaceOnce("import { useOldThing } from './old-thing-store';\n", '')(from.base[MESSAGES]!));
  const allowlist = lib.writeAllowlist(from.anchor, from.allowlist, lib.measureTree({ root: SYN_ROOT, overrides: base }));
  return { label: 'after a legitimate shrink', base, anchor: from.anchor, allowlist };
}

const dropBlank = (t: string, n: number) => {
  const lines = t.split('\n');
  let left = n;
  const kept = lines.filter((l, i) => !(left > 0 && i > 0 && l.trim() === '' && left-- > 0));
  expect(left).toBe(0);
  return kept.join('\n');
};

/** Every negative (and positive) case, parameterised by the starting point. */
const CASES: [string, (ctx: Ctx) => void][] = [
  // ---- imports (F1, F2) -----------------------------------------------------------------------
  ['a new static import in a protected file is red, naming file and module', ctx => {
    const v = runIn(ctx, editIn(ctx, APP, t => NEW_APP_IMPORT + t));
    expect(groups(v)).toEqual(['imports']);
    expect(v[0].message).toContain(APP);
    expect(v[0].message).toContain(NEW_APP_TARGET);
  }],
  ['a new dynamic import in a protected file is red', ctx => {
    const v = runIn(ctx, editIn(ctx, BOOT, t => `${t}\nvoid import('../plugins/my-feature-plugin');\n`));
    expect(groups(v)).toEqual(['imports']);
    expect(text(v)).toContain(`${BOOT}: new dynamic import ${NEW_APP_TARGET}`);
  }],
  ['a same-count swap is red: module identities are compared, not numbers', ctx => {
    const o = editIn(ctx, MESSAGES, replaceOnce("from './drop-alert-store';", "from './drop-alert-store-v2';"));
    expect(measureIn(ctx, o).files[MESSAGES].import.length).toBe(measureIn(ctx).files[MESSAGES].import.length);
    const v = runIn(ctx, o);
    expect(groups(v)).toEqual(['imports']);
    expect(text(v)).toContain('src/core/hmi/drop-alert-store-v2');
  }],
  ['every import form counts: two per line, import {} from, export * from, multi-line', ctx => {
    const v = runIn(ctx, editIn(ctx, MESSAGES, t => `${t}\nimport './probe-a'; import './probe-b';\nimport {} from './probe-c';\nexport * from './probe-d';\nimport {\n  probeE,\n} from './probe-e';\n`));
    expect(v.filter(x => x.group === 'imports')).toHaveLength(5);
    for (const id of ['a', 'b', 'c', 'd', 'e']) expect(text(v)).toContain(`src/core/hmi/probe-${id}`);
  }],
  ['non-imports do not count: import text in a block comment, a line comment, a template string; import type', ctx => {
    const v = runIn(ctx, editIn(ctx, MESSAGES, t => `${t}\n/* import './probe-x1'; */\n// import './probe-x2';\nexport const PROBE_TEXT = \`import './probe-x3'\`;\nimport type { ProbeT } from './probe-x4';\nimport { type ProbeU } from './probe-x5';\n`));
    expect(v, text(v)).toEqual([]);
  }],
  ['import(variable) in a protected file is red (computed)', ctx => {
    const v = runIn(ctx, editIn(ctx, BOOT, t => `${t}\nconst probeName = './x';\nvoid import(probeName);\n`));
    expect(groups(v)).toEqual(['imports']);
    expect(text(v)).toContain('computed import import(probeName)');
  }],

  // ---- feature switches (F6) ------------------------------------------------------------------
  ['a new element in ALWAYS_SHOWN_PLUGINS is red', ctx => {
    const v = runIn(ctx, editIn(ctx, MESSAGES, replaceOnce("'drop-alert', ", "'drop-alert', 'my-feature', ")));
    expect(groups(v)).toEqual(['switches']);
    expect(text(v)).toContain('ALWAYS_SHOWN_PLUGINS:my-feature');
  }],
  ['a new string-list constant is red', ctx => {
    const v = runIn(ctx, editIn(ctx, MESSAGES, t => `${t}\nconst MY_FEATURE_IDS = ['probe-a', 'probe-b'];\n`));
    expect(groups(v)).toEqual(['switches']);
    expect(text(v)).toContain('MY_FEATURE_IDS:probe-a');
  }],
  ['a removed switch element is green', ctx => {
    const v = runIn(ctx, editIn(ctx, MESSAGES, replaceOnce("'drop-alert', ", '')));
    expect(v, text(v)).toEqual([]);
  }],
  ['a spread in a switch is resolved: ...[\'new-feature\'] is red; an unresolvable spread is red (finding 4)', ctx => {
    const literal = runIn(ctx, editIn(ctx, MESSAGES, replaceOnce("'web-error'])", "'web-error', ...['new-feature']])")));
    expect(groups(literal), text(literal)).toEqual(['switches']);
    expect(text(literal)).toContain('ALWAYS_SHOWN_PLUGINS:new-feature');
    const unresolved = runIn(ctx, editIn(ctx, MESSAGES, t => `${replaceOnce("'web-error'])", "'web-error', ...probeIds()])")(t)}function probeIds(): string[] { return []; }\n`));
    expect(groups(unresolved), text(unresolved)).toEqual(['switches']);
    expect(text(unresolved)).toContain('ALWAYS_SHOWN_PLUGINS:...probeIds()');
  }],
  ['ALWAYS_SHOWN_PLUGINS.add(\'x\') in place of a blank line is red (initializer, imports and lines unchanged)', ctx => {
    const o = editIn(ctx, MESSAGES, t => {
      const lines = t.split('\n');
      const at = lines.findIndex(l => l.startsWith('const ALWAYS_SHOWN_PLUGINS')) + 1;
      expect(lines[at].trim()).toBe('');
      lines[at] = "ALWAYS_SHOWN_PLUGINS.add('x');";
      return lines.join('\n');
    });
    const before = measureIn(ctx).files[MESSAGES];
    const m = measureIn(ctx, o).files[MESSAGES];
    expect(m.lines).toBe(before.lines);
    expect(m.import).toEqual(before.import);
    expect(m.switch).toEqual(before.switch);
    const v = runIn(ctx, o);
    expect(groups(v)).toEqual(['switches']);
    expect(text(v)).toContain(`ALWAYS_SHOWN_PLUGINS@${MESSAGES}#1`);
  }],
  ['equivalent mutation forms are red: X[\'add\'](), (X).add(), a local alias, a namespace import (finding 5)', ctx => {
    for (const form of ["ALWAYS_SHOWN_PLUGINS['add']('x');", "(ALWAYS_SHOWN_PLUGINS).add('x');",
      "const probeAlias = ALWAYS_SHOWN_PLUGINS;\nprobeAlias.add('x');", "(ALWAYS_SHOWN_PLUGINS as Set<string>)['delete']('web-error');"]) {
      const v = runIn(ctx, editIn(ctx, MESSAGES, t => `${t}${form}\n`));
      expect(groups(v), `${form}: ${text(v)}`).toEqual(['switches']);
      expect(text(v), form).toContain(`ALWAYS_SHOWN_PLUGINS@${MESSAGES}#1`);
    }
    const probe = 'src/core/hmi/probe-ns.ts';
    for (const body of ["gates.ORDER_PANEL_GATE.id = 'new-feature';", "gates['ORDER_PANEL_GATE'].slot = 'x';",
      "const { ORDER_PANEL_GATE: g } = gates;\ng.slot = 'x';", "Object.assign(gates.ORDER_PANEL_GATE, { slot: 'x' });"]) {
      const v = runIn(ctx, { [probe]: `import * as gates from './left-panel-visibility';\n${body}\n` });
      expect(groups(v), `${body}: ${text(v)}`).toEqual(['switches']);
      expect(text(v), body).toContain(`${GATES}: new mutation site of a feature switch ORDER_PANEL_GATE@${probe}#1`);
    }
  }],
  ['a mutation of an exported switch in an importing file is red', ctx => {
    const v = runIn(ctx, editIn(ctx, CART, t => `${t}\nORDER_PANEL_GATE.slot = 'probe';\n`));
    expect(groups(v)).toEqual(['switches']);
    expect(text(v)).toContain(`${GATES}: new mutation site of a feature switch ORDER_PANEL_GATE@${CART}#1`);
  }],
  ['a parameter or local that shadows a switch name is not the switch: green (finding 6)', ctx => {
    const param = runIn(ctx, editIn(ctx, CART, t => `${t}export function unrelated(ORDER_PANEL_GATE: { slot: string }): void { ORDER_PANEL_GATE.slot = 'x'; }\n`));
    expect(param, text(param)).toEqual([]);
    const local = runIn(ctx, editIn(ctx, MESSAGES, t => `${t}export function probeLocal(): void { const ALWAYS_SHOWN_PLUGINS = new Set<string>(); ALWAYS_SHOWN_PLUGINS.add('x'); }\n`));
    expect(local, text(local)).toEqual([]);
  }],

  // ---- plugin-first path (F7) -----------------------------------------------------------------
  ['release gates are declarative, even an approved value import fails', ctx => {
    const file = 'src/features/probe-gate.register.ts';
    const value = 'src/core/rv-release-gate.ts';
    const thin = thinRegister('probe-gate', 'defineProbeGateFeature');
    const edits = { [value]: 'export function isReleased() { return true; }',
      [file]: `import { isReleased } from '../core/rv-release-gate';\n${thin}` };
    const approval = { file, kind: 'registerImport', value, approvedBy: 'thomas', reason: 'probe', date: '2026-12-12' };
    for (const list of [ctx.allowlist, withApprovals(ctx, approval)]) {
      const violations = runIn(ctx, edits, list);
      expect(groups(violations)).toEqual(['register']);
      expect(text(violations)).toContain(`${file}: value import ${value}; use gate: in define`);
    }
    expect(runIn(ctx, { [file]: replaceOnce('features.define({', "features.define({ gate: 'probe.gate',")(thin) })).toEqual([]);
    for (const name of ['library-selector', 'pose-signals']) {
      const legacy = `src/features/${name}.register.ts`;
      const measured = { files: {}, registerFiles: { [legacy]: { registerImport: [value], deviation: [] } } };
      expect(lib.check(measured, ANCHOR, lib.emptyAllowlist())).toEqual([]);
      const removed = lib.emptyAllowlist();
      removed.removed[legacy] = { registerImport: [value] };
      removed.approvals.push({ ...approval, file: legacy });
      expect(text(lib.check(measured, ANCHOR, removed))).toContain('use gate: in define');
    }
  }],
  ['dynamic release-gate imports outside load and indirect isReleased uses cannot be approved', ctx => {
    const file = 'src/features/probe-gate.register.ts';
    const thin = thinRegister('probe-gate', 'defineProbeGateFeature');
    const helper = "import * as gates from './helper';\n";
    for (const [prefix, expression, violation] of [
      ['', "import('../core/rv-release-gate')", 'import-outside-load ../core/rv-release-gate'],
      [helper, "gates.isReleased('probe')", 'identifier isReleased'],
      [helper, 'gates.isReleased', 'identifier isReleased'],
    ]) {
      const edits = { [file]: prefix + thin.replace("origin: 'core',", `origin: 'core', probe: () => ${expression},`),
        'src/features/helper.ts': "export { isReleased } from '../core/rv-release-gate';" };
      const measured = measureIn(ctx, edits);
      const approvals = Object.entries(measured.registerFiles[file]).flatMap(([kind, values]) =>
        values.map((value: string) => ({ file, kind, value, approvedBy: 'thomas', reason: 'probe', date: '2026-12-12' })));
      for (const list of [ctx.allowlist, withApprovals(ctx, ...approvals)]) {
        const violations = lib.check(measured, ctx.anchor, list);
        expect(groups(violations)).toEqual(['register']);
        expect(text(violations)).toContain(`${file}: ${violation}; use gate: in define`);
      }
    }
    expect(runIn(ctx, { [file]: thin.replace('./probe-gate.body', '../core/rv-release-gate') })).toEqual([]);
  }],
  ['a new import of a thin *.register.ts in rv-viewer-features.ts is green; a new register file with a value import is red', ctx => {
    const thin = 'src/features/probe-thin.register.ts';
    const green = runIn(ctx, {
      [thin]: thinRegister('probe-thin', 'defineProbeThinFeature'),
      ...editIn(ctx, FEATURES, t => replaceOnce('  return features;', '  defineProbeThinFeature(features);\n  return features;')(
        replaceOnce("import type { FeatureLoader } from './rv-feature-loader';\n",
          "import type { FeatureLoader } from './rv-feature-loader';\nimport { defineProbeThinFeature } from '../features/probe-thin.register';\n")(t))),
    });
    expect(green, text(green)).toEqual([]);
    const fat = 'src/features/probe-fat.register.ts';
    const red = runIn(ctx, { [fat]: `import { registerFieldTypeTrigger } from '../core/engine/rv-component-types';\n${thinRegister('probe-fat', 'defineProbeFatFeature')}` });
    expect(groups(red)).toEqual(['register']);
    expect(text(red)).toContain(`${fat}: value import src/core/engine/rv-component-types`);
  }],
  ['register form: top-level void import(), import() outside load, embedded logic are red; a conforming file is green', ctx => {
    const f = 'src/features/probe-form.register.ts';
    const voidImport = thinRegister('probe-form', 'defineProbeForm', "void import('./probe-form.body');");
    expect(lib.registerDeviations(f, voidImport)).toEqual(expect.arrayContaining(['top-level ExpressionStatement', 'import-outside-load ./probe-form.body']));
    const outside = thinRegister('probe-form', 'defineProbeForm').replace("origin: 'core',", "origin: 'core', preload: () => import('./probe-form.body'),");
    expect(lib.registerDeviations(f, outside)).toEqual(['import-outside-load ./probe-form.body']);
    const logic = thinRegister('probe-form', 'defineProbeForm').replace('  features.define(', '  if (Math.random() > 2) return;\n  features.define(');
    expect(lib.registerDeviations(f, logic)).toEqual(['body defineProbeForm: IfStatement']);
    expect(lib.registerDeviations(f, thinRegister('probe-form', 'defineProbeForm'))).toEqual([]);
    expect(lib.registerDeviations(f, thinRegister('probe-form', 'defineProbeForm', '//\n'.repeat(120)))).toEqual(['lines-over-120']);
    for (const [label, body] of [['void import()', voidImport], ['outside load', outside], ['logic', logic]] as [string, string][]) {
      const v = runIn(ctx, { [f]: body });
      expect(groups(v), `${label}: ${text(v)}`).toEqual(['register']);
    }
    const ok = runIn(ctx, { [f]: thinRegister('probe-form', 'defineProbeForm') });
    expect(ok, text(ok)).toEqual([]);
  }],
  ['register form: an IIFE under load or in another property runs at registration and is red; load as a method is green (finding 1)', ctx => {
    const f = 'src/features/probe-form.register.ts';
    const base = thinRegister('probe-form', 'defineProbeForm');
    const iifeLoad = base.replace("load: () => import('./probe-form.body')",
      "load: (() => { void import('./probe-form.eager'); return () => import('./probe-form.body'); })()");
    expect(lib.registerDeviations(f, iifeLoad)).toEqual(expect.arrayContaining([
      'define defineProbeForm: call in load', 'define defineProbeForm: load is not a function',
      'import-outside-load ./probe-form.eager', 'import-outside-load ./probe-form.body']));
    const iifeLabel = base.replace("label: 'probe-form'", "label: (() => { console.log('registered'); return 'probe-form'; })()");
    expect(lib.registerDeviations(f, iifeLabel)).toEqual(['define defineProbeForm: call in label']);
    const awaitNew = base.replace("origin: 'core',", "origin: 'core', meta: new Map(), seen: (globalThis as { n?: number }).n = 1,");
    expect(lib.registerDeviations(f, awaitNew)).toEqual(['define defineProbeForm: assignment in seen', 'define defineProbeForm: new in meta']);
    for (const [label, body] of [['IIFE under load', iifeLoad], ['IIFE in label', iifeLabel], ['new / assignment', awaitNew]] as [string, string][]) {
      const v = runIn(ctx, { [f]: body });
      expect(groups(v), `${label}: ${text(v)}`).toEqual(['register']);
    }
    const method = base.replace("load: () => import('./probe-form.body')", "load() { return import('./probe-form.body'); }");
    expect(lib.registerDeviations(f, method)).toEqual([]);
    const fnExpr = base.replace("load: () => import('./probe-form.body')", "load: function load() { return import('./probe-form.body'); }");
    expect(lib.registerDeviations(f, fnExpr)).toEqual([]);
  }],
  ['15 new conforming registrations in rv-viewer-features.ts are green: declaration lines do not count to the pin', ctx => {
    const overrides: Sources = {};
    let imports = '', calls = '';
    for (let i = 1; i <= 15; i++) {
      const fn = `defineProbe${i}Feature`;
      overrides[`src/features/probe-${i}.register.ts`] = thinRegister(`probe-${i}`, fn);
      imports += `import { ${fn} } from '../features/probe-${i}.register';\n`;
      calls += `  ${fn}(features);\n`;
    }
    Object.assign(overrides, editIn(ctx, FEATURES, t => replaceOnce('  return features;', `${calls}  return features;`)(
      replaceOnce("import type { FeatureLoader } from './rv-feature-loader';\n", `import type { FeatureLoader } from './rv-feature-loader';\n${imports}`)(t))));
    expect(measureIn(ctx, overrides).files[FEATURES].lines).toBe(measureIn(ctx).files[FEATURES].lines);
    const v = runIn(ctx, overrides);
    expect(v, text(v)).toEqual([]);
  }],
  ['a registration call with an IIFE argument (~100 lines) counts in full: red (finding 2)', ctx => {
    const reg = 'src/features/probe-grow.register.ts';
    const iife = `  defineProbeGrowFeature((() => {\n${"    console.log('probe');\n".repeat(100)}    return features;\n  })());\n`;
    const o: Sources = {
      [reg]: thinRegister('probe-grow', 'defineProbeGrowFeature'),
      ...editIn(ctx, FEATURES, t => replaceOnce('  return features;', `${iife}  return features;`)(
        replaceOnce("import type { FeatureLoader } from './rv-feature-loader';\n",
          "import type { FeatureLoader } from './rv-feature-loader';\nimport { defineProbeGrowFeature } from '../features/probe-grow.register';\n")(t))),
    };
    expect(measureIn(ctx, o).files[FEATURES].lines - measureIn(ctx).files[FEATURES].lines).toBe(103);
    const v = runIn(ctx, o);
    expect(groups(v), text(v)).toEqual(['lines']);
    const member = runIn(ctx, {
      [reg]: thinRegister('probe-grow', 'defineProbeGrowFeature'),
      ...editIn(ctx, FEATURES, t => replaceOnce('  return features;', '  defineProbeGrowFeature(features, this.viewer.features, \'x\', 1, null);\n  return features;')(
        replaceOnce("import type { FeatureLoader } from './rv-feature-loader';\n",
          "import type { FeatureLoader } from './rv-feature-loader';\nimport { defineProbeGrowFeature } from '../features/probe-grow.register';\n")(t))),
    });
    expect(member, `declarative arguments stay exempt: ${text(member)}`).toEqual([]);
  }],

  // ---- the host calls the generated core index (plan-2703 F3, 9.5a) ---------------------------
  ['index import: approved and in generator grammar is green; without the approval it is red', ctx => {
    const v = runIn(ctx, onIndex(ctx), indexApproved(ctx));
    expect(v, text(v)).toEqual([]);
    expect(measureIn(ctx, onIndex(ctx)).files[FEATURES].indexProblems).toEqual([]);
    const unapproved = runIn(ctx, onIndex(ctx));
    expect(groups(unapproved), text(unapproved)).toEqual(['imports']);
    expect(text(unapproved)).toContain(`${FEATURES}: new import ${INDEX}`);
  }],
  ['index grammar (9.5a): a logic statement, a .body import, a call instead of an identifier, a mutation of CORE_FEATURES are red', ctx => {
    const bad: [string, string, RegExp][] = [
      ['logic statement', `${INDEX_TEXT}if (globalThis.length > 2) console.log('x');\n`, /IfStatement is not part of the generated index/],
      ['.body import', INDEX_TEXT.replace("from './existing.register'", "from './existing.body'"), /import is not "import \{ define… \} from '\.\/<id>\.register'"/],
      ['call instead of an identifier', INDEX_TEXT.replace('  defineExistingFeature,', '  defineExistingFeature(),'), /element defineExistingFeature\(\) is neither/],
      ['mutation in the index', `${INDEX_TEXT}(CORE_FEATURES as unknown as unknown[]).push(defineExistingFeature);\n`, /ExpressionStatement is not part of the generated index/],
      ['hand-edited whitespace', INDEX_TEXT.replace('  defineExistingFeature,', '    defineExistingFeature,'), /not the generated form/],
      ['an origin other than core', INDEX_TEXT.replace('  defineExistingFeature,', "  [defineExistingFeature, 'community'],"), /origin 'community'/],
    ];
    for (const [label, indexText, message] of bad) {
      expect(indexText, `${label}: the fixture edit must change the index`).not.toBe(INDEX_TEXT);
      const v = runIn(ctx, { ...onIndex(ctx), [INDEX]: indexText }, indexApproved(ctx));
      expect(groups(v), `${label}: ${text(v)}`).toEqual(['index']);
      expect(text(v), label).toMatch(message);
    }
  }],
  ['index use in the host (9.5a): a second index import, an aliased or namespace import, a mutation of CORE_FEATURES are red', ctx => {
    const host = (fn: (t: string) => string): Sources => ({ ...onIndex(ctx), [FEATURES]: fn(onIndex(ctx)[FEATURES]!) });
    const bad: [string, Sources, RegExp][] = [
      ['second index import', host(t => t.replace(INDEX_IMPORT, INDEX_IMPORT + INDEX_IMPORT)), /2 imports of src\/features\/core-features\.index\.ts/],
      ['aliased import', host(t => t.replace(INDEX_IMPORT, "import { CORE_FEATURES as LIST } from '../features/core-features.index';\n").replace('of CORE_FEATURES', 'of LIST')), /import form/],
      ['namespace import', host(t => t.replace(INDEX_IMPORT, "import * as idx from '../features/core-features.index';\n").replace('of CORE_FEATURES', 'of idx.CORE_FEATURES')), /import form/],
      ['mutation in the host', host(t => t.replace('  return features;', '  (CORE_FEATURES as unknown as unknown[]).push(1);\n  return features;')), /1 mutation site\(s\) of CORE_FEATURES/],
    ];
    for (const [label, o, message] of bad) {
      const v = runIn(ctx, o, indexApproved(ctx));
      expect(groups(v), `${label}: ${text(v)}`).toEqual(['index']);
      expect(text(v), label).toMatch(message);
    }
  }],
  ['index entries resolve to register files whose form the register group checks; a second generated index is a new import (9.5a)', ctx => {
    const fat = runIn(ctx, { ...onIndex(ctx), [EXISTING_REGISTER]: `import { registerFieldTypeTrigger } from '../core/engine/rv-component-types';\n${thinRegister('existing', 'defineExistingFeature')}` }, indexApproved(ctx));
    expect(groups(fat), text(fat)).toEqual(['register']);
    expect(text(fat)).toContain(`${EXISTING_REGISTER}: value import src/core/engine/rv-component-types`);
    const gone = runIn(ctx, { ...onIndex(ctx), [INDEX]: INDEX_TEXT.replace("'./existing.register'", "'./gone.register'") }, indexApproved(ctx));
    expect(groups(gone), text(gone)).toEqual(['index']);
    expect(text(gone)).toContain('index entry defineExistingFeature: ./gone.register resolves to no src/features/*.register.ts');
    const second = 'src/features/extra-features.index.ts';
    const v = runIn(ctx, {
      ...onIndex(ctx), [second]: INDEX_TEXT,
      [FEATURES]: onIndex(ctx)[FEATURES]!.replace(INDEX_IMPORT, `${INDEX_IMPORT}import { CORE_FEATURES as MORE } from '../features/extra-features.index';\n`),
    }, indexApproved(ctx));
    expect(groups(v), text(v)).toEqual(['imports']);
    expect(text(v)).toContain(`${FEATURES}: new import ${second}`);
  }],

  // ---- approvals (F4) -------------------------------------------------------------------------
  ['approvals: missing approvedBy, "legacy", grandfathered outside the list are red; a valid thomas entry is green', ctx => {
    const o = editIn(ctx, APP, t => NEW_APP_IMPORT + t);
    const entry = { file: APP, kind: 'import', value: NEW_APP_TARGET, reason: 'probe', date: '2026-12-03' };
    expect(groups(runIn(ctx, o, withApprovals(ctx, { ...entry })))).toEqual(['approvals', 'imports']);
    expect(groups(runIn(ctx, o, withApprovals(ctx, { ...entry, approvedBy: 'legacy' })))).toEqual(['approvals', 'imports']);
    const outside = runIn(ctx, o, withApprovals(ctx, { ...entry, approvedBy: 'grandfathered:plan-9999' }));
    expect(groups(outside)).toEqual(['approvals', 'imports']);
    expect(text(outside)).toContain('plan-9999 is not on the closed grandfathered list');
    expect(groups(runIn(ctx, o, withApprovals(ctx, { ...entry, approvedBy: 'thomas', reason: '' })))).toEqual(['approvals', 'imports']);
    const grandfathered = runIn(ctx, o, withApprovals(ctx, { ...entry, approvedBy: 'grandfathered:plan-2572' }));
    expect(grandfathered, text(grandfathered)).toEqual([]);
    const thomas = runIn(ctx, o, withApprovals(ctx, { ...entry, approvedBy: 'thomas' }));
    expect(thomas, text(thomas)).toEqual([]);
  }],
  ['a stale approval is red and points to --write', ctx => {
    const v = runIn(ctx, {}, withApprovals(ctx, { file: APP, kind: 'import', value: NEW_APP_TARGET, approvedBy: 'thomas', reason: 'probe', date: '2026-12-03' }));
    expect(groups(v)).toEqual(['approvals']);
    expect(text(v)).toContain('stale approval');
    expect(text(v)).toContain('node scripts/core-plugin-boundary.mjs --write');
  }],
  ['the grandfathered list extended in the allowlist is red (not a subset of the anchor)', ctx => {
    expect(groups(runIn(ctx, {}, { ...structuredClone(ctx.allowlist), grandfatheredPlans: [...ctx.anchor.grandfatheredPlans, 9999] }))).toEqual(['anchor']);
    expect(groups(runIn(ctx, {}, { ...structuredClone(ctx.allowlist), grandfatheredRemoved: [9999] }))).toEqual(['anchor']);
  }],

  // ---- remove, --write, re-add ----------------------------------------------------------------
  ['import removed -> green; --write; import re-added -> red (back only through an approval)', ctx => {
    const o = editIn(ctx, MESSAGES, replaceOnce("import { useDropAlert } from './drop-alert-store';\n", ''));
    const green = runIn(ctx, o);
    expect(green, text(green)).toEqual([]);
    const written = lib.writeAllowlist(ctx.anchor, ctx.allowlist, measureIn(ctx, o));
    expect(written.removed[MESSAGES].import).toContain('src/core/hmi/drop-alert-store.ts');
    const red = runIn(ctx, {}, written);
    expect(groups(red)).toEqual(['imports']);
    expect(text(red)).toContain('src/core/hmi/drop-alert-store.ts');
    const approved = runIn(ctx, {}, { ...written, approvals: [{ file: MESSAGES, kind: 'import', value: 'src/core/hmi/drop-alert-store.ts', approvedBy: 'thomas', reason: 'probe', date: '2026-12-03' }] });
    expect(approved, text(approved)).toEqual([]);
  }],
  ['a removed approval does not come back: identical entry restored is red, dropped record is red against the base (finding 7)', ctx => {
    const o = editIn(ctx, APP, t => NEW_APP_IMPORT + t);
    const approval: Approval = { file: APP, kind: 'import', value: NEW_APP_TARGET, approvedBy: 'thomas', reason: 'probe', date: '2026-12-03' };
    const approvedList = withApprovals(ctx, approval);
    expect(runIn(ctx, o, approvedList), 'approved import').toEqual([]);
    // the import goes away -> --write drops the approval and records its identity
    const written = lib.writeAllowlist(ctx.anchor, approvedList, measureIn(ctx));
    expect(written.approvals).toEqual([]);
    expect(written.removedApprovals).toEqual([{ file: APP, kind: 'import', value: NEW_APP_TARGET, approvedBy: 'thomas', date: '2026-12-03' }]);
    expect(lib.compareMonotonic(approvedList, written)).toEqual([]);
    // rollback: import and the identical old approval come back
    const restored = runIn(ctx, o, { ...structuredClone(written), approvals: [approval] });
    expect(groups(restored), text(restored)).toEqual(['approvals', 'imports']);
    expect(text(restored)).toContain('was removed before');
    // rollback including the record: red against the merge base
    expect(lib.compareMonotonic(written, { ...structuredClone(written), removedApprovals: [], approvals: [approval] }).join('\n')).toContain('removedApprovals');
    // an approval dropped by hand without a record: red against the merge base
    expect(lib.compareMonotonic(approvedList, { ...structuredClone(approvedList), approvals: [] }).join('\n')).toContain('without a removedApprovals record');
    // --write with the merge base records it as well
    expect(lib.writeAllowlist(ctx.anchor, { ...structuredClone(approvedList), approvals: [] }, measureIn(ctx), approvedList).removedApprovals).toHaveLength(1);
    // a NEW approval (new date) is a new decision and green
    const fresh = runIn(ctx, o, { ...structuredClone(written), approvals: [{ ...approval, date: '2026-12-04' }] });
    expect(fresh, text(fresh)).toEqual([]);
  }],

  // ---- line pins (F5) -------------------------------------------------------------------------
  ['lines +20 over the pin are green, +21 red; a pin raise without an approval is red', ctx => {
    const pin = pinOf(ctx, TOPBAR);
    const pad = (n: number) => editIn(ctx, TOPBAR, t => `${t}${t.endsWith('\n') ? '' : '\n'}${'// pad\n'.repeat(n)}`);
    const plus20 = pad(20), plus21 = pad(21);
    expect(measureIn(ctx, plus20).files[TOPBAR].lines - pin).toBe(20);
    expect(runIn(ctx, plus20), text(runIn(ctx, plus20))).toEqual([]);
    const red = runIn(ctx, plus21);
    expect(groups(red)).toEqual(['lines']);
    expect(text(red)).toContain(`${TOPBAR}: pinned ${pin}, now ${pin + 21}`);
    const raised = { ...structuredClone(ctx.allowlist), linePins: { ...ctx.allowlist.linePins, [TOPBAR]: ctx.anchor.files[TOPBAR].lines + 5 } };
    expect(groups(runIn(ctx, {}, raised))).toEqual(['lines']);
    const approvedRaise = withApprovals(ctx, { file: TOPBAR, kind: 'lines', value: pin + 21, approvedBy: 'thomas', reason: 'probe', date: '2026-12-03' });
    expect(runIn(ctx, plus21, approvedRaise), text(runIn(ctx, plus21, approvedRaise))).toEqual([]);
  }],
  ['rv-scene-loader.ts -100, --write, then +90 is red (the lowered pin holds)', ctx => {
    const pin = pinOf(ctx, LOADER);
    const minus100 = editIn(ctx, LOADER, t => dropBlank(t, 100));
    expect(measureIn(ctx, minus100).files[LOADER].lines).toBe(pin - 100);
    expect(runIn(ctx, minus100), text(runIn(ctx, minus100))).toEqual([]);
    const written = lib.writeAllowlist(ctx.anchor, ctx.allowlist, measureIn(ctx, minus100));
    expect(written.linePins[LOADER]).toBe(pin - 100);
    const plus90 = editIn(ctx, LOADER, t => dropBlank(t, 10));
    expect(runIn(ctx, plus90), 'against the previous allowlist it is within the pin').toEqual([]);
    expect(groups(runIn(ctx, plus90, written))).toEqual(['lines']);
  }],

  // ---- generator (F10) ------------------------------------------------------------------------
  ['--write never adds an approval, never raises a pin, never touches the anchor', ctx => {
    const o = { ...editIn(ctx, APP, t => NEW_APP_IMPORT + t), ...editIn(ctx, TOPBAR, t => `${t}\n${'// grow\n'.repeat(60)}`) };
    const anchorBefore = JSON.stringify(ctx.anchor);
    const input = withApprovals(ctx, { file: APP, kind: 'import', value: 'src/plugins/never-there', approvedBy: 'thomas', reason: 'stale probe', date: '2026-12-03' });
    const written = lib.writeAllowlist(ctx.anchor, input, measureIn(ctx, o));
    expect(JSON.stringify(ctx.anchor)).toBe(anchorBefore);
    expect(written.approvals, 'the stale approval is dropped and nothing is added for the new import').toEqual([]);
    for (const [file, pin] of Object.entries(written.linePins)) expect(pin).toBeLessThanOrEqual(ctx.anchor.files[file].lines);
    expect(written.linePins[TOPBAR] ?? ctx.anchor.files[TOPBAR].lines, 'a grown file keeps its pin, never a raised one').toBe(pinOf(ctx, TOPBAR));
    for (const [file, kinds] of Object.entries(written.removed)) {
      for (const [kind, keys] of Object.entries(kinds)) {
        const known = (ctx.anchor.files[file] as unknown as KeyLists | undefined)?.[kind] ?? ctx.anchor.registerFiles[file]?.[kind] ?? [];
        for (const k of keys) expect(known, `removed ${file} ${kind} ${k} must come from the anchor`).toContain(k);
      }
    }
    expect(groups(runIn(ctx, o, written))).toEqual(['imports', 'lines']);
  }],
];

describe('core-plugin-boundary (plan-2617, contract-plugins Rule 10)', () => {
  afterAll(() => rmSync(SYN_ROOT, { recursive: true, force: true }));

  // ---- the real tree --------------------------------------------------------------------------
  it('the real tree is green: the complete guard (anchor integrity, merge base, check) as --check runs it', () => {
    const violations = lib.guard({ root: ROOT });
    expect(violations, text(violations)).toEqual([]);
  }, SLOW);

  it('the anchor is intact (canonical sha256 pinned here and in the library) and covers all 13 files, 23+ register files, 259 plans', () => {
    expect(lib.ANCHOR_SHA256, 'test and library pin the same anchor').toBe(ANCHOR_SHA256);
    expect(lib.anchorSha256(ANCHOR_TEXT), 'the anchor changed: that is a contract exception and needs Thomas\'s word').toBe(ANCHOR_SHA256);
    expect(Object.keys(ANCHOR.files).sort()).toEqual([...lib.PROTECTED_FILES].sort());
    expect(ANCHOR.takenAt.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(ANCHOR.tolerance).toBe(20);
    expect(ANCHOR.grandfatheredPlans).toHaveLength(GRANDFATHERED_COUNT);
    expect(ANCHOR.grandfatheredPlans.slice(0, 3)).toEqual([390, 406, 439]);
    expect(ANCHOR.grandfatheredPlans.at(-1)).toBe(2612);
    expect(ANCHOR.grandfatheredPlans).not.toContain(2598);
    expect(ANCHOR.grandfatheredPlans).not.toContain(2617);
    expect(Object.keys(ANCHOR.registerFiles).length).toBeGreaterThanOrEqual(23);
  });

  it.skipIf(!HAS_GIT)('the allowlist only shrinks against the merge base (git and a main base required: fail closed)', () => {
    const base = lib.allowlistAtMergeBase(ROOT);
    expect(['ok', 'absent'], `the merge-base comparison must be possible: ${base.status} ${base.error ?? ''}`).toContain(base.status);
    const current = JSON.parse(readFileSync(resolve(ROOT, ALLOWLIST_REL), 'utf8')) as Allowlist;
    const drift = lib.compareMonotonic(base.status === 'ok' ? base.json! : null, current);
    expect(drift, drift.join('\n')).toEqual([]);
  }, SLOW);

  it('a changed anchor (one element added, an in-file sha256 recomputed to match) is red against the pinned constant', () => {
    const changed = structuredClone(ANCHOR) as Anchor & { sha256?: string };
    changed.files[MESSAGES].import.push(NEW_APP_TARGET);
    changed.sha256 = lib.anchorSha256(JSON.stringify({ ...changed, sha256: undefined }));
    expect(lib.anchorSha256(JSON.stringify(changed, null, 2))).not.toBe(ANCHOR_SHA256);
    const v = lib.guard({ root: ROOT, anchorText: ANCHOR_TEXT.replace('"tolerance": 20', '"tolerance": 100000') });
    expect(groups(v), text(v)).toEqual(['anchor']);
    expect(text(v)).toContain('changed: canonical sha256');
  }, SLOW);

  it('anchor with CRLF instead of LF keeps its hash; changed content does not (canonical hash)', () => {
    expect(lib.anchorSha256(ANCHOR_TEXT.replace(/\r?\n/g, '\r\n'))).toBe(ANCHOR_SHA256);
    expect(lib.anchorSha256(ANCHOR_TEXT.replace(/\r?\n/g, '\n'))).toBe(ANCHOR_SHA256);
    expect(lib.anchorSha256(ANCHOR_TEXT.replace('"tolerance": 20', '"tolerance": 21'))).not.toBe(ANCHOR_SHA256);
  });

  it('--anchor refuses when the anchor exists', () => {
    const r = spawnSync(process.execPath, [CLI, '--anchor'], { cwd: ROOT, encoding: 'utf8' });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('refused');
    expect(readFileSync(resolve(ROOT, ANCHOR_REL), 'utf8')).toBe(ANCHOR_TEXT);
  }, SLOW);

  it('--check on the real tree gives the result of the test (0 violations, exit 0)', () => {
    const r = spawnSync(process.execPath, [CLI, '--check'], { cwd: ROOT, encoding: 'utf8' });
    expect(r.stdout, r.stderr).toContain('0 violation(s)');
    expect(r.status).toBe(0);
  }, SLOW);

  // ---- every case on the synthetic tree (finding 8) -------------------------------------------
  const PRIMARY = primaryCtx();
  it('the synthetic tree is green against its own anchor', () => {
    const v = runIn(PRIMARY);
    expect(v, text(v)).toEqual([]);
    expect(PRIMARY.anchor.files[MESSAGES].switch).toContain('ALWAYS_SHOWN_PLUGINS:drop-alert');
    expect(PRIMARY.anchor.files[FEATURES].import).toContain(EXISTING_REGISTER);
  }, SLOW);
  for (const [name, fn] of CASES) it(name, () => fn(PRIMARY), SLOW);

  it('after a legitimate shrink (TopBar -1 line, an import removed, --write) every case still holds', () => {
    const shrunk = shrunkCtx(PRIMARY);
    expect(shrunk.allowlist.linePins[TOPBAR]).toBe(PRIMARY.anchor.files[TOPBAR].lines - 1);
    expect(shrunk.allowlist.removed[MESSAGES].import).toContain('src/core/hmi/old-thing-store.ts');
    expect(lib.compareMonotonic(PRIMARY.allowlist, shrunk.allowlist)).toEqual([]);
    expect(runIn(shrunk), text(runIn(shrunk))).toEqual([]);
    for (const [name, fn] of CASES) {
      try { fn(shrunk); } catch (error) { throw new Error(`${shrunk.label}: ${name}: ${(error as Error).message}`); }
    }
  }, SLOW);

  // ---- merge base, rollback and CLI (temp git repos) ------------------------------------------
  describe('merge base: rollback is red, every git failure is red (fail closed)', () => {
    const dirs: string[] = [];
    afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
    const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.email=fixture@example.invalid', '-c', 'user.name=Fixture',
      '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    const lowered: Allowlist = {
      removed: { [MESSAGES]: { import: ['src/core/hmi/drop-alert-store.ts'] } }, linePins: { [TOPBAR]: 480 },
      grandfatheredRemoved: [390], approvals: [],
    };
    /** A repo on branch `side` with a first commit; origin/main points at it unless `noMain`. */
    function repo(first: Allowlist | null, { noMain = false, extra = {} as Record<string, string> } = {}) {
      const dir = mkdtempSync(join(tmpdir(), 'core-plugin-boundary-'));
      dirs.push(dir);
      git(dir, 'init', '-q');
      git(dir, 'symbolic-ref', 'HEAD', 'refs/heads/side');
      mkdirSync(join(dir, 'tests/fixtures'), { recursive: true });
      const commit = (a: Allowlist | null, files: Record<string, string> = {}) => {
        if (a) writeFileSync(join(dir, ALLOWLIST_REL), JSON.stringify(a, null, 2));
        else writeFileSync(join(dir, 'README'), 'no allowlist yet\n');
        for (const [rel, body] of Object.entries(files)) writeFileSync(join(dir, rel), body);
        git(dir, 'add', '-A');
        git(dir, 'commit', '-q', '--allow-empty', '-m', 'fixture');
        return git(dir, 'rev-parse', 'HEAD');
      };
      const base = commit(first, extra);
      if (!noMain) git(dir, 'update-ref', 'refs/remotes/origin/main', base);
      return { dir, commit, base };
    }

    it('pin lowered, then the pin entry deleted (and the code back) is red', () => {
      const r = repo(lowered);
      const rolledBack = { ...structuredClone(lowered), linePins: {} };
      r.commit(rolledBack);
      const at = lib.allowlistAtMergeBase(r.dir, ALLOWLIST_REL);
      expect(at.status).toBe('ok');
      expect(at.ref).toBe(r.base);
      expect(lib.compareMonotonic(at.json!, rolledBack).join('\n')).toContain(`linePins ${TOPBAR} (480) was deleted`);
      expect(lib.compareMonotonic(at.json!, { ...structuredClone(lowered), linePins: { [TOPBAR]: 490 } }).join('\n')).toContain('rose from 480 to 490');
    }, SLOW);

    it('a removed entry deleted (and the import back) is red; grandfatheredRemoved only grows', () => {
      const r = repo(lowered);
      const rolledBack = { ...structuredClone(lowered), removed: {} };
      r.commit(rolledBack);
      const at = lib.allowlistAtMergeBase(r.dir, ALLOWLIST_REL);
      expect(lib.compareMonotonic(at.json!, rolledBack).join('\n')).toContain('drop-alert-store.ts" was dropped since the merge base');
      expect(lib.compareMonotonic(at.json!, { ...structuredClone(lowered), grandfatheredRemoved: [] })).toHaveLength(1);
      expect(lib.compareMonotonic(at.json!, lowered)).toEqual([]);
    }, SLOW);

    it('an approval removed on main and restored identically (record dropped) is red (finding 7)', () => {
      const approval: Approval = { file: APP, kind: 'import', value: NEW_APP_TARGET, approvedBy: 'thomas', reason: 'probe', date: '2026-12-03' };
      const onMain: Allowlist = { ...structuredClone(lowered), removedApprovals: [{ file: APP, kind: 'import', value: NEW_APP_TARGET, approvedBy: 'thomas', date: '2026-12-03' }] };
      const r = repo(onMain);
      const rolledBack = { ...structuredClone(lowered), approvals: [approval] };
      r.commit(rolledBack);
      const at = lib.allowlistAtMergeBase(r.dir, ALLOWLIST_REL);
      expect(at.status).toBe('ok');
      expect(lib.compareMonotonic(at.json!, rolledBack).join('\n')).toContain('removedApprovals');
    }, SLOW);

    it('on main itself the parent is the base; no fixture on the base (first landing) is absent', () => {
      const r = repo(lowered);
      const head = r.commit({ ...structuredClone(lowered), linePins: {} });
      git(r.dir, 'update-ref', 'refs/remotes/origin/main', head);
      const onMain = lib.allowlistAtMergeBase(r.dir, ALLOWLIST_REL);
      expect(onMain.status).toBe('ok');
      expect(onMain.ref).toBe(r.base);
      expect(lib.compareMonotonic(onMain.json!, { ...structuredClone(lowered), linePins: {} })).toHaveLength(1);

      const fresh = repo(null);
      fresh.commit(lowered);
      const first = lib.allowlistAtMergeBase(fresh.dir, ALLOWLIST_REL);
      expect(first.status, first.error).toBe('absent');
      expect(first.ref).toBe(fresh.base);
      expect(lib.compareMonotonic(null, lowered)).toEqual([]);
    }, SLOW);

    it('no git, a .git without a resolvable HEAD, no main ref, unrelated history, an ancestor that is not main, a missing object: all red (finding 3)', () => {
      const bad = (label: string, at: BaseResult) => {
        expect(['error', 'git-unavailable'], `${label}: ${JSON.stringify(at)}`).toContain(at.status);
        const v = lib.guard({ root: ROOT, mergeBase: at });
        expect(groups(v), `${label}: ${text(v)}`).toEqual(['monotonic']);
      };
      const r0 = repo(lowered);
      expect(lib.allowlistAtMergeBase(r0.dir, ALLOWLIST_REL, { git: 'git-binary-that-does-not-exist' }).status).toBe('git-unavailable');
      bad('no git binary', lib.allowlistAtMergeBase(r0.dir, ALLOWLIST_REL, { git: 'git-binary-that-does-not-exist' }));

      const unborn = mkdtempSync(join(tmpdir(), 'core-plugin-boundary-unborn-'));
      dirs.push(unborn);
      git(unborn, 'init', '-q');
      const unbornAt = lib.allowlistAtMergeBase(unborn, ALLOWLIST_REL);
      expect(unbornAt.error).toContain('HEAD can not be resolved');
      bad('a .git without a resolvable HEAD', unbornAt);

      const noMain = repo(lowered, { noMain: true });
      noMain.commit({ ...structuredClone(lowered), linePins: {} });
      bad('no main ref', lib.allowlistAtMergeBase(noMain.dir, ALLOWLIST_REL));

      const unrelated = repo(lowered);
      unrelated.commit({ ...structuredClone(lowered), linePins: {} });
      const tree = git(unrelated.dir, 'rev-parse', 'HEAD^{tree}');
      const orphan = git(unrelated.dir, 'commit-tree', tree, '-m', 'orphan');
      git(unrelated.dir, 'update-ref', 'refs/remotes/origin/main', orphan);
      bad('unrelated history', lib.allowlistAtMergeBase(unrelated.dir, ALLOWLIST_REL));

      const behind = repo(lowered);
      const tip = behind.commit({ ...structuredClone(lowered), linePins: {} });
      git(behind.dir, 'update-ref', 'refs/remotes/origin/main', tip);
      git(behind.dir, 'checkout', '-q', '--detach', behind.base);
      bad('ancestor of main, not main', lib.allowlistAtMergeBase(behind.dir, ALLOWLIST_REL));

      const missing = repo(lowered);
      missing.commit({ ...structuredClone(lowered), linePins: {} });
      const blob = git(missing.dir, 'rev-parse', `${missing.base}:${ALLOWLIST_REL}`);
      const object = join(missing.dir, '.git', 'objects', blob.slice(0, 2), blob.slice(2));
      chmodSync(object, 0o666);
      rmSync(object, { force: true });
      bad('missing blob object', lib.allowlistAtMergeBase(missing.dir, ALLOWLIST_REL));
    }, SLOW);

    it('a tree without .git (community export): no-repo, only the merge-base comparison is skipped, the anchor stays red', () => {
      const exported = mkdtempSync(join(tmpdir(), 'core-plugin-boundary-export-'));
      dirs.push(exported);
      for (const rel of [ANCHOR_REL, ALLOWLIST_REL]) cpSync(resolve(ROOT, rel), join(exported, rel));
      expect(existsSync(join(exported, '.git'))).toBe(false);
      expect(lib.allowlistAtMergeBase(exported, ALLOWLIST_REL)).toEqual({ status: 'no-repo' });
      // A missing git binary does not matter: git is never called without .git.
      expect(lib.allowlistAtMergeBase(exported, ALLOWLIST_REL, { git: 'git-binary-that-does-not-exist' })).toEqual({ status: 'no-repo' });

      const measured = lib.measureTree({ root: ROOT });
      const notes: string[] = [];
      const green = lib.guard({ root: exported, measured, onNote: n => notes.push(n) });
      expect(green, text(green)).toEqual([]);
      expect(notes.join(' ')).toContain('merge-base monotonic comparison skipped');

      const red = lib.guard({ root: exported, measured, anchorText: ANCHOR_TEXT.replace('"tolerance": 20', '"tolerance": 100000') });
      expect(groups(red), text(red)).toEqual(['anchor']);

      const cli = spawnSync(process.execPath, [CLI, '--check', '--root', exported], { cwd: exported, encoding: 'utf8' });
      expect(cli.stdout).toContain('[core-plugin-boundary] note: no .git at');
      expect(cli.stdout).not.toContain('[monotonic]');
    }, SLOW);

    // ---- the CLI runs the same guard (finding 9) ----------------------------------------------
    it('CLI --check: green on a clean temp repo; red on a changed anchor, without git, on a rollback', () => {
      const cli = (dir: string, env: NodeJS.ProcessEnv = process.env) =>
        spawnSync(process.execPath, [CLI, '--check', '--root', dir], { cwd: dir, encoding: 'utf8', env });
      const start = { ...lib.emptyAllowlist(), linePins: { [TOPBAR]: 480 } };
      const r = repo(start, { extra: { [ANCHOR_REL]: ANCHOR_TEXT } });
      r.commit(start);
      const green = cli(r.dir);
      expect(green.status, green.stdout + green.stderr).toBe(0);
      expect(green.stdout).toContain('0 violation(s)');

      writeFileSync(join(r.dir, ANCHOR_REL), ANCHOR_TEXT.replace('"tolerance": 20', '"tolerance": 100000'));
      const anchorChanged = cli(r.dir);
      expect(anchorChanged.status, anchorChanged.stdout).toBe(1);
      expect(anchorChanged.stdout).toContain('[anchor]');
      writeFileSync(join(r.dir, ANCHOR_REL), ANCHOR_TEXT);

      const noPath = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== 'PATH'));
      const noGit = cli(r.dir, { ...noPath, PATH: '' });
      expect(noGit.status, noGit.stdout + noGit.stderr).toBe(1);
      expect(noGit.stdout).toContain('[monotonic] merge-base comparison impossible (git-unavailable)');

      r.commit({ ...structuredClone(start), linePins: {} });
      const rollback = cli(r.dir);
      expect(rollback.status, rollback.stdout).toBe(1);
      expect(rollback.stdout).toContain(`[monotonic] linePins ${TOPBAR} (480) was deleted since the merge base`);
    }, SLOW);
  });
});
