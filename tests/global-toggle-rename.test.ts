// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ObjectLoader } from 'three';
import { getProblems, clearAllProblems } from '../src/core/hmi/problems-store';
import { syncSignalSubtree } from '../src/core/engine/rv-signal-editor-sync';
import type { RvAssetOp } from '../src/core/ops/rv-unified-ops';
import { fwd, head, inv, makeSyncFixture, node, plc } from './helpers/signal-sync-fixture';

const pending = () => getProblems().filter(problem => problem.code === 'signal-scope-changed');

for (const on of [false, true]) describe(`Global toggle P1: gate ${on}`, () => {
  beforeEach(() => {
    vi.stubGlobal('__RV_RELEASED_GATES__', on ? ['signals.placementLocal'] : []);
    clearAllProblems();
  });
  afterEach(() => { vi.unstubAllGlobals(); clearAllProblems(); });

  it.each([false, true])('defers a toggle from Global=%s through undo, redo and reload', async initial => {
    const f = makeSyncFixture(root => node('Start', node('P', root, { LayoutObject: {} }),
      plc('PLCOutputBool', 'Start', { Global: initial })));
    const signal = f.root.getObjectByName('Start')!;
    const original = on && !initial ? 'P.Start' : 'Start';
    const afterReload = on && initial ? 'P.Start' : 'Start';
    const seen: unknown[] = [];
    const off = f.store.subscribe(original, value => seen.push(value));
    const op: RvAssetOp = {
      ...head(), kind: 'setField', nodePath: 'Asset/P/Start', componentType: 'PLCOutputBool',
      fieldName: 'Global', value: !initial, prev: initial,
    };
    try {
      await fwd(f, op);
      expect(signal.userData.realvirtual.PLCOutputBool.Global).toBe(!initial);
      expect(f.store.exactNameForPath('Asset/P/Start')).toBe(original);
      if (on) {
        expect(pending()).toHaveLength(1);
        expect(pending()[0]).toMatchObject({
          severity: 'warning', title: 'Signal name changes on reload - check bindings', nodePath: 'Asset/P/Start',
        });
        expect(pending()[0].detail).toContain(`"${original}"`);
        expect(pending()[0].detail).toContain(`"${afterReload}"`);
      } else expect(pending()).toEqual([]);
      f.store.createWriter('test:global-toggle', 'component').set(original, true);
      expect(seen).toEqual([true]);

      await inv(f, op);
      expect(signal.userData.realvirtual.PLCOutputBool.Global).toBe(initial);
      expect(f.store.exactNameForPath('Asset/P/Start')).toBe(original);
      expect(pending()).toEqual([]);
      await fwd(f, op);
      expect(pending()).toHaveLength(on ? 1 : 0);
      expect(f.store.get(original)).toBe(true);

      // Reload the persisted extras into a new registration, with the old
      // Problems still present so registration must retire the reload notice.
      const saved = new ObjectLoader().parse(JSON.parse(JSON.stringify(f.root.toJSON())));
      const reloaded = makeSyncFixture(root => { for (const child of [...saved.children]) root.add(child); });
      expect(reloaded.store.exactNameForPath('Asset/P/Start')).toBe(afterReload);
      expect(reloaded.root.getObjectByName('Start')!.userData.realvirtual.PLCOutputBool.Global).toBe(!initial);
      expect(pending()).toEqual([]);
    } finally { off(); }
  });

  it('keeps the registered Global baseline through metadata edits and path moves', () => {
    const f = makeSyncFixture(root => node('Start', node('P', root, { LayoutObject: {} }),
      plc('PLCOutputBool', 'Start', { Global: true })));
    const signal = f.root.getObjectByName('Start')!;
    const data = signal.userData.realvirtual.PLCOutputBool;
    data.Comment = 'Updated before toggling'; syncSignalSubtree(f.viewer, signal);
    data.Global = false; syncSignalSubtree(f.viewer, signal);
    data.Comment = 'Updated while pending'; syncSignalSubtree(f.viewer, signal);
    expect(f.store.exactNameForPath('Asset/P/Start')).toBe('Start');
    signal.name = 'Renamed'; f.registry.recomputePathsForSubtrees([signal]); syncSignalSubtree(f.viewer, signal);
    expect(f.store.exactNameForPath('Asset/P/Renamed')).toBe('Start');
    expect(pending()).toHaveLength(on ? 1 : 0);
    if (on) expect(pending()[0].nodePath).toBe('Asset/P/Renamed');
    data.Global = true; syncSignalSubtree(f.viewer, signal);
    expect(pending()).toEqual([]);
  });

  it('retires a pending warning when its signal is deleted', async () => {
    const f = makeSyncFixture(root => node('Start', node('P', root, { LayoutObject: {} }), plc('PLCOutputBool', 'Start')));
    const signal = f.root.getObjectByName('Start')!;
    signal.userData.realvirtual.PLCOutputBool.Global = true; syncSignalSubtree(f.viewer, signal);
    expect(pending()).toHaveLength(on ? 1 : 0);
    await fwd(f, { ...head(), kind: 'deleteNode', nodePath: 'Asset/P/Start' });
    expect(pending()).toEqual([]);
  });

  it.each(['standalone', 'slash', 'generated'])('does not warn when toggling Global cannot change a %s name', kind => {
    const f = makeSyncFixture(root => {
      const parent = kind === 'standalone' ? root : node('P', root, { LayoutObject: {} });
      node('Start', parent, plc('PLCOutputBool', kind === 'slash' ? '/Start' : 'Start', { Generated: kind === 'generated' }));
    });
    const signal = f.root.getObjectByName('Start')!;
    signal.userData.realvirtual.PLCOutputBool.Global = true; syncSignalSubtree(f.viewer, signal);
    expect(pending()).toEqual([]);
  });
});
