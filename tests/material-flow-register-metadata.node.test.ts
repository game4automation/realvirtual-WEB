// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { FeatureLoader } from '../src/core/rv-feature-loader';
import { defineDataFeatures } from '../src/features/data-features.register';

describe('material-flow register metadata (plan-2667 F7)', () => {
  it('offers component descriptions and authorability before loading a behavior body', () => {
    const features = new FeatureLoader(null);
    defineDataFeatures(features);
    const types = ['Conveyor', 'Turntable', 'ChainTransferUnit', 'OverheadConveyor'];
    expect([...features.pendingAuthorableComponentTypes()]).toEqual(expect.arrayContaining(types));
    for (const type of types) {
      expect(features.descriptionForComponentType(type)?.length).toBeGreaterThan(20);
      expect(features.pendingFeatureForComponentType(type)).not.toBeNull();
    }
    expect(features.statuses().every(row => row.state === 'declared')).toBe(true);
    expect(features.hasActivationsInFlight()).toBe(false);
    expect(features.descriptionForComponentType('Unrelated')).toBeNull();
    // engine-owned, plan-2667 D9 alpha: no lazy feature metadata.
    for (const type of ['Source', 'Sink']) {
      expect(features.pendingAuthorableComponentTypes().has(type)).toBe(false);
      expect(features.pendingFeatureForComponentType(type)).toBeNull();
      expect(features.descriptionForComponentType(type)).toBeNull();
      expect(features.statuses().some(row => row.id === type.toLowerCase())).toBe(false);
    }
  });
});
