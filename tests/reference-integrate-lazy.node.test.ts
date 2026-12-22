// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { dynamicSpecifiers, eagerGraphPaths, REPO_ROOT, staticSpecifiers } from './helpers/static-import-graph';
import { STARTUP_GRAPH_TIMEOUT_MS } from './helpers/startup-graph-timeout';
import { readMainBootSources } from './helpers/main-boot-sources';
import { VIEWER_SOURCE_FILES } from './helpers/viewer-source-files';

describe('reference integration startup boundary (plan-2492, tier-boundary 7)', () => {
  it('keeps base switching, stored bases and integration bodies outside every startup graph', () => {
    const lazyFiles = [
      'scene-base-switch.ts', 'scene-base-switch-apply.ts', 'scene-base-store.ts',
      'reference-integrate-command-impl.ts',
      'scene-store-base-lifecycle.ts', 'scene-store-settings-save.ts',
      'rv-reference-integrate.ts', 'rv-reference-integrate-ids.ts',
      'rv-reference-integrate-map.ts', 'rv-reference-integrate-overrides.ts',
      'rv-reference-integrate-addresses.ts',
      'rv-reference-integrate-baselines.ts', 'rv-reference-integrate-signals.ts',
      'rv-reference-integrate-share.ts', 'rv-integrated-reference.ts',
      'rv-reference-integrate-source.ts', 'rv-reference-integrate-plan.ts',
      'rv-reference-integrate-archives.ts', 'rv-reference-integrate-capture.ts',
      'rv-reference-integrate-refusals.ts', 'rv-reference-integrate-trust.ts', 'rv-integration-base-origin.ts',
      'rv-stored-reference-sites.ts', 'rv-integrated-reference-copy.ts',
      'rv-stored-reference-schema.ts', 'rv-stored-reference-rewrite.ts',
      'rv-odt.deferred.json', 'rv-deferred-component-schema.ts',
      'rv-integrated-reference-component.ts', 'integrated-reference.body.ts',
      'rv-integrate-payload.ts', 'rv-scene-glb-bake-integrate.ts',
      'rv-scene-settings-into-model.ts',
    ];
    for (const entry of [
      ...Object.keys(readMainBootSources().files), ...VIEWER_SOURCE_FILES, 'src/embed/rv-embed-viewer.ts',
      'src/core/hmi/scene/scene-store.ts',
    ]) {
      const graph = eagerGraphPaths(resolve(REPO_ROOT, entry));
      for (const file of lazyFiles) {
        expect(graph.some(path => path.endsWith('/' + file)), `${entry}: ${file}`).toBe(false);
      }
    }
  }, STARTUP_GRAPH_TIMEOUT_MS);

  it('loads the command body only dynamically from its open descriptor', () => {
    const source = readFileSync(resolve(REPO_ROOT, 'src/core/hmi/reference-integrate-commands.ts'), 'utf8');
    const spec = './reference-integrate-command-impl';
    expect(staticSpecifiers(source), `descriptor static imports=${JSON.stringify(staticSpecifiers(source))}`).not.toContain(spec);
    expect(dynamicSpecifiers(source), `descriptor lazy imports=${JSON.stringify(dynamicSpecifiers(source))}`).toContain(spec);
  });

  it('keeps static value imports of base implementations out of the base lifecycle', () => {
    const source = readFileSync(resolve(REPO_ROOT, 'src/core/hmi/scene/scene-store-base-lifecycle.ts'), 'utf8');
    for (const spec of [
      './rv-scene-glb-io', './scene-base-store', './scene-base-switch', './scene-base-switch-apply',
    ]) {
      expect(staticSpecifiers(source), spec).not.toContain(spec);
    }
  });

  it('reaches the base and save implementations only through dynamic imports from the scene store', () => {
    const source = readFileSync(resolve(REPO_ROOT, 'src/core/hmi/scene/scene-store.ts'), 'utf8');
    for (const spec of [
      './scene-base-switch', './scene-base-store',
      './scene-store-base-lifecycle', './scene-store-settings-save',
    ]) {
      expect(dynamicSpecifiers(source), spec).toContain(spec);
      expect(staticSpecifiers(source), spec).not.toContain(spec);
    }
    // Marker vocabulary and normal op replay stay available without loading
    // the integration body (node-identity 12, commands-mcp 3).
    const graph = eagerGraphPaths(resolve(REPO_ROOT, 'src/main.ts'));
    expect(graph.some(path => path.endsWith('/ops/rv-unified-ops.ts'))).toBe(true);
    expect(graph.some(path => path.endsWith('/scene/rv-scene-executors.ts'))).toBe(true);
  }, STARTUP_GRAPH_TIMEOUT_MS);
});
