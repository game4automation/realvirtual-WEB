// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2688 P0 / D9: a signal slot inside a struct list uses the shared slot
 * row and the supplied whole-list commit. No MotionGroup or binding-manager
 * implementation is substituted by this fixture.
 * Contracts: inspector-editors 1/5/9/10, signals 8, node-identity 1/4/9,
 * component-model 3/4, commands-mcp 3.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Group, Object3D } from 'three';
import structure from '../schema/v1/rv-odt.structure.json';
import {
  getStructItemFields, loadSchemaFromSpec, registerComponentSchema,
} from '../src/core/engine/rv-component-registry';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { exportAssetGlb } from '../src/core/editor/rv-asset-glb-export';
import { PluginContextImpl } from '../src/core/rv-plugin-context';
import { StructListRenderer } from '../src/core/hmi/rv-struct-list-field-renderer';
import { SignalSlotRow } from '../src/core/hmi/rv-signal-slot-row';
import { SignalBindingManager } from '../src/core/engine/rv-signal-binding-manager';
import { buildSlotRowModels } from '../src/plugins/signal-bind/slot-row-models';
import { clearSignalDropCandidates, markSignalDropCandidates } from '../src/core/hmi/signal-drop-target';
import {
  armSignalDrag, cancelSignalDrag, consumeSignalDragClick, endSignalDrag, updateSignalDrag,
  SIGNAL_DRAG_THRESHOLD_PX, type SignalDragPayload,
} from '../src/core/hmi/signal-drag-store';
import { openEditorDocumentBytes, type EditorDocumentHarness } from './helpers/editor-document-harness';
import { jsonNodes } from './helpers/nested-placement-fixture';

const TYPE = 'NestedSlotSpike2688';
const OWNER_ID = 'nested-slot-owner';
const SIGNAL_ID = 'nested-slot-setpoint';
const SIGNAL_NAME = 'Spike.Setpoint';
const REFERENCE = { type: 'ComponentReference', componentType: 'PLCOutputFloat', address: `#${SIGNAL_ID}` };
type Entry = { Name: string; Slot: typeof REFERENCE | null };
const initialEntries = (): Entry[] => [{ Name: 'first', Slot: null }, { Name: 'second', Slot: null }];

// Match the test-only schema registration in struct-list-field-check.test.tsx:
// getStructItemFields derives the real descriptors from this in-memory ODT def.
// No production schema JSON or renderer is changed/mocked.
const defs = structure.$defs as unknown as Record<string, unknown>;
beforeAll(async () => {
  // The nested row is a lazy chunk (plan-2688 bundle fix). Load it once up front so the
  // first test does not race the cold module transform; the lazy() boundary itself stays.
  await import('../src/core/hmi/rv-nested-signal-slot-row');
  defs[TYPE] = { properties: {
    Field: { type: 'array', default: [], items: { type: 'object', properties: {
      Name: { type: 'string', default: '' },
      Slot: { $ref: '#/$defs/ComponentReference', signal: 'PLCOutputFloat', default: null },
    } } },
  } };
  registerComponentSchema(TYPE, loadSchemaFromSpec(TYPE));
});
afterAll(() => { delete defs[TYPE]; });

let editor: EditorDocumentHarness | null = null;
let disposeBindings: (() => void) | null = null;
afterEach(() => {
  cancelSignalDrag();
  consumeSignalDragClick();
  cleanup();
  clearSignalDropCandidates();
  disposeBindings?.();
  disposeBindings = null;
  editor?.dispose();
  editor = null;
});

async function openFixture(entries = initialEntries(), signalType = 'PLCOutputFloat'): Promise<EditorDocumentHarness> {
  const root = new Group(); root.name = 'Cell';
  setNodeId(root, 'nested-slot-cell');
  const owner = new Object3D(); owner.name = 'ListOwner';
  setNodeId(owner, OWNER_ID);
  owner.userData.realvirtual[TYPE] = { Field: entries };
  const signal = new Object3D(); signal.name = 'Setpoint';
  setNodeId(signal, SIGNAL_ID);
  signal.userData.realvirtual[signalType] = { Name: SIGNAL_NAME, Status: { Value: signalType.endsWith('Int') ? 12 : 12.5 } };
  root.add(owner, signal);
  editor = await openEditorDocumentBytes('nested-slot.glb', await objectToGlb(root), { mode: 'deferred' });
  return editor;
}

function entriesOf(h: EditorDocumentHarness): Entry[] {
  return h.nodeById(OWNER_ID).userData.realvirtual[TYPE].Field as Entry[];
}

