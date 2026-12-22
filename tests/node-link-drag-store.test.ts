// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * node-link-drag-store.test.ts — plan-259 §9.2.
 *
 * Node-link drag state machine (`idle→armed→dragging→drop/cancel`), threshold
 * promotion, ESC cancel, click suppression, payload bookkeeping, isolated
 * drop-target domain and the 3D drop fallback hook.
 * Template: tests/signal-drag-store.test.ts (plan-246).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  armNodeLinkDrag,
  updateNodeLinkDrag,
  endNodeLinkDrag,
  cancelNodeLinkDrag,
  getNodeLinkDragPhase,
  getNodeLinkDragPayload,
  getNodeLinkDragPosition,
  getLastNodeLinkDragResult,
  consumeNodeLinkDragClick,
  createNodeLinkDropTarget,
  setNodeLinkDropFallback,
  NODE_LINK_DRAG_THRESHOLD_PX,
  type NodeLinkDragPayload,
} from '../src/core/hmi/node-link-drag-store';

const PAYLOAD: NodeLinkDragPayload = { sourcePath: 'Line/Sensor-In', linkType: 'StopOnExit' };

function makeDropZone(left: number, top: number, w = 120, h = 60): HTMLDivElement {
  const el = document.createElement('div');
  el.style.position = 'fixed';
  el.style.left = `${left}px`;
  el.style.top = `${top}px`;
  el.style.width = `${w}px`;
  el.style.height = `${h}px`;
  el.style.zIndex = '99999';
  el.style.background = 'rgba(0,0,0,0.01)';
  document.body.appendChild(el);
  return el;
}

beforeEach(() => {
  cancelNodeLinkDrag();
  consumeNodeLinkDragClick();
  setNodeLinkDropFallback(null);
});

afterEach(() => {
  cancelNodeLinkDrag();
  consumeNodeLinkDragClick();
  setNodeLinkDropFallback(null);
});

describe('node-link-drag-store — state machine', () => {
  it('starts idle and arms with the payload', () => {
    expect(getNodeLinkDragPhase()).toBe('idle');
    armNodeLinkDrag(PAYLOAD, 100, 100);
    expect(getNodeLinkDragPhase()).toBe('armed');
    expect(getNodeLinkDragPayload()).toEqual(PAYLOAD);
  });

  it('stays armed below the threshold, promotes at/past it', () => {
    armNodeLinkDrag(PAYLOAD, 100, 100);
    updateNodeLinkDrag(102, 101);
    expect(getNodeLinkDragPhase()).toBe('armed');
    updateNodeLinkDrag(100 + NODE_LINK_DRAG_THRESHOLD_PX, 100);
    expect(getNodeLinkDragPhase()).toBe('dragging');
    expect(document.body.classList.contains('rv-node-link-dragging')).toBe(true);
    expect(getNodeLinkDragPosition()).toEqual({ x: 100 + NODE_LINK_DRAG_THRESHOLD_PX, y: 100 });
    cancelNodeLinkDrag();
    expect(document.body.classList.contains('rv-node-link-dragging')).toBe(false);
  });

  it('armed release without movement is a suppressed click', () => {
    armNodeLinkDrag(PAYLOAD, 100, 100);
    expect(endNodeLinkDrag(101, 100)).toBe('click');
    expect(getNodeLinkDragPhase()).toBe('idle');
    expect(consumeNodeLinkDragClick()).toBe(true);
    expect(consumeNodeLinkDragClick()).toBe(false); // one-shot
  });

  it('ESC-style cancel resets and suppresses the trailing click', () => {
    armNodeLinkDrag(PAYLOAD, 100, 100);
    updateNodeLinkDrag(150, 150);
    cancelNodeLinkDrag();
    expect(getNodeLinkDragPhase()).toBe('idle');
    expect(getNodeLinkDragPayload()).toBeNull();
    expect(getLastNodeLinkDragResult()).toBe('cancelled');
    expect(consumeNodeLinkDragClick()).toBe(true);
  });

  it('a drag ending without any target cancels', () => {
    armNodeLinkDrag(PAYLOAD, 100, 100);
    updateNodeLinkDrag(400, 400);
    expect(endNodeLinkDrag(400, 400)).toBe('cancelled');
  });
});

