// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { Object3D } from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { muDataPathStation } from './helpers/mu-data-path-station';
import { registerSignal } from '../src/core/engine/rv-signal-construction';
import type { SignalMapping } from '../src/plugins/layout-planner/rv-layout-store';
import { getProblems, resetProblemsForTests } from '../src/core/hmi/problems-store';
import { MUDataTextRoutes } from '../src/core/engine/rv-mu-data-text-routes';

const cleanup: (() => void)[] = [];
const codes = () => getProblems().map(problem => problem.code);
afterEach(() => {
  cleanup.splice(0).reverse().forEach(off => off()); vi.restoreAllMocks(); resetProblemsForTests();
});

function world(mode: 'reader' | 'writer', provider: boolean) {
  const h = muDataPathStation({ Data: mode === 'reader' ? '{"value":{"a":1}}' : '{}' },
    { Source: 'Signal', TextAs: 'Json' });
  cleanup.push(h.dispose);
  const parent = new Object3D(); parent.name = 'Signals'; h.context.root!.add(parent);
  const nodes = new Map<string, Object3D>();
  const type = mode === 'reader' ? 'PLCInputText' : 'PLCOutputText';
  function text(name: string, limit: number): string {
    const node = new Object3D(); node.name = name; parent.add(node); nodes.set(name, node);
    const data = { Name: name, Status: { Value: '' }, MaxLength: limit };
    node.userData.realvirtual = { [type]: data };
    const path = `Cell/Signals/${name}`;
    h.registry.registerNode(path, node);
    registerSignal(node, type, data, path, h.signalStore, h.registry);
    return path;
  }
  function relay(target: string, source: string, enabled = true) {
    if (provider) h.signalStore.registerSignalProvider({ signal: source, interfaceId: 'test-interface' }, true);
    const mapping: SignalMapping = { kind: 'mapped-signal', componentPath: '.', componentType: type,
      slot: 'Value', signal: source, sourceKind: provider ? 'connect' : 'internal',
      ...(provider ? { interfaceId: 'test-interface' } : {}),
      direction: mode === 'reader' ? 'plcInput' : 'plcOutput', enabled };
    h.bindings.bind(target, nodes.get(target)!, mapping);
    expect(h.bindings.getBindingLiveness(target, 'Value', '.')).toBe(enabled ? 'live' : 'disconnected');
    return mapping;
  }
  const local = text('LocalJson', 8);
  if (mode === 'reader') { h.reader.DataText = local; h.reader.reapplyConfig(); }
  else { h.writer.ValueText = local; h.writer.reapplyConfig(); }
  function send(name: string, value: string) {
    h.signalStore.createWriter('test:controller', 'plugin').set(name, value);
    h.bindings.tick(0); h.write();
  }
  return { ...h, text, relay, send };
}

