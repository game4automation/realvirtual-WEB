// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2330 Phase 3b (open point of 3a-fix) — `editor.setField` / `web_editor_set_field`
 * never writes a `SceneSettings` root field in editor mode.
 *
 * The asset editor's generic field writer goes through the same field-write registry
 * as `component.setFields` and the inspector overlay (`fieldWriteRefusalOf`): every
 * `SceneSettings` field is refused with the block reason, `fixedTimeStepHz` names its
 * command, the refusal text is the same for the UI (enabled check) and MCP
 * (commands-mcp 1), nothing is applied and no op is recorded. A normal field on the
 * same root still writes.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Group, Object3D, Scene } from 'three';
import type { RVViewer } from '../src/core/rv-viewer';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { fieldWriteRefusalOf } from '../src/core/engine/rv-component-registry';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { __clearDraftStoresForTests } from '../src/core/ops/rv-document-drafts';
import { SET_FIXED_TIME_STEP_HZ_COMMAND } from '../src/core/hmi/scene-settings-commands';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureEditorCommandsRegistered } from '../src/core/hmi/editor-command-descriptors';
import { executeValue } from './helpers/execute-value';
import { scratchAssetDocument } from './helpers/scratch-asset-document';
import type { AssetDocument } from '../src/core/editor/rv-asset-document';

let viewer: RVViewer;
let doc: AssetDocument;
let root: Group;

beforeEach(async () => {
  await __clearDraftStoresForTests();
  const scene = new Scene();
  root = new Group();
  root.name = 'Asset';
  root.userData.realvirtual = { SceneSettings: { gridSizeMm: 500, physicsEnabled: true } };
  scene.add(root);
  const box = new Object3D();
  box.name = 'Box';
  box.userData.realvirtual = { Drive: { Direction: 'LinearX', TargetSpeed: 100 } };
  root.add(box);
  const registry = new NodeRegistry();
  root.traverse((n) => registry.registerNode(NodeRegistry.computeNodePath(n), n));
  const modes = [{ id: 'planner' }, { id: 'hmi' }, { id: 'editor' }];
  viewer = {
    scene, registry, signalStore: null, transportManager: null,
    get currentModelRoot() { return root; },
    modes: {
      activeMode: 'editor', has: () => true, setMode: () => {}, list: () => modes,
      restrictedFallback: () => null, available: () => modes, subscribe: () => () => {},
    },
    selectionManager: { select() {}, selectPaths() {}, clear() {}, getSnapshot: () => ({ selectedPaths: [] as string[] }) },
    markRenderDirty() {}, markShadowsDirty() {}, emit() {}, on() { return () => {}; },
    rebuildGroupedBvh() {}, refitRaycastSubtrees() {},
  } as unknown as RVViewer;
  doc = scratchAssetDocument(viewer);
  setActiveAssetContext({ viewer, doc });
  ensureEditorCommandsRegistered();
});

afterEach(() => {
  setActiveAssetContext(null);
  doc.dispose();
});

const rootPath = () => NodeRegistry.computeNodePath(root);

describe('editor.setField refuses SceneSettings root fields (plan-2330 3b)', () => {
  it.each([['gridSizeMm', '250'], ['physicsEnabled', 'false'], ['fixedTimeStepHz', '250']] as const)(
    '%s: refused with the registry reason, same text for UI and MCP, nothing written',
    async (field, valueJson) => {
      const reason = fieldWriteRefusalOf('SceneSettings', field)!;
      expect(reason).toBeTruthy();
      if (field === 'fixedTimeStepHz') expect(reason).toContain(SET_FIXED_TIME_STEP_HZ_COMMAND);
      const before = structuredClone(root.userData.realvirtual.SceneSettings);
      const ops = doc.ops.length;
      const args = { path: rootPath(), componentType: 'SceneSettings', fieldName: field, valueJson };

      // UI: the enabled check (the disabled tooltip) carries the same string.
      await commandRegistry.preload(['editor.setField']);
      const enabled = commandRegistry.enabled('editor.setField', args, viewer);
      expect(enabled).toMatchObject({ reason });

      // MCP: web_execute / web_editor_set_field answer with exactly that refusal.
      const answer = JSON.parse(await executeValue(viewer, 'editor.setField', args)) as Record<string, unknown>;
      expect(answer.error).toBe(reason);

      expect(root.userData.realvirtual.SceneSettings).toEqual(before);
      expect(doc.ops.length).toBe(ops);
    },
  );

  it('a normal field still writes through editor.setField', async () => {
    const answer = JSON.parse(await executeValue(viewer, 'editor.setField', {
      path: 'Asset/Box', componentType: 'Drive', fieldName: 'TargetSpeed', valueJson: '777',
    })) as Record<string, unknown>;
    expect(answer.error).toBeUndefined();
    expect((root.children[0].userData.realvirtual as { Drive: { TargetSpeed: number } }).Drive.TargetSpeed).toBe(777);
  });
});

describe('editor.setField refuses placement switches (plan-2405)', () => {
  it.each(['ui', 'mcp'] as const)('AssetReference.enabled names the structural command and writes nothing (%s)', async origin => {
    root.userData.realvirtual.AssetReference = { assetId: 'test-reference' };
    const before = structuredClone(root.userData.realvirtual);
    const args = { path: rootPath(), componentType: 'AssetReference', fieldName: 'enabled', valueJson: 'false' };
    await commandRegistry.preload(['editor.setField']);
    const reason = fieldWriteRefusalOf('AssetReference', 'enabled')!;
    expect(reason).toContain('placement.setEnabled');
    expect(commandRegistry.enabled('editor.setField', args, viewer)).toMatchObject({ reason });
    expect(await commandRegistry.execute('editor.setField', args, { viewer, origin })).toMatchObject({ ok: false, reason });
    expect(root.userData.realvirtual).toEqual(before); expect(doc.ops).toHaveLength(0);
  });

  it.each(['ui', 'mcp'] as const)('enabled-only socket overrides name the same command before mutation (%s)', async origin => {
    root.userData.realvirtual.AssetOverrides = { byAddress: { '#socket': { AssetReference: { assetId: 'tool' } } } };
    const before = structuredClone(root.userData.realvirtual);
    const args = { path: rootPath(), componentType: 'AssetOverrides', fieldName: 'byAddress',
      valueJson: JSON.stringify({ '#socket': { AssetReference: { assetId: 'tool', enabled: false } } }) };
    await commandRegistry.preload(['editor.setField']);
    const enabled = commandRegistry.enabled('editor.setField', args, viewer);
    expect(enabled).toMatchObject({ reason: expect.stringContaining('placement.setEnabled') });
    expect(await commandRegistry.execute('editor.setField', args, { viewer, origin })).toMatchObject({ ok: false,
      reason: expect.stringContaining('placement.setEnabled') });
    expect(root.userData.realvirtual).toEqual(before); expect(doc.ops).toHaveLength(0);
  });
});
