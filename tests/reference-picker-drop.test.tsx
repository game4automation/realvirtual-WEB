// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Object3D } from 'three';
import { userEvent } from 'vitest/browser';
import { FlatNodeRow, TreeNodeRow } from '../src/core/hmi/HierarchyNodeRow';
import { loadReferenceDrag } from '../src/core/hmi/reference-drag-entry';
import type { TreeNode } from '../src/core/hmi/hierarchy-utils';
import { ReferencePickerRow, type ReferencePickerRowProps } from '../src/core/hmi/ReferencePickerRow';
import { getActiveEditTarget, setActiveEditTarget } from '../src/core/hmi/rv-edit-target';
import { getViewLockPolicy, setViewLockPolicy } from '../src/core/rv-view-lock-policy';
import { RV_CARRIED_ROOT_KEYS_KEY } from '../src/core/engine/rv-carried-root-keys';
import { armNodeLinkDrag, cancelNodeLinkDrag, consumeNodeLinkDragClick, endNodeLinkDrag, getNodeLinkDragPayload, setNodeLinkDropFallback,
  updateNodeLinkDrag } from '../src/core/hmi/node-link-drag-store';
import { ConnectionsSection } from '../src/core/hmi/rv-connections-section';
import { registerCapabilities } from '../src/core/engine/rv-component-registry';
import { dispatchConnectionFromPaths } from '../src/core/hmi/connection-actions';
import { referenceChipFixture, ref } from './helpers/reference-chip-fixture';

vi.mock('../src/core/hmi/connection-actions', () => ({ dispatchConnectionFromPaths: vi.fn(async () => ({ ok: true })) }));

registerCapabilities('ReferenceDropConnections', { usesConnections: true });

// Existing interaction cases exercise the synchronous path after the first gesture.
beforeAll(async () => { await loadReferenceDrag(); });

let previousTarget: ReturnType<typeof getActiveEditTarget>;
let previousPolicy: ReturnType<typeof getViewLockPolicy>;
beforeEach(() => {
  previousTarget = getActiveEditTarget();
  setActiveEditTarget({ ...previousTarget, available: true, persistsTo: 'asset', documentKey: {} });
  previousPolicy = getViewLockPolicy(); setViewLockPolicy({});
});
afterEach(() => {
  act(() => cancelNodeLinkDrag()); consumeNodeLinkDragClick(); cleanup(); vi.clearAllMocks(); vi.restoreAllMocks();
  setNodeLinkDropFallback(null); setActiveEditTarget(previousTarget); setViewLockPolicy(previousPolicy);
});

function fixture(extra: Partial<ReferencePickerRowProps> = {}) {
  const f = referenceChipFixture(), edit = vi.fn();
  const exact = vi.fn(f.viewer.registry!.getNode.bind(f.viewer.registry));
  const nodes = new Map<string, Object3D>();
  f.viewer.registry!.forEachNode((_path, node) => nodes.set(node.uuid, node));
  Object.assign(f.viewer.registry!, { getNodeExact: exact,
    getAddressForNode: (node: Object3D) => nodes.has(node.uuid) ? `#${node.uuid}` : null,
    getNodeByAddress: (id: string) => nodes.get(id) ?? null });
  const props: ReferencePickerRowProps = { fieldName: 'Target', value: null,
    target: { kind: 'component', componentType: 'Drive' }, viewer: f.viewer, nodePath: 'Cell/Owner', onEdit: edit, ...extra };
  const ui = render(<ReferencePickerRow {...props} />);
  const zone = ui.container.querySelector('[aria-busy]') as HTMLElement;
  vi.spyOn(document, 'elementFromPoint').mockReturnValue(zone);
  const begin = (sourcePath = 'Cell/A1') => act(() => {
    armNodeLinkDrag({ sourcePath, sourceNode: exact(sourcePath) ?? undefined, purpose: 'reference' }, -100, -100);
    updateNodeLinkDrag(200, 200);
  });
  const drop = () => {
    let result: ReturnType<typeof endNodeLinkDrag>;
    act(() => { result = endNodeLinkDrag(200, 200); });
    return result!;
  };
  return { ...f, ...ui, props, zone, edit, exact, begin, drop };
}