describe('node-link-drag-store — drop targets', () => {
  it('accepted drop invokes onDrop with the payload', () => {
    const zone = makeDropZone(200, 200);
    const dropped: NodeLinkDragPayload[] = [];
    const handle = createNodeLinkDropTarget({
      accepts: () => true,
      onDrop: (p) => dropped.push(p),
    });
    const detach = handle.attach(zone);
    try {
      armNodeLinkDrag(PAYLOAD, 50, 50);
      updateNodeLinkDrag(260, 230);
      expect(zone.getAttribute('data-rv-drop-state')).toBe('valid');
      expect(endNodeLinkDrag(260, 230)).toBe('dropped');
      expect(dropped).toEqual([PAYLOAD]);
    } finally {
      detach();
      handle.dispose();
      zone.remove();
    }
  });

  it('rejecting target shows invalid state and the drop cancels', () => {
    const zone = makeDropZone(200, 200);
    const handle = createNodeLinkDropTarget({
      accepts: (p) => p.sourcePath !== PAYLOAD.sourcePath, // reject self
      onDrop: () => { throw new Error('must not be called'); },
    });
    const detach = handle.attach(zone);
    try {
      armNodeLinkDrag(PAYLOAD, 50, 50);
      updateNodeLinkDrag(260, 230);
      expect(zone.getAttribute('data-rv-drop-state')).toBe('invalid');
      expect(endNodeLinkDrag(260, 230)).toBe('cancelled');
    } finally {
      detach();
      handle.dispose();
      zone.remove();
    }
  });

  it.each([undefined, 'connection'] as const)('3D fallback preserves connection drags with purpose %s', purpose => {
    const connection: NodeLinkDragPayload = { sourcePath: PAYLOAD.sourcePath, linkType: 'StopOnExit', purpose };
    const calls: Array<[number, number, NodeLinkDragPayload]> = [];
    setNodeLinkDropFallback((x, y, p) => { calls.push([x, y, p]); return true; });
    armNodeLinkDrag(connection, 50, 50);
    updateNodeLinkDrag(400, 400);
    expect(endNodeLinkDrag(400, 400)).toBe('dropped');
    expect(calls).toEqual([[400, 400, connection]]);
  });
});

describe('node-link-drag-store - abort listener lifecycle', () => {
  it.each(['armed', 'dragging'] as const)('cleans up every abort listener after ending from %s', initialPhase => {
    const add = vi.spyOn(window, 'addEventListener'), remove = vi.spyOn(window, 'removeEventListener');
    try {
      armNodeLinkDrag(PAYLOAD, -100, -100);
      if (initialPhase === 'dragging') updateNodeLinkDrag(-90, -100);
      const registered = add.mock.calls.filter(([name]) => ['pointermove', 'pointerup', 'keydown', 'blur', 'pointercancel'].includes(name));
      expect(registered.map(([name]) => name).sort()).toEqual(['blur', 'keydown', 'pointercancel', 'pointermove', 'pointerup']);
      endNodeLinkDrag(-90, -100);
      for (const args of registered) expect(remove).toHaveBeenCalledWith(...args);
    } finally { add.mockRestore(); remove.mockRestore(); }
  });

  it.each(['armed', 'dragging'] as const)('blur and pointercancel abort from %s and leave later pointerup inert', initialPhase => {
    const zone = makeDropZone(200, 200), drop = vi.fn(), fallback = vi.fn(() => true);
    const handle = createNodeLinkDropTarget({ accepts: () => true, onDrop: drop });
    handle.attach(zone); setNodeLinkDropFallback(fallback);
    try {
      for (const abort of ['blur', 'pointercancel']) {
        armNodeLinkDrag(PAYLOAD, 50, 50);
        if (initialPhase === 'dragging') updateNodeLinkDrag(260, 230);
        window.dispatchEvent(new Event(abort));
        expect(getNodeLinkDragPhase()).toBe('idle');
        expect(getLastNodeLinkDragResult()).toBe('cancelled');
        expect(zone.dataset.rvDropState).toBeUndefined();
        expect(document.body.classList.contains('rv-node-link-dragging')).toBe(false);
        window.dispatchEvent(new PointerEvent('pointerup', { clientX: 260, clientY: 230 }));
        expect(endNodeLinkDrag(260, 230)).toBe('noop');
      }
      expect(drop).not.toHaveBeenCalled(); expect(fallback).not.toHaveBeenCalled();
    } finally { handle.dispose(); zone.remove(); }
  });
});

