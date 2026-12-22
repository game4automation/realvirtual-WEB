// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2828 — the canonical-checkout project roots are searched by the dev server only.
 *
 * `realvirtual-WebViewer-Private~/projects` and `realvirtual-web-pro/projects` hold EVERY
 * private project, Development and every customer. A production build from the canonical
 * checkout used to emit the plugins of all of them as chunks, plus their TypeScript sources
 * through the `?raw` glob (found 2026-12-17 in a local `dist/`: Development, AcmeHosted,
 * Contoso, InitechCollege). Delivered and hosted builds run in a generated
 * workspace whose `projects/` holds only the shipped project; that root stays in every build.
 *
 * The test reads the SOURCE: a lazy `import.meta.glob` only exposes what it matched on
 * this machine, and Rollup removes a dead branch only when its condition folds to a
 * constant — which `__RV_HAS_PRIVATE__ && import.meta.env.DEV` does in a production build.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// Comments mention `import.meta.glob` too; only code counts. Block comments are
// removed only where they START a line: the glob patterns contain `/**/` themselves.
const SOURCE = readFileSync(
  resolve(__dirname, '../src/core/rv-model-plugin-manager.ts'),
  'utf8',
).replace(/^\s*\/\*[\s\S]*?\*\//gm, '').replace(/^\s*\/\/.*$/gm, '');

const CANONICAL_ROOTS = [
  '../../../realvirtual-WebViewer-Private~/projects/',
  '../../../realvirtual-web-pro/projects/',
];
const WORKSPACE_ROOT = '../../../projects/';
// DEV alone is not enough: a build that inherits NODE_ENV=development has DEV true. __RV_DEV_SERVER__ is true only under `vite serve`.
const DEV_GATE = '__RV_HAS_PRIVATE__ && import.meta.env.DEV && __RV_DEV_SERVER__';

interface Glob { condition: string; patterns: string[]; kind: 'exec' | 'raw' | 'meta' | 'names' }

/** Every glob call in the file with the text of its `? :` condition and its patterns. */
function globs(): Glob[] {
  const out: Glob[] = [];
  let at = SOURCE.indexOf('import.meta.glob');
  while (at > -1) {
    const spread = SOURCE.lastIndexOf('...(', at);
    const assign = SOURCE.lastIndexOf('=', at);
    const condition = SOURCE.slice(Math.max(spread, assign) + 1, at).replace(/\s+/g, ' ').trim();
    // After the call's `(`: a type argument such as `<string[]>` has brackets of its own.
    const open = SOURCE.indexOf('[', SOURCE.indexOf('(', at));
    const close = SOURCE.indexOf(']', open);
    const options = SOURCE.slice(close, SOURCE.indexOf(')', close));
    const kind = options.includes('rv-model-names') ? 'names'
      : options.includes('rv-plugin-meta') ? 'meta'
        : options.includes("'?raw'") ? 'raw' : 'exec';
    out.push({ condition, kind, patterns: [...SOURCE.slice(open, close).matchAll(/'([^']+)'/g)].map(m => m[1]) });
    at = SOURCE.indexOf('import.meta.glob', close);
  }
  return out;
}

const isCanonical = (p: string) => CANONICAL_ROOTS.some(root => p.startsWith(root));

describe('plan-2828 — project plugin discovery scope', () => {
  it('finds the canonical roots in the source at all (the test is not vacuous)', () => {
    expect(globs().filter(g => g.patterns.some(isCanonical)).length).toBeGreaterThanOrEqual(3);
  });

  it('every glob over a canonical-checkout root is gated to the dev server', () => {
    for (const glob of globs().filter(g => g.patterns.some(isCanonical))) {
      expect(glob.condition, `ungated canonical glob: ${glob.patterns.join(', ')}`).toContain(DEV_GATE);
    }
  });

  it('never mixes a canonical root and the workspace root in one glob', () => {
    for (const glob of globs()) {
      const canonical = glob.patterns.some(isCanonical);
      const workspace = glob.patterns.some(p => p.startsWith(WORKSPACE_ROOT));
      expect(canonical && workspace, `mixed glob: ${glob.patterns.join(', ')}`).toBe(false);
    }
  });

  it('keeps the workspace root EXECUTION glob in every private build, not only the dev server', () => {
    const workspace = globs().filter(g => g.kind === 'exec' && g.patterns.some(p => p.startsWith(WORKSPACE_ROOT)));
    expect(workspace.length).toBeGreaterThanOrEqual(1);
    for (const glob of workspace) {
      expect(glob.condition).toContain('__RV_HAS_PRIVATE__');
      expect(glob.condition).not.toContain('import.meta.env.DEV');
    }
  });

  // Fix 2026-12-19 (contract-tier-boundary rule 4): a `?raw` glob ships the file's text as a JS string.
  it('every ?raw glob over project plugins is dev-server only, whatever root it names', () => {
    const raw = globs().filter(g => g.kind === 'raw');
    expect(raw.length, 'no ?raw glob found - the test is vacuous').toBeGreaterThanOrEqual(2);
    for (const glob of raw) {
      expect(glob.condition, `?raw glob not gated to dev: ${glob.patterns.join(', ')}`).toContain(DEV_GATE);
    }
  });

  it('production reads the build-time metadata glob of the workspace root only, never raw text', () => {
    const meta = globs().filter(g => g.kind === 'meta');
    expect(meta.length).toBe(1);
    expect(meta[0].patterns.every(p => p.startsWith(WORKSPACE_ROOT))).toBe(true);
    expect(meta[0].condition).toContain('__RV_HAS_PRIVATE__ && !(import.meta.env.DEV && __RV_DEV_SERVER__)');
  });
});
