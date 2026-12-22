// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { fieldRendererRegistry } from '../src/core/hmi/rv-field-renderer-registry';
import { setActiveEditTarget, type EditTarget } from '../src/core/hmi/rv-edit-target';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import type { RVViewer } from '../src/core/rv-viewer';
import { robotRunHarness } from './helpers/robot-run-harness';
import { SceneStore } from '../src/core/hmi/scene/scene-store';
import { setSceneStore } from '../src/core/hmi/scene/scene-store-ref';
import { EMPTY_SNAPSHOT } from '../src/core/engine/rv-selection-manager';
import { Group } from 'three';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { ensureUiPanelCommandsRegistered } from '../src/core/hmi/ui-panel-commands';
const mocks = vi.hoisted(() => ({ route: 'scene', persist: vi.fn(), handler: undefined as Promise<void> | undefined }));
vi.mock('../src/core/hmi/scene/scene-field-ops', () => ({ persistFieldOp: mocks.persist }));
vi.mock('../src/core/hmi/ReorderableList', () => ({ ReorderableList: (p: any) => <div>
  <span data-testid="order">{p.items.map((i: any) => i.label).join(',')}</span>
  <button onClick={() => { mocks.handler = p.onReorder(0, 1); }}>Reorder</button><button onClick={() => { mocks.handler = p.onRemove(0); }}>Remove</button>
</div> }));
import '../src/core/hmi/rv-ik-path-field-renderer';

// The renderer loads its editor chunk on demand; under load on a test machine that takes longer
// than findBy's 1 s default (RAZOR 2026-11-27: 2.7 s), so the first wait gets a real budget.
const LAZY_PANEL = { timeout: 10_000 };

afterEach(() => { cleanup(); setActiveEditTarget(null); vi.restoreAllMocks(); mocks.persist.mockReset(); mocks.handler = undefined; });
const targetRef = (name: string) => ({ type: 'ComponentReference', componentType: 'IKTarget', address: '#' + name });
function setup(onEdit?: (value: unknown, awaitCompletion?: boolean) => unknown) {
  const registry = new NodeRegistry();
  const pathNode = new Group(); pathNode.name = 'Path'; setNodeId(pathNode, 'path');
  const live = { node: pathNode, reorderTargets: vi.fn(), removeTarget: vi.fn() };
  registry.registerNode('Robot/Path', pathNode);
  registry.register('IKPath', 'Robot/Path', live);
  for (const name of ['A', 'B']) {
    const node = new Group(); node.name = name; setNodeId(node, name); pathNode.add(node);
    registry.registerNode('Robot/Path/' + name, node);
    registry.register('IKTarget', 'Robot/Path/' + name, { node });
  }
  registry.registerDocument(pathNode, 'one');
  const viewer = { selectionManager: { subscribe: () => () => {}, getSnapshot: () => EMPTY_SNAPSHOT }, registry } as unknown as RVViewer;
  const Component = fieldRendererRegistry.getRenderer('IKPath', 'Path')!;
  render(<Component value={['A', 'B'].map(targetRef)} nodePath="Robot/Path" fieldName="Path" componentType="IKPath" viewer={viewer} signalStore={null} onEdit={onEdit} />);
  return { viewer, live };
}
describe('IKPath inspector command parity (T11)', () => {
  it.each(['Reorder', 'Remove'])('dispatches %s and waits for success before changing the list', async action => {
    setActiveEditTarget({ available: true, persistsTo: 'scene' } as EditTarget); let finish!: (v: any) => void;
    let enter!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const execute = vi.spyOn(commandRegistry, 'execute').mockImplementation(() => new Promise(resolve => { finish = resolve; enter(); }));
    const { viewer, live } = setup(); fireEvent.click(await screen.findByText(action, {}, LAZY_PANEL));
    // Command entry after the lazy import replaces call-count polling.
    await act(async () => { await entered; });
    expect(execute).toHaveBeenCalled();
    expect(screen.getByTestId('order').textContent).toBe('A,B');
    expect(execute).toHaveBeenCalledWith(action === 'Remove' ? 'ik.target.remove' : 'ik.target.reorder', action === 'Remove' ? { pathPath: 'Robot/Path', index: 0 } : { pathPath: 'Robot/Path', fromIndex: 0, toIndex: 1 }, { origin: 'ui', viewer });
    // The captured list handler settles after command success and commits the new order.
    await act(async () => { finish({ ok: true, value: {} }); await mocks.handler; });
    expect(screen.getByTestId('order').textContent).toBe(action === 'Remove' ? 'B' : 'B,A');
    expect(mocks.persist).not.toHaveBeenCalled(); expect(live.removeTarget).not.toHaveBeenCalled(); expect(live.reorderTargets).not.toHaveBeenCalled();
  });
  it.each(['Reorder', 'Remove'])('shows a %s refusal and leaves order unchanged', async action => {
    setActiveEditTarget({ available: true, persistsTo: 'scene' } as EditTarget); vi.spyOn(commandRegistry, 'execute').mockResolvedValue({ ok: false, reason: 'Repair the path and retry.' } as any);
    setup(); fireEvent.click(await screen.findByText(action, {}, LAZY_PANEL));
    // The captured list handler settles after the refusal and commits its status.
    await act(async () => { await mocks.handler; });
    expect(screen.getByRole('status').textContent).toContain('Repair the path');
    expect(screen.getByTestId('order').textContent).toBe('A,B'); expect(mocks.persist).not.toHaveBeenCalled();
  });
  it.each(['Reorder', 'Remove', 'Delete'])('commits asset-route %s through the inspector callback', async action => {
    setActiveEditTarget({ available: true, persistsTo: 'asset' } as EditTarget);
    const execute = vi.spyOn(commandRegistry, 'execute'), edit = vi.fn();
    const { live } = setup(edit);
    if (action === 'Reorder') fireEvent.click(await screen.findByRole('button', { name: 'Path: move 1 down' }, LAZY_PANEL));
    else if (action === 'Remove') fireEvent.click(await screen.findByRole('button', { name: 'Unlink A' }, LAZY_PANEL));
    else fireEvent.keyDown(await screen.findByRole('button', { name: 'A' }, LAZY_PANEL), { key: 'Delete' });
    await waitFor(() => expect(edit).toHaveBeenCalledWith(
      (action === 'Reorder' ? ['B', 'A'] : ['B']).map(targetRef), true));
    expect(edit).toHaveBeenCalledTimes(1);
    expect(mocks.persist).not.toHaveBeenCalled(); expect(execute).not.toHaveBeenCalled();
    expect(live.removeTarget).not.toHaveBeenCalled(); expect(live.reorderTargets).not.toHaveBeenCalled();
  });
});


