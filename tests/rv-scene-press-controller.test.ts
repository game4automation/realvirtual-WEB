// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2376 §9.3 — ScenePressController: release paths, exactly-once release,
 * claim vs. press (E10), fresh hover (E6 / R2-1), gate with minimum pulse
 * (E4 / R2-4), detached timer loop (E20 / R2-3) and teardown (E19).
 *
 * Fake pick, fake dispatcher and a fake frame scheduler; window and document
 * are injected EventTargets so every listener is observable and the tests
 * never touch the real page. The minimum-pulse cases use a REAL
 * SceneButtonBase through a REAL ComponentEventDispatcher.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Object3D } from 'three';
import {
  ScenePressController,
  type ScenePressButtons,
  type ScenePressDeps,
  type ScenePressDispatcher,
  type ScenePressTarget,
} from '../src/core/rv-scene-press-controller';
import { ComponentEventDispatcher } from '../src/core/engine/rv-component-event-dispatcher';
import type { ViewerHost } from '../src/core/engine/rv-viewer-host';
import { resetSlotAuthority } from '../src/core/engine/rv-slot-authority';
import { buildButtonScene, PATHS } from './scene-button-fixture';

afterEach(() => resetSlotAuthority());

// ── Fakes ────────────────────────────────────────────────────────────

class FakeFrames {
  private next = 1;
  readonly pending = new Map<number, (t: number) => void>();
  request = (cb: (t: number) => void): number => { const id = this.next++; this.pending.set(id, cb); return id; };
  cancel = (id: number): void => { this.pending.delete(id); };
  /** Run every callback queued before this call with timestamp `t` (ms). */
  step(t: number): void {
    const due = [...this.pending.entries()];
    this.pending.clear();
    for (const [, cb] of due) cb(t);
  }
}

/** EventTarget that counts its live listeners. */
class CountingTarget extends EventTarget {
  live = 0;
  hidden = false;
  override addEventListener(type: string, cb: EventListenerOrEventListenerObject | null, o?: boolean | AddEventListenerOptions): void {
    this.live++; super.addEventListener(type, cb, o);
  }
  override removeEventListener(type: string, cb: EventListenerOrEventListenerObject | null, o?: boolean | EventListenerOptions): void {
    this.live--; super.removeEventListener(type, cb, o);
  }
}

class FakeButton implements ScenePressTarget {
  calls: boolean[] = [];
  constructor(readonly pressKey: object, private accept = true) {}
  onPress(down: boolean): boolean { this.calls.push(down); return down ? this.accept : true; }
  get releases(): number { return this.calls.filter((d) => !d).length; }
}

interface World {
  ctl: ScenePressController;
  canvas: CountingTarget;
  win: CountingTarget;
  doc: CountingTarget;
  frames: FakeFrames;
  state: {
    gate: boolean; attached: boolean; hoverEnabled: boolean; hovered: Object3D | null;
    picked: Object3D | null; picks: number; sequence: number;
  };
  hover(node: Object3D | null): void;
  attach(attached: boolean): void;
  hoverSubs: number;
}

function world(opts: {
  dispatcher?: ScenePressDispatcher;
  buttons?: ScenePressButtons | null;
  attached?: boolean;
} = {}): World {
  const canvas = new CountingTarget();
  const win = new CountingTarget();
  const doc = new CountingTarget();
  const frames = new FakeFrames();
  const state = { gate: true, attached: opts.attached ?? true, hoverEnabled: true, hovered: null as Object3D | null, picked: null as Object3D | null, picks: 0, sequence: 0 };
  const hoverCbs = new Set<() => void>();
  const attachCbs = new Set<(a: boolean) => void>();
  const fakeDispatcher: ScenePressDispatcher = {
    pressNode: (n) => {
      const t = n?.userData.target as FakeButton | undefined;
      return t && t.onPress(true) ? t : null;
    },
    resolvePressTarget: (n) => (n?.userData.target as FakeButton | undefined)?.pressKey ?? null,
  };
  const deps: ScenePressDeps = {
    canvas: canvas as unknown as HTMLElement,
    pick: () => { state.picks++; return state.picked; },
    getDispatcher: () => opts.dispatcher ?? fakeDispatcher,
    gateOpen: () => state.gate && state.attached,
    isAttached: () => state.attached,
    getHoveredNode: () => state.hovered,
    hoverEnabled: () => state.hoverEnabled,
    getHoverSampleSequence: () => state.sequence,
    onAttachChanged: (cb) => { attachCbs.add(cb); return () => { attachCbs.delete(cb); }; },
    sceneButtons: () => opts.buttons ?? null,
    frames,
    win: win as unknown as Window,
    doc: doc as unknown as Document,
  };
  const ctl = new ScenePressController(deps);
  return {
    ctl, canvas, win, doc, frames, state,
    hover(node) { state.sequence++; state.hovered = node; for (const cb of [...hoverCbs]) cb(); },
    attach(a) { state.attached = a; for (const cb of [...attachCbs]) cb(a); },
    get hoverSubs() { return hoverCbs.size; },
  };
}

