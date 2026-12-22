// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FeatureLoader, type FeatureDefinition } from '../src/core/rv-feature-loader';
import { importFormatRegistry } from '../src/core/import/rv-import-formats';
import type { ImportFormatDeclaration } from '../src/core/import/rv-import-format-types';
import { exportProviderRegistry } from '../src/core/export/rv-export-provider';
import type { RVViewer } from '../src/core/rv-viewer';

const owner = 'fixture-import-switch';
const format = (id: string): ImportFormatDeclaration => ({
  id, label: id, extensions: [id], killSwitch: { key: `switch.${id}`, off: ['off', 'false', '0'] },
});

function rig(importFormats?: readonly ImportFormatDeclaration[], importOnly?: true) {
  const off = vi.fn();
  const registerEnterGuard = vi.fn(() => off);
  const viewer = { modes: { registerEnterGuard } } as unknown as RVViewer;
  const loader = new FeatureLoader(viewer);
  const activate = vi.fn();
  const load = vi.fn(async () => ({ activate }));
  const def: FeatureDefinition = {
    id: owner, label: 'Fixture', origin: 'community',
    activation: ['mode:editor', 'command:import.open'], importFormats, importOnly,
    exports: [{ id: 'fixture-export', label: 'Fixture export', order: 10 }], load,
  };
  return { loader, def, load, activate, registerEnterGuard, off };
}

