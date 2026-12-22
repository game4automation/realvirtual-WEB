// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it, vi } from 'vitest';
import { Object3D } from 'three';
import type { RVViewer } from '../src/core/rv-viewer';
import { FeatureLoader } from '../src/core/rv-feature-loader';
import { defineDataFeatures } from '../src/features/data-features.register';

vi.mock('../src/plugins/des/register-des-runner', () => ({ createDesRunner: vi.fn() }));
vi.mock('../src/plugins/des/hmi/des-hmi-plugin', () => ({ DESHMIPlugin: class {} }));
vi.mock('../src/plugins/des/material-flow', () => ({}));
import { activate } from '../src/features/des.body';

describe('DES activation waits for scene behavior features (plan-2667 F7)', () => {
  it('ensures payload types before publishing the runner factory and does not await its own DESManager trigger', async () => {
    const root = new Object3D(); root.userData.realvirtual = {
      DESManager: {}, Conveyor: {}, Turntable: {}, ChainTransferUnit: {}, OverheadConveyor: {}, Source: {}, Sink: {},
    };
    const features = new FeatureLoader(null);
    defineDataFeatures(features);
    for (const type of ['Source', 'Sink']) {
      expect(features.pendingFeatureForComponentType(type)).toBeNull();
      expect(features.statuses().some(row => row.id === type.toLowerCase())).toBe(false);
    }
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const ensure = vi.fn((_types: Iterable<string>) => gate);
    const setFactory = vi.fn(), use = vi.fn();
    const viewer = {
      registry: { forEachNode: (visit: (path: string, node: Object3D) => void) => visit('Root', root) },
      features: { ensureForComponentTypes: ensure,
        pendingFeatureForComponentType: (type: string) => type === 'DESManager' ? 'des' : features.pendingFeatureForComponentType(type) },
      setDesRunnerFactory: setFactory, getPlugin: () => undefined, use,
    } as unknown as RVViewer;
    const activation = activate(viewer);
    expect(ensure).toHaveBeenCalledTimes(1);
    // Generic payload ensure includes engine-owned types, which have no feature to load (D9 alpha).
    expect([...ensure.mock.calls[0][0]]).toEqual(['Conveyor', 'Turntable', 'ChainTransferUnit', 'OverheadConveyor', 'Source', 'Sink']);
    expect(setFactory).not.toHaveBeenCalled(); expect(use).not.toHaveBeenCalled();
    release(); await activation;
    expect(setFactory).toHaveBeenCalledTimes(1); expect(use).toHaveBeenCalledTimes(1);
  });
});
