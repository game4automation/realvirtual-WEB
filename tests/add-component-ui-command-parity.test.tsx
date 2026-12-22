// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// @rv-requires-private: exercises the real editor command implementation through the registry.
/**
 * Guard for commands-mcp rules 1-3 at the inspector "Add Component" menu (plan-2554 Phase 0a,
 * Codex blocker): every entry of the menu is a view of `editor.addComponent`, never a direct
 * EditTarget add. On a LogicStep node the UI is refused exactly like an agent calling the command
 * (same reason, nothing written, no undo step); on a plain node the UI add runs through the
 * command and is ONE undo step. Session pattern of editor-add-component-lazy-feature.test.ts and
 * the private editor-make-mu-grip.test.tsx.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Group } from 'three';
import { setAssetReference } from '../src/core/engine/rv-asset-reference';
import '../src/core/engine/rv-tool-seat';
import { createTestViewer, type TestViewerHandle } from './helpers/create-test-viewer';
import { scratchAssetDocument } from './helpers/scratch-asset-document';
import { objectToGlb } from '../src/core/import/rv-import-object';
import type { AssetDocument } from '../src/core/editor/rv-asset-document';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureComponentCommandsRegistered } from '../src/core/hmi/component-commands';
import { ensureEditorCommandsRegistered, NOT_ON_LOGIC_STEP } from '../src/core/hmi/editor-command-descriptors';
import { AddComponentSection } from '../src/core/hmi/rv-add-component-section';
import { setActiveEditTarget, type EditTarget } from '../src/core/hmi/rv-edit-target';
import { getDisplayName, getSchemaDefaults } from '../src/core/engine/rv-component-registry';
import type { RVViewer } from '../src/core/rv-viewer';
import { McpCommandTools } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';
import { clearAllProblems } from '../src/core/hmi/problems-store';

const TYPE = 'ToolSeat';
const STEP = 'LogicStep_SerialContainer';

let handle: TestViewerHandle | undefined;
let doc: AssetDocument | undefined;

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  setActiveEditTarget(null);
  setActiveAssetContext(null);
  doc?.dispose(); doc = undefined;
  handle?.dispose(); handle = undefined;
  clearAllProblems();
});

/** An asset with a LogicStep node (authored through `editor.addLogicStep`) and a plain node. */
async function session() {
  handle = await createTestViewer('webgl', { desRunner: false });
  const viewer = handle.viewer;
  viewer.modes.register({ id: 'editor', label: 'Editor', runtime: 'detached' });
  viewer.modes.setMode('editor');
  const root = new Group(); root.name = 'Asset';
  await viewer.loadModel('add-component-ui-parity.glb', {
    data: await objectToGlb(root), preserveHierarchy: true, preserveAuthoringHierarchy: true,
  });
  await viewer.whenSceneReady();
  doc = scratchAssetDocument(viewer);
  setActiveAssetContext({ viewer, doc });
  ensureEditorCommandsRegistered();
  await commandRegistry.preload(['editor.addComponent', 'editor.addLogicStep', 'editor.undo']);
  const step = await doc.createEmptyNode(null, 'Step');
  const free = await doc.createEmptyNode(null, 'Free');
  const made = await commandRegistry.execute('editor.addLogicStep', { path: step, stepType: STEP }, { origin: 'ui', viewer });
  expect(made.ok, JSON.stringify(made)).toBe(true);
  const rvOf = (path: string) => viewer.registry!.getNode(path)?.userData.realvirtual as Record<string, unknown> | undefined;
  expect(rvOf(step)).toHaveProperty(STEP);
  return { viewer, doc, step, free, rvOf, mcp: new McpCommandTools(() => viewer) };
}

