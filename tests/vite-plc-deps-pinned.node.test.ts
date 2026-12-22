// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * The PLC feature's parser dependency must be pinned in `optimizeDeps.include`.
 *
 * Since plan-2695 the PLC feature activates on demand, when a loaded model carries
 * a PLCProgram — mid-session. The dependency scan of the dev server is incomplete
 * (one unresolvable import aborts it), so an unpinned `chevrotain` was discovered
 * only at that moment: Vite re-optimized, answered the in-flight `?v=<old hash>`
 * request with 504, and the feature failed to load with "Failed to fetch
 * dynamically imported module: …/plc.internal-body.ts" (2026-12-08).
 */
import { describe, expect, it } from 'vitest';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');

describe('vite optimizeDeps — on-demand PLC feature', () => {
  it('pins chevrotain in optimizeDeps.include', async () => {
    const src = await readFile(join(REPO, 'vite.config.ts'), 'utf8');
    // Read as text on purpose: importing the config would run its build banner and git lookups.
    const block = src.slice(src.indexOf('optimizeDeps:'));
    const start = block.indexOf('include: [');
    expect(start).toBeGreaterThanOrEqual(0);
    const include = block.slice(start, block.indexOf('\n    ],', start));
    expect(include).toContain("'chevrotain'");
  });
});
