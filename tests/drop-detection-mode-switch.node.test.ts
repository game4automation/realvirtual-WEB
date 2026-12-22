// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { expect, it, vi } from 'vitest';
import { Object3D, Scene, Vector3 } from 'three';
import { RVDropManager, SIGNAL_DROP_ACTIVE, SIGNAL_DROP_COUNT } from '../src/core/engine/rv-drop-manager';
import type { DropDetectionConfig } from '../src/core/engine/rv-drop-detection';
import { RVMovingUnit } from '../src/core/engine/rv-mu';
import { detachMU, holdMU } from '../src/core/engine/rv-mu-hold';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { RVTransportManager } from '../src/core/engine/rv-transport-manager';
import { __resetDropAlertStore, getDropAlertSnapshot } from '../src/core/hmi/drop-alert-store';
import type { SimulationExecutor } from '../src/core/material-flow/simulation-executor';
import type { RVViewer } from '../src/core/rv-viewer';
import { SimulationController } from '../src/core/viewer/rv-viewer-simulation';

it('D: the viewer kernel switch clears drops in DES and detects new drops after returning to continuous', () => {
  __resetDropAlertStore();
  const scene = new Scene(), anchor = new Object3D();
  scene.add(anchor);
  const tm = new RVTransportManager();
  tm.scene = scene;
  const mgr = new RVDropManager();
  const store = new SignalStore();
  const config: DropDetectionConfig = {
    Enabled: true, GraceTime: 0.1, SupportProbeDistance: 50, SupportMode: 'GeometryBelow',
    SupportRecheckInterval: 0.2, DeleteUnsupported: false, DeleteDelay: 1,
  };
  mgr.register(scene, config, { dropActive: null, dropCount: null, resetDrops: null });
  mgr.setTransportHost(tm);
  mgr.setProbeHost({ raycastSurfaceAlong: () => false });
  mgr.attachSignals(store);
  const outline = { showDrops: vi.fn(), hideDrops: vi.fn() };
  const feedback = vi.fn();
  mgr.setHighlightHost(outline);
  mgr.setFeedbackSink(feedback);
  tm.dropHook = mgr;
  const host = {
    scene, currentModel: scene, transportManager: tm, dropManager: mgr,
    behaviors: { tick() {} }, blockageWatch: { reset() {} },
    _activatePreplacedMUs() {}, on: () => () => {}, emit: vi.fn(),
  };
  const controller = new SimulationController(host as unknown as RVViewer);
  const des: SimulationExecutor = {
    mode: 'des', muCount: 0, start() {}, tick() {}, lateTick() {}, clearMUs() {}, reset() {}, dispose() {},
  };
  controller.setDesRunnerFactory(() => des);
  // This builds the real kernel with the viewer's own onModeChanged callback.
  const kernel = controller._getKernel();
  expect(kernel).not.toBeNull();
  if (!kernel) throw new Error('kernel missing');
  const run = (seconds: number) => {
    for (let i = 0; i < Math.round(seconds * 60); i++) kernel.tick(1 / 60);
  };
  const release = () => {
    const node = new Object3D();
    node.position.y = 1;
    scene.add(node);
    const mu = new RVMovingUnit(node, 'Source', new Vector3(0.05, 0.05, 0.05));
    tm.mus.push(mu);
    holdMU(mu, anchor, 'grip');
    run(1 / 60);
    expect(mu.wasCarried).toBe(true);
    detachMU(mu, 'grip', scene);
    run(config.GraceTime + config.SupportRecheckInterval + 0.1);
    return mu;
  };
  try {
    const first = release();
    expect(mgr.activeDrops.map(d => d.muKey)).toEqual([`mu:${first.id}`]);
    expect(getDropAlertSnapshot().drops).toHaveLength(1);
    expect(outline.showDrops).toHaveBeenLastCalledWith([first.node]);
    expect(store.get(SIGNAL_DROP_ACTIVE)).toBe(true);
    expect(store.get(SIGNAL_DROP_COUNT)).toBe(1);
    expect(feedback).toHaveBeenLastCalledWith(true, 1);

    kernel.setMode('des');
    expect(kernel.mode).toBe('des');
    expect(tm.mus).toEqual([]);
    expect(mgr.activeDrops).toEqual([]);
    expect(getDropAlertSnapshot().drops).toEqual([]);
    expect(outline.hideDrops).toHaveBeenCalled();
    expect(store.get(SIGNAL_DROP_ACTIVE)).toBe(false);
    expect(store.get(SIGNAL_DROP_COUNT)).toBe(0);
    expect(feedback).toHaveBeenLastCalledWith(false, 0);
    expect(mgr.hasComponent).toBe(true);
    expect(mgr.config).toEqual(config);

    kernel.setMode('continuous');
    expect(kernel.mode).toBe('continuous');
    expect(mgr.isArmed).toBe(true);
    const second = release();
    expect(second.id).not.toBe(first.id);
    expect(mgr.activeDrops.map(d => d.muKey)).toEqual([`mu:${second.id}`]);
    expect(getDropAlertSnapshot().drops.map(d => d.muKey)).toEqual([`mu:${second.id}`]);
    expect(store.get(SIGNAL_DROP_ACTIVE)).toBe(true);
    expect(store.get(SIGNAL_DROP_COUNT)).toBe(1);
    expect(feedback).toHaveBeenLastCalledWith(true, 1);
  } finally {
    kernel.dispose();
    mgr.dispose();
    __resetDropAlertStore();
  }
});
