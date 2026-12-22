// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** One load route per file: browser ESM registrations must start cold. */
import { describe, it, expect } from 'vitest';
import { coldFixture } from './helpers/integrated-reference-load-fixture';

describe('IntegratedReference before bake on every load route', () => {
  // 30 s (about 3x the slowest isolated run), not the 15 s default: real prescan, prepare and bake of the main model: 0.8-3.4 s isolated; a loaded browser shard (4 workers) ran it past 15 s (2729 Z16 / nightly 15.12.).
  it('main model: the real prescan activates the feature before prepare and bake', { timeout: 30_000 }, async () => {
    const { bytes, registry } = await coldFixture();
    const { Scene } = await import('three');
    const { FeatureLoader } = await import('../src/core/rv-feature-loader');
    const { defineDataFeatures } = await import('../src/features/data-features.register');
    const { loadGLB } = await import('../src/core/engine/rv-scene-loader');
    const { BakeRegistry } = await import('../src/core/engine/rv-bake-registry');
    const { createPickBuildPort } = await import('../src/core/engine/rv-pick-build-port');
    const features = new FeatureLoader({} as never); defineDataFeatures(features);
    let scanned = false;
    const gate = { pendingComponentTriggerTypes: () => features.pendingComponentTriggerTypes(),
      ensureForComponentTypes: async (types: Iterable<string>) => {
        expect([...types]).toContain('IntegratedReference'); await features.ensureForComponentTypes(types);
        expect(registry.getRegisteredSchema('IntegratedReference')).toBeDefined(); scanned = true;
      } };
    const bakeRegistry = new BakeRegistry(); const pick = createPickBuildPort({ createWorker: () => null });
    try {
      const result = await loadGLB('integrated.glb', new Scene(), { data: bytes, features: gate,
        loadKinematicsSidecar: false, bakeRegistry, bakePickPort: pick });
      expect(scanned).toBe(true); expect(result.root.getObjectByName('ArchiveOnly')).toBeDefined();
      expect(features.isActive('integrated-reference')).toBe(true);
    } finally { bakeRegistry.releaseAll(); pick.dispose(); }
  });
});