function nodeFor(target: FakeButton): Object3D {
  const n = new Object3D();
  n.userData.target = target;
  return n;
}

function pe(type: string, init: PointerEventInit = {}): PointerEvent {
  return new PointerEvent(type, { pointerId: 1, button: 0, pointerType: 'mouse', isPrimary: true, ...init });
}

/** A full down on the button: navigation AND canvas ask (same event). */
function down(w: World, init: PointerEventInit = {}): { e: PointerEvent; claimed: boolean } {
  const e = pe('pointerdown', init);
  const a = w.ctl.tryBegin(e);
  const b = w.ctl.tryBegin(e);
  expect(b).toBe(a);
  return { e, claimed: a };
}

function pressed(w: World, key: object = {}): { btn: FakeButton; node: Object3D } {
  const btn = new FakeButton(key);
  const node = nodeFor(btn);
  w.state.picked = node;
  w.state.hovered = node;
  expect(down(w).claimed).toBe(true);
  expect(btn.calls).toEqual([true]);
  return { btn, node };
}

// ── Release paths ────────────────────────────────────────────────────

describe('ScenePressController — release paths (9.3)', () => {
  it('pointerdown presses once; pointerup on window outside the canvas releases once and drops every listener', () => {
    const w = world();
    const { btn } = pressed(w);
    expect(w.ctl.pressing && w.ctl.claimed).toBe(true);
    expect(w.win.live + w.doc.live + w.canvas.live).toBeGreaterThan(0);
    expect(w.state.picks).toBe(1); // second tryBegin of the same event cast no ray
    w.win.dispatchEvent(pe('pointerup'));
    expect(btn.calls).toEqual([true, false]);
    expect(w.ctl.pressing || w.ctl.claimed).toBe(false);
    expect(w.win.live + w.doc.live + w.canvas.live).toBe(0);
    expect(w.hoverSubs).toBe(0);
    expect(w.frames.pending.size).toBe(0);
    // Nothing spent: the claim ended with its own pointer-up.
    expect(w.ctl.endIfOwned(pe('pointerup'))).toBe(false);
  });

  it('canvas pointerup: endIfOwned consumes it (no click) and releases once', () => {
    const w = world();
    const { btn } = pressed(w);
    expect(w.ctl.endIfOwned(pe('pointerup'))).toBe(true);
    w.win.dispatchEvent(pe('pointerup')); // the same event bubbling to window: listener is gone
    expect(btn.releases).toBe(1);
    expect(w.win.live + w.doc.live + w.canvas.live).toBe(0);
  });

  it('pointercancel ends press and claim', () => {
    const w = world();
    const { btn } = pressed(w);
    w.win.dispatchEvent(pe('pointercancel'));
    expect(btn.releases).toBe(1);
    expect(w.ctl.claimed).toBe(false);
    expect(w.win.live + w.doc.live + w.canvas.live).toBe(0);
  });

  it('lostpointercapture and canvas pointerleave release; the claim lives on until the pointer-up', () => {
    for (const type of ['lostpointercapture', 'pointerleave']) {
      const w = world();
      const { btn } = pressed(w);
      w.canvas.dispatchEvent(pe(type));
      w.canvas.dispatchEvent(pe(type));
      expect(btn.releases, type).toBe(1);
      expect(w.ctl.pressing, type).toBe(false);
      expect(w.ctl.claimed, type).toBe(true);
      expect(w.ctl.tryBegin(pe('pointerdown', { pointerId: 2 })), type).toBe(true); // still claimed
      w.win.dispatchEvent(pe('pointerup'));
      expect(w.ctl.claimed, type).toBe(false);
      expect(btn.releases, type).toBe(1);
      w.win.dispatchEvent(pe('pointerup', { pointerId: 2 }));
      expect(w.win.live + w.doc.live + w.canvas.live, type).toBe(0);
    }
  });

  it('window blur and a hidden document release once and end the claim (spent pointer)', () => {
    for (const kind of ['blur', 'hidden'] as const) {
      const w = world();
      const { btn } = pressed(w);
      if (kind === 'blur') w.win.dispatchEvent(new Event('blur'));
      else { w.doc.hidden = true; w.doc.dispatchEvent(new Event('visibilitychange')); }
      expect(btn.releases, kind).toBe(1);
      expect(w.ctl.claimed, kind).toBe(false);
      expect(w.win.live + w.doc.live + w.canvas.live, kind).toBe(0);
    }
  });

  it('a visible visibilitychange does not release', () => {
    const w = world();
    const { btn } = pressed(w);
    w.doc.dispatchEvent(new Event('visibilitychange'));
    expect(btn.releases).toBe(0);
  });

  it('gate closing is caught by the own frame loop (tick) and releases once', () => {
    const w = world();
    const { btn } = pressed(w);
    w.frames.step(16);
    expect(btn.releases).toBe(0);
    w.state.gate = false;
    w.frames.step(32);
    expect(btn.releases).toBe(1);
    expect(w.ctl.claimed).toBe(false);
    expect(w.frames.pending.size).toBe(0); // the press loop stopped
  });

  it('dispose releases once and leaves nothing registered', () => {
    const w = world();
    const { btn } = pressed(w);
    w.ctl.dispose(); w.ctl.dispose();
    expect(btn.releases).toBe(1);
    expect(w.win.live + w.doc.live + w.canvas.live).toBe(0);
    expect(w.frames.pending.size).toBe(0);
    expect(w.ctl.tryBegin(pe('pointerdown', { pointerId: 9 }))).toBe(false);
  });

  it('a fresh hover on another button (after a move) releases once', () => {
    const w = world();
    const { btn } = pressed(w);
    const other = nodeFor(new FakeButton({}));
    w.win.dispatchEvent(pe('pointermove'));
    w.hover(other);
    w.ctl.tick(); w.ctl.tick();
    expect(btn.releases).toBe(1);
    expect(w.ctl.claimed).toBe(true); // leave-target keeps the claim
  });

  it('an object-unhover followed by a hover on the same button does not release', () => {
    const w = world();
    const { btn, node } = pressed(w);
    w.win.dispatchEvent(pe('pointermove'));
    w.hover(null); // object-unhover of the node change …
    w.hover(node); // … and the new hover of the same sample
    w.ctl.tick();
    expect(btn.releases).toBe(0);
  });

  it('button 2 presses nothing; a closed gate at pointerdown presses nothing', () => {
    const w = world();
    const btn = new FakeButton({});
    w.state.picked = nodeFor(btn);
    expect(down(w, { button: 2 }).claimed).toBe(false);
    w.state.gate = false;
    expect(down(w).claimed).toBe(false);
    expect(btn.calls).toEqual([]);
    expect(w.state.picks).toBe(0);
  });

  it('a toggle (onPress(true) answers false) is not claimed — the click path stays in charge', () => {
    const w = world();
    const btn = new FakeButton({}, false);
    w.state.picked = nodeFor(btn);
    const { e, claimed } = down(w);
    expect(claimed).toBe(false);
    expect(w.ctl.endIfOwned(pe('pointerup', { pointerId: e.pointerId }))).toBe(false);
  });

  it('a non-primary touch presses nothing', () => {
    const w = world();
    w.state.picked = nodeFor(new FakeButton({}));
    expect(down(w, { pointerType: 'touch', isPrimary: false }).claimed).toBe(false);
  });
});