it('drops through the same callback and value factory as a click in the picker', async () => {
  const f = fixture();
  f.begin(); expect(f.zone.dataset.rvDropState).toBe('valid');
  expect(f.drop()).toBe('dropped'); expect(f.edit).toHaveBeenCalledExactlyOnceWith(ref('A1'));
  expect(f.zone.dataset.rvDropState).toBeUndefined();
  fireEvent.click(screen.getByRole('button', { name: 'Target: choose Drive' }));
  fireEvent.click(await screen.findByRole('option', { name: 'A1' }));
  expect(f.edit).toHaveBeenNthCalledWith(2, ref('A1'));
});

it('marks all compatible fields as candidates and clears them after cancellation without a layout shift', () => {
  const f = fixture();
  const other = render(<ReferencePickerRow {...f.props} fieldName="Other" />);
  const otherZone = other.container.querySelector('[aria-busy]') as HTMLElement;
  const before = f.zone.getBoundingClientRect();
  f.begin(); expect(f.zone.dataset.rvDropState).toBe('valid');
  expect(otherZone.dataset.rvDropState).toBe('candidate');
  expect(getComputedStyle(otherZone).outlineColor).toBe('rgb(102, 187, 106)');
  expect(getComputedStyle(otherZone).outlineStyle).toBe('solid');
  expect(f.zone.getBoundingClientRect().toJSON()).toEqual(before.toJSON());
  act(() => cancelNodeLinkDrag());
  expect(f.zone.dataset.rvDropState).toBeUndefined(); expect(otherZone.dataset.rvDropState).toBeUndefined();
  expect(f.edit).not.toHaveBeenCalled();
});

it('rejects a wrong type with a visible reason and never falls through to a scene edit', async () => {
  const f = fixture(), fallback = vi.fn(() => true); setNodeLinkDropFallback(fallback);
  f.begin('Cell/Sensor'); expect(f.zone.dataset.rvDropState).toBe('invalid');
  expect((await screen.findByRole('tooltip')).textContent).toContain('Wrong type: expected Drive');
  expect(f.drop()).toBe('cancelled'); expect(f.edit).not.toHaveBeenCalled(); expect(fallback).not.toHaveBeenCalled();
});

it.each([
  ['Cell/Owner', 'Own node'], ['Other/Drive', 'another document'],
  ['Missing', 'another document'],
])('rejects %s without writing (%s)', async (path, reason) => {
  const f = fixture();
  const foreign = new Object3D(); foreign.name = 'Drive'; foreign.userData.realvirtual = { Drive: {} };
  f.exact.mockImplementation(p => p === 'Other/Drive' ? foreign : f.viewer.registry!.getNode(p));
  f.begin(path); expect(f.zone.dataset.rvDropState).toBe('invalid');
  expect((await screen.findByRole('tooltip')).textContent).toContain(reason);
  expect(f.drop()).toBe('cancelled'); expect(f.edit).not.toHaveBeenCalled();
});

it.each(['disabled', 'policy', 'unavailable'] as const)('rejects a read-only or unavailable row (%s)', async kind => {
  const reason = 'Field is read-only';
  const f = fixture(kind === 'disabled' ? { disabled: true, disabledReason: reason } : {});
  if (kind === 'policy') act(() => { setViewLockPolicy({ readOnlyInspector: true }); });
  if (kind === 'unavailable') act(() => { setActiveEditTarget({ ...getActiveEditTarget(), available: false }); });
  f.begin(); expect(f.zone.dataset.rvDropState).toBe('invalid');
  expect((await screen.findByRole('tooltip')).textContent).toContain(kind === 'unavailable' ? 'No editable document' : reason);
  expect(f.drop()).toBe('cancelled'); expect(f.edit).not.toHaveBeenCalled();
});

it('uses the declared node target and custom reference factory', () => {
  const make = vi.fn<NonNullable<ReferencePickerRowProps['referenceForCandidate']>>(candidate => ({ path: candidate.path, custom: true }));
  const f = fixture({ target: { kind: 'node' }, referenceForCandidate: make });
  f.begin('Cell/Module'); expect(f.drop()).toBe('dropped');
  expect(f.edit).toHaveBeenCalledExactlyOnceWith({ path: 'Module', custom: true });
});

