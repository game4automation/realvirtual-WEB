// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ObjectLoader } from 'three';
import { SIGNAL_TYPES, resolveSignalName } from '../src/core/engine/rv-signal-construction';
import { syncSignalSubtree } from '../src/core/engine/rv-signal-editor-sync';
import { getConsumedFields } from '../src/core/engine/rv-extras-validator';
import { sanitizeUserDataForExport } from '../src/core/editor/rv-asset-glb-export';
import { clearAllProblems, getProblems } from '../src/core/hmi/problems-store';
import { makeSyncFixture, node, plc } from './helpers/signal-sync-fixture';

for (const on of [false, true]) describe(`placement-local registration: gate ${on}`, () => {
  beforeEach(() => { vi.stubGlobal('__RV_RELEASED_GATES__', on ? ['signals.placementLocal'] : []); clearAllProblems(); });
  afterEach(() => { vi.unstubAllGlobals(); clearAllProblems(); });

  it.each(SIGNAL_TYPES)('%s isolates two authored copies only with the gate', type => {
    const f = makeSyncFixture(root => {
      for (const name of ['P', 'Q']) node('Start', node(name, root, { LayoutObject: {} }), plc(type, 'Start'));
    });
    const paths = ['Asset/P/Start', 'Asset/Q/Start'];
    expect(paths.map(path => f.store.exactNameForPath(path))).toEqual(on ? ['P.Start', 'Q.Start'] : ['Start', 'Start']);
    expect(getProblems().filter(p => p.code === 'signal-name-collision')).toHaveLength(on ? 0 : 1);
  });

  it.each(SIGNAL_TYPES)('%s preserves Global through export sanitation and reload, regardless of the gate', type => {
    const f = makeSyncFixture(root => {
      const p = node('P', root, { LayoutObject: {} });
      node('Start', p, plc(type, 'Start', { Global: true }));
      node('Stop', p, plc(type, '/Stop'));
    });
    const copy = f.root.clone(true);
    sanitizeUserDataForExport(copy);
    const loaded = new ObjectLoader().parse(JSON.parse(JSON.stringify(copy.toJSON())));
    const signal = loaded.getObjectByName('Start')!;
    const data = signal.userData.realvirtual[type];
    expect(data.Global).toBe(true);
    expect(getConsumedFields(type)).toContain('Global');
    expect(resolveSignalName(signal, data).runtime).toBe('Start');
    expect(f.store.exactNameForPath('Asset/P/Stop')).toBe(on ? 'Stop' : '/Stop');
  });

  it('leaves standalone authored names and plain InstanceScope markers unscoped', () => {
    const f = makeSyncFixture(root => {
      node('Standalone', root, plc('PLCInputBool', 'Standalone'));
      node('Start', node('Embedded', root, { InstanceScope: {} }), plc('PLCInputBool', 'Start'));
    });
    expect(f.store.exactNameForPath('Asset/Standalone')).toBe('Standalone');
    expect(f.store.exactNameForPath('Asset/Embedded/Start')).toBe('Start');
  });

  it('uses the loader rule for editor field edits, new signals and path moves', () => {
    const f = makeSyncFixture(root => node('Start', node('P', root, { LayoutObject: {} }), plc('PLCInputBool', 'Start')));
    const p = f.root.children[0], signal = p.children[0];
    signal.userData.realvirtual.PLCInputBool.Name = 'Run';
    syncSignalSubtree(f.viewer, signal);
    expect(f.store.exactNameForPath('Asset/P/Start')).toBe(on ? 'P.Run' : 'Run');
    const added = node('Added', p, plc('PLCInputBool', 'Added'));
    f.registry.registerNode('Asset/P/Added', added);
    syncSignalSubtree(f.viewer, added);
    expect(f.store.exactNameForPath('Asset/P/Added')).toBe(on ? 'P.Added' : 'Added');
    p.name = 'Q'; f.registry.recomputePathsForSubtrees([p]); syncSignalSubtree(f.viewer, p);
    expect(f.store.exactNameForPath('Asset/Q/Start')).toBe(on ? 'Q.Run' : 'Run');
    expect(f.store.get(on ? 'P.Run' : 'Start')).toBeUndefined();
  });

  it('keeps Global edits deferred through sync and path changes until reload (P1)', () => {
    const f = makeSyncFixture(root => node('Start', node('P', root, { LayoutObject: {} }), plc('PLCInputBool', 'Start')));
    const p = f.root.children[0], signal = p.children[0], data = signal.userData.realvirtual.PLCInputBool;
    data.Global = true; syncSignalSubtree(f.viewer, signal);
    expect(f.store.exactNameForPath('Asset/P/Start')).toBe(on ? 'P.Start' : 'Start');
    expect(resolveSignalName(signal, data).runtime).toBe('Start'); // a fresh load sees the edit
    signal.name = 'StartNode'; f.registry.recomputePathsForSubtrees([signal]); syncSignalSubtree(f.viewer, signal);
    expect(f.store.exactNameForPath('Asset/P/StartNode')).toBe(on ? 'P.Start' : 'Start');
    data.Global = false; syncSignalSubtree(f.viewer, signal);
    expect(f.store.exactNameForPath('Asset/P/StartNode')).toBe(on ? 'P.Start' : 'Start');
  });
});