// ── Claim vs. press (E10 / E15) ──────────────────────────────────────

describe('ScenePressController — claim and press are separate (E10)', () => {
  it('a second pointerdown during a press presses nothing but is still claimed', () => {
    const w = world();
    const { btn } = pressed(w);
    const other = new FakeButton({});
    w.state.picked = nodeFor(other);
    expect(down(w, { pointerId: 2, pointerType: 'touch', isPrimary: false }).claimed).toBe(true);
    expect(other.calls).toEqual([]);
    expect(btn.calls).toEqual([true]);
  });

  it('SOL #1: leave the button, come back, pointerup -> no click, exactly one release', () => {
    const w = world();
    const { btn, node } = pressed(w);
    w.win.dispatchEvent(pe('pointermove'));
    w.hover(nodeFor(new FakeButton({})));
    w.ctl.tick();
    w.hover(node); // back on the button
    w.ctl.tick();
    expect(w.ctl.endIfOwned(pe('pointerup'))).toBe(true);
    expect(btn.calls).toEqual([true, false]);
  });

  it('SOL #1 / R2-2: blur or gate, release outside, come back -> no click; a new down presses again', () => {
    for (const kind of ['blur', 'gate'] as const) {
      const w = world();
      const { btn, node } = pressed(w);
      if (kind === 'blur') w.win.dispatchEvent(new Event('blur'));
      else { w.state.gate = false; w.frames.step(16); w.state.gate = true; }
      expect(w.ctl.claimed, kind).toBe(false);
      expect(w.win.live + w.doc.live + w.canvas.live, kind).toBe(0);
      // The spent pointer's own pointer-up makes no click, exactly once.
      expect(w.ctl.endIfOwned(pe('pointerup')), kind).toBe(true);
      expect(w.ctl.endIfOwned(pe('pointerup')), kind).toBe(false);
      expect(btn.calls, kind).toEqual([true, false]);
      // A new down presses again.
      w.state.picked = node;
      expect(down(w).claimed, kind).toBe(true);
      expect(btn.calls, kind).toEqual([true, false, true]);
    }
  });

  it('R2-2: a new pointerdown preserves another spent identifier', () => {
    const w = world();
    pressed(w);
    w.win.dispatchEvent(new Event('blur'));
    w.state.picked = null;
    expect(down(w, { pointerId: 5 }).claimed).toBe(false);
    expect(w.ctl.endIfOwned(pe('pointerup'))).toBe(true);
  });

  it('SOL #2: two pointers, claimed one up first -> no click for either, claim ends with the claimed up', () => {
    const w = world();
    const { btn } = pressed(w);
    down(w, { pointerId: 2, pointerType: 'touch', isPrimary: false });
    expect(w.ctl.endIfOwned(pe('pointerup', { pointerId: 1 }))).toBe(true);
    expect(w.ctl.claimed).toBe(false);
    expect(w.ctl.endIfOwned(pe('pointerup', { pointerId: 2 }))).toBe(true);
    expect(w.ctl.endIfOwned(pe('pointerup', { pointerId: 2 }))).toBe(false);
    expect(btn.calls).toEqual([true, false]);
  });

  it('SOL #2: two pointers, second one up first -> no click, the claim survives it', () => {
    const w = world();
    const { btn } = pressed(w);
    down(w, { pointerId: 2, pointerType: 'touch', isPrimary: false });
    expect(w.ctl.endIfOwned(pe('pointerup', { pointerId: 2 }))).toBe(true);
    w.win.dispatchEvent(pe('pointerup', { pointerId: 2 }));
    expect(w.ctl.claimed).toBe(true);
    expect(w.ctl.pressing).toBe(true);
    expect(w.ctl.endIfOwned(pe('pointerup', { pointerId: 1 }))).toBe(true);
    expect(w.ctl.claimed).toBe(false);
    expect(btn.calls).toEqual([true, false]);
  });
});