it('uses normalized union types and prefers an occupied socket to its carried RobotIK', () => {
  const f = fixture({ target: { kind: 'component', componentType: ['RobotIK', 'AssetSocket', 'RobotIK'] } });
  f.placement.userData.realvirtual = { AssetSocket: {}, RobotIK: {} };
  f.placement.userData[RV_CARRIED_ROOT_KEYS_KEY] = ['RobotIK'];
  f.begin('Cell/Module'); expect(f.drop()).toBe('dropped');
  expect(f.edit).toHaveBeenCalledExactlyOnceWith({ type: 'ComponentReference', path: 'Module', componentType: 'AssetSocket' });
});

it('uses the observational signal reference target without widening the accepted types', async () => {
  const f = fixture({ target: { kind: 'signal', signalTypes: ['PLCInputFloat', 'PLCOutputFloat'] } });
  f.begin(); expect(f.drop()).toBe('cancelled'); expect(f.edit).not.toHaveBeenCalled();
  f.viewer.registry!.getNode('Cell/A1')!.userData.realvirtual = { PLCOutputFloat: {} };
  f.begin(); expect(f.drop()).toBe('dropped');
  expect(f.edit).toHaveBeenCalledWith({ type: 'ComponentReference', path: 'A1', componentType: 'PLCOutputFloat' });
});

it('shares a custom candidate filter between drop and search', async () => {
  const f = fixture({ candidateFilter: node => node.name !== 'A1' });
  f.begin(); expect((await screen.findByRole('tooltip')).textContent).toContain('does not fit this field');
  expect(f.drop()).toBe('cancelled');
  fireEvent.click(screen.getByRole('button', { name: 'Target: choose Drive' }));
  await screen.findByRole('listbox'); expect(screen.queryByRole('option', { name: 'A1' })).toBeNull();
  expect(f.edit).not.toHaveBeenCalled();
});

it('refuses an ambiguous authored path even when the hierarchy identifies one sibling', async () => {
  const f = fixture(), twin = new Object3D(); twin.name = 'A1'; f.root.add(twin);
  f.begin(); expect((await screen.findByRole('tooltip')).textContent).toContain('not addressable by path');
  expect(f.drop()).toBe('cancelled'); expect(f.edit).not.toHaveBeenCalled();
});

it('appends a list reference and preserves every existing entry and its order', () => {
  const missing = { type: 'ComponentReference', unresolvedPath: 'Missing', reason: 'missing' };
  const value = [ref('A2'), missing];
  const f = fixture({ array: true, ordered: true, value });
  f.begin(); expect(f.drop()).toBe('dropped');
  expect(f.edit).toHaveBeenCalledExactlyOnceWith([...value, ref('A1')]); expect(value).toEqual([ref('A2'), missing]);
});

it('rejects a duplicate list entry by its resolved target, including an address-form value', async () => {
  const f = fixture({ array: true, value: [{ type: 'ComponentReference', address: '#a1', componentType: 'Drive' }] });
  vi.spyOn(f.viewer.registry!, 'readStoredRef').mockReturnValue({ status: 'resolved', node: f.viewer.registry!.getNode('Cell/A1')!, address: '#a1', via: 'address' });
  f.begin(); expect((await screen.findByRole('tooltip')).textContent).toContain('already in this list');
  expect(f.drop()).toBe('cancelled'); expect(f.edit).not.toHaveBeenCalled();
});

it('does not redirect a live drag after the edit target changes', async () => {
  const f = fixture(); f.begin();
  act(() => { setActiveEditTarget({ ...getActiveEditTarget(), documentKey: {} }); });
  expect(f.zone.dataset.rvDropState).toBe('invalid');
  expect((await screen.findByRole('tooltip')).textContent).toContain('another document');
  expect(f.drop()).toBe('cancelled'); expect(f.edit).not.toHaveBeenCalled();
});

it('revalidates on release when the node loses its component', () => {
  const f = fixture(); f.begin();
  f.viewer.registry!.getNode('Cell/A1')!.userData.realvirtual = {};
  expect(f.drop()).toBe('cancelled'); expect(f.edit).not.toHaveBeenCalled();
});

it('keeps the existing validation and command refusal visible beside the field', async () => {
  const validate = vi.fn(() => 'Schema refusal');
  const f = fixture({ validate }); f.begin(); f.drop();
  expect((await screen.findByRole('alert')).textContent).toContain('Schema refusal'); expect(f.edit).not.toHaveBeenCalled();
  f.rerender(<ReferencePickerRow {...f.props} validate={undefined} onEdit={() => ({ ok: false, reason: 'Command refusal' })} />);
  f.begin(); f.drop(); expect((await screen.findByRole('alert')).textContent).toContain('Command refusal');
});