describe('MU JSON transport through signal-node Value mappings', () => {
  it('rejects the reviewer reader reproduction before publishing any partial JSON', () => {
    const h = world('reader', true); h.text('RemoteJson', 3); h.relay('LocalJson', 'RemoteJson');
    const received = vi.fn(); cleanup.push(h.signalStore.subscribe('RemoteJson', received));
    h.read();
    expect(h.feedback('ReadOK')).toBe(false); expect(h.feedback('NoRead')).toBe(true);
    expect(h.signalStore.getText('LocalJson')).toBe(''); expect(h.signalStore.getText('RemoteJson')).toBe('');
    expect(received).not.toHaveBeenCalled(); expect(codes()).toEqual(['mu-data-subtree-too-long']);
  });

  it.each([false, true])('rejects the reviewer writer reproduction (CONNECT provider: %s)', provider => {
    const h = world('writer', provider); h.text('RemoteJson', 3); h.relay('LocalJson', 'RemoteJson');
    const changed = vi.fn(); cleanup.push(h.store.onDocumentChange(changed));
    h.send('RemoteJson', '12345');
    expect(h.signalStore.getText('LocalJson')).toBe('123');
    expect(h.written()).toBe(false); expect(h.store.get(h.part.id, [])).toEqual({});
    expect(changed).not.toHaveBeenCalled();
    expect(codes()).toEqual(expect.arrayContaining(['mu-data-subtree-too-long', 'signal-text-truncated']));
  });

  it.each([false, true])('checks the middle of two writer relays (CONNECT provider: %s)', provider => {
    const h = world('writer', provider); h.text('MiddleJson', 3); h.text('RemoteJson', 8);
    h.relay('LocalJson', 'MiddleJson'); h.relay('MiddleJson', 'RemoteJson');
    h.send('RemoteJson', '12345');
    expect(h.signalStore.getText('LocalJson')).toBe('123');
    expect(h.written()).toBe(false); expect(h.store.get(h.part.id, [])).toEqual({});
    expect(codes()).toContain('mu-data-subtree-too-long');
    h.signalStore.setTextLimit('MiddleJson', 8);
    h.send('RemoteJson', '1234');
    expect(h.written()).toBe(true); expect(h.store.get(h.part.id, ['value'])).toBe(1234);
  });

  it('walks two reader relays and a cycle, observes MaxLength, and invalidates on unbind', () => {
    const h = world('reader', true); h.text('MiddleJson', 3); h.text('RemoteJson', 8);
    const texts = () => ['LocalJson', 'MiddleJson', 'RemoteJson'].map(name => h.signalStore.getText(name));
    const stationCodes = () => codes().filter(code => code.startsWith('mu-data-'));
    h.relay('LocalJson', 'MiddleJson'); h.relay('MiddleJson', 'RemoteJson');
    h.read(); expect(h.feedback('ReadOK')).toBe(false);
    expect(texts()).toEqual(['', '', '']); expect(codes()).toEqual(['mu-data-subtree-too-long']);
    h.relay('RemoteJson', 'LocalJson');
    h.read(); expect(h.feedback('ReadOK')).toBe(false);
    expect(texts()).toEqual(['', '', '']); expect(codes()).toEqual(['mu-data-subtree-too-long']);
    h.signalStore.setTextLimit('MiddleJson', 8);
    h.read(); expect(h.feedback('ReadOK')).toBe(true);
    expect(texts()).toEqual(['{"a":1}', '{"a":1}', '{"a":1}']); expect(codes()).toEqual([]);
    // The test clamps an existing value here; this warning precedes the next reader trigger.
    h.signalStore.setTextLimit('MiddleJson', 3);
    expect(h.signalStore.getText('MiddleJson')).toBe('{"a');
    expect(codes()).toEqual(['signal-text-truncated']);
    h.read(); expect(h.feedback('ReadOK')).toBe(false);
    expect(texts()).toEqual(['', '', '']); expect(stationCodes()).toEqual(['mu-data-subtree-too-long']);
    h.bindings.unbind('LocalJson', 'Value', '.');
    h.read(); expect(h.feedback('ReadOK')).toBe(true); expect(stationCodes()).toEqual([]);
    expect(texts()).toEqual(['{"a":1}', '', '']); expect(codes()).toEqual(['signal-text-truncated']);
  });

  it('ignores disabled relays and rebuilds after in-place enable/disable liveness transitions', () => {
    const h = world('reader', true); h.text('RemoteJson', 3);
    const mapping = h.relay('LocalJson', 'RemoteJson', false);
    h.read(); expect(h.feedback('ReadOK')).toBe(true); expect(h.signalStore.getText('RemoteJson')).toBe('');
    mapping.enabled = true; h.bindings.tick(0);
    h.read(); expect(h.feedback('ReadOK')).toBe(false); expect(codes()).toContain('mu-data-subtree-too-long');
    mapping.enabled = false; h.bindings.tick(0);
    h.read(); expect(h.feedback('ReadOK')).toBe(true); expect(codes()).not.toContain('mu-data-subtree-too-long');
  });

  it.each(['reader', 'writer'] as const)('observes disable and re-enable immediately without a tick (%s)', mode => {
    const h = world(mode, true); h.text('RemoteJson', 3);
    const mapping = h.relay('LocalJson', 'RemoteJson');
    const routes = new MUDataTextRoutes(), view = h.pluginContext.signalBindings!;
    const limit = () => routes.limit(view, h.signalStore, mode === 'reader' ? h.reader : h.writer,
      mode === 'reader' ? 'DataText' : 'ValueText');
    const version = view.version;
    const scan = vi.spyOn(h.bindings, 'forEachTextBinding');
    expect(limit()).toBe(3);
    if (mode === 'reader') { h.read(); expect(h.feedback('NoRead')).toBe(true); }
    mapping.enabled = false;
    expect(view.version).toBe(version); expect(limit()).toBe(8);
    if (mode === 'reader') { h.read(); expect(h.feedback('ReadOK')).toBe(true); }
    mapping.enabled = true;
    expect(view.version).toBe(version); expect(limit()).toBe(3);
    if (mode === 'reader') { h.read(); expect(h.feedback('NoRead')).toBe(true); }
    // The route topology is still scanned only once despite both in-place changes.
    expect(scan).toHaveBeenCalledTimes(mode === 'reader' ? 2 : 1);
  });

  it('snapshots text binding rows before callbacks rebind or add entries', () => {
    const h = world('reader', true); h.text('RemoteJson', 8); h.text('OtherJson', 8);
    // Each feedback writer needs its own CONNECT signal key (signals rule 5).
    h.text('OtherRemoteJson', 8); h.text('AddedRemoteJson', 8);
    h.relay('LocalJson', 'RemoteJson'); h.relay('OtherJson', 'OtherRemoteJson');
    const rows: string[] = [];
    h.bindings.forEachTextBinding((_instance, _slot, _source, target) => {
      rows.push(target!);
      // Bound the old failure deterministically; no wall-clock or timeout assertion.
      if (rows.length > 2) throw new Error('Iterator revisited a binding added by its callback');
      h.relay('LocalJson', 'RemoteJson'); h.relay('OtherJson', 'OtherRemoteJson');
      if (rows.length === 1) { h.text('AddedJson', 8); h.relay('AddedJson', 'AddedRemoteJson'); }
    });
    expect(rows).toEqual(['LocalJson', 'OtherJson']);
    const after: string[] = [];
    h.bindings.forEachTextBinding((_instance, _slot, _source, target) => after.push(target!));
    expect(after).toEqual(['LocalJson', 'OtherJson', 'AddedJson']);
  });

  it('detaches a retained view and retains only the mapping in an activation query', () => {
    const h = world('reader', true); h.text('RemoteJson', 3);
    const mapping = h.relay('LocalJson', 'RemoteJson');
    const view = h.pluginContext.signalBindings!;
    const routes = new MUDataTextRoutes();
    expect(routes.limit(view, h.signalStore, h.reader, 'DataText')).toBe(3);
    const elements = (h.bindings as unknown as {
      _elements: Map<string, { bindings: Map<string, { mapping: SignalMapping }> }>;
    })._elements;
    const binding = [...elements.get('LocalJson')!.bindings.values()][0];
    let active: (() => boolean) | undefined;
    view.forEachTextBinding((_owner, _slot, _source, target, _role, query) => {
      if (target === 'LocalJson') active = query;
    });
    expect(active).toBeTypeOf('function'); expect(active!()).toBe(true);
    h.bindings.dispose();
    const scan = vi.spyOn(h.bindings, 'forEachTextBinding').mockImplementation(() => {
      throw new Error('Disposed manager accessed');
    });
    Object.defineProperty(h.bindings, 'bindingsVersion', { get() {
      throw new Error('Disposed manager version accessed');
    } });
    Object.defineProperty(binding, 'mapping', { get() {
      throw new Error('Retained SlotBinding accessed');
    } });
    try {
      expect(view.version).toBe(-1);
      expect(routes.limit(view, h.signalStore, h.reader, 'DataText')).toBeUndefined();
      expect((routes as unknown as { topology?: unknown }).topology).toBeUndefined();
      const visit = vi.fn(); view.forEachTextBinding(visit); view.forEachTextBinding(visit, true);
      expect(visit).not.toHaveBeenCalled(); expect(scan).not.toHaveBeenCalled();
      mapping.enabled = false; expect(active!()).toBe(false);
      mapping.enabled = true; expect(active!()).toBe(true);
      expect(view.version).toBe(-1);
    } finally {
      Object.defineProperty(h.bindings, 'bindingsVersion', { value: 0, writable: true });
    }
  });
});