// ── One claim per finger (plan-2738 P5, multi-touch flippers) ────────

describe('ScenePressController — two thumbs hold two buttons (plan-2738 P5)', () => {
  const touch = (id: number, primary: boolean): PointerEventInit => ({ pointerId: id, pointerType: 'touch', isPrimary: primary });
  function twoButtons(): { left: FakeButton; right: FakeButton; leftNode: Object3D; rightNode: Object3D } {
    const left = new FakeButton({});
    const right = new FakeButton({});
    return { left, right, leftNode: nodeFor(left), rightNode: nodeFor(right) };
  }

  it('a second finger on another button presses it; each finger releases only its own button', () => {
    const w = world();
    const { left, right, leftNode, rightNode } = twoButtons();
    w.state.picked = leftNode;
    expect(down(w, touch(1, true)).claimed).toBe(true);
    w.state.picked = rightNode;
    expect(down(w, touch(2, false)).claimed).toBe(true);
    expect(left.calls).toEqual([true]);
    expect(right.calls).toEqual([true]);
    expect(w.ctl.pressCount).toBe(2);
    // Release in either order: the other button keeps its hold.
    expect(w.ctl.endIfOwned(pe('pointerup', touch(1, true)))).toBe(true);
    expect(left.calls).toEqual([true, false]);
    expect(right.calls).toEqual([true]);
    expect(w.ctl.claimed && w.ctl.pressing).toBe(true);
    w.frames.step(16); // the press loop keeps running for the remaining finger
    expect(right.releases).toBe(0);
    w.win.dispatchEvent(pe('pointerup', touch(2, false)));
    expect(right.calls).toEqual([true, false]);
    expect(w.ctl.claimed).toBe(false);
    expect(w.win.live + w.doc.live + w.canvas.live).toBe(0);
    expect(w.frames.pending.size).toBe(0);
  });

  it('presses again with a fresh finger while the first one still holds (alternating flippers)', () => {
    const w = world();
    const { left, right, leftNode, rightNode } = twoButtons();
    w.state.picked = leftNode;
    down(w, touch(1, true));
    for (const id of [2, 3, 4]) {
      w.state.picked = rightNode;
      expect(down(w, touch(id, false)).claimed).toBe(true);
      w.win.dispatchEvent(pe('pointerup', touch(id, false)));
    }
    expect(right.calls).toEqual([true, false, true, false, true, false]);
    expect(left.calls).toEqual([true]);
  });

  it('a finger beside the buttons or on the button already held presses nothing and starts no gesture', () => {
    const w = world();
    const { left, leftNode } = twoButtons();
    w.state.picked = leftNode;
    down(w, touch(1, true));
    expect(down(w, touch(2, false)).claimed).toBe(true); // same button: claimed, no second press
    w.state.picked = null;
    expect(down(w, touch(3, false)).claimed).toBe(true); // beside: claimed (no pinch), no press
    expect(left.calls).toEqual([true]);
    expect(w.ctl.pressCount).toBe(1);
    w.win.dispatchEvent(pe('pointerup', touch(2, false)));
    expect(left.releases).toBe(0); // the extra finger did not end the hold
    expect(w.ctl.endIfOwned(pe('pointerup', touch(3, false)))).toBe(true);
    w.win.dispatchEvent(pe('pointerup', touch(1, true)));
    expect(left.calls).toEqual([true, false]);
    expect(w.win.live + w.doc.live + w.canvas.live).toBe(0);
  });

  it('blur and gate end every held touch button and spend every finger', () => {
    for (const kind of ['blur', 'gate'] as const) {
      const w = world();
      const { left, right, leftNode, rightNode } = twoButtons();
      w.state.picked = leftNode; down(w, touch(1, true));
      w.state.picked = rightNode; down(w, touch(2, false));
      if (kind === 'blur') w.win.dispatchEvent(new Event('blur'));
      else { w.state.gate = false; w.frames.step(16); w.state.gate = true; }
      expect(left.releases + right.releases, kind).toBe(2);
      expect(w.ctl.claimed, kind).toBe(false);
      expect(w.ctl.endIfOwned(pe('pointerup', touch(1, true))), kind).toBe(true);
      expect(w.ctl.endIfOwned(pe('pointerup', touch(2, false))), kind).toBe(true);
      expect(w.ctl.endIfOwned(pe('pointerup', touch(2, false))), kind).toBe(false);
    }
  });

  it('with two fingers down a hover sample releases neither; a mouse claim never takes a second press', () => {
    const w = world();
    const { left, right, leftNode, rightNode } = twoButtons();
    w.state.picked = leftNode; down(w, touch(1, true));
    w.state.picked = rightNode; down(w, touch(2, false));
    w.win.dispatchEvent(pe('pointermove', touch(1, true)));
    w.hover(null);
    w.ctl.tick();
    expect(left.releases + right.releases).toBe(0);

    const m = world();
    const a = new FakeButton({}), b = new FakeButton({});
    m.state.picked = nodeFor(a); down(m);
    m.state.picked = nodeFor(b);
    expect(down(m, touch(5, false)).claimed).toBe(true);
    expect(b.calls).toEqual([]);
  });

  it('review #1: lifting one thumb never lets the other thumb\'s stale hover release the survivor', () => {
    const w = world();
    const { left, right, leftNode, rightNode } = twoButtons();
    w.state.picked = leftNode; down(w, touch(1, true));
    w.state.picked = rightNode; down(w, touch(2, false));
    w.win.dispatchEvent(pe('pointermove', touch(1, true)));
    w.win.dispatchEvent(pe('pointermove', touch(2, false)));
    w.hover(rightNode); // the one hover sample comes from the right thumb
    w.win.dispatchEvent(pe('pointerup', touch(2, false)));
    w.ctl.tick(); w.frames.step(16);
    expect(left.releases).toBe(0);
    expect(right.releases).toBe(1);
    // The survivor is judged again only after its own move and a fresh hover.
    w.win.dispatchEvent(pe('pointermove', touch(1, true)));
    w.hover(leftNode); w.ctl.tick();
    expect(left.releases).toBe(0);
    w.hover(null); w.ctl.tick();
    expect(left.releases).toBe(1);
  });

  it('review r2: an extra finger beside the buttons never releases the held flipper through the shared hover', () => {
    const w = world();
    const { left, leftNode } = twoButtons();
    w.state.picked = leftNode; down(w, touch(1, true));
    w.win.dispatchEvent(pe('pointermove', touch(1, true)));
    w.state.picked = null; down(w, touch(2, false)); // beside the buttons
    w.win.dispatchEvent(pe('pointermove', touch(2, false)));
    w.hover(null); // hover sample of the extra finger over empty space
    w.ctl.tick(); w.frames.step(16);
    expect(left.releases).toBe(0);
    // The extra finger lifts: its stale sample must not judge the survivor either.
    w.win.dispatchEvent(pe('pointerup', touch(2, false)));
    w.ctl.tick();
    expect(left.releases).toBe(0);
    w.win.dispatchEvent(pe('pointermove', touch(1, true)));
    w.hover(null); w.ctl.tick(); // now a fresh sample after the survivor's own move
    expect(left.releases).toBe(1);
  });

  it('review r2: with only an extra finger left, a closing gate still ends the watch', () => {
    const w = world();
    const { leftNode } = twoButtons();
    w.state.picked = leftNode; down(w, touch(1, true));
    w.state.picked = null; down(w, touch(2, false));
    w.win.dispatchEvent(pe('pointerup', touch(1, true)));
    expect(w.ctl.claimed).toBe(false);
    expect(w.frames.pending.size).toBe(1); // the loop keeps watching the extra finger
    w.state.gate = false; // e.g. a terms dialog swallowing its pointer-up
    w.frames.step(16);
    expect(w.win.live + w.doc.live + w.canvas.live).toBe(0);
    expect(w.frames.pending.size).toBe(0);
    expect(w.ctl.endIfOwned(pe('pointerup', touch(2, false)))).toBe(true);
  });

  it('review r3: a second-finger press that tears the model down leaves no stale extra finger behind', () => {
    const w = world();
    const { left, leftNode } = twoButtons();
    w.state.picked = leftNode; down(w, touch(1, true));
    const tearing = new FakeButton({});
    tearing.onPress = (d: boolean): boolean => { tearing.calls.push(d); if (d) w.ctl.teardown(); return true; };
    w.state.picked = nodeFor(tearing);
    expect(down(w, touch(2, false)).claimed).toBe(false);
    expect(left.releases).toBe(1);
    expect(w.ctl.claimed).toBe(false);
    expect(w.win.live + w.doc.live + w.canvas.live).toBe(0);
    w.win.dispatchEvent(pe('pointercancel', touch(2, false))); // its cancel outside the canvas
    // A later mouse press behaves normally: E6 still judges it, and nothing stays registered.
    const { btn } = pressed(w);
    w.win.dispatchEvent(pe('pointermove'));
    w.hover(null); w.ctl.tick();
    expect(btn.releases).toBe(1);
    w.win.dispatchEvent(pe('pointerup'));
    expect(w.win.live + w.doc.live + w.canvas.live).toBe(0);
    expect(w.frames.pending.size).toBe(0);
  });

  it('review #3: blur spends extra fingers too, so no listener waits for their pointer-up', () => {
    const w = world();
    const { left, leftNode } = twoButtons();
    w.state.picked = leftNode; down(w, touch(1, true));
    w.state.picked = null; down(w, touch(2, false));
    w.win.dispatchEvent(new Event('blur'));
    expect(left.releases).toBe(1);
    expect(w.win.live + w.doc.live + w.canvas.live).toBe(0);
    expect(w.ctl.endIfOwned(pe('pointerup', touch(2, false)))).toBe(true); // still no click
    expect(w.ctl.endIfOwned(pe('pointerup', touch(2, false)))).toBe(false);
  });

  it('review #4: spent fingers are forgotten on their release, also during a later mouse claim', () => {
    const w = world();
    const { leftNode, rightNode } = twoButtons();
    w.state.picked = leftNode; down(w, touch(1, true));
    w.state.picked = rightNode; down(w, touch(2, false));
    w.state.gate = false; w.frames.step(16); w.state.gate = true;
    const m = new FakeButton({});
    w.state.picked = nodeFor(m);
    expect(down(w, { pointerId: 9 }).claimed).toBe(true);
    expect(w.ctl.endIfOwned(pe('pointerup', touch(1, true)))).toBe(true);
    w.win.dispatchEvent(pe('pointerup', touch(2, false))); // released outside the canvas
    w.win.dispatchEvent(pe('pointerup', { pointerId: 9 }));
    expect(m.calls).toEqual([true, false]);
    expect(w.ctl.claimed).toBe(false);
    expect(w.ctl.endIfOwned(pe('pointerup', touch(1, true)))).toBe(false);
    expect(w.ctl.endIfOwned(pe('pointerup', touch(2, false)))).toBe(false);
  });

  it('review #2: a terms dialog holding the page closes the host gate', async () => {
    const { scenePressDepsFromHost } = await import('../src/core/rv-scene-press-controller');
    const gate = await import('../src/core/hmi/usage-gate');
    const host = {
      on: () => () => {}, raycastManager: null, registry: null, componentEventDispatcher: null,
      logicRunState: 'active', pointerPickBlocked: false, runtime: { isAttached: true },
      sceneButtonManager: { members: () => [], update: () => false, eventClock: null, activeSize: 0 },
      markRenderDirty: () => {},
    };
    const deps = scenePressDepsFromHost(host as never, new EventTarget() as unknown as HTMLElement);
    expect(deps.gateOpen()).toBe(true);
    Object.defineProperty(navigator, 'webdriver', { configurable: true, value: false });
    try {
      gate.reserveUsageGate();
      expect(deps.gateOpen()).toBe(false);
      gate.releaseInteraction(); // deferred demo: usage pending, page free to use
      expect(deps.gateOpen()).toBe(true);
    } finally {
      gate.settleUsageGate();
      delete (navigator as unknown as Record<string, unknown>).webdriver;
    }
  });

  it('a real PushButton3D: a second finger on the held cap neither re-presses nor releases it', () => {
    const h = buildButtonScene({ pushButton: { timer: 0.05 }, withLightSignal: false });
    const host = { on: () => () => {}, emit: () => {}, logicRunState: 'active', registry: h.registry } as unknown as ViewerHost;
    const dispatcher = new ComponentEventDispatcher(host, h.registry);
    const w = world({ dispatcher, buttons: h.sceneButtonManager });
    const push = h.base(PATHS.pushBase);
    const value = () => h.signalStore.getByPath(PATHS.automaticButtonSignal);
    w.state.picked = push.node;
    expect(down(w, touch(1, true)).claimed).toBe(true);
    expect(down(w, touch(2, false)).claimed).toBe(true);
    expect(w.ctl.pressCount).toBe(1);
    w.win.dispatchEvent(pe('pointerup', touch(2, false)));
    h.sceneButtonManager.update(0.1);
    expect(push.held).toBe(true);
    expect(value()).toBe(true);
    w.win.dispatchEvent(pe('pointerup', touch(1, true)));
    h.sceneButtonManager.update(0.1);
    expect(push.held).toBe(false);
    expect(value()).toBe(false);
  });
});