it('rejects another drop while an asynchronous edit is pending', async () => {
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const edit = vi.fn(() => pending), f = fixture({ onEdit: edit });
  f.begin(); f.drop(); f.begin('Cell/A2');
  expect((await screen.findByRole('tooltip')).textContent).toContain('edit is pending');
  expect(f.drop()).toBe('cancelled'); expect(edit).toHaveBeenCalledTimes(1);
  await act(async () => { release(); await pending; });
  await waitFor(() => expect(f.zone.getAttribute('aria-busy')).toBe('false'));
});

it('releases the drop target on unmount', () => {
  const f = fixture(); f.begin(); f.unmount();
  expect(f.drop()).toBe('cancelled'); expect(f.edit).not.toHaveBeenCalled();
});

function hierarchySource(f: ReturnType<typeof fixture>, variant: 'tree' | 'flat', path = 'Cell/A1') {
  const node: TreeNode = { name: path.split('/').pop()!, path, types: ['Drive'], hasOverrides: false, children: [] };
  const select = vi.fn(), reparent = vi.fn(), noop = () => {};
  const common = { node, viewer: f.viewer, onSelect: select, onDoubleClick: noop, onHover: noop,
    signalStore: null, logicEngine: null, rowKey: 'source', rowHeight: 22 };
  const ui = render(variant === 'tree'
    ? <TreeNodeRow {...common} row={{ node, depth: 0, posInSet: 1, setSize: 1, rowKey: 'source' }}
        expanded={new Set()} onToggleExpand={noop} virtualStyle={{}} dndEnabled onRowDragStart={reparent} />
    : <FlatNodeRow {...common} />);
  const source = ui.container.querySelector('[role="treeitem"]') as HTMLElement;
  return { source, select, reparent };
}

it.each(['tree', 'flat'] as const)('Shift-drag from the real %s hierarchy row fills the field without changing selection', variant => {
  const f = fixture(), { source, select } = hierarchySource(f, variant);
  fireEvent.pointerDown(source, { shiftKey: true, button: 0, clientX: -100, clientY: -100 });
  fireEvent.pointerMove(window, { clientX: 200, clientY: 200 });
  expect(f.zone.dataset.rvDropState).toBe('valid');
  fireEvent.pointerUp(window, { clientX: 200, clientY: 200 });
  expect(f.edit).toHaveBeenCalledExactlyOnceWith(ref('A1'));
  fireEvent.click(source, { shiftKey: true }); expect(select).not.toHaveBeenCalled();
});

it.each(['tree', 'flat'] as const)('a Shift-click on the %s hierarchy row still selects a range', variant => {
  const f = fixture(), { source, select } = hierarchySource(f, variant);
  fireEvent.pointerDown(source, { shiftKey: true, button: 0, clientX: -100, clientY: -100 });
  fireEvent.pointerUp(source, { clientX: -100, clientY: -100 });
  fireEvent.click(source, { shiftKey: true });
  expect(select).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ path: 'Cell/A1' }), { shift: true, toggle: false });
  expect(f.edit).not.toHaveBeenCalled();
});

it('keeps ordinary native hierarchy reparent dragging and excludes Shift reference drags from it', () => {
  const f = fixture(), { source, reparent } = hierarchySource(f, 'tree');
  fireEvent.dragStart(source, { shiftKey: true }); expect(reparent).not.toHaveBeenCalled();
  fireEvent.dragStart(source); expect(reparent).toHaveBeenCalledTimes(1);
});

it('does not redirect a hierarchy drag to a replacement node with the same path', () => {
  const f = fixture(), { source } = hierarchySource(f, 'tree');
  fireEvent.pointerDown(source, { shiftKey: true, button: 0, clientX: -100, clientY: -100 });
  const replacement = new Object3D(); replacement.name = 'A1'; replacement.userData.realvirtual = { Drive: {} };
  f.root.remove(f.viewer.registry!.getNode('Cell/A1')!);
  f.root.add(replacement); f.exact.mockReturnValue(replacement);
  fireEvent.pointerMove(window, { clientX: 200, clientY: 200 });
  expect(f.zone.dataset.rvDropState).toBe('invalid');
  fireEvent.pointerUp(window, { clientX: 200, clientY: 200 }); expect(f.edit).not.toHaveBeenCalled();
});