/** Each UI action is observed at the row's callback and at the real document. */
async function renderList(h: EditorDocumentHarness) {
  const owner = h.nodeById(OWNER_ID);
  const commits: Array<{ value: unknown; settled: Promise<void> }> = [];
  const props = () => ({
    value: entriesOf(h), fieldName: 'Field', componentType: TYPE,
    nodePath: h.pathOf(owner), viewer: h.viewer, signalStore: h.viewer.signalStore,
    uniqueNameField: 'Name',
    onEdit: (value: unknown) => {
      commits.push({ value: structuredClone(value), settled: h.doc.setFieldAwaited(
        h.pathOf(owner), TYPE, 'Field', value, structuredClone(entriesOf(h)),
      ).then(() => h.doc.whenIdle()) });
    },
  });
  const view = render(<StructListRenderer {...props()} />, {
    // createTestViewer mounts a fixed 640x480 viewport at the origin. Keep
    // this inspector panel above it so browser hit testing reaches the row.
    wrapper: ({ children }) => <div style={{
      position: 'fixed', left: 0, top: 0, width: 480, maxWidth: '100vw', zIndex: 1,
    }}>{children}</div>,
  });
  await waitFor(() => slotRow(0));
  return {
    commits,
    refresh: () => view.rerender(<StructListRenderer {...props()} />),
    settle: async () => { await Promise.all(commits.map(commit => commit.settled)); },
  };
}

function slotRow(index: number): HTMLElement {
  const entry = screen.getByTestId(`struct-entry-${index}`);
  // This attribute is emitted by rv-signal-slot-row, independent of how the
  // adapter labels the nested slot. A generic ReferencePickerRow cannot pass.
  const row = entry.querySelector<HTMLElement>('[data-rv-slot-kind]');
  expect(row, `Field[${index}].Slot must render the standard signal slot row`).not.toBeNull();
  if (!row) throw new Error(`Missing signal slot row for Field[${index}].Slot`);
  return row;
}

async function pickSignal(index: number): Promise<void> {
  fireEvent.click(within(slotRow(index)).getByLabelText(/^signal for /));
  fireEvent.click(await screen.findByRole('option', { name: SIGNAL_NAME }));
}

/** Use the registered drop target and the browser's real hit test. */
function dropOnSlot(index: number, payload: SignalDragPayload): boolean {
  const row = slotRow(index);
  row.scrollIntoView({ block: 'center' });
  const rect = row.getBoundingClientRect();
  expect(rect.width).toBeGreaterThan(0);
  expect(rect.height).toBeGreaterThan(0);
  const x = rect.left + rect.width / 2;
  const y = rect.top + rect.height / 2;
  expect(row.contains(document.elementFromPoint(x, y))).toBe(true);
  armSignalDrag(payload, x - SIGNAL_DRAG_THRESHOLD_PX * 2, y);
  updateSignalDrag(x, y);
  // A rejected drop must reach a registered target, rather than passing
  // merely because nothing was hit at the supplied coordinates.
  expect(['valid', 'invalid']).toContain(row.getAttribute('data-rv-drop-state'));
  return endSignalDrag(x, y) === 'dropped';
}

/** Same runtime read chain as IoModulesWindow, without importing Private UI. */
function resolvedSignalName(h: EditorDocumentHarness, index: number): string | undefined {
  const ref = entriesOf(h)[index].Slot;
  if (!ref) return undefined;
  const context = new PluginContextImpl(h.viewer);
  const node = context.resolveReference(ref, h.nodeById(OWNER_ID));
  expect(node, 'the stored address resolves to the original signal node').toBe(h.nodeById(SIGNAL_ID));
  const path = node && context.nodes?.getPathForNode(node);
  return path ? context.signals?.exactNameForPath(path) : undefined;
}

