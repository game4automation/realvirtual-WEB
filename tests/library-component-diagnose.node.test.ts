// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { getProblems, clearProblemsOfCode } from '../src/core/hmi/problems-store';
import { materialFlowFeatureHost, payloadNode } from './helpers/material-flow-feature-host';

const code = 'library-component-missing';
const warnings = () => getProblems().filter(problem => problem.code === code);
afterEach(() => clearProblemsOfCode(code));

describe('library component diagnostics (plan-2667 F6)', () => {
  it.each([
    ['Different label', undefined], ['Different label', 'library/unrelated.glb'],
    ['Different label', ''], ['RollConveyor-2m', 'library/RollConveyor-2m.glb'],
  ])('always checks the node name with label %s and path %s, once per part', async (label, path) => {
    const f = materialFlowFeatureHost('');
    f.placement.name = 'RollConveyor-2m_2';
    f.placement.userData.realvirtual = { LayoutObject: { Label: label }, AssetReference: { path } };
    f.index();
    const before = JSON.stringify(f.root.toJSON());
    try {
      await f.features.ensureForTrigger('scene:ready');
      expect(warnings()).toHaveLength(1);
      expect(warnings()[0].componentType).toBe('Conveyor');
      expect(JSON.stringify(f.root.toJSON())).toBe(before);
      f.placement.userData.realvirtual.Conveyor = {};
      f.host.emit('editor-structure-changed', { source: 'asset-editor', rebuiltRoots: [f.placement] });
      expect(warnings()).toEqual([]);
    } finally { f.dispose(); }
  });
  it.each([
    ['RollConveyor-2m.glb', 'Conveyor'], ['Turntable.glb', 'Turntable'],
    ['ChainTransferLeft.glb', 'ChainTransferUnit'], ['OverheadConveyor.glb', 'OverheadConveyor'],
    ['AGVStacker.glb', 'Agv'], ['Agv.glb', 'Agv'],
  ])('reports one read-only warning for %s and withdraws it after repair', async (file, type) => {
    const f = materialFlowFeatureHost('');
    f.placement.userData.realvirtual.LayoutObject.Label = file;
    const before = JSON.stringify(f.root.toJSON());
    try {
      await f.features.ensureForTrigger('scene:ready');
      expect(warnings()).toHaveLength(1);
      expect(warnings()[0]).toMatchObject({ severity: 'warning', componentType: type });
      expect(warnings()[0].detail).toContain(`add the component ${type} on its root in the Inspector`);
      expect(JSON.stringify(f.root.toJSON())).toBe(before);
      expect(f.context.registerBehavior).not.toHaveBeenCalled(); expect(f.manager.activeCount).toBe(0);
      f.host.emit('layout-content-added', { root: f.placement }); expect(warnings()).toHaveLength(1);
      f.placement.userData.realvirtual[type] = {};
      f.host.emit('editor-structure-changed', { source: 'asset-editor', rebuiltRoots: [f.placement] });
      expect(warnings()).toEqual([]);
    } finally { f.dispose(); }
  });
  it('handles first delivery, later placement, removal, clear, reload and reactivation', async () => {
    const f = materialFlowFeatureHost('');
    try {
      await f.features.ensureForTrigger('scene:ready');
      expect(warnings()).toEqual([]);
      const late = payloadNode('CustomLabel');
      late.userData.realvirtual = { LayoutObject: { Label: 'Renamed' }, AssetReference: { path: 'library/ChainTransferRight.glb' } };
      f.root.add(late); f.index(); f.host.emit('layout-content-added', { root: late });
      expect(warnings()).toHaveLength(1);
      f.host.emit('layout-content-removed', { root: late, path: f.registry.getPathForNode(late) ?? null });
      expect(warnings()).toEqual([]);
      f.host.emit('layout-content-added', { root: late }); expect(warnings()).toHaveLength(1);
      f.clear(); expect(warnings()).toEqual([]);
      f.reload(); await vi.waitFor(() => expect(warnings()).toHaveLength(1));
      const plugin = f.plugins.get('library-component-diagnose')!;
      plugin.onDeactivate?.(f.viewer); expect(warnings()).toEqual([]);
      plugin.onActivate?.(f.viewer); await vi.waitFor(() => expect(warnings()).toHaveLength(1));
    } finally { f.dispose(); }
    expect(warnings()).toEqual([]);
  });
  it('uses the main-model filename and accepts a matching embedded component without modifying it', async () => {
    const f = materialFlowFeatureHost(''); f.host.currentModelUrl = 'models/Conveyor.glb';
    try {
      await f.features.ensureForTrigger('scene:ready');
      expect(warnings()).toHaveLength(1);
      const body = payloadNode('Embedded', 'Conveyor'); f.root.add(body); f.index();
      f.host.emit('editor-structure-changed', { source: 'asset-editor' });
      expect(warnings()).toEqual([]);
    } finally { f.dispose(); }
  });
  it('does not diagnose Source, Sink, PalletSink or parts with a matching component', async () => {
    const f = materialFlowFeatureHost('');
    try {
      for (const name of ['Source.glb', 'Sink.glb', 'PalletSink.glb', 'Conveyor.glb']) {
        const node = payloadNode(name, name === 'Conveyor.glb' ? 'Conveyor' : undefined);
        node.userData.realvirtual.LayoutObject = { Label: name }; f.root.add(node);
      }
      f.index(); await f.features.ensureForTrigger('scene:ready');
      expect(warnings()).toEqual([]);
    } finally { f.dispose(); }
  });
  it('does not mistake a named layout containing matching placed components for an obsolete part', async () => {
    const f = materialFlowFeatureHost(''); f.host.currentModelUrl = 'Test-DES-Turntable-Loop.glb';
    f.placement.userData.realvirtual = { LayoutObject: { Label: 'Turntable' }, Turntable: {} };
    try {
      await f.features.ensureForTrigger('scene:ready');
      expect(warnings()).toEqual([]);
    } finally { f.dispose(); }
  });
});
