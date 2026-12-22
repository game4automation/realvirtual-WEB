// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-510 §9.4, whole UI since plan-2698 — the HMI design guardrail as a gate.
 *
 * ESLint runs in no CI, so the `rv/hmi-design` rule of `eslint.config.js` is
 * enforced HERE (part of `npm run test:node` and `npm run test:all`):
 *
 *  1. The rule covers every UI file (`src/**\/*.tsx`, `HMI_DESIGN_SCOPE`) except the
 *     named ignores (`HMI_DESIGN_IGNORES`), also where a later config block sets
 *     `no-restricted-syntax` again (typography / block scopes, plan-2698 F1).
 *  2. With the frozen baseline (`eslint-suppressions.json`) applied there are 0
 *     design errors — a NEW local colour / numeric font size / px column /
 *     `type="number"` is red. A file above its frozen count is red with ALL its
 *     findings (ESLint suppression semantics), not only the new one.
 *  3. The baseline is current: no entry allows more violations than the file
 *     still has ("stale" → `npm run lint:prune`).
 *  4. The baseline never grows: its file count and violation total must equal
 *     the ceiling below. Raising a ceiling is a visible edit of THIS file and is
 *     forbidden without the user's approval (DESIGN.md, CLAUDE.md); after a
 *     `lint:prune` the ceiling is LOWERED to the new measurement.
 *  5. The inspector files (`HMI_INSPECTOR_SCOPE`, plan-510/514) never carry an
 *     entry, and no entry leaves the WEB root (tier-boundary 3/4: the Private UI
 *     has its own gate and baseline in the Private repo).
 *  6. The selectors themselves are pinned by permanent fixtures
 *     (`tests/fixtures/hmi-lint/*.tsx`).
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ESLint, type Linter } from 'eslint';

const ROOT = resolve(__dirname, '..');
const RULE = 'no-restricted-syntax';

/**
 * The frozen size of `eslint-suppressions.json` — only ever LOWERED.
 * Bootstrap (plan-510): 14 files / 172 violations; plan-514 emptied it for the
 * inspector scope. plan-2698 widened the rule to the whole UI: the one-time
 * bootstrap over `src/**\/*.tsx` (Thomas' approval, plan-2698 D1) sets the value
 * measured at its merge state.
 */
const SUPPRESSION_CEILING = { files: 245, total: 3020 } as const;

/** Files plan-510 made clean — they must never re-enter the baseline. */
const CLEAN_FILES = [
  'src/core/hmi/FmuAttachAction.tsx',
  'src/core/hmi/rv-fmu-parameters-field-renderer.tsx',
  'src/core/hmi/FmuTrustDialog.tsx',
  'src/core/hmi/rv-field-editors.tsx',
  'src/core/hmi/rv-inspector-row.tsx',
  'src/core/hmi/rv-inspector-blocks.tsx',
];

/** Files whose later config block used to replace the design restrictions (plan-2698, SOL finding 3). */
const OVERLAY_FILES = [
  'src/core/hmi/DragNumberField.tsx',
  'src/core/hmi/ReferencePickerRow.tsx',
  'src/core/hmi/rv-signal-badge.tsx',
];

/** One hex colour and one numeric font size, appended in memory (never written to disk). */
const PROBE = "\nexport const __rvHmiDesignProbe = { color: '#123456', fontSize: 13 };\n";

type Suppressions = Record<string, Record<string, { count: number }>>;
type Restriction = { selector: string; message: string };

interface HmiConfig {
  HMI_DESIGN_SCOPE: string[];
  HMI_INSPECTOR_SCOPE: string[];
  HMI_BLOCK_SCOPE: string[];
  HMI_BLOCK_RESTRICTIONS: Restriction[];
  HMI_TYPOGRAPHY_SCOPE: string[];
  HMI_TYPOGRAPHY_RESTRICTIONS: Restriction[];
  HMI_DESIGN_IGNORES: string[];
  HMI_DESIGN_RESTRICTIONS: Restriction[];
}

let cfg: HmiConfig;
let unsuppressed: ESLint.LintResult[];
let actual: Map<string, number>;

function rel(p: string): string {
  return p.slice(ROOT.length + 1).replace(/\\/g, '/');
}

function readSuppressions(): Suppressions {
  return JSON.parse(readFileSync(resolve(ROOT, 'eslint-suppressions.json'), 'utf8')) as Suppressions;
}

function designCount(r: ESLint.LintResult): number {
  return r.messages.filter((m) => m.ruleId === RULE).length;
}

