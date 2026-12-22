// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { instanceScope } from '../src/core/engine/rv-instance-scope';
import { instanceScopeWithSubstitution } from '../src/core/engine/rv-instance-scope-edit';
import { planSignalRenameBatch } from '../src/core/engine/rv-signal-rename-batch';
import { makeRenameFixture, node, plc } from './helpers/signal-rename-fixture';

describe('scope trigger planning (P2-3, P2-7, P2-15)', () => {
  beforeEach(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['signals.placementLocal']));
  afterEach(() => vi.unstubAllGlobals());

  it.each([false, true])('computes nested and integrated pairs without touching the tree or cache (warm=%s)', async warm => {
    const f = makeRenameFixture(root => {
      const p = node('P', root, { InstanceScope: {}, IntegratedReference: {} });
      node('Start', p, plc('PLCInputBool', 'Start'));
      const nested = node('N', p, { LayoutObject: {} });
      node('Ready', nested, plc('PLCOutputBool', 'Ready'));
      node('Generated', nested, plc('PLCInputBool', 'Flow.Run', { Generated: true }));
    });
    const p = f.registry.getNode('Asset/P')!;
    const leaf = f.registry.getNode('Asset/P/N/Ready')!;
    if (warm) expect(instanceScope(leaf)).toBe('P.N');
    expect(instanceScopeWithSubstitution(leaf, { node: p, name: 'Q' })).toBe('Q.N');
    const plan = await planSignalRenameBatch(f.viewer, { kind: 'rename-node', nodePath: 'Asset/P', prev: 'P', value: 'Q' }, f.env);
    expect(plan.blockers).toEqual([]);
    expect(plan.pairs.map(p => [p.oldName, p.newName])).toEqual([
      ['P.Start', 'Q.Start'], ['P.N.Ready', 'Q.N.Ready'], ['P.N.Flow.Run', 'Q.N.Flow.Run'],
    ]);
    expect(plan.pairs.flatMap(p => p.steps).some(s => s.kind === 'signal-name')).toBe(false);
    expect(p.name).toBe('P');
    expect(instanceScope(leaf)).toBe('P.N');
    expect(f.asset.opCount).toBe(0);
  });

  it.each([false, true])('finds two markers by prefix target identity without reading their warm cache (%s)', async warm => {
    const f = makeRenameFixture(root => {
      node('Prefix', root);
      for (const name of ['One', 'Two']) {
        const m = node(name, root, { InstanceScope: { PrefixNode: 'Asset/Prefix' } });
        node('Signal', m, plc('PLCInputBool', name, { Generated: true }));
      }
    });
    const prefix = f.registry.getNode('Asset/Prefix')!;
    for (const name of ['One', 'Two']) {
      const signal = f.registry.getNode(`Asset/${name}/Signal`)!;
      if (warm) expect(instanceScope(signal)).toBe('Prefix');
      expect(instanceScopeWithSubstitution(signal, { node: prefix, name: 'Other' })).toBe('Other');
    }
    const plan = await planSignalRenameBatch(f.viewer, { kind: 'rename-node', nodePath: 'Asset/Prefix', prev: 'Prefix', value: 'Other' }, f.env);
    expect((plan.blockers ?? []).join(' ')).toContain('PrefixNode');
    expect(f.asset.opCount).toBe(0);
  });

  it('refuses a shared source even when the outside owner was already present at preview', async () => {
    const f = makeRenameFixture(root => {
      const p = node('P', root, { LayoutObject: {} });
      node('Start', p, plc('PLCInputBool', 'Start'));
      node('Outside', root, plc('PLCInputBool', 'P.Start', { Global: true }));
    });
    const plan = await planSignalRenameBatch(f.viewer, { kind: 'rename-node', nodePath: 'Asset/P', prev: 'P', value: 'Q' }, f.env);
    expect((plan.blockers ?? []).join(' ')).toContain('Asset/Outside');
    expect((await f.coordinator.renameBatch(plan)).status).toBe('refused');
    expect(f.connect.calls.filter(c => !c.preview)).toEqual([]);
  });

  it('computes PrefixNode and Global substitutions and drops unchanged globals', async () => {
    const f = makeRenameFixture(root => {
      node('Q', root);
      const p = node('P', root, { InstanceScope: {}, IntegratedReference: {} });
      node('Start', p, plc('PLCInputBool', 'Start'));
      node('Global', p, plc('PLCInputBool', 'Plant', { Global: true }));
    });
    const prefix = await planSignalRenameBatch(f.viewer, { kind: 'set-field', nodePath: 'Asset/P', componentType: 'InstanceScope', field: 'PrefixNode', prev: undefined, value: { path: 'Asset/Q', componentType: '' } }, f.env);
    expect(prefix.pairs.map(p => p.newName)).toEqual(['Q.Start']);
    const global = await planSignalRenameBatch(f.viewer, { kind: 'set-field', nodePath: 'Asset/P/Start', componentType: 'PLCInputBool', field: 'Global', prev: undefined, value: true }, f.env);
    expect(global.pairs.map(p => [p.oldName, p.newName])).toEqual([['P.Start', 'Start']]);
  });

  it('refuses a stale preview after an awaited CONNECT call before executing any trigger', async () => {
    const f = makeRenameFixture(root => node('Start', node('P', root, { LayoutObject: {} }), plc('PLCInputBool', 'Start')));
    const original = f.connect.renameSignal.bind(f.connect);
    vi.spyOn(f.connect, 'renameSignal').mockImplementationOnce(async (...args) => {
      await f.assetTarget.setField('Asset/P/Start', 'PLCInputBool', 'Comment', 'new edit', undefined);
      return original(...args);
    });
    const plan = await planSignalRenameBatch(f.viewer, { kind: 'rename-node', nodePath: 'Asset/P', prev: 'P', value: 'Q' }, f.env);
    expect((plan.blockers ?? []).join(' ')).toContain('changed');
    expect(f.registry.getNode('Asset/P')).toBeDefined();
    expect(f.connect.calls.filter(c => !c.preview)).toEqual([]);
  });
});