// ── Fresh hover (E6, SOL #3, R2-1) ──────────────────────────────────

describe('ScenePressController — leaving the button needs a fresh hover (E6)', () => {
  it('SOL #3: base <-> cap of the same button (same pressKey) never release, also across an unhover', () => {
    const w = world();
    const key = {};
    const { btn } = pressed(w, key);
    const cap = nodeFor(new FakeButton(key));
    w.win.dispatchEvent(pe('pointermove'));
    w.hover(cap); w.ctl.tick();
    w.hover(null); w.hover(cap); w.ctl.tick();
    expect(btn.releases).toBe(0);
    w.hover(null); w.ctl.tick(); // nothing under the pointer
    expect(btn.releases).toBe(1);
  });

  it('SOL #3: hover disabled -> no hover check at all', () => {
    const w = world();
    const { btn } = pressed(w);
    w.state.hoverEnabled = false;
    w.win.dispatchEvent(pe('pointermove'));
    w.hover(null); w.ctl.tick();
    expect(btn.releases).toBe(0);
  });

  it('R2-1: touch down without a move — stale or empty hover never releases until a fresh hover after a move', () => {
    const w = world();
    const btn = new FakeButton({});
    const node = nodeFor(btn);
    w.state.picked = node;
    w.state.hovered = nodeFor(new FakeButton({})); // stale: another button
    expect(down(w, { pointerType: 'touch', pointerId: 7 }).claimed).toBe(true);
    w.ctl.tick();
    w.hover(null); // a hover event without a move of the claimed pointer
    w.ctl.tick();
    w.win.dispatchEvent(pe('pointermove', { pointerId: 8 })); // another pointer's move
    w.ctl.tick();
    expect(btn.releases).toBe(0);
    w.win.dispatchEvent(pe('pointermove', { pointerId: 7, pointerType: 'touch' }));
    w.ctl.tick(); // moved, but no hover since the move yet
    expect(btn.releases).toBe(0);
    w.hover(null); // fresh hover after the move: nothing under the finger
    w.ctl.tick();
    expect(btn.releases).toBe(1);
  });
});

