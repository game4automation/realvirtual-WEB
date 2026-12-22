// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2333 R1-2 (test 9.9, static half) — the DriveTextureScrolling runtime is an
 * on-demand feature (plugins 9, tier-boundary 7): the stub has no value import, the
 * body is reached only by `import()`, it is not in the startup graph, the embed lists
 * it as a lazy core component, and the role the bake needs is registered eagerly.
 */

import { MAIN_BOOT_SOURCE_FILES } from './helpers/main-boot-sources';
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FeatureLoader } from '../src/core/rv-feature-loader';
import {
  defineDriveTextureScrollingFeature, DRIVE_TEXTURE_SCROLLING_FEATURE,
} from '../src/features/drive-texture-scrolling.register';
import { VIEWER_SOURCE_FILES } from './helpers/viewer-source-files';
import { eagerGraphPaths } from './helpers/static-import-graph';
import { STARTUP_GRAPH_TIMEOUT_MS } from './helpers/startup-graph-timeout';
import { CORE_INDEX_FILE, parseCoreIndex } from '../scripts/lib/feature-index.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p: string): string => readFileSync(resolve(ROOT, p), 'utf8');

describe('DriveTextureScrolling feature declaration (plan-2333)', () => {
  it('declares its component trigger with core origin without loading the body', () => {
    const features = new FeatureLoader(null);
    defineDriveTextureScrollingFeature(features);
    expect(features.statuses()).toMatchObject([{
      id: DRIVE_TEXTURE_SCROLLING_FEATURE, origin: 'core',
      activation: ['component:DriveTextureScrolling'], state: 'declared',
    }]);
  });

  it('the stub imports types only; the body is not in the startup graph; the embed knows the lazy type', () => {
    const stub = read('src/features/drive-texture-scrolling.register.ts');
    expect(stub).not.toMatch(/^\s*import\s+(?!type\b)/m);
    expect(stub).toMatch(/load:\s*\(\)\s*=>\s*import\('\.\/drive-texture-scrolling\.body'\)/);
    // plan-2674 F7: declared through the generated core index (host = index: feature-index-drift).
    expect(parseCoreIndex(read(CORE_INDEX_FILE)).find((e) => e.binding === 'defineDriveTextureScrollingFeature'))
      .toMatchObject({ origin: null });
    for (const entry of [...MAIN_BOOT_SOURCE_FILES, ...VIEWER_SOURCE_FILES]) {
      const graph = eagerGraphPaths(resolve(ROOT, entry));
      expect(graph.filter((f) => /drive-texture-scrolling\.body\.ts|rv-drive-texture-scrolling\.ts/.test(f))).toEqual([]);
    }
    expect(read('src/core/engine/rv-lazy-core-components.ts'))
      .toContain("DriveTextureScrolling: () => import('./rv-drive-texture-scrolling')");
  }, STARTUP_GRAPH_TIMEOUT_MS);

  it('the bake role is registered eagerly, next to the other structural capabilities', () => {
    const loader = read('src/core/engine/rv-scene-loader.ts');
    expect(loader).toMatch(/registerComponentSchema\('DriveTextureScrolling',[\s\S]{0,200}bake: 'keep',\s*scrollsTextures: true/);
    // The lazy module registers the factory only — no second capability source.
    const body = read('src/core/engine/rv-drive-texture-scrolling.ts');
    const registration = body.slice(body.lastIndexOf('registerComponent({'));
    expect(registration).not.toContain('capabilities');
  });
});