/** Every *.tsx under src/, relative to the WEB root. */
function allTsx(dir = resolve(ROOT, 'src')): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = resolve(dir, entry.name);
    if (entry.isDirectory()) out.push(...allTsx(abs));
    else if (entry.name.endsWith('.tsx')) out.push(rel(abs));
  }
  return out.sort();
}

/** Findings of one restriction (by its message text; the two fontSize selectors share one text). */
function messageCount(msgs: Linter.LintMessage[], restriction: Restriction): number {
  return msgs.filter((m) => m.ruleId === RULE && m.message === restriction.message).length;
}

beforeAll(async () => {
  cfg = (await import(/* @vite-ignore */ pathToFileURL(resolve(ROOT, 'eslint.config.js')).href)) as unknown as HmiConfig;
  const eslint = new ESLint({ cwd: ROOT });
  unsuppressed = await eslint.lintFiles(cfg.HMI_DESIGN_SCOPE);
  actual = new Map(unsuppressed.map((r) => [rel(r.filePath), designCount(r)]));
}, 120_000);

describe('HMI design lint — whole UI surface (plan-2698)', () => {
  it('the scope covers the whole UI surface', () => {
    expect(cfg.HMI_DESIGN_SCOPE).toEqual(['src/**/*.tsx']);
    const files = unsuppressed.map((r) => rel(r.filePath));
    expect(files.length).toBeGreaterThanOrEqual(400);
    expect(files).toContain('src/core/hmi/rv-property-inspector.tsx');
    expect(files).toContain('src/core/hmi/AddInterfaceList.tsx');
    expect(files).toContain('src/core/hmi/connect/SignalListView.tsx');
    expect(files.some((f) => f.startsWith('src/plugins/'))).toBe(true);
    expect(files.some((f) => f.startsWith('src/core/share/'))).toBe(true);
  });

  it('every src tsx carries all design restrictions, except the named ignores (also under later config blocks)', async () => {
    const eslint = new ESLint({ cwd: ROOT });
    const selectors = cfg.HMI_DESIGN_RESTRICTIONS.map((r) => r.selector);
    const uncovered: string[] = [];
    for (const file of allTsx()) {
      const config = (await eslint.calculateConfigForFile(resolve(ROOT, file))) as { rules?: Record<string, unknown[]> } | undefined;
      const options = (config?.rules?.[RULE] ?? []).slice(1) as Array<{ selector?: string }>;
      const has = new Set(options.map((o) => o.selector));
      if (!selectors.every((s) => has.has(s))) uncovered.push(file);
    }
    // The only exempt tsx: the community no-op stand-ins for Private modules.
    expect(cfg.HMI_DESIGN_IGNORES).toContain('src/private-stubs/**');
    expect(uncovered.filter((f) => !f.startsWith('src/private-stubs/')), 'tsx files without the design rule').toEqual([]);
    for (const file of OVERLAY_FILES) expect(uncovered, file).not.toContain(file);
  }, 120_000);

  it('0 design errors with the frozen baseline applied (a new violation is red)', async () => {
    const eslint = new ESLint({ cwd: ROOT, applySuppressions: true });
    const results = await eslint.lintFiles(cfg.HMI_DESIGN_SCOPE);
    const sup = readSuppressions();
    const offenders = results
      .map((r) => ({ file: rel(r.filePath), msgs: r.messages.filter((m) => m.ruleId === RULE) }))
      .filter((o) => o.msgs.length > 0)
      .map((o) => `${o.file} (actual ${actual.get(o.file) ?? o.msgs.length}, baseline ${sup[o.file]?.[RULE]?.count ?? 0}): ${o.msgs.map((m) => `L${m.line} ${m.message}`).join(' | ')}`);
    expect(offenders, `New HMI design violations — fix the code with the shared building blocks + shared-sx values (DESIGN.md). NEVER extend eslint-suppressions.json.\n${offenders.join('\n')}`).toEqual([]);
  }, 120_000);

  it('a file above its frozen count is red with all its findings (ESLint suppression semantics)', async () => {
    const sup = readSuppressions();
    const file = Object.keys(sup)[0] ?? CLEAN_FILES[0];
    const has = actual.get(file) ?? 0;
    const eslint = new ESLint({ cwd: ROOT, applySuppressions: true });
    const code = readFileSync(resolve(ROOT, file), 'utf8');
    const [clean] = await eslint.lintText(code, { filePath: resolve(ROOT, file) });
    expect(designCount(clean), `${file} is not at its baseline (actual ${has}, baseline ${sup[file]?.[RULE]?.count ?? 0})`).toBe(0);
    const [probed] = await eslint.lintText(code.replace(/\s*$/, PROBE), { filePath: resolve(ROOT, file) });
    // Two findings more than the baseline allows: ESLint lifts the whole suppression of the file.
    expect(designCount(probed), `${file}: actual ${has} + 2 probe findings, baseline ${sup[file]?.[RULE]?.count ?? 0}`).toBe(has + 2);
  });

  it('later config blocks keep the design rule: a hex literal and a numeric fontSize are found in the overlay files', async () => {
    const eslint = new ESLint({ cwd: ROOT });
    const [hex, , , fontSize] = cfg.HMI_DESIGN_RESTRICTIONS;
    for (const file of OVERLAY_FILES) {
      const code = readFileSync(resolve(ROOT, file), 'utf8');
      const [before] = await eslint.lintText(code, { filePath: resolve(ROOT, file) });
      const [after] = await eslint.lintText(code.replace(/\s*$/, PROBE), { filePath: resolve(ROOT, file) });
      expect(messageCount(after.messages, hex) - messageCount(before.messages, hex), `${file}: hex`).toBe(1);
      expect(messageCount(after.messages, fontSize) - messageCount(before.messages, fontSize), `${file}: fontSize`).toBe(1);
    }
  });

  it('the baseline is current: no entry allows more violations than the file has (else: npm run lint:prune)', () => {
    const sup = readSuppressions();
    const stale: string[] = [];
    for (const [file, rules] of Object.entries(sup)) {
      const allowed = rules[RULE]?.count ?? 0;
      const has = actual.get(file) ?? 0;
      if (allowed > has) stale.push(`${file}: baseline ${allowed}, actual ${has}`);
    }
    expect(stale, `Stale baseline — run \`npm run lint:prune\` and lower SUPPRESSION_CEILING in this file.\n${stale.join('\n')}`).toEqual([]);
  });

  it('the baseline never grows: file count and total equal the ceiling (lower it after a prune, never raise it)', () => {
    const sup = readSuppressions();
    const files = Object.keys(sup).length;
    const total = Object.values(sup).reduce((s, rules) => s + (rules[RULE]?.count ?? 0), 0);
    expect(files, `eslint-suppressions.json grew to ${files} files (ceiling ${SUPPRESSION_CEILING.files}). Fix the new violations instead of suppressing them.`)
      .toBeLessThanOrEqual(SUPPRESSION_CEILING.files);
    expect(total, `eslint-suppressions.json grew to ${total} violations (ceiling ${SUPPRESSION_CEILING.total}). Fix the new violations instead of suppressing them.`)
      .toBeLessThanOrEqual(SUPPRESSION_CEILING.total);
    expect(files, `The baseline shrank to ${files} files — lower SUPPRESSION_CEILING.files to ${files}.`).toBe(SUPPRESSION_CEILING.files);
    expect(total, `The baseline shrank to ${total} violations — lower SUPPRESSION_CEILING.total to ${total}.`).toBe(SUPPRESSION_CEILING.total);
  });

  it('the inspector scope carries no suppression (plan-514 stays clean, plan-2698 F4)', async () => {
    const sup = readSuppressions();
    const eslint = new ESLint({ cwd: ROOT });
    const inspectorFiles = (await eslint.lintFiles(cfg.HMI_INSPECTOR_SCOPE)).map((r) => rel(r.filePath));
    expect(inspectorFiles.length).toBeGreaterThanOrEqual(20);
    expect(inspectorFiles).toContain('src/core/hmi/rv-property-inspector.tsx');
    expect(inspectorFiles).toContain('src/core/hmi/AddInterfaceList.tsx');
    for (const f of inspectorFiles) expect(sup[f], f).toBeUndefined();
  }, 120_000);

  it('no baseline key leaves the WEB root (tier-boundary 3/4)', () => {
    for (const k of Object.keys(readSuppressions())) {
      expect(k.startsWith('../'), k).toBe(false);
      expect(k.startsWith('src/'), k).toBe(true);
    }
  });

  it('only the design rule is suppressed, and never in a file plan-510 made clean', () => {
    const sup = readSuppressions();
    for (const [file, rules] of Object.entries(sup)) {
      expect(Object.keys(rules), file).toEqual([RULE]);
    }
    for (const clean of CLEAN_FILES) expect(sup[clean], clean).toBeUndefined();
    for (const clean of CLEAN_FILES) expect(actual.get(clean), clean).toBe(0);
  });

  it('package.json lint:baseline / lint:prune cover exactly the rule scope', () => {
    const pkg = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
    for (const script of ['lint:baseline', 'lint:prune']) {
      const cmd = pkg.scripts[script];
      expect(cmd, script).toBeTruthy();
      for (const glob of cfg.HMI_DESIGN_SCOPE) expect(cmd, `${script} misses ${glob}`).toContain(glob);
    }
    // The typography, block and inspector scopes lie inside the design scope, so the same glob covers them.
    for (const glob of [...cfg.HMI_TYPOGRAPHY_SCOPE, ...cfg.HMI_BLOCK_SCOPE, ...cfg.HMI_INSPECTOR_SCOPE]) {
      expect(glob.startsWith('src/') && glob.endsWith('.tsx'), glob).toBe(true);
    }
    expect(pkg.scripts['lint:baseline']).toContain(`--suppress-rule ${RULE}`);
    expect(pkg.scripts['lint:prune']).toContain('--prune-suppressions');
  });
});

