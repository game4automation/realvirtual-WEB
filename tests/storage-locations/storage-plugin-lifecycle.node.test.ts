// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Object3D } from 'three';
import type { Behavior } from '../../src/core/behaviors';
import type { RVBindContext } from '../../src/core/behavior-runtime';
import { EventEmitter } from '../../src/core/rv-events';
import type { ViewerEvents } from '../../src/core/rv-viewer-events';
import type { PluginContext } from '../../src/core/rv-plugin-context';
import { NodeRegistry } from '../../src/core/engine/rv-node-registry';
import * as materialFlow from '../../src/core/material-flow/define-material-flow';
import * as continuous from '../../src/core/storage-locations/transfer/storage-transfer-continuous';
import { StorageLocationsPlugin } from '../../src/features/storage.body';
import { generatedSignalRemoval } from '../../src/core/behavior-generated-signals';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const off of cleanups.splice(0).reverse()) off();
  vi.restoreAllMocks();
});

function fixture(withNodes = true) {
  const root = new Object3D(); root.name = 'Transfer';
  root.userData.realvirtual = { StorageTransfer: {} };
  const nodes = new NodeRegistry(); nodes.registerNode('Transfer', root);
  const events = new EventEmitter<ViewerEvents>();
  const adapterBind = vi.fn<Behavior['bind']>();
  vi.spyOn(materialFlow, 'toBehavior').mockReturnValue({ models: [], type: 'StorageTransfer', bind: adapterBind });
  const refresh = vi.spyOn(continuous, 'refreshContinuousTransfer').mockImplementation(() => {});
  let ready!: () => void;
  const sceneReady = new Promise<void>(resolve => { ready = resolve; });
  let behavior!: Behavior;
  const disposers: Array<() => void> = [];
  const rv = { root, onDispose: (off: () => void) => { disposers.push(off); } } as unknown as RVBindContext;
  const bindPayloadType = vi.fn(() => { behavior.bind(rv); return true; });
  const releasePayloadType = vi.fn();
  const eachNode = vi.fn((visit: (node: Object3D, path: string) => void) => visit(root, 'Transfer'));
  const context = {
    events, nodes: withNodes ? nodes : undefined,
    scene: { eachNode, getComponents: () => [] },
    whenSceneReady: () => sceneReady,
    bindPayloadType, releasePayloadType,
    registerBehavior: vi.fn((_id: string, registered: Behavior) => {
      behavior = registered;
      return () => { for (const off of disposers.splice(0)) off(); };
    }),
  } as unknown as PluginContext;
  const plugin = new StorageLocationsPlugin(); plugin.init({} as never, context);
  cleanups.push(() => plugin.dispose());
  return { plugin, root, nodes, events, adapterBind, refresh, ready, eachNode, context,
    bindPayloadType, releasePayloadType, bind: () => behavior.bind(rv) };
}

// Plugins 1/3/4/9; tier-boundary 7: all work uses the feature's context,
// waits for scene readiness, and belongs to one activation.
describe('storage plugin activation and transfer tracking (round 5)', () => {
  it('injects the lazy generated-signal remover with its owned behavior registration', () => {
    const f = fixture();
    expect(f.context.registerBehavior).toHaveBeenCalledExactlyOnceWith('StorageTransfer',
      expect.objectContaining({ type: 'StorageTransfer', bind: expect.any(Function) }), generatedSignalRemoval);
  });

  it('discovers existing payloads once after scene ready on install and reactivation (M2)', async () => {
    const f = fixture();
    expect(f.eachNode).not.toHaveBeenCalled();
    f.ready(); await Promise.resolve();
    expect(f.eachNode).toHaveBeenCalledOnce();
    expect(f.bindPayloadType).toHaveBeenCalledOnce();
    expect(f.adapterBind).toHaveBeenCalledOnce();
    f.plugin.onActivate(); await Promise.resolve();
    expect(f.eachNode).toHaveBeenCalledOnce();
    f.plugin.onDeactivate(); f.plugin.onActivate(); await Promise.resolve();
    expect(f.eachNode).toHaveBeenCalledTimes(2);
    expect(f.bindPayloadType).toHaveBeenCalledTimes(2);
    expect(f.bindPayloadType).toHaveBeenLastCalledWith(f.root, 'StorageTransfer');
  });

  it('cancels scene-ready discovery from an installation disabled while waiting (M2)', async () => {
    const f = fixture();
    f.plugin.onDeactivate();
    f.ready(); await Promise.resolve();
    expect(f.eachNode).not.toHaveBeenCalled();
    f.plugin.onActivate(); await Promise.resolve();
    expect(f.eachNode).toHaveBeenCalledOnce();
  });

  it('does not retain a transfer whose behavior bind threw (L2)', () => {
    const f = fixture();
    f.adapterBind.mockImplementationOnce(() => { throw new Error('setup failed'); });
    expect(f.bind).toThrow('setup failed');
    f.events.emit('simulation-mode-changed', { mode: 'continuous' });
    f.events.emit('editor-structure-changed', { source: 'asset-editor' });
    expect(f.refresh).not.toHaveBeenCalled();
    expect(f.releasePayloadType).not.toHaveBeenCalled();
    // The same root can be tracked after a successful retry.
    f.bind();
    f.events.emit('editor-structure-changed', { source: 'asset-editor' });
    expect(f.refresh).toHaveBeenCalledExactlyOnceWith(f.root, false);
  });

  it('keeps live transfers on structure changes when the optional node registry is absent (L5)', () => {
    const f = fixture(false); f.bind();
    f.events.emit('editor-structure-changed', { source: 'asset-editor' });
    expect(f.releasePayloadType).not.toHaveBeenCalled();
    expect(f.refresh).toHaveBeenCalledExactlyOnceWith(f.root, false);
    delete f.root.userData.realvirtual.StorageTransfer;
    f.events.emit('editor-structure-changed', { source: 'asset-editor' });
    expect(f.releasePayloadType).toHaveBeenCalledExactlyOnceWith(f.root, 'StorageTransfer');
  });

  it('refreshes only its own edited component, coalesces fields, and cancels work on deactivation (G1)', async () => {
    const f = fixture(); f.bind();
    f.events.emit('component-field-changed', { nodePath: 'Transfer', componentType: 'StorageLocations', fieldName: 'Group' });
    f.events.emit('component-field-changed', { nodePath: 'Other', componentType: 'StorageTransfer', fieldName: 'Group' });
    await Promise.resolve(); expect(f.refresh).not.toHaveBeenCalled();
    for (const fieldName of ['Group', 'Storage']) f.events.emit('component-field-changed', {
      nodePath: 'Transfer', componentType: 'StorageTransfer', fieldName,
    });
    await Promise.resolve();
    expect(f.refresh).toHaveBeenCalledExactlyOnceWith(f.root, true);
    f.refresh.mockClear();
    f.events.emit('component-field-changed', { nodePath: 'Transfer', componentType: 'StorageTransfer', fieldName: 'Group' });
    f.plugin.onDeactivate(); await Promise.resolve();
    expect(f.refresh).not.toHaveBeenCalled();
    f.events.emit('component-field-changed', { nodePath: 'Transfer', componentType: 'StorageTransfer', fieldName: 'Group' });
    await Promise.resolve(); expect(f.refresh).not.toHaveBeenCalled();
  });
});
