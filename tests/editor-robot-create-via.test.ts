// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { editorRobotHomeFixture } from './helpers/editor-robot-home-fixture';
import { authoringRailFixture, INITIAL } from './helpers/external-axis-authoring-fixture';
import { applyAnglesToDrives } from '../src/core/engine/rv-ik-authoring';
import { ikSolverRegistry } from '../src/core/engine/rv-ik-solver';
import { releaseAllAxes } from '../src/core/engine/rv-axis-ownership';
import { scratchAssetDocument } from './helpers/scratch-asset-document';
import { AddComponentSection } from '../src/core/hmi/rv-add-component-section';
import { ComponentSection } from '../src/core/hmi/rv-component-section';
import { getActiveEditTarget, setActiveEditTarget } from '../src/core/hmi/rv-edit-target';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureComponentCreateViaCommands } from '../src/core/hmi/rv-component-create-via';
import { getCapabilities, getFieldDescriptor, getRegisteredSchema, getSchemaDefaults } from '../src/core/engine/rv-component-registry';
import { ensureComponentTypes } from '../src/core/engine/rv-component-features';
import { whenDocumentSettled } from '../src/core/hmi/rv-bind-queue';
import { robotActivePaths } from '../src/core/engine/rv-robot-active-path';
import { persistCollapsed } from '../src/core/hmi/collapse';
import { fieldDisplayLabel } from '../src/core/hmi/rv-field-label';
import { ensureUiMeta } from '../src/core/engine/rv-ui-meta';
import type { RVIKPath } from '../src/core/engine/rv-ik-path';
import type { RVIKTarget } from '../src/core/engine/rv-ik-target';
import { McpRobotTools } from '../src/plugins/mcp-bridge/rv-mcp-robot-tools';
import '../src/core/hmi/rv-ik-path-field-renderer';

const disposers: Array<() => void> = [];
afterEach(() => {
  cleanup(); setActiveAssetContext(null); setActiveEditTarget(null);
  disposers.splice(0).reverse().forEach(dispose => dispose()); vi.restoreAllMocks();
  releaseAllAxes(); ikSolverRegistry.register(null); ikSolverRegistry.resetLiveSolveClaims();
});

async function fixture(rig = false, withRail = false) {
  const f = rig ? await editorRobotHomeFixture() : await authoringRailFixture(withRail).then(f => ({ ...f, h: f.boot.h }));
  disposers.push(f.h.dispose);
  if (!rig) applyAnglesToDrives(f.robot, INITIAL);
  const doc = scratchAssetDocument(f.viewer, 'Create via'); disposers.push(() => doc.dispose());
  // Reference edits now dispatch editor.setField, whose real document guard also requires editor mode.
  vi.spyOn(f.viewer.modes, 'activeMode', 'get').mockReturnValue('editor');
  setActiveEditTarget({ available: true, persistsTo: 'asset', documentKey: doc, assetDocument: doc,
    setField: (...args) => doc.setFieldAwaited(...args), setFieldAsync: (...args) => doc.setFieldAwaited(...args),
    unsetField: (...args) => { doc.unsetField(...args); }, withTransaction: doc.withTransaction.bind(doc),
    addComponent: vi.fn(() => { throw new Error('Create via must never call addComponent'); }),
  });
  setActiveAssetContext({ viewer: f.viewer, doc }); await ensureUiMeta();
  const registry = f.viewer.registry!, robotPath = registry.getPathForNode(f.robot.node)!;
  const path = f.robot.getPaths()[0], target = path.targets[0];
  return { ...f, registry, robotPath, path, target, doc };
}

async function menu(f: Awaited<ReturnType<typeof fixture>>, nodePath: string) {
  const view = render(createElement(AddComponentSection, { viewer: f.viewer, nodePath }));
  fireEvent.click(screen.getByRole('button', { name: 'Add Component' }));
  for (const type of ['RobotIK', 'IKPath', 'IKTarget']) {
    expect(screen.getByRole('menuitem', { name: new RegExp(`^${type}.*Create via`) })).toBeTruthy();
    expect(getCapabilities(type).authorable).toBeFalsy();
  }
  return view;
}