describe('HMI design lint — selector fixtures (plan-510)', () => {
  async function lintFixture(name: string, restrictions = cfg.HMI_DESIGN_RESTRICTIONS): Promise<Linter.LintMessage[]> {
    const tsParser = (await import('@typescript-eslint/parser')).default;
    const eslint = new ESLint({
      cwd: ROOT,
      overrideConfigFile: true,
      overrideConfig: [{
        files: ['**/*.tsx'],
        languageOptions: {
          parser: tsParser,
          parserOptions: { ecmaVersion: 'latest', sourceType: 'module', ecmaFeatures: { jsx: true } },
        },
        rules: { [RULE]: ['error', ...restrictions] },
      }],
    });
    const [result] = await eslint.lintFiles([resolve(ROOT, 'tests/fixtures/hmi-lint', name)]);
    return result.messages;
  }

  /** Count of messages per selector (by the selector's message text). */
  function perSelector(msgs: Linter.LintMessage[], restrictions = cfg.HMI_DESIGN_RESTRICTIONS): number[] {
    return restrictions.map((r) => msgs.filter((m) => m.message === r.message).length);
  }

  it('bad.tsx: the exact count per selector (incl. ternary fontSize, fontSize={12}, type={\'number\'}, template rgba, border rgba)', async () => {
    const msgs = await lintFixture('bad.tsx');
    expect(msgs.every((m) => m.ruleId === RULE), JSON.stringify(msgs.filter((m) => m.ruleId !== RULE))).toBe(true);
    // Order = HMI_DESIGN_RESTRICTIONS: hex, rgba, template rgba, fontSize prop, fontSize JSX, px, %, type=number.
    // The two fontSize selectors share one message text, so each counts 1 (JSX) + 3 (prop) = 4.
    expect(perSelector(msgs)).toEqual([2, 2, 1, 4, 4, 2, 1, 2]);
    expect(msgs).toHaveLength(2 + 2 + 1 + 4 + 2 + 1 + 2);
  });

  it('good.tsx: 0 errors (width 100%, FS.*, ICON_SIZE.*, INK_*, inputMode="decimal")', async () => {
    const msgs = await lintFixture('good.tsx');
    expect(msgs, JSON.stringify(msgs)).toEqual([]);
  });
  it('typography: rejects local families and allows shared numeric/code tokens', async () => {
    const bad = await lintFixture('typography-bad.tsx', cfg.HMI_TYPOGRAPHY_RESTRICTIONS);
    expect(perSelector(bad, cfg.HMI_TYPOGRAPHY_RESTRICTIONS)).toEqual([3]);
    expect(bad).toHaveLength(3);
    expect(await lintFixture('typography-good.tsx', cfg.HMI_TYPOGRAPHY_RESTRICTIONS)).toEqual([]);
  });

  it('shared blocks: rejects local help icons and EmptyState definitions', async () => {
    const bad = await lintFixture('blocks-bad.tsx', cfg.HMI_BLOCK_RESTRICTIONS);
    expect(perSelector(bad, cfg.HMI_BLOCK_RESTRICTIONS)).toEqual([3, 3]);
    expect(bad).toHaveLength(6);
    expect(await lintFixture('blocks-good.tsx', cfg.HMI_BLOCK_RESTRICTIONS)).toEqual([]);
  });

});