it.each(['Reorder', 'Remove'])('scene %s creates exactly one shared undo step', async action => {
  setActiveEditTarget({ available: true, persistsTo: 'scene' } as EditTarget); const h = await robotRunHarness();
  const store = new SceneStore(h.viewer); setSceneStore(store);
  const transaction = vi.spyOn(store, 'withTransaction');
  Object.assign(h.viewer, { selectionManager: { subscribe: () => () => {}, getSnapshot: () => EMPTY_SNAPSHOT } });
  const Component = fieldRendererRegistry.getRenderer('IKPath', 'Path')!;
  const before = h.path.targets.map(t => t.node.name);
  try {
    render(<Component value={h.path.node.userData.realvirtual.IKPath.Path} nodePath={h.result.registry.getPathForNode(h.path.node)!} fieldName="Path" componentType="IKPath" viewer={h.viewer} signalStore={null} />);
    fireEvent.click(await screen.findByText(action, {}, LAZY_PANEL));
    // The captured list handler joins the command transaction and the list commit.
    await act(async () => { await mocks.handler; });
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(h.path.targets.map(t => t.node.name)).not.toEqual(before);
    expect(transaction.mock.calls[0][0]).toBe(action === 'Remove' ? 'Delete IK waypoint' : 'Reorder IK waypoints');
    await store.undo();
    expect(h.path.targets.map(t => t.node.name)).toEqual(before);
    expect(mocks.persist).not.toHaveBeenCalled();
  } finally { cleanup(); setSceneStore(null as unknown as SceneStore); h.dispose(); }
}, 180000);

it.each(['scene', 'asset'] as const)('shows only the export-window action on the %s inspector route', async route => {
  setActiveEditTarget({ available: true, persistsTo: route } as EditTarget);
  ensureUiPanelCommandsRegistered();
  await commandRegistry.preload(['ui.panel.toggle']);
  const execute = vi.spyOn(commandRegistry, 'execute').mockResolvedValue({ ok: true, value: {} });
  const { viewer } = setup(vi.fn());
  const button = await screen.findByRole('button', { name: 'Export robot program…' }, LAZY_PANEL);
  expect(button.getAttribute('data-rv-command-id')).toBe('ui.panel.toggle');
  expect(button.getAttribute('aria-pressed')).toBe('false');
  expect(screen.queryByRole('combobox', { name: /Robot program|I.O/ })).toBeNull();
  expect(screen.queryByRole('checkbox', { name: /Axis-based|Include linked|Snap linear/ })).toBeNull();
  expect(screen.queryByText(/Copy-paste template|Runs locally in the browser/)).toBeNull();
  expect(screen.queryByRole('button', { name: 'Export' })).toBeNull();
  expect(execute).not.toHaveBeenCalled();
  fireEvent.click(button);
  expect(execute).toHaveBeenCalledWith('ui.panel.toggle', {
    panelId: 'robot-program-export', target: 'one#path',
  }, expect.objectContaining({ origin: 'ui', viewer }));
  expect(mocks.persist).not.toHaveBeenCalled();
});
