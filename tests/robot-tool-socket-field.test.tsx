// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { beforeEach, afterEach, expect, it, vi } from 'vitest';

// These tests exercise the development surface with its release gate enabled.
vi.hoisted(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.toolSocket', 'robot.namedTcps']));
beforeEach(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.toolSocket']));
import { act, cleanup, render, screen, fireEvent, within, waitFor } from '@testing-library/react';
import { toolSocketWriteFixture } from './helpers/robot-tool-socket-write-fixture';
import { scratchAssetDocument } from './helpers/scratch-asset-document';
import { ActiveTcpField, compatibleToolSockets, RobotToolSocketField } from '../src/core/hmi/rv-robot-tool-socket-field-renderer';
import { registerRobotToolSocketInspector } from '../src/core/hmi/rv-robot-tool-socket-inspector-registration';
import { fieldRendererRegistry } from '../src/core/hmi/rv-field-renderer-registry';
import { RV_SEEDED_NODE_ID_KEY } from '../src/core/engine/rv-authored-keys';
import { getNodeId } from '../src/core/engine/rv-node-id';
import { getFieldDescriptor, componentFieldRefusal } from '../src/core/engine/rv-component-registry';
import { RvExtrasEditorPlugin } from '../src/core/hmi/rv-extras-editor';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureEditorCommandsRegistered } from '../src/core/hmi/editor-command-descriptors';
import { ensureComponentCommandsRegistered } from '../src/core/hmi/component-commands';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { setActiveEditTarget } from '../src/core/hmi/rv-edit-target';
import { placementWriteGuard } from '../src/core/hmi/placement-write-loader';
import { McpCommandTools, setGatewayCommandClassesState } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';

import { ComponentSection } from '../src/core/hmi/rv-component-section';

it('withholds the inspector registration and stored ToolSocket row until released', () => {
  const f = toolSocketWriteFixture(), data = { ToolSocket: { type: 'ComponentReference', componentType: 'AssetSocket', address: '#socket' } };
  const saved = JSON.stringify(data);
  vi.stubGlobal('__RV_RELEASED_GATES__', []);
  registerRobotToolSocketInspector();
  expect(fieldRendererRegistry.getRenderer('RobotIK', 'ToolSocket')).toBeNull();
  for (const readOnlyLive of [false, true]) {
    const mounted = render(<ComponentSection node={f.robot} nodePath={f.path} componentType="RobotIK" data={data}
      overriddenFields={new Set()} onFieldEdit={vi.fn()} onFieldReset={vi.fn()} onResetComponent={vi.fn()}
      viewer={f.viewer} consumedOnly={false} signalStore={null} readOnlyLive={readOnlyLive} />);
    expect(screen.queryByText('ToolSocket')).toBeNull();
    mounted.unmount();
  }
  expect(JSON.stringify(data)).toBe(saved);
  vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.toolSocket']);
  registerRobotToolSocketInspector();
  expect(fieldRendererRegistry.getRenderer('RobotIK', 'ToolSocket')).not.toBeNull();
});

const cleanupDocs: (() => void)[] = [];
const LAZY_PICKER = { timeout: 10_000 };
afterEach(() => { cleanup(); cleanupDocs.splice(0).forEach(off => off()); setActiveAssetContext(null); setActiveEditTarget(null); vi.restoreAllMocks(); localStorage.clear(); });
const props = (f: ReturnType<typeof toolSocketWriteFixture>) => ({ componentType: 'RobotIK', fieldName: 'ToolSocket',
  viewer: f.viewer, nodePath: f.path, signalStore: null, value: null });

function openEditor(f: ReturnType<typeof toolSocketWriteFixture>) {
  const doc = scratchAssetDocument(f.viewer); cleanupDocs.push(() => doc.dispose());
  setActiveAssetContext({ viewer: f.viewer, doc });
}

const singleHint = 'Empty · 1 compatible socket in this asset: Socket';

it('keeps an unresolved ActiveTcp visible and unlinkable on an empty socket', async () => {
  vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.toolSocket', 'robot.namedTcps']);
  const f = toolSocketWriteFixture(), onEdit = vi.fn();
  openEditor(f);
  const value = { type: 'ComponentReference', componentType: 'ToolTcp', address: 'socket#tip' };
  f.socket.userData.realvirtual.AssetSocket.ActiveTcp = value;
  render(<ActiveTcpField {...props(f)} componentType="AssetSocket" fieldName="ActiveTcp"
    nodePath={f.registry.getPathForNode(f.socket)!} value={value} onEdit={onEdit} />);
  expect(screen.getByText(/tool-tcp-selection-unresolved/)).toBeTruthy();
  const unlink = await screen.findByRole('button', { name: /^Unlink / }, LAZY_PICKER);
  expect(onEdit).not.toHaveBeenCalled();
  fireEvent.click(unlink);
  expect(onEdit).toHaveBeenCalledWith(null);
});

it('counts only selectable robotflange sockets in the asset, including seats outside the robot', () => {
  const f = toolSocketWriteFixture(), onEdit = vi.fn();
  f.robot.userData.realvirtual.RobotIK.ToolSocket = null;
  f.foreign.userData.realvirtual.AssetSocket.Accepts = ['robotflange'];
  f.socket.userData.realvirtual.AssetSocket.Accepts = ['other'];
  f.plain.userData.realvirtual.AssetSocket = { Accepts: ['robotflange'] };
  const id = f.plain.userData.realvirtual.NodeId;
  delete f.plain.userData.realvirtual.NodeId;
  openEditor(f);
  const row = <RobotToolSocketField {...props(f)} onEdit={onEdit} />;
  const { rerender } = render(row);
  const status = screen.getByText('Empty', { selector: '[role="status"]' });
  expect(compatibleToolSockets(f.context, f.root)).toHaveLength(0);
  f.socket.userData.realvirtual.AssetSocket.Accepts = ['other', 'robotflange'];
  rerender(<RobotToolSocketField {...props(f)} onEdit={onEdit} />);
  expect(status.textContent).toBe(singleHint);
  f.plain.userData.realvirtual.NodeId = id;
  f.root.add(f.plain);
  rerender(<RobotToolSocketField {...props(f)} onEdit={onEdit} />);
  expect(status.textContent).toBe('Empty · 2 compatible sockets in this asset');
  rerender(<RobotToolSocketField {...props(f)} />);
  expect(status.textContent).toBe('Empty');
  expect(onEdit).not.toHaveBeenCalled();
  expect(f.robot.userData.realvirtual.RobotIK.ToolSocket).toBeNull();
});

it.each(['inner', 'carried'] as const)('leaves an empty socket in a %s placement read-only', placed => {
  const f = toolSocketWriteFixture(placed);
  f.robot.userData.realvirtual.RobotIK.ToolSocket = null;
  f.socket.userData.realvirtual.AssetSocket.Accepts = ['robotflange'];
  openEditor(f);
  render(<RobotToolSocketField {...props(f)} onEdit={vi.fn()} />);
  expect(screen.getByText('Empty', { selector: '[role="status"]' })).toBeTruthy();
  expect(screen.queryByText(/compatible socket/)).toBeNull();
});

it.each([false, true])('offers same-file AssetSockets with an authored or seeded identity (%s)', async seeded => {
  const f = toolSocketWriteFixture(), onEdit = vi.fn();
  openEditor(f);
  if (seeded) {
    delete f.socket.userData.realvirtual.NodeId;
    f.socket.userData[RV_SEEDED_NODE_ID_KEY] = 'socket';
    expect(getNodeId(f.socket)).toBeNull();
    expect(f.registry.resolveAddressIn(f.robot, '#socket')).toBe(f.socket);
  }
  render(<RobotToolSocketField {...props(f)} onEdit={onEdit} />);
  expect(screen.getByText(singleHint, { selector: '[role="status"]' })).toBeTruthy();
  fireEvent.click(await screen.findByRole('button', { name: 'ToolSocket: choose AssetSocket' }, LAZY_PICKER));
  const options = within(await screen.findByRole('listbox', { name: 'Search AssetSocket' }, LAZY_PICKER));
  expect(options.queryByRole('option', { name: /^(?:Use )?ForeignSocket$/ })).toBeNull();
  expect(options.queryByRole('option', { name: /^(?:Use )?Plain$/ })).toBeNull();
  fireEvent.click(options.getByRole('option', { name: 'Use Socket' }));
  expect(onEdit).toHaveBeenCalledWith({ type: 'ComponentReference', componentType: 'AssetSocket', address: '#socket' });
  expect(f.robot.userData.realvirtual.RobotIK.ToolSocket).toEqual({ type: 'ComponentReference', componentType: 'AssetSocket', address: '#socket' });
});

it('registers a full-row renderer once through the cold feature registration', () => {
  registerRobotToolSocketInspector();
  const renderer = fieldRendererRegistry.getRenderer('RobotIK', 'ToolSocket');
  registerRobotToolSocketInspector();
  expect(fieldRendererRegistry.getRenderer('RobotIK', 'ToolSocket')).toBe(renderer);
  expect(fieldRendererRegistry.isValueEditor('RobotIK', 'ToolSocket')).toBe(false);
  expect(fieldRendererRegistry.defaultsFor('RobotIK', {})).toEqual({ ToolSocket: null });
});

it.each(['inner', 'carried'] as const)('shows a read-only reference in a %s instance', async placed => {
  const f = toolSocketWriteFixture(placed), onEdit = vi.fn(); openEditor(f);
  registerRobotToolSocketInspector();
  const Renderer = fieldRendererRegistry.getRenderer('RobotIK', 'ToolSocket')!;
  render(<Renderer {...props(f)} value={{ type: 'ComponentReference', componentType: 'AssetSocket', address: '#socket' }} onEdit={onEdit} />);
  await screen.findByText('Active TCP: flange');
  expect(screen.getByText('Set', { selector: '[role="status"]' })).toBeTruthy();
  expect(screen.queryByRole('combobox')).toBeNull();
  expect(screen.queryByRole('button', { name: 'ToolSocket: choose AssetSocket' })).toBeNull();
  expect(screen.queryByRole('button', { name: /^Unlink / })).toBeNull();
  expect(screen.queryByRole('button', { name: 'reset ToolSocket to default' })).toBeNull();
  expect(onEdit).not.toHaveBeenCalled();
});

it.each(['inner', 'carried'] as const)('shows an unresolved stored declaration in a read-only %s instance', placed => {
  const f = toolSocketWriteFixture(placed), onEdit = vi.fn(); openEditor(f);
  const value = { type: 'ComponentReference', componentType: 'AssetSocket', address: '#missing' };
  f.robot.userData.realvirtual.RobotIK.ToolSocket = value;
  render(<RobotToolSocketField {...props(f)} value={value} onEdit={onEdit} />);
  expect(screen.getByText('Unresolved: tool-socket-unresolved', { selector: '[role="status"]' })).toBeTruthy();
  expect(screen.queryByRole('combobox')).toBeNull();
  expect(screen.queryByRole('button', { name: 'ToolSocket: choose AssetSocket' })).toBeNull();
  expect(screen.queryByRole('button', { name: /^Unlink / })).toBeNull();
  expect(onEdit).not.toHaveBeenCalled();
});

it.each([false, true])('shows a read-only reference outside the asset editor (empty=%s)', empty => {
  const f = toolSocketWriteFixture(), onEdit = vi.fn();
  render(<RobotToolSocketField {...props(f)} value={empty ? null : { type: 'ComponentReference', componentType: 'AssetSocket', address: '#socket' }} onEdit={onEdit} />);
  expect(screen.queryByRole('combobox')).toBeNull();
  expect(screen.queryByRole('button', { name: 'ToolSocket: choose AssetSocket' })).toBeNull();
  expect(screen.queryByRole('button', { name: /^Unlink / })).toBeNull();
  expect(screen.getByText(empty ? 'Empty' : 'Set', { selector: '[role="status"]' })).toBeTruthy();
  expect(onEdit).not.toHaveBeenCalled();
});

it('switches to a read-only reference when the asset editor closes', async () => {
  const f = toolSocketWriteFixture(), onEdit = vi.fn(); openEditor(f);
  render(<RobotToolSocketField {...props(f)} onEdit={onEdit} />);
  await screen.findByRole('button', { name: 'ToolSocket: choose AssetSocket' }, LAZY_PICKER);
  act(() => setActiveAssetContext(null));
  await waitFor(() => expect(screen.queryByRole('button', { name: 'ToolSocket: choose AssetSocket' })).toBeNull());
  expect(screen.queryByRole('combobox')).toBeNull();
  expect(screen.queryByRole('button', { name: /^Unlink / })).toBeNull();
  expect(onEdit).not.toHaveBeenCalled();
});

it('clears a set reference with Unlink and preserves an unresolved declaration', async () => {
  const f = toolSocketWriteFixture(), onEdit = vi.fn(); openEditor(f);
  const result = render(<RobotToolSocketField {...props(f)} value={{ type: 'ComponentReference', componentType: 'AssetSocket', address: '#socket' }} onEdit={onEdit} />);
  expect(screen.getByText('Set', { selector: '[role="status"]' })).toBeTruthy();
  fireEvent.click(await screen.findByRole('button', { name: 'Unlink Socket' }, LAZY_PICKER));
  expect(onEdit).toHaveBeenCalledWith(null);
  result.unmount(); onEdit.mockClear();
  render(<RobotToolSocketField {...props(f)} value={{ type: 'ComponentReference', componentType: 'AssetSocket', address: '#missing' }} onEdit={onEdit} />);
  expect(screen.getByText(/Unresolved: tool-socket-unresolved/)).toBeTruthy();
  expect(onEdit).not.toHaveBeenCalled();
});

it.each(['inner', 'carried'] as const)('refuses overlay writes, field reset and whole-component reset without a history step (%s)', async placed => {
  const f = toolSocketWriteFixture(placed), plugin = new RvExtrasEditorPlugin();
  (plugin as unknown as { _viewer: unknown })._viewer = f.viewer;
  const setField = vi.fn(), unsetField = vi.fn(), transaction = vi.fn();
  setActiveEditTarget({ available: true, setField, unsetField, withTransaction: transaction });
  await placementWriteGuard('RobotIK', {}, { ToolSocket: null });
  expect(plugin.updateOverlayField(f.path, 'RobotIK', 'ToolSocket', null)).toBe(false);
  expect(plugin.lastRefusal).toContain('tool-socket-own-document');
  plugin.resetField(f.path, 'RobotIK', 'ToolSocket');
  expect(plugin.lastRefusal).toContain('tool-socket-own-document');
  const overlay = { nodes: { [f.path]: { RobotIK: { ToolSocket: { type: 'ComponentReference', componentType: 'AssetSocket', address: '#socket' } } } } };
  Object.assign(plugin, { _overlay: overlay });
  plugin.resetComponent(f.path, 'RobotIK');
  expect(plugin.lastRefusal).toContain('tool-socket-own-document');
  plugin.resetNode(f.path);
  expect(plugin.lastRefusal).toContain('tool-socket-own-document');
  expect(overlay.nodes[f.path].RobotIK.ToolSocket).toEqual({ type: 'ComponentReference', componentType: 'AssetSocket', address: '#socket' });
  expect(setField).not.toHaveBeenCalled(); expect(unsetField).not.toHaveBeenCalled(); expect(transaction).not.toHaveBeenCalled();
  expect(f.robot.userData.realvirtual.RobotIK.ToolSocket).toEqual({ type: 'ComponentReference', componentType: 'AssetSocket', address: '#socket' });
});

it.each([
  ['none', 'Socket', 'tool-socket-address-required'],
  ['none', { type: 'ComponentReference', componentType: 'AssetSocket', address: 'other#socket' }, 'tool-socket-same-file'],
  ['none', { type: 'ComponentReference', componentType: 'AssetSocket', address: '#plain' }, 'tool-socket-target-required'],
  ['inner', null, 'tool-socket-own-document'],
  ['carried', { type: 'ComponentReference', componentType: 'AssetSocket', address: '#socket' }, 'tool-socket-own-document'],
] as const)('editor.setField has the shared named refusal and no op (%s, %j)', async (placed, value, code) => {
  const f = toolSocketWriteFixture(placed); Object.assign(f.viewer.modes!, { activeMode: 'editor' });
  const doc = scratchAssetDocument(f.viewer); cleanupDocs.push(() => doc.dispose());
  setActiveAssetContext({ viewer: f.viewer, doc }); ensureEditorCommandsRegistered();
  const args = { path: f.path, componentType: 'RobotIK', fieldName: 'ToolSocket', valueJson: JSON.stringify(value) };
  const expected = componentFieldRefusal('RobotIK', f.robot.userData.realvirtual.RobotIK, { ToolSocket: value }, f.path, f.context)!;
  expect(expected).toContain(code); const before = JSON.stringify(f.robot.userData.realvirtual);
  for (const origin of ['ui', 'mcp'] as const) {
    expect(await commandRegistry.execute('editor.setField', args, { viewer: f.viewer, origin }))
      .toMatchObject({ ok: false, reason: expected });
  }
  expect(doc.ops).toHaveLength(0); expect(JSON.stringify(f.robot.userData.realvirtual)).toBe(before);
});

it('MCP component.setFields refuses a placed ToolSocket without an active editor or history', async () => {
  const f = toolSocketWriteFixture('carried'); setActiveAssetContext(null); ensureComponentCommandsRegistered();
  setGatewayCommandClassesState('none');
  const tools = new McpCommandTools(() => f.viewer);
  const response = JSON.parse(await tools.webExecute('component.setFields', JSON.stringify({
    path: f.path, type: 'RobotIK', props: JSON.stringify({ ToolSocket: null }),
  })));
  expect(JSON.stringify(response)).toContain('tool-socket-own-document');
  expect(f.robot.userData.realvirtual.RobotIK.ToolSocket).toEqual({ type: 'ComponentReference', componentType: 'AssetSocket', address: '#socket' });
});

it.each([false, true])('reads tool/authored/flange beneath the ToolSocket status without authoring a field (editable=%s)', async editable => {
  const f = toolSocketWriteFixture(), onEdit = vi.fn(); let tool = false, authored = false;
  if (editable) openEditor(f);
  const component = { hasToolTcp: () => tool, getTcpNode: () => authored ? f.socket : null };
  vi.spyOn(f.registry, 'componentOn').mockReturnValue(component);
  const { container } = render(<RobotToolSocketField {...props(f)} onEdit={onEdit} />);
  const status = screen.getByText(editable ? singleHint : 'Empty', { selector: '[role="status"]' });
  const readout = screen.getByText('Active TCP: flange');
  expect(status.compareDocumentPosition(readout) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(readout.tagName).toBe('DIV');
  authored = true;
  await waitFor(() => expect(screen.getByText('Active TCP: authored')).toBe(readout)); tool = true;
  await waitFor(() => expect(screen.getByText('Active TCP: tool')).toBe(readout)); authored = false;
  await waitFor(() => expect(screen.getByText('Active TCP: tool')).toBe(readout)); tool = false;
  await waitFor(() => expect(screen.getByText('Active TCP: flange')).toBe(readout));
  expect(readout.getAttribute('role')).toBe('status');
  expect(readout.querySelector('input, button, select, textarea, [contenteditable], [tabindex]')).toBeNull();
  expect(readout.hasAttribute('tabindex')).toBe(false);
  fireEvent.click(readout); fireEvent.keyDown(readout, { key: 'Enter' }); fireEvent.keyDown(readout, { key: ' ' });
  expect(container.querySelector('[aria-label="reset ToolSocket to default"]')).toBeNull();
  expect(onEdit).not.toHaveBeenCalled();
  expect(f.robot.userData.realvirtual.RobotIK).toEqual({ ToolSocket: { type: 'ComponentReference', componentType: 'AssetSocket', address: '#socket' } });
});

it.each([
  [null, 'Empty'],
  [{ type: 'ComponentReference', componentType: 'AssetSocket', address: '#socket' }, 'Set'],
  [{ type: 'ComponentReference', componentType: 'AssetSocket', address: '#missing' }, 'Unresolved: tool-socket-unresolved'],
] as const)('keeps the effective source readout below the declaration status (%s)', (value, statusText) => {
  const f = toolSocketWriteFixture();
  render(<RobotToolSocketField {...props(f)} value={value} />);
  const status = screen.getByText(text => text.startsWith(statusText), { selector: '[role="status"]' });
  const readout = screen.getByText('Active TCP: flange');
  expect(status.compareDocumentPosition(readout) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it('writes a normal same-file ComponentReference in the robot document as one undoable edit', async () => {
  const f = toolSocketWriteFixture(); Object.assign(f.viewer.modes!, { activeMode: 'editor' });
  f.robot.userData.realvirtual.RobotIK.ToolSocket = null;
  const doc = scratchAssetDocument(f.viewer); cleanupDocs.push(() => doc.dispose());
  setActiveAssetContext({ viewer: f.viewer, doc }); ensureEditorCommandsRegistered();
  const value = { type: 'ComponentReference', componentType: 'AssetSocket', address: '#socket' };
  const result = await commandRegistry.execute('editor.setField', { path: f.path, componentType: 'RobotIK',
    fieldName: 'ToolSocket', valueJson: JSON.stringify(value) }, { viewer: f.viewer, origin: 'ui' });
  expect(result.ok).toBe(true); expect(f.robot.userData.realvirtual.RobotIK.ToolSocket).toEqual(value);
  expect(doc.ops).toHaveLength(1);
});

it('awaits cold admission before an allowed scene write, with no refused-then-applied retry', async () => {
  const f = toolSocketWriteFixture(), plugin = new RvExtrasEditorPlugin();
  (plugin as unknown as { _viewer: unknown })._viewer = f.viewer;
  vi.spyOn(f.viewer, 'getPlugin').mockReturnValue(plugin);
  const setField = vi.fn(), unsetField = vi.fn();
  const transaction = vi.fn(async (_label: string, apply: () => Promise<void>) => apply());
  setActiveEditTarget({ available: true, setField, unsetField, withTransaction: transaction });
  const value = { type: 'ComponentReference', componentType: 'AssetSocket', address: '#socket' };
  f.robot.userData.realvirtual.RobotIK.ToolSocket = null; ensureComponentCommandsRegistered();
  const result = await commandRegistry.execute('component.setFields', { path: f.path, type: 'RobotIK',
    props: JSON.stringify({ ToolSocket: value }) }, { viewer: f.viewer, origin: 'mcp' });
  expect(result).toMatchObject({ ok: true, value: { applied: { ToolSocket: value }, rejected: [] } });
  expect(setField).toHaveBeenCalledOnce(); expect(transaction).toHaveBeenCalledOnce();
  expect(plugin.lastRefusal).toBeNull();
});