describe('Phase 4 robot Create via', () => {
  it.each(['RobotIK', 'IKPath', 'IKTarget'] as const)('executes %s through the registry with explicit arguments and asset undo', async type => {
    const f = await fixture(type === 'RobotIK'), selected = type === 'IKTarget' ? f.path.node : f.robot.node;
    const nodePath = f.registry.getPathForNode(selected)!;
    await menu(f, nodePath);
    const id = { RobotIK: 'ik.robot.rig', IKPath: 'ik.path.create', IKTarget: 'ik.target.add' }[type];
    await waitFor(() => expect(commandRegistry.enabled(id,
      type === 'RobotIK' ? { path: nodePath } : type === 'IKPath' ? { robotPath: nodePath } : { pathPath: nodePath }, f.viewer)).toBe(true));
    const execute = vi.spyOn(commandRegistry, 'execute');
    fireEvent.click(screen.getByRole('menuitem', { name: new RegExp(`^${type}.*Create via`) }));
    await waitFor(() => expect(execute).toHaveBeenCalledWith(id,
      type === 'RobotIK' ? { path: nodePath } : type === 'IKPath' ? { robotPath: nodePath } : { pathPath: nodePath },
      expect.objectContaining({ origin: 'ui', viewer: f.viewer })));
    await waitFor(() => expect(f.doc.document.opCount).toBe(1));
    expect(getActiveEditTarget().addComponent).not.toHaveBeenCalled();
    const paths = f.registry.getAll('IKPath').length, targets = f.registry.getAll('IKTarget').length;
    await f.doc.undo();
    if (type === 'IKPath') expect(f.registry.getAll('IKPath')).toHaveLength(paths - 1);
    if (type === 'IKTarget') expect(f.registry.getAll('IKTarget')).toHaveLength(targets - 1);
    await f.doc.redo();
    expect(f.registry.getAll('IKPath')).toHaveLength(paths); expect(f.registry.getAll('IKTarget')).toHaveLength(targets);
  }, 180_000);

  it('resolves an ancestor robot and its active path, while a selected IKPath takes precedence', async () => {
    const f = await fixture(); robotActivePaths(f.registry).used(f.path);
    const leafPath = f.registry.getPathForNode(f.robot.getAxisDrives()[0].node)!;
    const view = await menu(f, leafPath), execute = vi.spyOn(commandRegistry, 'execute');
    await waitFor(() => expect(commandRegistry.enabled('ik.path.create', { robotPath: f.robotPath }, f.viewer)).toBe(true));
    fireEvent.click(screen.getByRole('menuitem', { name: /^IKPath.*Create via/ }));
    await waitFor(() => expect(execute).toHaveBeenCalledWith('ik.path.create', { robotPath: f.robotPath }, expect.anything()));
    await waitFor(() => expect(f.doc.document.opCount).toBe(1)); view.unmount();
    robotActivePaths(f.registry).used(f.path);
    await menu(f, leafPath);
    fireEvent.click(screen.getByRole('menuitem', { name: /^IKTarget.*Create via/ }));
    await waitFor(() => expect(execute).toHaveBeenCalledWith('ik.target.add', { pathPath: f.registry.getPathForNode(f.path.node) }, expect.anything()));
    await waitFor(() => expect(f.doc.document.opCount).toBe(2));
  }, 180_000);

  it('shows the command refusal for an unresolved selection and for a refused execution', async () => {
    const f = await fixture(); await menu(f, 'Missing/Selection');
    await commandRegistry.preload(['ik.path.create', 'ik.target.add', 'ik.robot.rig']);
    await waitFor(() => {
      for (const [type, id, args] of [
        ['IKPath', 'ik.path.create', { robotPath: 'Missing/Selection' }],
        ['IKTarget', 'ik.target.add', { pathPath: 'Missing/Selection' }],
      ] as const) {
        const enabled = commandRegistry.enabled(id, args, f.viewer);
        expect(enabled).not.toBe(true);
        if (enabled !== true) expect(screen.getByRole('menuitem', { name: new RegExp(`^${type}.*Create via`) }).textContent).toContain(enabled.reason);
      }
    });
    fireEvent.click(screen.getByRole('menuitem', { name: /^RobotIK.*Create via/ }));
    const result = await commandRegistry.execute('ik.robot.rig', { path: 'Missing/Selection' }, { viewer: f.viewer, origin: 'ui' });
    expect(result.ok).toBe(false);
    if (!result.ok) expect((await screen.findByRole('alert')).textContent).toContain(result.reason);
    expect(f.doc.document.opCount).toBe(0);
  }, 180_000);

  it('shows a domain refusal returned by target creation, without recording a write', async () => {
    const f = await fixture(), pathPath = f.registry.getPathForNode(f.path.node)!;
    const reason = 'The complete pose is unreachable within joint limits.';
    vi.spyOn(McpRobotTools.prototype, 'addTarget').mockResolvedValue(JSON.stringify({ ok: false, created: false, refusal: reason }));
    await menu(f, pathPath);
    await waitFor(() => expect(commandRegistry.enabled('ik.target.add', { pathPath }, f.viewer)).toBe(true));
    fireEvent.click(screen.getByRole('menuitem', { name: /^IKTarget.*Create via/ }));
    expect((await screen.findByRole('alert')).textContent).toBe(reason); expect(f.doc.document.opCount).toBe(0);
  }, 180_000);
});