describe('plan-2688 P0: nested signal slots commit their struct list', () => {
  it('updates provider status like a top-level slot without an authored edit or value edge', async () => {
    const h = await openFixture([{ Name: 'first', Slot: REFERENCE }, { Name: 'second', Slot: null }]);
    const store = h.viewer.signalStore;
    expect(store).not.toBeNull();
    if (!store) throw new Error('The fixture must provide a signal store');
    const registry = h.viewer.registry;
    if (!registry) throw new Error('The fixture must provide a node registry');
    const manager = h.viewer.signalBindingManager ?? new SignalBindingManager(store, registry);
    if (!h.viewer.signalBindingManager) {
      h.viewer.signalBindingManager = manager;
      disposeBindings = () => { manager.dispose(); h.viewer.signalBindingManager = null; };
    }
    const signal = h.nodeById(SIGNAL_ID);
    const source = { interfaceId: 'nested-slot-plc', signal: 'PLC.Setpoint' };
    const mapping = { slot: 'Value', signal: source.signal, interfaceId: source.interfaceId,
      direction: 'plcOutput' as const, enabled: true };
    store.register(source.signal, '__iface__/PLC.Setpoint', 12.5, 'PLCOutputFloat');
    // Keep provider provenance active while the intended provider is absent;
    // standalone compatibility otherwise treats every stored source as live.
    store.registerSignalProvider({ interfaceId: 'other-plc', signal: 'PLC.Other' }, true);
    manager.bind(SIGNAL_ID, signal, mapping);
    manager.tick(0.02);
    const list = await renderList(h);
    const topProps = () => ({ row: buildSlotRowModels(h.viewer, manager, SIGNAL_ID, signal, [mapping])[0],
      viewer: h.viewer, readOnly: true });
    const top = render(<div data-testid="top-slot"><SignalSlotRow {...topProps()} /></div>);
    const assertStatus = async (label: string) => {
      top.rerender(<div data-testid="top-slot"><SignalSlotRow {...topProps()} /></div>);
      await waitFor(() => {
        const nestedToken = slotRow(0).querySelector('[data-rv-status-level]');
        const topToken = screen.getByTestId('top-slot').querySelector('[data-rv-status-level]');
        expect(nestedToken?.textContent).toBe(label);
        expect(nestedToken?.getAttribute('data-rv-status-level')).toBe(topToken?.getAttribute('data-rv-status-level'));
        expect(topToken?.textContent).toBe(label);
      });
    };
    await assertStatus('pending');
    store.registerSignalProvider(source, true);
    manager.tick(0.02);
    await waitFor(() => expect(slotRow(0).querySelector('[data-rv-status-level]')).toBeNull());
    store.setSignalProviderConnected(source, false);
    manager.tick(0.02);
    await assertStatus('live · hold');
    manager.tick(manager.holdMs / 1000 + 1);
    await assertStatus('disconnected');
    store.setSignalProviderConnected(source, true);
    store.registerSignalProvider({ interfaceId: 'other-plc', signal: source.signal }, true);
    manager.tick(0.02);
    await assertStatus('conflict');
    expect(list.commits).toHaveLength(0);
    expect(entriesOf(h)[0].Slot).toEqual(REFERENCE);
  });

  it.each(['picker', 'drop'] as const)('assigns an Int model signal to a Float subslot via %s', async via => {
    const h = await openFixture(initialEntries(), 'PLCOutputInt');
    const list = await renderList(h);
    const before = h.doc.getSnapshot().opCount;
    if (via === 'picker') await pickSignal(0);
    else expect(dropOnSlot(0, { name: SIGNAL_NAME, origin: 'internal', direction: 'output', plcType: 'PLCOutputInt' })).toBe(true);
    await waitFor(() => expect(list.commits).toHaveLength(1));
    await list.settle();
    expect(entriesOf(h)[0].Slot).toEqual({ ...REFERENCE, componentType: 'PLCOutputInt' });
    expect(h.doc.getSnapshot().opCount).toBe(before + 1);
    expect(resolvedSignalName(h, 0)).toBe(SIGNAL_NAME);
    await h.doc.undo();
    expect(entriesOf(h)).toEqual(initialEntries());
  });

  it('refuses an actual CONNECT-only drop even with compatible type and provider identity', async () => {
    const h = await openFixture();
    const list = await renderList(h);
    const before = h.doc.getSnapshot().opCount;
    const store = h.viewer.signalStore;
    expect(store).not.toBeNull();
    if (!store) throw new Error('The fixture must provide a signal store');
    store.register('PLC.Only', '__iface__/PLC.Only', 12, 'PLCOutputInt');
    store.registerSignalProvider({ interfaceId: 'plc', signal: 'PLC.Only' }, true);
    expect(dropOnSlot(0, { name: 'PLC.Only', origin: 'connect', interfaceId: 'plc',
      direction: 'output', plcType: 'PLCOutputInt' })).toBe(false);
    expect(list.commits).toHaveLength(0);
    expect(entriesOf(h)).toEqual(initialEntries());
    expect(h.doc.getSnapshot().opCount).toBe(before);
  });

  it('uses the standard slot row for an unbound signal subfield, including its drop target', async () => {
    const h = await openFixture();
    expect(getStructItemFields(TYPE, 'Field')?.Slot).toMatchObject({ type: 'componentRef', signal: 'PLCOutputFloat' });
    const list = await renderList(h);
    const row = slotRow(0);
    expect(row.textContent).toContain('not linked');
    expect(within(row).getByLabelText(/^signal for /)).toBeTruthy();
    expect(within(screen.getByTestId('struct-entry-0')).queryByRole('combobox')).toBeNull();
    markSignalDropCandidates({ name: SIGNAL_NAME, origin: 'internal', direction: 'output', plcType: 'PLCOutputFloat' });
    expect(row.getAttribute('data-rv-drop-state')).toBe('candidate');
    expect(list.commits).toHaveLength(0);
    expect(entriesOf(h)).toEqual(initialEntries());
  });

  it('assigns with one list commit/undo step, keeps the entry on reorder, and resolves after GLB save/reopen', async () => {
    let h = await openFixture();
    const list = await renderList(h);
    const before = h.doc.getSnapshot().opCount;
    await pickSignal(0);
    await waitFor(() => expect(list.commits).toHaveLength(1));
    await list.settle();
    const assigned = [{ Name: 'first', Slot: REFERENCE }, { Name: 'second', Slot: null }];
    expect(list.commits).toHaveLength(1);
    expect(list.commits[0].value).toEqual(assigned);
    expect(entriesOf(h)).toEqual(assigned);
    expect(h.doc.getSnapshot().opCount).toBe(before + 1);
    expect(resolvedSignalName(h, 0)).toBe(SIGNAL_NAME);

    await h.doc.undo();
    expect(h.doc.getSnapshot().opCount).toBe(before);
    expect(entriesOf(h)).toEqual(initialEntries());
    await h.doc.redo();
    expect(h.doc.getSnapshot().opCount).toBe(before + 1);
    expect(entriesOf(h)).toEqual(assigned);
    expect(resolvedSignalName(h, 0)).toBe(SIGNAL_NAME);

    list.refresh();
    fireEvent.click(screen.getByTestId('struct-down-0'));
    await list.settle();
    const reordered = [assigned[1], assigned[0]];
    expect(list.commits).toHaveLength(2);
    expect(entriesOf(h)).toEqual(reordered);
    expect(resolvedSignalName(h, 1)).toBe(SIGNAL_NAME);

    const saved = await exportAssetGlb(h.root, h.root.name);
    const savedOwner = jsonNodes(saved).find(node =>
      (node.extras as { realvirtual?: { NodeId?: string } } | undefined)?.realvirtual?.NodeId === OWNER_ID);
    const savedData = (savedOwner?.extras as { realvirtual?: Record<string, { Field: Entry[] }> } | undefined)?.realvirtual?.[TYPE];
    expect(savedData?.Field).toEqual(reordered);
    expect(savedData?.Field[1].Slot).toEqual(REFERENCE);
    expect(savedData?.Field[1].Slot).not.toHaveProperty('path');
    cleanup();
    h.dispose(); editor = null;
    h = await openEditorDocumentBytes('nested-slot-saved.glb', saved, { mode: 'deferred' });
    editor = h;
    expect(entriesOf(h)).toEqual(reordered);
    expect(resolvedSignalName(h, 1)).toBe(SIGNAL_NAME);
  });

  it('removes an existing assignment with one list commit storing null, undoable and redoable', async () => {
    const initial: Entry[] = [{ Name: 'first', Slot: REFERENCE }, { Name: 'second', Slot: null }];
    const h = await openFixture(initial);
    const list = await renderList(h);
    const before = h.doc.getSnapshot().opCount;
    fireEvent.click(within(slotRow(0)).getByLabelText(/^unbind /));
    await waitFor(() => expect(list.commits).toHaveLength(1));
    await list.settle();
    expect(list.commits).toHaveLength(1);
    expect(list.commits[0].value).toEqual(initialEntries());
    expect(entriesOf(h)[0].Slot).toBeNull();
    expect(h.doc.getSnapshot().opCount).toBe(before + 1);
    await h.doc.undo();
    expect(entriesOf(h)).toEqual(initial);
    expect(resolvedSignalName(h, 0)).toBe(SIGNAL_NAME);
    await h.doc.redo();
    expect(entriesOf(h)).toEqual(initialEntries());
    expect(entriesOf(h)[0].Slot).toBeNull();
  });
});
