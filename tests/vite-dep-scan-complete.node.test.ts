// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * The dev server's dependency scan must run through without a single unresolvable import.
 *
 * Vite throws the WHOLE scan result away when one import anywhere in the scanned graph cannot be
 * resolved ("The following dependencies are imported but could not be resolved"). The dev server
 * then pre-bundles only `optimizeDeps.include` and discovers every other dependency the first time
 * a module needs it — mid-session: it re-optimizes, answers the in-flight `?v=<old hash>` request
 * with 504 and reloads the page. Until 2026-12-08 the default scan crawled every `**\/*.html`,
 * including spike demo pages that import out-of-band packages, so it never succeeded; since
 * plan-2695 activates features on demand, the PLC feature failed to load because of it.
 *
 * This test runs the real scan + pre-bundle once (`optimizeDeps`, force, temp cache dir) over the
 * resolved vite.config.ts and fails with Vite's own message naming the unresolvable import.
 */
import { describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { optimizeDeps, resolveConfig } from 'vite';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const HAS_PRIVATE = existsSync(join(REPO, '..', 'realvirtual-WebViewer-Private~', 'src'));

describe('vite optimizeDeps — the dependency scan completes', () => {
  it('scans index.html without an unresolvable import and pre-bundles what features load on demand', async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), 'rv-dep-scan-'));
    try {
      const config = await resolveConfig(
        { root: REPO, configFile: join(REPO, 'vite.config.ts'), cacheDir, logLevel: 'error' },
        'serve',
        'development',
      );
      // Throws "… imported but could not be resolved …" when the scan is incomplete.
      const metadata = await optimizeDeps(config, true);
      const optimized = Object.keys(metadata.optimized);
      // Neither is in `include`: only a completed scan pre-bundles them (@zip.js/zip.js sits
      // behind a lazy import in src/core/aas/rv-aasx-package.ts).
      expect(optimized).toEqual(expect.arrayContaining(['react', '@zip.js/zip.js']));
      // Loading the blueprint executor or exporting a GLB must not trigger a
      // second optimizer run and replace the active Three.js prototypes.
      const blueprintDeps = ['three/src/extras/Earcut.js', 'three/addons/exporters/GLTFExporter.js'];
      expect(config.optimizeDeps.include).toEqual(expect.arrayContaining(blueprintDeps));
      expect(optimized).toEqual(expect.arrayContaining(blueprintDeps));
      if (HAS_PRIVATE) {
        // PLC feature (Private, on demand since plan-2695) → ST compiler.
        expect(optimized).toContain('chevrotain');
      }
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }
  }, 180_000);
});