it.each(['tree', 'flat'] as const)('a browser pointer Shift-drag from the %s hierarchy reaches the reference field', async variant => {
  const f = fixture(), { source, select, reparent } = hierarchySource(f, variant);
  vi.mocked(document.elementFromPoint).mockRestore();
  await userEvent.keyboard('{Shift>}');
  try { await userEvent.dragAndDrop(source, f.zone); }
  finally { await userEvent.keyboard('{/Shift}'); }
  expect(f.edit).toHaveBeenCalledExactlyOnceWith(ref('A1'));
  expect(select).not.toHaveBeenCalled(); expect(reparent).not.toHaveBeenCalled();
});

it('a browser pointer Shift-click retains range selection', async () => {
  const f = fixture(), { source, select } = hierarchySource(f, 'tree');
  vi.mocked(document.elementFromPoint).mockRestore();
  await userEvent.keyboard('{Shift>}');
  try { await userEvent.click(source); }
  finally { await userEvent.keyboard('{/Shift}'); }
  expect(select).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ path: 'Cell/A1' }), { shift: true, toggle: false });
  expect(f.edit).not.toHaveBeenCalled();
});


it.each(['tree', 'flat'] as const)('ignores a %s hierarchy drag on Connections without feedback or a connection', variant => {
  const f = fixture(), { source } = hierarchySource(f, variant);
  f.owner.userData.realvirtual.ReferenceDropConnections = {};
  const ui = render(<ConnectionsSection viewer={f.viewer} nodePath="Cell/Owner" />);
  const zone = ui.container.firstElementChild as HTMLElement;
  vi.mocked(document.elementFromPoint).mockReturnValue(zone);
  fireEvent.pointerDown(source, { shiftKey: true, button: 0, clientX: -100, clientY: -100 });
  expect(getNodeLinkDragPayload()).toMatchObject({ purpose: 'reference', sourceNode: f.viewer.registry!.getNode('Cell/A1') });
  expect(getNodeLinkDragPayload()!.linkType).toBeUndefined();
  fireEvent.pointerMove(window, { clientX: 200, clientY: 200 });
  expect(zone.dataset.rvDropState).toBeUndefined();
  fireEvent.pointerUp(window, { clientX: 200, clientY: 200 });
  expect(dispatchConnectionFromPaths).not.toHaveBeenCalled(); expect(f.edit).not.toHaveBeenCalled();
});

it('ignores a hierarchy reference drag over the 3D fallback', () => {
  const f = fixture(), { source } = hierarchySource(f, 'tree'), fallback = vi.fn(() => true);
  setNodeLinkDropFallback(fallback); vi.mocked(document.elementFromPoint).mockReturnValue(null);
  fireEvent.pointerDown(source, { shiftKey: true, button: 0, clientX: -100, clientY: -100 });
  fireEvent.pointerMove(window, { clientX: -80, clientY: -100 });
  fireEvent.pointerUp(window, { clientX: -80, clientY: -100 });
  expect(fallback).not.toHaveBeenCalled(); expect(f.edit).not.toHaveBeenCalled();
});

it.each([undefined, 'connection'] as const)('ignores a connection payload with purpose %s in a reference field', purpose => {
  const f = fixture();
  act(() => {
    armNodeLinkDrag({ sourcePath: 'Cell/A1', sourceNode: f.viewer.registry!.getNode('Cell/A1')!, purpose, linkType: 'StopOnExit' }, -100, -100);
    updateNodeLinkDrag(200, 200);
  });
  expect(f.zone.dataset.rvDropState).toBeUndefined();
  expect(screen.queryByRole('tooltip')).toBeNull();
  expect(f.drop()).toBe('cancelled'); expect(f.edit).not.toHaveBeenCalled();
});

it.each(['tree', 'flat'] as const)('binds the %s hierarchy payload at pointerdown before the drag threshold', async variant => {
  const f = fixture(), { source } = hierarchySource(f, variant);
  fireEvent.pointerDown(source, { shiftKey: true, button: 0, clientX: -100, clientY: -100 });
  const armed = getNodeLinkDragPayload()!;
  expect(armed.editTarget).toBe(getActiveEditTarget());
  act(() => { setActiveEditTarget({ ...getActiveEditTarget(), documentKey: {} }); });
  fireEvent.pointerMove(window, { clientX: 200, clientY: 200 });
  expect((await screen.findByRole('tooltip')).textContent).toContain('another document');
  expect(f.drop()).toBe('cancelled'); expect(f.edit).not.toHaveBeenCalled();
});

