// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, expect, it, vi } from 'vitest';
import { Object3D } from 'three';
import type { RVViewer } from '../src/core/rv-viewer';
import type { TreeNode } from '../src/core/hmi/hierarchy-utils';

const gate = vi.hoisted(() => ({ wait: Promise.resolve() as Promise<void>, calls: 0 }));
vi.mock('../src/core/hmi/reference-drag', async importOriginal => {
  gate.calls++;
  await gate.wait;
  return importOriginal();
});

afterEach(() => { vi.restoreAllMocks(); document.body.replaceChildren(); });

it('preloads once on Shift and leaves two gestures and their clicks untouched until ready', async () => {
  let release!: () => void;
  gate.wait = new Promise<void>(resolve => { release = resolve; });
  const add = vi.spyOn(window, 'addEventListener');
  const remove = vi.spyOn(window, 'removeEventListener');
  const entry = await import('../src/core/hmi/reference-drag-entry');
  const store = await import('../src/core/hmi/node-link-drag-store');
  const edit = await import('../src/core/hmi/rv-edit-target');
  const previous = edit.getActiveEditTarget();
  edit.setActiveEditTarget({ ...previous, available: true, documentKey: {} });
  const node: TreeNode = { path: 'Cell/Drive', name: 'Drive', types: ['Drive'], children: [], hasOverrides: false };
  const sourceNode = new Object3D();
  const viewer = { registry: { getNodeExact: () => sourceNode } } as unknown as RVViewer;
  const source = document.createElement('div'), target = document.createElement('div');
  document.body.append(source, target);
  const select = vi.fn(), stopPropagation = vi.fn(), drop = vi.fn();
  source.addEventListener('click', e => {
    if (!entry.consumeReferenceDragClick(node, viewer)) select((e as MouseEvent).shiftKey);
  });
  vi.spyOn(document, 'elementFromPoint').mockReturnValue(target);
  const handle = store.createNodeLinkDropTarget({ purpose: 'reference', accepts: () => true, onDrop: drop });
  const detach = handle.attach(target);
  try {
    const preload = add.mock.calls.find(([type, , options]) => (type as string) === 'keydown' && (options as AddEventListenerOptions)?.passive);
    expect(preload).toBeDefined();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Control' }));
    expect(gate.calls).toBe(0);
    for (const tag of ['input', 'textarea', 'select']) {
      const field = document.createElement(tag);
      document.body.append(field);
      field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift', bubbles: true }));
      field.remove();
    }
    const editor = document.createElement('div'), editorChild = document.createElement('span');
    editor.contentEditable = 'true';
    editor.append(editorChild);
    document.body.append(editor);
    editorChild.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift', bubbles: true }));
    editor.remove();
    const host = document.createElement('div'), shadowInput = document.createElement('input');
    host.attachShadow({ mode: 'open' }).append(shadowInput);
    document.body.append(host);
    shadowInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift', bubbles: true, composed: true }));
    host.remove();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(gate.calls).toBe(0);
    expect(remove).not.toHaveBeenCalledWith('keydown', preload![1]);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift' }));
    await vi.waitFor(() => expect(gate.calls).toBe(1));
    expect(remove).toHaveBeenCalledWith('keydown', preload![1]);
    add.mockClear();
    for (let i = 0; i < 2; i++) {
      expect(entry.startReferenceDrag({ shiftKey: true, button: 0, target: source, currentTarget: source,
        clientX: 0, clientY: 0, stopPropagation } as unknown as React.PointerEvent, node, viewer)).toBe(false);
      expect(entry.referenceDragPending()).toBe(false);
      window.dispatchEvent(new PointerEvent('pointermove', { clientX: 20, clientY: 0 }));
      window.dispatchEvent(new PointerEvent('pointerup', { clientX: 20, clientY: 0 }));
      source.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }));
      expect(select).toHaveBeenCalledTimes(i + 1);
      expect(select).toHaveBeenLastCalledWith(true);
      expect(store.getNodeLinkDragPhase()).toBe('idle');
    }
    expect(stopPropagation).not.toHaveBeenCalled();
    expect(add).not.toHaveBeenCalled(); // no gesture listeners or click interception
    source.remove(); // virtualizing a row cannot cause a late replay
    release();
    await entry.loadReferenceDrag();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift' }));
    expect(gate.calls).toBe(1);
    expect(entry.referenceDragPending()).toBe(false);
    expect(drop).not.toHaveBeenCalled();
    expect(select).toHaveBeenCalledTimes(2);

    // The first gesture started with a ready module arms synchronously, with
    // the source/document snapshot, even if its virtualized row later unmounts.
    document.body.append(source);
    const original = edit.getActiveEditTarget(), version = edit.getEditTargetVersion();
    expect(entry.startReferenceDrag({ shiftKey: true, button: 0, target: source, currentTarget: source,
      clientX: 0, clientY: 0, stopPropagation } as unknown as React.PointerEvent, node, viewer)).toBe(true);
    expect(store.getNodeLinkDragPhase()).toBe('armed');
    source.remove();
    window.dispatchEvent(new PointerEvent('pointermove', { clientX: 20, clientY: 0 }));
    window.dispatchEvent(new PointerEvent('pointerup', { clientX: 20, clientY: 0 }));
    expect(drop).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      sourceNode, editTarget: original, editTargetVersion: version, documentKey: original.documentKey,
    }));
    expect(entry.consumeReferenceDragClick(node, viewer)).toBe(true);
    expect(entry.consumeReferenceDragClick(node, viewer)).toBe(false);
  } finally {
    release(); store.cancelNodeLinkDrag(); store.consumeNodeLinkDragClick();
    detach(); handle.dispose(); edit.setActiveEditTarget(previous);
  }
});