// ── Real button: minimum pulse, detach (E2, E4, E20) and teardown (E19) ──

function realButton(attached = true) {
  const h = buildButtonScene({ pushButton: { timer: 0.5 }, withLightSignal: false });
  const host = {
    on: () => () => {}, emit: () => {}, logicRunState: 'active',
    registry: h.registry,
  } as unknown as ViewerHost;
  const dispatcher = new ComponentEventDispatcher(host, h.registry);
  const w = world({ dispatcher, buttons: h.sceneButtonManager, attached });
  const base = h.base(PATHS.pushBase);
  const value = () => h.signalStore.getByPath(PATHS.automaticButtonSignal);
  const press = (): void => {
    w.state.picked = base.node;
    w.state.hovered = base.node;
    expect(down(w).claimed).toBe(true);
  };
  return { h, w, base, value, press };
}

describe('ScenePressController — minimum pulse on every non-teardown path', () => {
  it('a press through the real dispatcher holds the real base, pointerup releases', () => {
    const { h, w, base, value, press } = realButton();
    press();
    expect(base.held).toBe(true);
    h.sceneButtonManager.update(1);
    expect(value()).toBe(true);
    w.win.dispatchEvent(pe('pointerup'));
    expect(value()).toBe(false);
  });

  it('R2-4: gate closing during the minimum pulse releases only after the timer (E2)', () => {
    const { h, w, base, value, press } = realButton();
    press();
    h.sceneButtonManager.update(0.1);
    w.state.gate = false; w.frames.step(16);
    expect(base.held).toBe(false);
    expect(value()).toBe(true); // minimum pulse still running
    h.sceneButtonManager.update(0.39);
    expect(value()).toBe(true);
    h.sceneButtonManager.update(0.02);
    expect(value()).toBe(false);
  });

  it('R2-3 / E20: detach while held -> ends with the minimum pulse, the detached loop runs the rest on wall clock', () => {
    const { h, w, base, value, press } = realButton();
    press();
    h.sceneButtonManager.update(0.1);
    const writes = vi.fn(); h.signalStore.observeWrites(writes);
    w.attach(false);
    expect(base.held).toBe(false);
    expect(w.ctl.claimed).toBe(false);
    expect(value()).toBe(true);
    w.frames.step(1000);  // first detached frame: baseline only
    w.frames.step(1300);  // +0.3 s -> 0.4 s of 0.5 s
    expect(value()).toBe(true);
    w.frames.step(1420);  // +0.12 s -> done
    expect(value()).toBe(false);
    expect(writes).toHaveBeenCalledOnce();
    // Pointer-up of the spent pointer: no click.
    expect(w.ctl.endIfOwned(pe('pointerup'))).toBe(true);
  });

  it('R2-3 / E20: press, short up, detach -> false after the timer although no integration ticks', () => {
    const { w, value, press } = realButton();
    press();
    w.win.dispatchEvent(pe('pointerup'));
    expect(value()).toBe(true);
    w.attach(false);
    w.frames.step(0);
    w.frames.step(300);
    expect(value()).toBe(true);
    w.frames.step(520);
    expect(value()).toBe(false);
  });

  it('E20: the detached loop ticks nothing while attached, and nothing while an event clock owns the timers', () => {
    const buttons = { members: () => [], update: vi.fn((_dt: number) => false), eventClock: null as unknown, activeSize: 1 };
    const w = world({ buttons, attached: true });
    w.frames.step(0); w.frames.step(16);
    expect(buttons.update).not.toHaveBeenCalled();
    expect(w.frames.pending.size).toBe(0); // no loop while attached
    w.attach(false);
    w.frames.step(100); w.frames.step(116);
    expect(buttons.update).toHaveBeenCalledOnce();
    expect(buttons.update.mock.calls[0][0]).toBeCloseTo(0.016);
    buttons.eventClock = {};
    w.frames.step(132);
    expect(buttons.update).toHaveBeenCalledOnce();
    buttons.eventClock = null; buttons.activeSize = 0;
    w.frames.step(148);
    expect(buttons.update).toHaveBeenCalledOnce();
    w.attach(true);
    expect(w.frames.pending.size).toBe(0);
    w.attach(false); w.ctl.dispose();
    expect(w.frames.pending.size).toBe(0);
  });

  it('E20: a controller created while detached starts the loop at once', () => {
    const { w, base, value } = realButton(false);
    base.click('operator');
    expect(value()).toBe(true);
    w.frames.step(0); w.frames.step(600);
    expect(value()).toBe(false);
  });

  it('E19: teardown writes the false flank at once — held, and released but still pulsing', () => {
    const held = realButton();
    held.press();
    held.w.ctl.teardown();
    expect(held.value()).toBe(false);
    expect(held.w.ctl.claimed).toBe(false);
    expect(held.w.ctl.endIfOwned(pe('pointerup'))).toBe(true); // no click, no leak
    expect(held.w.win.live + held.w.doc.live + held.w.canvas.live).toBe(0);

    const pulsing = realButton();
    pulsing.press();
    pulsing.w.win.dispatchEvent(pe('pointerup'));
    expect(pulsing.value()).toBe(true);
    pulsing.w.ctl.teardown();
    expect(pulsing.value()).toBe(false);
    expect(pulsing.base.timerRemaining).toBe(0);
  });
});


