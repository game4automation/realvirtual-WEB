// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ObjectLoader } from 'three';
import { planSignalRenameBatch } from '../src/core/engine/rv-signal-rename-batch';
import { resolveSignalName } from '../src/core/engine/rv-signal-construction';
import { clearAllProblems, getProblems } from '../src/core/hmi/problems-store';
import { field, makeRenameFixture, node, plc, planIn } from './helpers/signal-rename-fixture';

describe('Global live rename and resolved panels (P2-5, P2-18)', () => {
  beforeEach(() => { vi.stubGlobal('__RV_RELEASED_GATES__', ['signals.placementLocal']); clearAllProblems(); });
  afterEach(() => { vi.unstubAllGlobals(); clearAllProblems(); });
  const build = () => makeRenameFixture(root => {
    const p = node('P', root, { InstanceScope: {}, IntegratedReference: {} });
    node('Start', p, plc('PLCInputBool', 'Start'));
    node('Panel', p, { WebOperatorPanel: { Config: '{ "buttons": [{"signal":"Start"},{"signal":"/P.Start"},{"signal":"P.Start"}] }' } });
    node('Outside', root, { WebOperatorPanel: { Config: '{"signal":"/P.Start"}' } });
  });

  it.each([false, true])('passes each program identity and original code for Global=%s', async global => {
    const f = makeRenameFixture(root => {
      const p = node('P', root, { InstanceScope: {}, IntegratedReference: {} });
      node('Start', p, plc('PLCInputBool', 'Start', { Global: !global }));
      node('PLC', p, { PLCProgram: { Code: 'inside', Name: 'Main' } });
      node('PLC', root, { PLCProgram: { Code: 'outside', Name: 'Main' } });
    });
    const planBatchRename = vi.fn(() => ({ blockers: [], edits: ['Asset/P/PLC', 'Asset/PLC'].map((nodePath, i) => ({
      nodePath, programName: 'Main', prevCode: i ? 'outside' : 'inside', nextCode: i ? 'outside changed' : 'inside changed',
      change: 'pragma-replaced' as const, lines: [1],
    })) }));
    const writePlcCode = vi.fn(async (...[target, path, code, expectation, programNode]: Parameters<import('../src/core/engine/rv-signal-rename').SignalRenamePlcAdapter['writePlcCode']>) => {
      expect(programNode).toBe(f.registry.getNode(path));
      expect(expectation).toEqual({ prevCode: path === 'Asset/PLC' ? 'outside' : 'inside' });
      await target.setField(path, 'PLCProgram', 'Code', code, target.readField(path, 'PLCProgram', 'Code'));
    });
    f.env.plc = { planRename: () => { throw new Error('use folded planner'); }, planBatchRename, writePlcCode };
    const plan = await planSignalRenameBatch(f.viewer, { kind: 'set-field', nodePath: 'Asset/P/Start', componentType: 'PLCInputBool', field: 'Global', prev: !global, value: global }, f.env);
    expect(planBatchRename.mock.calls[0]).toEqual([f.scene, plan.pairs, { keepLocal: false, scopeRoot: f.registry.getNode('Asset/P') }]);
    expect((await f.coordinator.renameBatch(plan)).status).toBe('committed');
    expect(writePlcCode).toHaveBeenCalledTimes(2);
    expect(f.asset.opCount).toBe(1);
    await f.asset.undo();
    expect(field(f, 'Asset/P/PLC', 'PLCProgram', 'Code')).toBe('inside');
    await f.asset.redo();
    expect(field(f, 'Asset/PLC', 'PLCProgram', 'Code')).toBe('outside changed');
  });

  it('moves local bindings to explicit globals and back, with undo and redo', async () => {
    const f = build();
    const trigger = { kind: 'set-field' as const, nodePath: 'Asset/P/Start', componentType: 'PLCInputBool', field: 'Global' as const, prev: undefined, value: true };
    expect((await f.coordinator.renameBatch(await planSignalRenameBatch(f.viewer, trigger, f.env))).status).toBe('committed');
    expect(f.store.exactNameForPath('Asset/P/Start')).toBe('Start');
    expect(field(f, 'Asset/Outside', 'WebOperatorPanel', 'Config')).toContain('/Start');
    expect(JSON.parse(String(field(f, 'Asset/P/Panel', 'WebOperatorPanel', 'Config'))).buttons.map((b: { signal: string }) => b.signal)).toEqual(['/Start', '/Start', 'P.Start']);
    expect(getProblems().some(p => p.code === 'signal-scope-changed')).toBe(false);
    await f.asset.undo();
    expect(f.store.exactNameForPath('Asset/P/Start')).toBe('P.Start');
    expect(field(f, 'Asset/P/Panel', 'WebOperatorPanel', 'Config')).toContain('"signal":"Start"');
    await f.asset.redo();
    expect(f.store.exactNameForPath('Asset/P/Start')).toBe('Start');
    expect((await f.coordinator.renameBatch(await planSignalRenameBatch(f.viewer, { ...trigger, prev: true, value: false }, f.env))).status).toBe('committed');
    expect(JSON.parse(String(field(f, 'Asset/P/Panel', 'WebOperatorPanel', 'Config'))).buttons[0].signal).toBe('Start');
    expect(field(f, 'Asset/Outside', 'WebOperatorPanel', 'Config')).toContain('/P.Start');
    await f.asset.undo();
    expect(field(f, 'Asset/P/Panel', 'WebOperatorPanel', 'Config')).toContain('/Start');
    await f.asset.redo();
    expect(field(f, 'Asset/P/Panel', 'WebOperatorPanel', 'Config')).toContain('"signal":"Start"');
  });

  it('keeps Global and the reloaded runtime name unchanged on refusal', async () => {
    const f = build();
    f.store.register('Start', 'Asset/Collision', false, 'PLCInputBool');
    const plan = await planSignalRenameBatch(f.viewer, { kind: 'set-field', nodePath: 'Asset/P/Start', componentType: 'PLCInputBool', field: 'Global', prev: undefined, value: true }, f.env);
    expect((await f.coordinator.renameBatch(plan)).status).toBe('refused');
    expect(field(f, 'Asset/P/Start', 'PLCInputBool', 'Global')).toBeUndefined();
    const loaded = new ObjectLoader().parse(JSON.parse(JSON.stringify(f.root.toJSON())));
    const signal = loaded.getObjectByName('Start')!;
    expect(resolveSignalName(signal, signal.userData.realvirtual.PLCInputBool).runtime).toBe('P.Start');
    expect(f.asset.opCount).toBe(0);
  });

  it('restores Global and runtime bindings when a dependent write fails after the trigger', async () => {
    const f = build();
    f.assetTarget.failField = 'Config';
    const before = f.asset.historyHead();
    const plan = await planSignalRenameBatch(f.viewer, { kind: 'set-field', nodePath: 'Asset/P/Start', componentType: 'PLCInputBool', field: 'Global', prev: undefined, value: true }, f.env);
    expect((await f.coordinator.renameBatch(plan)).status).toBe('aborted');
    expect(field(f, 'Asset/P/Start', 'PLCInputBool', 'Global')).toBeUndefined();
    expect(f.store.exactNameForPath('Asset/P/Start')).toBe('P.Start');
    expect(f.asset.historyHead()).toEqual(before);
    expect(field(f, 'Asset/P/Panel', 'WebOperatorPanel', 'Config')).toContain('/P.Start');
  });

  it('preserves moving local panel bindings and rewrites explicit globals only', async () => {
    const f = build();
    const plan = await planSignalRenameBatch(f.viewer, { kind: 'set-field', nodePath: 'Asset/P', componentType: 'InstanceScope', field: 'PrefixNode', prev: undefined, value: { path: 'Asset/Outside', componentType: '' } }, f.env);
    expect((await f.coordinator.renameBatch(plan)).status).toBe('committed');
    const config = String(field(f, 'Asset/P/Panel', 'WebOperatorPanel', 'Config'));
    expect(config).toBe('{ "buttons": [{"signal":"Start"},{"signal":"/Outside.Start"},{"signal":"P.Start"}] }');
    await f.asset.undo();
    expect(field(f, 'Asset/P/Panel', 'WebOperatorPanel', 'Config')).toContain('/P.Start');
    await f.asset.redo();
    expect(field(f, 'Asset/P/Panel', 'WebOperatorPanel', 'Config')).toBe(config);
  });

  it('resolves panel bindings for a single rename with the gate on', async () => {
    const f = makeRenameFixture(root => {
      node('Plant', root, plc('PLCInputBool', 'Plant'));
      node('Panel', node('P', root, { LayoutObject: {} }), { WebOperatorPanel: { Config: '{"buttons":[{"signal":"/Plant"},{"signal":"Plant"}]}' } });
    });
    expect((await f.coordinator.apply(await planIn(f, 'Asset/Plant', 'Renamed'))).status).toBe('committed');
    expect(field(f, 'Asset/P/Panel', 'WebOperatorPanel', 'Config')).toBe('{"buttons":[{"signal":"/Renamed"},{"signal":"Plant"}]}');
    await f.asset.undo();
    expect(field(f, 'Asset/P/Panel', 'WebOperatorPanel', 'Config')).toContain('/Plant');
    await f.asset.redo();
    expect(field(f, 'Asset/P/Panel', 'WebOperatorPanel', 'Config')).toContain('/Renamed');
  });
});