beforeEach(() => {
  vi.stubGlobal('localStorage', { getItem: () => null });
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'debug').mockImplementation(() => {});
});
afterEach(() => {
  importFormatRegistry.removeOwner(owner);
  exportProviderRegistry.removeOwner(owner);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('FeatureLoader import kill switches', () => {
  it.each(['off', 'false', '0'])('skips all-off import-only features (%s) and retains startup diagnostics', async value => {
    vi.stubGlobal('localStorage', { getItem: () => value });
    const r = rig([format('a'), format('b')], true);
    await r.loader.recordStartup(owner, async () => r.loader.define(r.def));
    expect(r.loader.isDeclared(owner)).toBe(true);
    expect(r.loader.isOnDemand(owner)).toBe(false);
    expect(r.loader.statuses()).toContainEqual(expect.objectContaining({ id: owner, trigger: 'startup' }));
    expect(r.registerEnterGuard).not.toHaveBeenCalled();
    expect(importFormatRegistry.raw().some(([id]) => id === owner)).toBe(false);
    expect(exportProviderRegistry.owners.has(owner)).toBe(false);
    await r.loader.ensureForTrigger('command:import.open');
    await r.loader.ensureForMode('editor');
    r.loader.preload(owner);
    expect(r.load).not.toHaveBeenCalled();
    expect(r.activate).not.toHaveBeenCalled();
  });

  it.each(['off', 'false', '0'].flatMap(value => ['mode', 'command'].map(trigger => ({ value, trigger }))))
    ('keeps all-off formats on demand without importOnly ($value, $trigger)', async ({ value, trigger }) => {
      vi.stubGlobal('localStorage', { getItem: () => value });
      const r = rig([format('a'), format('b')]);
      await r.loader.recordStartup(owner, async () => r.loader.define(r.def));
      expect(r.loader.isDeclared(owner)).toBe(true);
      expect(r.loader.isOnDemand(owner)).toBe(true);
      expect(r.registerEnterGuard).toHaveBeenCalledOnce();
      expect(importFormatRegistry.raw()).toContainEqual([owner, r.def.importFormats]);
      expect(exportProviderRegistry.owners.has(owner)).toBe(true);
      expect(r.load).not.toHaveBeenCalled();
      if (trigger === 'mode') await r.loader.ensureForMode('editor');
      else await r.loader.ensureForTrigger('command:import.open');
      expect(r.load).toHaveBeenCalledOnce();
      expect(r.activate).toHaveBeenCalledOnce();
      expect(r.loader.isActive(owner)).toBe(true);
    });

  it.each(['on', 'unset', 'no switch'])('keeps partially switched-off formats when another is %s', async other => {
    vi.stubGlobal('localStorage', { getItem: (key: string) => key === 'switch.a' ? 'off' : other === 'on' ? 'on' : null });
    const b = other === 'no switch' ? { id: 'b', label: 'B', extensions: ['b'] } : format('b');
    const r = rig([format('a'), b], true);
    r.loader.define(r.def);
    expect(r.loader.isOnDemand(owner)).toBe(true);
    expect(r.registerEnterGuard).toHaveBeenCalledOnce();
    expect(importFormatRegistry.raw()).toContainEqual([owner, r.def.importFormats]);
    expect(exportProviderRegistry.owners.has(owner)).toBe(true);
    expect(r.load).not.toHaveBeenCalled();
    await r.loader.ensureForTrigger('command:import.open');
    await r.loader.ensureForMode('editor');
    expect(r.load).toHaveBeenCalledOnce();
    expect(r.activate).toHaveBeenCalledOnce();
  });

  it.each([{ formats: undefined }, { formats: [] }])('keeps a feature without declared import formats ($formats)', async ({ formats }) => {
    vi.stubGlobal('localStorage', { getItem: () => 'off' });
    const r = rig(formats, true);
    r.loader.define(r.def);
    expect(r.loader.isOnDemand(owner)).toBe(true);
    await r.loader.ensureForMode('editor');
    expect(r.activate).toHaveBeenCalledOnce();
  });

  it.each(['unset', 'missing storage', 'throwing read', 'throwing getter'])('defaults on with %s', async storage => {
    if (storage === 'missing storage') vi.stubGlobal('localStorage', undefined);
    if (storage === 'throwing read') vi.stubGlobal('localStorage', { getItem: () => { throw new Error('blocked'); } });
    if (storage === 'throwing getter') Object.defineProperty(globalThis, 'localStorage', {
      configurable: true, get: () => { throw new Error('blocked'); },
    });
    // Even an off-list containing '' must not turn a missing value into an explicit switch.
    const r = rig([{ ...format('a'), killSwitch: { key: 'switch.a', off: ['off', ''] } }], true);
    r.loader.define(r.def);
    expect(r.loader.isOnDemand(owner)).toBe(true);
    await r.loader.ensureForMode('editor');
    expect(r.activate).toHaveBeenCalledOnce();
  });

  it('removes a previous definition and its guards and declarations, then permits redeclaration', async () => {
    const getItem = vi.fn<() => string | null>(() => null);
    vi.stubGlobal('localStorage', { getItem });
    const r = rig([format('a')], true);
    r.loader.define(r.def);
    const statuses = r.loader.statuses();
    expect(r.loader.isOnDemand(owner)).toBe(true);
    expect(exportProviderRegistry.owners.has(owner)).toBe(true);
    getItem.mockReturnValue('off');
    r.loader.define(r.def);
    r.loader.define(r.def);
    expect(r.off).toHaveBeenCalledOnce();
    expect(r.registerEnterGuard).toHaveBeenCalledOnce();
    expect(r.loader.isOnDemand(owner)).toBe(false);
    expect(r.loader.isModeReady('editor')).toBe(true);
    // A suppressed re-define removes the row its earlier definition created (seam profile `release`).
    expect(r.loader.statuses()).not.toBe(statuses);
    expect(r.loader.statuses().some(s => s.id === owner)).toBe(false);
    expect(importFormatRegistry.raw().some(([id]) => id === owner)).toBe(false);
    expect(exportProviderRegistry.owners.has(owner)).toBe(false);
    await r.loader.ensureForTrigger('command:import.open');
    await r.loader.ensureForMode('editor');
    expect(r.load).not.toHaveBeenCalled();
    getItem.mockReturnValue(null);
    r.loader.define(r.def);
    expect(r.loader.isOnDemand(owner)).toBe(true);
    expect(r.registerEnterGuard).toHaveBeenCalledTimes(2);
    expect(importFormatRegistry.raw()).toContainEqual([owner, r.def.importFormats]);
    expect(exportProviderRegistry.owners.has(owner)).toBe(true);
    await r.loader.ensureForMode('editor');
    expect(r.activate).toHaveBeenCalledOnce();
  });
});
