// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** One load route per file: browser ESM registrations must start cold. */
import { describe, it, expect } from 'vitest';
import { coldFixture } from './helpers/integrated-reference-load-fixture';

describe('IntegratedReference before bake on every load route', () => {
  it('planner placement: ModelCache awaits the component feature before its bake', async () => {
    const { bytes, registry } = await coldFixture();
    const { FeatureLoader } = await import('../src/core/rv-feature-loader');
    const { defineDataFeatures } = await import('../src/features/data-features.register');
    const { PlacementInstancer } = await import('../src/core/engine/rv-placement-instancer');
    const { BakeRegistry } = await import('../src/core/engine/rv-bake-registry');
    const { createPickBuildPort } = await import('../src/core/engine/rv-pick-build-port');
    const { dataUrlOf } = await import('./helpers/nested-placement-fixture');
    const features = new FeatureLoader({} as never); defineDataFeatures(features);
    const bakeRegistry = new BakeRegistry(); const pick = createPickBuildPort({ createWorker: () => null });
    let activated = false;
    const instancer = new PlacementInstancer({ bakeRegistry: () => bakeRegistry, pickPort: () => pick,
      ensureComponentTypes: async types => {
        await features.ensureForComponentTypes(types); activated = true;
        expect(registry.getRegisteredSchema('IntegratedReference')).toBeDefined();
      } });
    try {
      const baked = await instancer.resolveBaked({ catalogId: 'cat:integrated', glbUrl: dataUrlOf(bytes) });
      expect(activated).toBe(true); expect(baked.template.getObjectByName('ArchiveOnly')).toBeDefined();
    } finally { bakeRegistry.releaseAll(); instancer.dispose(); pick.dispose(); }
  });
});