/** Pick `type` in the inspector menu of `nodePath`; resolves with the command result the click dispatched. */
async function addThroughInspector(viewer: RVViewer, nodePath: string, type: string) {
  const addComponent = vi.fn();
  setActiveEditTarget({ available: true, addComponent } as unknown as EditTarget);
  const execute = vi.spyOn(commandRegistry, 'execute');
  render(<AddComponentSection viewer={viewer} nodePath={nodePath} />);
  fireEvent.click(screen.getByRole('button', { name: 'Add Component' }));
  fireEvent.click(screen.getByRole('menuitem', { name: getDisplayName(type) }));
  const args = { path: nodePath, type, propsJson: null };
  await waitFor(() => expect(execute).toHaveBeenCalledWith('editor.addComponent', args, { origin: 'ui', viewer }));
  const index = execute.mock.calls.findIndex(([id]) => id === 'editor.addComponent');
  const result = await execute.mock.results[index].value;
  // The button is enabled again once the dispatch has settled.
  await waitFor(() => expect((screen.getByRole('button', { name: 'Add Component' }) as HTMLButtonElement).disabled).toBe(false));
  return { result, addComponent, args };
}

describe('Inspector Add Component is a view of editor.addComponent (commands-mcp 1-3, plan-2554)', () => {
  it.each([false, true])('uses the same MotionGroup defaults and gate for inspector and MCP (open=%s)', async open => {
    const s = await session();
    const { registerMotionComponents } = await import('@rv-private/plc/rv-motion-group');
    registerMotionComponents();
    const gate = 'plc.motion.posRef';
    const type = 'MotionGroup';
    const expected = open ? 'ZUpEulerZYZ' : 'YUpEulerXYZ';
    vi.stubGlobal('__RV_RELEASED_GATES__', open ? ['plc.motion.coordSystems', gate] : ['plc.motion.coordSystems']);
    const ui = await addThroughInspector(s.viewer, s.free, type);
    expect(ui.result).toMatchObject({ ok: true });
    expect(s.rvOf(s.free)?.[type]).toMatchObject({ PoseConvention: expected });

    const viewer = s.viewer;
    const path = await s.doc.createEmptyNode(null, 'FromMcp');
    const add = (props: Record<string, unknown>) => commandRegistry.execute('editor.addComponent',
      { path, type, propsJson: JSON.stringify(props) }, { origin: 'mcp', viewer });
    if (!open) {
      const before = s.doc.document.opCount;
      expect(await add({ PoseConvention: 'ZUpEulerZYZ' })).toMatchObject({ ok: false, reason: expect.stringContaining(gate) });
      expect(s.doc.document.opCount).toBe(before);
      expect(s.rvOf(path)?.[type]).toBeUndefined();
    }
    expect(await add({ Kind: 'Robot' })).toMatchObject({ ok: true });
    expect(s.rvOf(path)?.[type]).toMatchObject({ PoseConvention: expected });
    if (!open) {
      const before = s.doc.document.opCount;
      const result = await commandRegistry.execute('editor.setField', {
        path, componentType: type, fieldName: 'PoseConvention', valueJson: JSON.stringify('ZUpEulerZYZ'),
      }, { origin: 'mcp', viewer });
      expect(result).toMatchObject({ ok: false, reason: expect.stringContaining(gate) });
      ensureComponentCommandsRegistered();
      const reply = JSON.parse(await s.mcp.webExecute('component.setFields', JSON.stringify({
        path, type, props: JSON.stringify({ PoseConvention: 'ZUpEulerZYZ' }),
      })));
      expect(reply.status).toBe('noop');
      expect(JSON.stringify(reply)).toContain(gate);
      expect(s.doc.document.opCount).toBe(before);
      expect(s.rvOf(path)?.[type]).toMatchObject({ PoseConvention: expected });
    }
    expect(await commandRegistry.execute('editor.undo', { count: 1 }, { origin: 'ui', viewer })).toMatchObject({ ok: true });
    expect(await add({ Kind: 'Robot', PoseConvention: 'ZUpEulerZYX' })).toMatchObject({ ok: true });
    expect(s.rvOf(path)?.[type]).toMatchObject({ PoseConvention: 'ZUpEulerZYX' });
  }, 60_000);

  it('shows the placement refusal from enabled() without a write or undo step (LOP #768)', async () => {
    const s = await session();
    const placed = await s.doc.createEmptyNode(null, 'Placed');
    const inside = await s.doc.createEmptyNode(placed, 'Inside');
    setAssetReference(s.viewer.registry!.getNode(placed)!, { assetId: 'placed-asset' });
    const args = { path: inside, type: TYPE, propsJson: null };
    const enabled = commandRegistry.enabled('editor.addComponent', args, s.viewer);
    expect(enabled).toMatchObject({ kind: 'refused', details: { code: 'structural-in-reference' } });
    if (enabled === true) throw new Error('Expected a placement refusal');
    const before = s.doc.document.captureHistory();
    const ui = await addThroughInspector(s.viewer, inside, TYPE);
    expect(ui.result).toMatchObject({ ok: false, kind: 'refused', reason: enabled.reason });
    expect((await screen.findByRole('alert')).textContent).toBe(enabled.reason);
    expect(ui.addComponent).not.toHaveBeenCalled();
    expect(s.rvOf(inside)?.[TYPE]).toBeUndefined();
    expect(s.doc.document.captureHistory()).toEqual(before);
  }, 60_000);

  it(`refuses ${TYPE} on a LogicStep node exactly like the command from MCP: same reason, no write, no undo step`, async () => {
    const s = await session();
    const args = { path: s.step, type: TYPE, propsJson: null };
    const ops = s.doc.document.ops.length;

    // The rule itself, stated on the arguments (rule 1).
    expect(commandRegistry.enabled('editor.addComponent', args, s.viewer)).toMatchObject({ reason: NOT_ON_LOGIC_STEP });
    const fromMcp = await commandRegistry.execute('editor.addComponent', args, { origin: 'mcp', viewer: s.viewer });
    expect(fromMcp).toMatchObject({ ok: false, kind: 'disabled', reason: NOT_ON_LOGIC_STEP });
    const reply = JSON.parse(await s.mcp.webExecute('editor.addComponent', JSON.stringify(args)));
    expect(reply).toMatchObject({ ok: false, kind: 'disabled', error: NOT_ON_LOGIC_STEP });

    // The inspector menu dispatches the same command (rule 2) and gets the identical refusal.
    const ui = await addThroughInspector(s.viewer, s.step, TYPE);
    expect(ui.result).toEqual(fromMcp);
    expect((await screen.findByRole('alert')).textContent).toBe(NOT_ON_LOGIC_STEP);
    expect(ui.addComponent).not.toHaveBeenCalled();

    // Nothing written, and no undo step: the next undo takes back the LogicStep add itself.
    expect(s.doc.document.ops.length).toBe(ops);
    expect(s.rvOf(s.step)).not.toHaveProperty(TYPE);
    expect(s.viewer.registry!.getByPath(TYPE, s.step)).toBeFalsy();
    expect(await commandRegistry.execute('editor.undo', { count: 1 }, { origin: 'ui', viewer: s.viewer })).toMatchObject({ ok: true });
    expect(s.rvOf(s.step)?.[STEP]).toBeUndefined();
  }, 60_000);

  it(`adds ${TYPE} on a plain node through the command with its schema defaults, as ONE undo step`, async () => {
    const s = await session();
    const ops = s.doc.document.ops.length;
    expect(commandRegistry.enabled('editor.addComponent', { path: s.free, type: TYPE, propsJson: null }, s.viewer)).toBe(true);

    const ui = await addThroughInspector(s.viewer, s.free, TYPE);
    expect(ui.result).toMatchObject({ ok: true, value: { path: s.free, component: TYPE } });
    expect(ui.addComponent).not.toHaveBeenCalled();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(s.doc.document.ops.length).toBe(ops + 1);
    expect(s.rvOf(s.free)?.[TYPE]).toEqual(getSchemaDefaults(TYPE));
    expect(s.viewer.registry!.getByPath(TYPE, s.free)).toBeTruthy();

    // One undo removes it; the step before it (the LogicStep) stays.
    expect(await commandRegistry.execute('editor.undo', { count: 1 }, { origin: 'ui', viewer: s.viewer })).toMatchObject({ ok: true });
    expect(s.rvOf(s.free)?.[TYPE]).toBeUndefined();
    expect(s.viewer.registry!.getByPath(TYPE, s.free)).toBeFalsy();
    expect(s.rvOf(s.step)).toHaveProperty(STEP);
  }, 60_000);
});
