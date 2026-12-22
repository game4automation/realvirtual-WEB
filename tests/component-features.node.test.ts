// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it, vi } from 'vitest';
import {
  ensureComponentTypes, pendingAuthorableComponentTypes, type ComponentFeatureSource,
} from '../src/core/engine/rv-component-features';
import { describeComponentType, listComponentTypes } from '../src/core/engine/rv-component-schema-info';
import { FeatureLoader } from '../src/core/rv-feature-loader';
import { defineWebLinkFeature } from '../src/features/web-link.register';
import { defineMUDataFeature } from '../src/features/mu-data.register';
import { registerDesFeature } from '../src/features/des.register';
import type { RVViewer } from '../src/core/rv-viewer';

function source(types: string[]): ComponentFeatureSource {
  return {
    pendingAuthorableComponentTypes: () => new Set(types),
    ensureForComponentTypes: vi.fn(async () => {}),
  };
}

describe('component feature sources (plan-2361 L1)', () => {
  it('combines both pending sources without duplicates or activation', () => {
    const features = source(['MUData', 'SignalConnector']);
    const core = source(['SignalConnector', 'WebSoundEvent']);
    expect([...pendingAuthorableComponentTypes(features, core)]).toEqual(['MUData', 'SignalConnector', 'WebSoundEvent']);
    expect(features.ensureForComponentTypes).not.toHaveBeenCalled();
    expect(core.ensureForComponentTypes).not.toHaveBeenCalled();
  });

  it('awaits viewer activation before core activation and preserves single-use iterables', async () => {
    const order: string[] = [];
    const features = source([]), core = source([]);
    features.ensureForComponentTypes = vi.fn(async () => { order.push('viewer'); });
    core.ensureForComponentTypes = vi.fn(async () => { order.push('core'); });
    const types = new Set(['MUData', 'WebSoundEvent']).values();
    await ensureComponentTypes(types, features, core);
    expect(features.ensureForComponentTypes).toHaveBeenCalledWith(['MUData', 'WebSoundEvent']);
    expect(core.ensureForComponentTypes).toHaveBeenCalledWith(['MUData', 'WebSoundEvent']);
    expect(order).toEqual(['viewer', 'core']);
  });

  it('supports hosts without a FeatureLoader', async () => {
    const core = source(['WebSoundEvent']);
    expect([...pendingAuthorableComponentTypes(undefined, core)]).toEqual(['WebSoundEvent']);
    await ensureComponentTypes(['WebSoundEvent'], undefined, core);
    expect(core.ensureForComponentTypes).toHaveBeenCalledWith(['WebSoundEvent']);
  });

  it('propagates activation failures before constructing anything through the next source', async () => {
    const features = source([]), core = source([]);
    features.ensureForComponentTypes = vi.fn(async () => { throw new Error('chunk unavailable'); });
    await expect(ensureComponentTypes(['MUData'], features, core)).rejects.toThrow('chunk unavailable');
    expect(core.ensureForComponentTypes).not.toHaveBeenCalled();
  });

  it('describes and lists pending MU types without importing their bodies', () => {
    const features = new FeatureLoader(null);
    defineMUDataFeature(features);
    for (const type of ['MUData', 'MUDataWriter', 'BarcodeReader']) {
      expect(describeComponentType(type, null, features)).toMatchObject({ type, authorable: true, feature: 'mu-data' });
      expect(listComponentTypes(features).filter((entry) => entry.type === type)).toMatchObject([
        { type, authorable: true, feature: 'mu-data' },
      ]);
    }
    expect(features.isActive('mu-data')).toBe(false);
    expect(features.statuses()).toMatchObject([{ id: 'mu-data', state: 'declared' }]);
    expect(describeComponentType('NoSuchComponentXyz', null, features)).toBeNull();
  });

  it('keeps real DES triggers out of authoring declarations and schema hints', () => {
    const features = new FeatureLoader(null);
    registerDesFeature({ features } as RVViewer);
    // Trigger-only DES types: they activate the feature but are not offered for authoring.
    for (const type of ['Downtime', 'DESManager']) {
      expect(features.pendingComponentTriggerTypes().has(type)).toBe(true);
      expect(pendingAuthorableComponentTypes(features).has(type)).toBe(false);
      expect(describeComponentType(type, null, features)).toMatchObject({ authorable: false });
      expect(describeComponentType(type, null, features)).not.toHaveProperty('feature');
      expect(listComponentTypes(features).some((entry) => entry.type === type)).toBe(false);
    }
    expect(features.isActive('des')).toBe(false);
  });

  it('offers the declared DES building blocks before the DES feature loads (plan-2435)', () => {
    const features = new FeatureLoader(null);
    registerDesFeature({ features } as RVViewer);
    for (const type of ['Station', 'Storage']) {
      expect(features.pendingComponentTriggerTypes().has(type)).toBe(true);
      expect(pendingAuthorableComponentTypes(features).has(type)).toBe(true);
      expect(describeComponentType(type, null, features)).toMatchObject({ type, authorable: true, feature: 'des' });
      expect(listComponentTypes(features).filter((entry) => entry.type === type)).toMatchObject([
        { type, authorable: true, feature: 'des' },
      ]);
    }
    expect(features.isActive('des')).toBe(false);
  });

  it('requires a matching trigger and stops offering declarations after activation', async () => {
    const features = new FeatureLoader({} as RVViewer);
    features.define({
      id: 'authorable-probe', label: 'Authorable probe', origin: 'core',
      activation: ['component:DeclaredProbe', 'component:TriggerOnlyProbe'],
      authorableComponents: ['DeclaredProbe', 'NoTriggerProbe'],
      load: async () => ({ activate() {} }),
    });
    expect([...features.pendingAuthorableComponentTypes()]).toEqual(['DeclaredProbe']);
    await features.ensureForComponentTypes(['DeclaredProbe']);
    expect([...features.pendingAuthorableComponentTypes()]).toEqual([]);
  });
});

describe('WebLink authoring declaration', () => {
  it('offers the type before activation without loading its body', () => {
    const features = new FeatureLoader(null);
    defineWebLinkFeature(features);
    expect(describeComponentType('WebLink', null, features)).toMatchObject({ type: 'WebLink', authorable: true, feature: 'web-link' });
    expect(listComponentTypes(features)).toContainEqual(expect.objectContaining({ type: 'WebLink', authorable: true }));
    expect(features.isActive('web-link')).toBe(false);
  });
});