it('rejects a remounted field after an edit-target switch even when the document key is reused', async () => {
  const f = fixture(), { source } = hierarchySource(f, 'tree');
  fireEvent.pointerDown(source, { shiftKey: true, button: 0, clientX: -100, clientY: -100 });
  f.unmount();
  act(() => { setActiveEditTarget({ ...getActiveEditTarget() }); });
  const ui = render(<ReferencePickerRow {...f.props} />);
  const zone = ui.container.querySelector('[aria-busy]') as HTMLElement;
  vi.mocked(document.elementFromPoint).mockReturnValue(zone);
  fireEvent.pointerMove(window, { clientX: 200, clientY: 200 });
  expect((await screen.findByRole('tooltip')).textContent).toContain('another document');
  expect(f.drop()).toBe('cancelled'); expect(f.edit).not.toHaveBeenCalled();
});

it('rejects a reference payload without a live source node', async () => {
  const f = fixture();
  act(() => { armNodeLinkDrag({ sourcePath: 'Cell/A1', purpose: 'reference' }, -100, -100); updateNodeLinkDrag(200, 200); });
  expect((await screen.findByRole('tooltip')).textContent).toContain('another document');
  expect(f.drop()).toBe('cancelled'); expect(f.edit).not.toHaveBeenCalled();
});

it('rejects a replaced address identity even while the old path still resolves', () => {
  const f = fixture(); f.begin();
  vi.spyOn(f.viewer.registry!, 'getNodeByAddress').mockReturnValue(new Object3D());
  expect(f.drop()).toBe('cancelled'); expect(f.edit).not.toHaveBeenCalled();
});

it('uses the live source node rather than redirecting a stale payload path', () => {
  const f = fixture();
  act(() => {
    armNodeLinkDrag({ sourcePath: 'Cell/A2', sourceNode: f.viewer.registry!.getNode('Cell/A1')!, purpose: 'reference' }, -100, -100);
    updateNodeLinkDrag(200, 200);
  });
  expect(f.drop()).toBe('dropped'); expect(f.edit).toHaveBeenCalledExactlyOnceWith(ref('A1'));
});

it.each(['tree', 'flat'] as const)('%s retains Shift range selection after 0, 3, 4 and 10 px without a target', variant => {
  const f = fixture(), { source, select } = hierarchySource(f, variant);
  vi.mocked(document.elementFromPoint).mockReturnValue(null);
  for (const distance of [0, 3, 4, 10]) {
    select.mockClear();
    fireEvent.pointerDown(source, { shiftKey: true, button: 0, clientX: -100, clientY: -100 });
    fireEvent.pointerMove(window, { clientX: -100 + distance, clientY: -100 });
    fireEvent.pointerUp(source, { clientX: -100 + distance, clientY: -100 });
    // A repeated release is a noop and must not erase the cancelled result.
    expect(endNodeLinkDrag(-100 + distance, -100)).toBe('noop');
    fireEvent.click(source, { shiftKey: true });
    expect(select).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ path: 'Cell/A1' }), { shift: true, toggle: false });
  }
  expect(f.edit).not.toHaveBeenCalled();
});

it.each(['tree', 'flat'] as const)('%s retains range selection after Escape cancels a drag', variant => {
  const f = fixture(), { source, select } = hierarchySource(f, variant);
  fireEvent.pointerDown(source, { shiftKey: true, button: 0, clientX: -100, clientY: -100 });
  fireEvent.pointerMove(window, { clientX: 200, clientY: 200 }); fireEvent.keyDown(window, { key: 'Escape' });
  fireEvent.click(source, { shiftKey: true });
  expect(select).toHaveBeenCalledTimes(1); expect(f.edit).not.toHaveBeenCalled();
});