describe('Phase 2 regressions', () => {
  it('ignores stale hover events and waits for a sample after the last move', () => {
    const w = world();
    const { btn, node } = pressed(w);
    const other = nodeFor(new FakeButton({}));
    w.state.hovered = other;
    w.win.dispatchEvent(pe('pointermove'));
    w.ctl.tick();
    expect(btn.releases).toBe(0);
    w.hover(node); w.ctl.tick();
    expect(btn.releases).toBe(0);
    w.win.dispatchEvent(pe('pointermove'));
    w.state.hovered = other; w.ctl.tick();
    expect(btn.releases).toBe(0);
    w.hover(other); w.ctl.tick();
    expect(btn.releases).toBe(1);
  });

  it.each([false, true])('retains finger 2 after finger 3 down (primary=%s)', (isPrimary) => {
    const w = world();
    const { btn } = pressed(w);
    down(w, { pointerId: 2, pointerType: 'touch', isPrimary: false });
    w.ctl.endIfOwned(pe('pointerup'));
    w.state.picked = null;
    down(w, { pointerId: 3, pointerType: 'touch', isPrimary });
    expect(w.ctl.endIfOwned(pe('pointerup', { pointerId: 2 }))).toBe(true);
    expect(btn.calls).toEqual([true, false]);
    expect(w.win.live + w.doc.live + w.canvas.live).toBe(0);
  });

  it.each(['dispose', 'teardown'] as const)('does not resurrect a press after reentrant %s', (action) => {
    const release = vi.fn();
    const btn = new FakeButton({ releaseForTeardown: release });
    const dispatcher: ScenePressDispatcher = {
      pressNode: () => { btn.onPress(true); w.ctl[action](); return btn; },
      resolvePressTarget: () => btn.pressKey,
    };
    const w = world({ dispatcher });
    w.state.picked = nodeFor(btn);
    expect(down(w).claimed).toBe(false);
    expect(btn.calls).toEqual([true, false]);
    expect(release).toHaveBeenCalledOnce();
    expect(w.ctl.claimed || w.ctl.pressing).toBe(false);
    expect(w.win.live + w.doc.live + w.canvas.live).toBe(0);
    expect(w.frames.pending.size).toBe(0);
  });

  it('sleeps when detached and idle, and wakes on each new activation', () => {
    const { h, w, base } = realButton(false);
    // Settle the fixture caps that start active during component initialization.
    w.frames.step(0); w.frames.step(600); w.frames.step(1200);
    expect(w.frames.pending.size).toBe(0);
    base.click('operator');
    expect(w.frames.pending.size).toBe(1);
    w.frames.step(1800); w.frames.step(2400); w.frames.step(3000); w.frames.step(3600);
    expect(h.sceneButtonManager.activeSize).toBe(0);
    expect(w.frames.pending.size).toBe(0);
    base.click('operator');
    expect(w.frames.pending.size).toBe(1);
    w.ctl.dispose();
    expect(h.sceneButtonManager.onActivated).toBeNull();
    expect(w.frames.pending.size).toBe(0);
  });
});