it('a same-purpose target with a domain refusal still blocks the canvas fallback', () => {
  const zone = makeDropZone(200, 200), drop = vi.fn(), fallback = vi.fn(() => true);
  const handle = createNodeLinkDropTarget({
    purpose: 'connection', reject: () => 'Wrong type',
    describe: () => ({ targetId: 'connection', accessibleLabel: 'Connection' }), onDrop: drop,
  });
  handle.attach(zone); setNodeLinkDropFallback(fallback);
  try {
    armNodeLinkDrag(PAYLOAD, 50, 50); updateNodeLinkDrag(260, 230);
    expect(zone.dataset.rvDropState).toBe('invalid');
    expect(endNodeLinkDrag(260, 230)).toBe('cancelled');
    expect(fallback).not.toHaveBeenCalled(); expect(drop).not.toHaveBeenCalled();
  } finally { handle.dispose(); zone.remove(); }
});

it('moving focus between fields while armed does not count as losing the window', () => {
  const input = document.createElement('input'); document.body.append(input);
  try {
    armNodeLinkDrag(PAYLOAD, 50, 50);
    input.dispatchEvent(new FocusEvent('blur'));
    expect(getNodeLinkDragPhase()).toBe('armed');
    window.dispatchEvent(new Event('blur'));
    expect(getNodeLinkDragPhase()).toBe('idle');
  } finally { input.remove(); }
});

it.each(['DOM ancestor', 'rect band'] as const)('a different-purpose target cannot mask a connection target through %s', hitTest => {
  const connectionZone = makeDropZone(200, 200), referenceZone = makeDropZone(200, 200);
  connectionZone.append(referenceZone);
  const rejectReference = vi.fn(() => 'Wrong purpose'), dropReference = vi.fn(), dropConnection = vi.fn();
  const reference = createNodeLinkDropTarget({ purpose: 'reference', reject: rejectReference,
    describe: () => ({ targetId: 'ref', accessibleLabel: 'Reference' }), onDrop: dropReference });
  const connection = createNodeLinkDropTarget({ accepts: () => true, onDrop: dropConnection });
  reference.attach(referenceZone); connection.attach(connectionZone);
  const hit = vi.spyOn(document, 'elementFromPoint').mockReturnValue(hitTest === 'DOM ancestor' ? referenceZone : null);
  try {
    armNodeLinkDrag(PAYLOAD, 50, 50); updateNodeLinkDrag(260, 230);
    expect(referenceZone.dataset.rvDropState).toBeUndefined();
    expect(connectionZone.dataset.rvDropState).toBe('valid');
    expect(endNodeLinkDrag(260, 230)).toBe('dropped');
    expect(dropConnection).toHaveBeenCalledExactlyOnceWith(PAYLOAD);
    expect(rejectReference).not.toHaveBeenCalled(); expect(dropReference).not.toHaveBeenCalled();
  } finally { hit.mockRestore(); reference.dispose(); connection.dispose(); connectionZone.remove(); }
});