function section(f: Awaited<ReturnType<typeof fixture>>, type: string, nodePath: string, readOnlyLive = false) {
  persistCollapsed('rv-inspector-section-collapsed', `${nodePath}:${type}`, false);
  persistCollapsed('rv-inspector-collapsed', `${nodePath}:${type}`, false);
  const node = f.registry.getNode(nodePath)!;
  const edit = vi.fn((field: string, value: unknown) => {
    const done = getActiveEditTarget().setFieldAsync!(nodePath, type, field, value, node.userData.realvirtual[type][field]);
    return { ok: true, done };
  });
  const props = () => ({ componentType: type, nodePath, data: { ...node.userData.realvirtual[type] },
    overriddenFields: new Set<string>(), consumedOnly: false, viewer: f.viewer, signalStore: f.viewer.signalStore,
    onFieldEdit: edit, onFieldReset() {}, onResetComponent() {}, readOnlyLive });
  const view = render(createElement(ComponentSection, props()));
  return { ...view, edit, refresh: () => view.rerender(createElement(ComponentSection, props())) };
}

describe('Phase 4 robot inspector editors', () => {
  it.each([
    ['RobotIK', 'ExternalAxisPreferredOffset', '123,5', 123.5],
    ['IKPath', 'SpeedOverride', '0,75', .75],
    ['IKTarget', 'WaitForSeconds', '2,5', 2.5],
  ] as const)('%s.%s edits through the target; undo/redo updates live config', async (type, field, draft, value) => {
    // External-axis settings are intentionally visible only on a linked robot.
    const f = await fixture(false, type === 'RobotIK'), node = type === 'RobotIK' ? f.robot.node : type === 'IKPath' ? f.path.node : f.target.node;
    const path = f.registry.getPathForNode(node)!, before = node.userData.realvirtual[type][field] ?? getFieldDescriptor(type, field)?.default;
    const view = section(f, type, path);
    const input = await screen.findByRole('textbox', { name: field });
    fireEvent.change(input, { target: { value: draft } }); fireEvent.blur(input);
    await waitFor(() => expect(node.userData.realvirtual[type][field]).toBe(value));
    await act(async () => { await f.doc.undo(); }); view.refresh();
    const live = () => f.registry.getByPath<Record<string, unknown>>(type, path)!;
    expect(live()[field]).toBe(before);
    await act(async () => { await f.doc.redo(); }); view.refresh(); expect(live()[field]).toBe(value);
  }, 180_000);

  it('rejects invalid drafts before commit and keeps derived/runtime fields read-only', async () => {
    const f = await fixture(), path = f.registry.getPathForNode(f.target.node)!;
    const view = section(f, 'IKTarget', path);
    const input = await screen.findByRole('textbox', { name: 'WaitForSeconds' });
    fireEvent.change(input, { target: { value: 'Infinity' } }); fireEvent.keyDown(input, { key: 'Enter' }); fireEvent.blur(input);
    expect(view.edit).not.toHaveBeenCalled(); expect(f.doc.document.opCount).toBe(0); view.unmount();
    // The inspector only shows fields the node's extras carry; ik.robot.rig
    // measures these, so seed what a rigged robot stores (display only).
    const rigExtras = f.robot.node.userData.realvirtual.RobotIK as Record<string, unknown>;
    const seeded: Record<string, unknown> = { WristType: 'Spherical', ElbowInUnityX: false, a1: 0.1, c4: 0.1 };
    for (const [field, value] of Object.entries(seeded)) rigExtras[field] ??= value;
    const robotView = section(f, 'RobotIK', f.robotPath);
    // Phase 4 makes rig geometry/topology read-only; ungrouped read-only rows
    // sit under the existing "more fields" disclosure.
    const more = within(robotView.container).queryByRole('button', { name: /\d+ more fields?/ });
    if (more) fireEvent.click(more);
    // Where a read-only row is placed is presentation; the contract is that no
    // editor exists for it anywhere in the section (inspector-editors rule 8).
    for (const field of Object.keys(seeded)) {
      expect(getFieldDescriptor('RobotIK', field)?.readonly).toBe(true);
      const name = new RegExp(`^(${field}|${fieldDisplayLabel(field)})\\b`);
      expect(within(robotView.container).queryByRole('textbox', { name })).toBeNull();
      expect(within(robotView.container).queryByRole('combobox', { name })).toBeNull();
      expect(within(robotView.container).queryByRole('checkbox', { name })).toBeNull();
      expect(within(robotView.container).queryByRole('spinbutton', { name })).toBeNull();
    }
    // The editable neighbour still has an editor, so the query above is not vacuous.
    expect(within(robotView.container).getByRole('textbox', { name: 'ToolOffset.x' })).toBeTruthy();
    robotView.unmount(); section(f, 'IKTarget', path, true);
    expect(screen.queryByRole('textbox')).toBeNull(); expect(screen.queryByRole('combobox')).toBeNull();
  }, 180_000);

  it('offers empty robot/waypoint references and commits clear/list edits with live undo/redo', async () => {
    const f = await fixture(), pathPath = f.registry.getPathForNode(f.path.node)!;
    const dispatch = vi.spyOn(commandRegistry, 'execute');
    const view = section(f, 'IKPath', pathPath);
    // plan-2410 P3: the shared picker names both declared reference targets.
    const picker = await screen.findByRole('button', { name: 'RobotIK: choose RobotIK or AssetSocket' });
    expect(picker).toBeTruthy();
    fireEvent.click(await screen.findByRole('button', { name: `Unlink ${f.robot.node.name}` }));
    // The first editor.setField loads the asset-editor command chunk (cold); the picker shows busy meanwhile.
    await waitFor(() => expect(f.path.node.userData.realvirtual.IKPath.RobotIK).toBeNull(), { timeout: 15_000 });
    expect(dispatch).toHaveBeenLastCalledWith('editor.setField',
      { path: pathPath, componentType: 'IKPath', fieldName: 'RobotIK', valueJson: 'null' },
      expect.objectContaining({ origin: 'ui', viewer: f.viewer }));
    expect(await dispatch.mock.results.at(-1)!.value).toMatchObject({ ok: true });
    expect(f.doc.document.opCount).toBe(1);
    expect(f.registry.getByPath<RVIKPath>('IKPath', pathPath)!.robot).toBeNull();
    await act(async () => { await f.doc.undo(); }); view.refresh();
    expect(f.registry.getByPath<RVIKPath>('IKPath', pathPath)!.robot).toBe(f.robot);
    await act(async () => { await f.doc.redo(); }); view.refresh();
    expect(f.registry.getByPath<RVIKPath>('IKPath', pathPath)!.robot).toBeNull();
    expect(await screen.findByRole('button', { name: 'Path: add IKTarget' })).toBeTruthy();
    // Every authored raw field is declared; schema semantics select editors even without a value.
    expect(getRegisteredSchema('RobotIK')).toMatchObject({ Axis: { type: 'componentRefArray' }, TCP: { type: 'componentRef', refTarget: 'node' }, ToolOffset: { type: 'vector3' } });
    expect(getRegisteredSchema('IKTarget')).toMatchObject({ AxisPos: { type: 'json' }, gripTarget: { type: 'componentRef' } });
    const target = f.registry.getByPath<RVIKTarget>('IKTarget', f.registry.getPathForNode(f.target.node)!)!;
    expect(target.AxisPos).toHaveLength(6);
  }, 180_000);

  it.each(['ToolOffset', 'AxisPos'] as const)('edits %s coordinates with units and live undo/redo', async field => {
    const f = await fixture(), offset = field === 'ToolOffset';
    const type = offset ? 'RobotIK' : 'IKTarget', node = offset ? f.robot.node : f.target.node;
    const path = f.registry.getPathForNode(node)!, before = offset ? f.robot.getToolOffset()[0] : f.target.AxisPos[0];
    const view = section(f, type, path), label = offset ? 'ToolOffset.x' : 'AxisPos.1';
    const input = await screen.findByRole('textbox', { name: label });
    expect(input.closest('[data-field]')?.textContent).toContain(offset ? 'm' : '°');
    expect(f.doc.document.opCount).toBe(0);
    fireEvent.change(input, { target: { value: 'Infinity' } }); fireEvent.keyDown(input, { key: 'Enter' }); fireEvent.blur(input);
    expect(view.edit).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: '0,125' } }); fireEvent.blur(input);
    const live = () => offset ? f.robot.getToolOffset()[0] : f.registry.getByPath<RVIKTarget>('IKTarget', path)!.AxisPos[0];
    await waitFor(() => expect(live()).toBe(.125));
    await act(async () => { await f.doc.undo(); }); view.refresh(); expect(live()).toBe(before);
    await act(async () => { await f.doc.redo(); }); view.refresh(); expect(live()).toBe(.125);
  }, 180_000);

  it('adds, reorders and removes waypoint references through asset history; undo/redo rebuilds the live list', async () => {
    const f = await fixture(), pathPath = f.registry.getPathForNode(f.path.node)!;
    ensureComponentCreateViaCommands();
    const added = await commandRegistry.execute('ik.target.add', { pathPath }, { viewer: f.viewer, origin: 'ui' });
    expect(added.ok, JSON.stringify(added)).toBe(true); expect(f.path.targets).toHaveLength(2);
    const before = f.path.targets.map(target => target.node), view = section(f, 'IKPath', pathPath);
    const button = await screen.findByRole('button', { name: 'Path: move 1 down' }); fireEvent.click(button);
    await waitFor(() => expect(f.path.targets.map(target => target.node)).toEqual([...before].reverse()));
    await act(async () => { await f.doc.undo(); }); view.refresh(); expect(f.path.targets.map(target => target.node)).toEqual(before);
    await act(async () => { await f.doc.redo(); }); view.refresh();
    fireEvent.keyDown(await screen.findByRole('button', { name: before[0].name }), { key: 'Delete' });
    await waitFor(() => expect(f.path.targets.map(target => target.node)).toEqual([before[1]])); view.refresh();
    await act(async () => { await f.doc.undo(); }); view.refresh(); expect(f.path.targets).toHaveLength(2);
    await act(async () => { await f.doc.redo(); }); view.refresh(); expect(f.path.targets).toHaveLength(1);
    fireEvent.click(await screen.findByRole('button', { name: 'Path: add IKTarget' }));
    fireEvent.click(await screen.findByRole('option', { name: new RegExp(`^(?:Use )?${before[0].name}$`) }));
    await waitFor(() => expect(f.path.targets.map(target => target.node)).toEqual([before[1], before[0]]));
    expect(f.path.node.userData.realvirtual.IKPath.Path.every((ref: { address?: string }) => !!ref.address)).toBe(true);
  }, 180_000);

  it('keeps every custom reference/numeric path read-only in a runtime section', async () => {
    const f = await fixture();
    for (const [type, node] of [['RobotIK', f.robot.node], ['IKPath', f.path.node], ['IKTarget', f.target.node]] as const) {
      const view = section(f, type, f.registry.getPathForNode(node)!, true);
      expect(screen.queryByRole('textbox')).toBeNull(); expect(screen.queryByRole('combobox')).toBeNull();
      expect(view.edit).not.toHaveBeenCalled(); view.unmount();
    }
  }, 180_000);

  it('edits the axis order and chained path with reference pickers and live undo/redo', async () => {
    const f = await fixture(), before = f.robot.getAxisDrives().map(drive => drive.node);
    let view = section(f, 'RobotIK', f.robotPath);
    fireEvent.click(await screen.findByRole('button', { name: 'Axis: move 1 down' }));
    const swapped = [before[1], before[0], ...before.slice(2)];
    await waitFor(() => expect(f.robot.getAxisDrives().map(drive => drive.node)).toEqual(swapped));
    await act(async () => { await f.doc.undo(); }); view.refresh(); expect(f.robot.getAxisDrives().map(drive => drive.node)).toEqual(before);
    await act(async () => { await f.doc.redo(); }); view.refresh(); expect(f.robot.getAxisDrives().map(drive => drive.node)).toEqual(swapped);
    await act(async () => { await f.doc.undo(); }); view.unmount();
    ensureComponentCreateViaCommands();
    expect((await commandRegistry.execute('ik.path.create', { robotPath: f.robotPath }, { viewer: f.viewer, origin: 'ui' })).ok).toBe(true);
    const next = f.robot.getPaths().find(path => path !== f.path)!;
    view = section(f, 'IKPath', f.registry.getPathForNode(f.path.node)!);
    fireEvent.click(await screen.findByRole('button', { name: 'StartNextPath: choose IKPath' }));
    fireEvent.click(await screen.findByRole('option', { name: new RegExp(`^(?:Use )?${next.node.name}$`) }));
    await waitFor(() => expect(f.path.nextPath).toBe(next));
    await act(async () => { await f.doc.undo(); }); view.refresh(); expect(f.path.nextPath).toBeNull();
    await act(async () => { await f.doc.redo(); }); view.refresh(); expect(f.path.nextPath).toBe(next);
  }, 180_000);

  it('clears a TCP node reference, and restores its stored value and live TCP on undo', async () => {
    const f = await fixture(), before = structuredClone(f.robot.node.userData.realvirtual.RobotIK.TCP), tcp = f.robot.getTcpNode();
    const view = section(f, 'RobotIK', f.robotPath);
    await screen.findByRole('button', { name: 'TCP: choose node' });
    fireEvent.click(await screen.findByRole('button', { name: `Unlink ${tcp!.name}` }));
    await waitFor(() => expect(f.robot.node.userData.realvirtual.RobotIK.TCP).toBeNull()); expect(f.robot.getTcpNode()).toBeNull();
    await act(async () => { await f.doc.undo(); }); view.refresh(); expect(f.robot.getTcpNode()).toBe(tcp);
    expect(f.robot.node.userData.realvirtual.RobotIK.TCP).toEqual(before);
    await act(async () => { await f.doc.redo(); }); view.refresh(); expect(f.robot.getTcpNode()).toBeNull();
  }, 180_000);

  it('edits an empty grip reference and restores its live binding on undo/redo', async () => {
    const f = await fixture(); await ensureComponentTypes(['Grip'], f.viewer.features);
    f.doc.addComponent(f.robotPath, 'Grip', getSchemaDefaults('Grip')); await whenDocumentSettled(f.doc);
    const view = section(f, 'IKTarget', f.registry.getPathForNode(f.target.node)!);
    fireEvent.click(await screen.findByRole('button', { name: 'gripTarget: choose Grip' }));
    fireEvent.click(await screen.findByRole('option', { name: new RegExp(`^(?:Use )?${f.robot.node.name}$`) }));
    await waitFor(() => expect(f.target.gripTarget?.node).toBe(f.robot.node));
    await act(async () => { await f.doc.undo(); }); view.refresh(); expect(f.target.gripTarget).toBeNull();
    await act(async () => { await f.doc.redo(); }); view.refresh(); expect(f.target.gripTarget?.node).toBe(f.robot.node);
  }, 180_000);

  it.each(['SetSignal', 'WaitForSignal'] as const)('updates the live %s address on edit, undo and redo', async field => {
    const f = await fixture(), signalType = field === 'SetSignal' ? 'PLCInputBool' : 'PLCOutputBool';
    await ensureComponentTypes([signalType], f.viewer.features);
    f.doc.addComponent(f.robotPath, signalType, getSchemaDefaults(signalType)); await whenDocumentSettled(f.doc);
    const view = section(f, 'IKTarget', f.registry.getPathForNode(f.target.node)!);
    fireEvent.click(await screen.findByRole('button', { name: `${field}: choose signal` }));
    fireEvent.click(await screen.findByRole('option', { name: new RegExp(`^(?:Use )?${f.robot.node.name}$`) }));
    const address = () => field === 'SetSignal' ? f.target.setSignalAddr : f.target.waitForSignalAddr;
    await waitFor(() => expect(address()).toBeTruthy()); const selectedAddress = address();
    await act(async () => { await f.doc.undo(); }); view.refresh(); expect(address()).toBeNull();
    await act(async () => { await f.doc.redo(); }); view.refresh(); expect(address()).toBe(selectedAddress);
  }, 180_000);
});
