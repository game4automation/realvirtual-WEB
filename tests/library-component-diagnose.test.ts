// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it, vi } from 'vitest';
import { Group } from 'three';
import { createTestViewer } from './helpers/create-test-viewer';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { clearProblemsOfCode, getProblems } from '../src/core/hmi/problems-store';

const code = 'library-component-missing';
const warnings = () => getProblems().filter(problem => problem.code === code);

describe('library diagnostic scene transitions (plan-2667 9.6c)', () => {
  it('delivers the initial scene after the body arrives, then follows placement, repair, clear and reload', async () => {
    const handle = await createTestViewer('webgl', { desRunner: false });
    const { viewer } = handle;
    const root = new Group(); root.name = 'Legacy';
    const bytes = await objectToGlb(root);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const load = vi.fn(async () => { await gate; return import('../src/features/library-component-diagnose.body'); });
    viewer.features.define({ id: 'library-component-diagnose', label: 'Library diagnostics', origin: 'core', activation: ['scene:ready'], load });
    try {
      await viewer.loadModel('OldTurntable.glb', { data: bytes.slice(0) }); await viewer.whenSceneReady();
      await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(1));
      expect(warnings()).toEqual([]);
      release();
      await vi.waitFor(() => expect(viewer.features.isActive('library-component-diagnose')).toBe(true));
      expect(warnings()).toHaveLength(1); expect(warnings()[0].componentType).toBe('Turntable');
      const late = new Group(); late.name = 'RenamedPart';
      late.userData.realvirtual = { LayoutObject: { Label: 'ChainTransferLeft' } };
      viewer.currentModelRoot!.add(late);
      viewer.registry!.registerNode('Legacy/RenamedPart', late);
      const before = JSON.stringify(late.userData);
      viewer.emit('layout-content-added', { root: late });
      expect(warnings()).toHaveLength(2); expect(JSON.stringify(late.userData)).toBe(before);
      late.userData.realvirtual.ChainTransferUnit = {};
      viewer.emit('editor-structure-changed', { source: 'asset-editor', rebuiltRoots: [late] });
      expect(warnings()).toHaveLength(1);
      viewer.clearModel(); expect(warnings()).toEqual([]);
      await viewer.loadModel('OldTurntable.glb', { data: bytes.slice(0) }); await viewer.whenSceneReady();
      await vi.waitFor(() => expect(warnings()).toHaveLength(1));
      expect(load).toHaveBeenCalledTimes(1);
    } finally { release(); handle.dispose(); clearProblemsOfCode(code); }
  }, 60_000);

  it('drops the first delivery after clear while its body is still loading', async () => {
    const handle = await createTestViewer('webgl', { desRunner: false });
    const { viewer } = handle;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const load = vi.fn(async () => { await gate; return import('../src/features/library-component-diagnose.body'); });
    viewer.features.define({ id: 'library-component-diagnose', label: 'Library diagnostics', origin: 'core', activation: ['scene:ready'], load });
    try {
      await viewer.loadModel('OldConveyor.glb', { data: await objectToGlb(new Group()) }); await viewer.whenSceneReady();
      await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(1));
      viewer.clearModel(); release();
      await vi.waitFor(() => expect(viewer.features.hasActivationsInFlight()).toBe(false));
      expect(viewer.features.isActive('library-component-diagnose')).toBe(false);
      expect(viewer.getPlugin('library-component-diagnose')).toBeUndefined();
      expect(warnings()).toEqual([]);
    } finally { release(); handle.dispose(); clearProblemsOfCode(code); }
  }, 60_000);
});