it.each(['tree', 'flat'] as const)('%s suppresses only one click on the source row and lets an immediate other-row click through', variant => {
  const f = fixture(), first = hierarchySource(f, variant), other = hierarchySource(f, variant, 'Cell/A2');
  fireEvent.pointerDown(first.source, { shiftKey: true, button: 0, clientX: -100, clientY: -100 });
  fireEvent.pointerMove(window, { clientX: 200, clientY: 200 }); fireEvent.pointerUp(window, { clientX: 200, clientY: 200 });
  fireEvent.click(other.source); expect(other.select).toHaveBeenCalledTimes(1);
  fireEvent.click(first.source); expect(first.select).not.toHaveBeenCalled();
  fireEvent.click(first.source); expect(first.select).toHaveBeenCalledTimes(1);
});


it('keeps the existing Connection handle, hover styling and dispatch behavior', async () => {
  const f = fixture();
  f.owner.userData.realvirtual.ReferenceDropConnections = {};
  f.viewer.registry!.getNode('Cell/A1')!.userData.realvirtual.ReferenceDropConnections = {};
  const from = render(<ConnectionsSection viewer={f.viewer} nodePath="Cell/A1" />);
  const to = render(<ConnectionsSection viewer={f.viewer} nodePath="Cell/Owner" />);
  const zone = to.container.firstElementChild as HTMLElement;
  const before = getComputedStyle(zone).outlineStyle;
  const button = from.getByRole('button', { name: "Start connection from 'Cell/A1'" });
  vi.mocked(document.elementFromPoint).mockReturnValue(null);
  fireEvent.pointerDown(button, { button: 0, clientX: -100, clientY: -100 });
  expect(getNodeLinkDragPayload()).toEqual({ sourcePath: 'Cell/A1', linkType: 'StopOnExit' });
  fireEvent.pointerMove(window, { clientX: -80, clientY: -100 });
  expect(zone.dataset.rvDropState).toBe('candidate');
  expect(getComputedStyle(zone).outlineStyle).toBe(before);
  vi.mocked(document.elementFromPoint).mockReturnValue(zone);
  fireEvent.pointerMove(window, { clientX: 200, clientY: 200 });
  expect(zone.dataset.rvDropState).toBe('valid');
  expect(getComputedStyle(zone).outlineColor).toBe('rgb(102, 187, 106)');
  fireEvent.pointerUp(window, { clientX: 200, clientY: 200 });
  await waitFor(() => expect(dispatchConnectionFromPaths).toHaveBeenCalledExactlyOnceWith(f.viewer, 'Cell/A1', 'Cell/Owner', 'StopOnExit'));
  expect(f.edit).not.toHaveBeenCalled();
});

it.each([undefined, 'connection'] as const)('a connection drag with purpose %s drops on canvas 20 px beside a reference field', purpose => {
  const f = fixture(), fallback = vi.fn(() => true);
  const canvas = document.createElement('canvas'); f.container.append(canvas);
  vi.mocked(document.elementFromPoint).mockReturnValue(canvas);
  vi.spyOn(f.zone, 'getBoundingClientRect').mockReturnValue(new DOMRect(200, 100, 100, 40));
  setNodeLinkDropFallback(fallback);
  const payload = { sourcePath: 'Cell/A1', purpose, linkType: 'StopOnExit' };
  act(() => { armNodeLinkDrag(payload, 0, 0); updateNodeLinkDrag(180, 120); });
  expect(f.zone.dataset.rvDropState).toBeUndefined();
  expect(screen.queryByRole('tooltip')).toBeNull();
  act(() => { expect(endNodeLinkDrag(180, 120)).toBe('dropped'); });
  expect(fallback).toHaveBeenCalledExactlyOnceWith(180, 120, payload);
  expect(f.edit).not.toHaveBeenCalled();
});

it.each(['blur', 'pointercancel', 'Escape'] as const)('a loaded hierarchy drag never drops after %s', abort => {
  const f = fixture(), { source } = hierarchySource(f, 'tree');
  fireEvent.pointerDown(source, { shiftKey: true, button: 0, clientX: -100, clientY: -100 });
  fireEvent.pointerMove(window, { clientX: 200, clientY: 200 });
  expect(f.zone.dataset.rvDropState).toBe('valid');
  if (abort === 'Escape') fireEvent.keyDown(window, { key: 'Escape' });
  else window.dispatchEvent(new Event(abort));
  expect(f.zone.dataset.rvDropState).toBeUndefined();
  fireEvent.pointerUp(window, { clientX: 200, clientY: 200 });
  expect(endNodeLinkDrag(200, 200)).toBe('noop');
  expect(f.edit).not.toHaveBeenCalled();
});
