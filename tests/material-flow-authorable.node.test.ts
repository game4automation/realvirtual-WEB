// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, it, expect } from 'vitest';
import { applySchema, getCapabilities, getRegisteredSchema, getSchemaDefaults, getTypesWithCapability } from '../src/core/engine/rv-component-registry';
import { defineMaterialFlow } from '../src/core/material-flow/define-material-flow';
import '../src/plugins/des/material-flow';

describe('DES material-flow types in the asset editor', () => {
  it('Station and Storage are addable via editor.addComponent', () => {
    const authorable = getTypesWithCapability('authorable');
    expect(authorable).toContain('Station');
    expect(authorable).toContain('Storage');
    expect(authorable).not.toContain('Processing');
    expect(authorable).not.toContain('Downtime');
  });

  it('keeps authoring opt-in for omitted and false flags', () => {
    for (const authorable of [undefined, false, true]) {
      const type = `AuthorableFlowProbe_${String(authorable)}`;
      defineMaterialFlow({ type, kind: 'station', schema: {}, continuous: {}, authorable });
      expect(getCapabilities(type).authorable).toBe(authorable === true);
    }
  });

  it('declares units, positive integer capacities and canonical strategy choices without changing defaults', () => {
    expect(getRegisteredSchema('Station')).toMatchObject({
      ProcessingTime: { type: 'number', unit: 's', default: 5, min: 0 },
      MaxCapacity: { type: 'number', integer: true, default: 1, min: 1 },
    });
    expect(getRegisteredSchema('Storage')).toMatchObject({
      MaxCapacity: { type: 'number', integer: true, default: 10, min: 1 },
      Strategy: { type: 'enum', enumMap: { FIFO: 'FIFO', LIFO: 'LIFO', Priority: 'Priority' }, default: 'FIFO' },
      AutoRelease: { type: 'boolean', default: false },
      AutoReleaseDelay: { type: 'number', unit: 's', default: 0, min: 0 },
    });
    expect(getSchemaDefaults('Station')).toEqual({
      Name: '', ProcessingTime: 5, MaxCapacity: 1,
      FirstPassYield: 100, MaxRetests: 1, MTBF: 0, MTTR: 600, StochasticFailures: true,
    });
    expect(getSchemaDefaults('Storage')).toEqual({
      Name: '', MaxCapacity: 10, Strategy: 'FIFO', AutoRelease: false, AutoReleaseDelay: 0,
      SlotColumns: 0, SlotLevels: 1, SlotSides: 1, SlotPitchX: 1000, SlotPitchY: 800,
      SlotSideSpacing: 0, SlotOriginX: 0, SlotOriginY: 0, SlotOriginZ: 0,
    });
  });

  it.each(['FIFO', 'LIFO', 'Priority', 'LegacyStrategy'])('loads stored strategy %s without rewriting authored values', Strategy => {
    const extras = { Strategy };
    const config: Record<string, unknown> = {};
    applySchema(config, getRegisteredSchema('Storage')!, extras);
    expect(config.Strategy).toBe(Strategy === 'LegacyStrategy' ? 'FIFO' : Strategy);
    expect(extras).toEqual({ Strategy });
  });
});
