// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-scene-press-controller.ts — press-and-hold pipeline of the 3D scene
 * buttons (plan-2376 Phase 2).
 *
 * A momentary scene button (`SceneButtonBase` with `isToggle = false`) goes
 * true on pointer-down and false on release, but never before its minimum
 * pulse `simpleClickTime` (the base owns that rule). This module turns raw
 * pointer input into exactly one `onPress(true)` and one `onPress(false)`:
 *
 * - CLAIM vs. PRESS (E10). A successful pointer-down CLAIMS its pointer: the
 *   gesture belongs to the button, the navigation starts no gesture (also not
 *   for a second finger, E15) and no pointer-up of the claim produces a click.
 *   The PRESS is the held button; it can end earlier than the claim (pointer
 *   left the canvas or the button) and then the claim lives on until the
 *   pointer-up / -cancel of its pointer. Paths without a terminal pointer event
 *   (blur, hidden tab, gate, model clear, dispose) end the claim too and
 *   remember the pointer as SPENT, so its later pointer-up still makes no click.
 * - One claim per finger (plan-2738 P5). A mouse claims alone. While only touch
 *   or pen claims are active, a further finger that lands on ANOTHER button
 *   claims and presses it too, so two thumbs hold both flippers; it releases
 *   with its own pointer-up. A finger beside the buttons, on a button already
 *   held, or any pointer next to a mouse claim stays an extra pointer (claimed,
 *   no press, no gesture). Terminal paths end every claim.
 * - Release paths (E3): window pointerup / pointercancel, canvas pointerleave /
 *   lostpointercapture, window blur, hidden document, gate closing (logic run
 *   state, pointer pick blocked, runtime detached), leaving the button (fresh
 *   hover on another key, E6), model clear, dispose. Every one ends with the
 *   minimum pulse (E2); only `teardown()` releases immediately (E19).
 * - Leaving the button (E6): judged only on a FRESH hover sample — a hover
 *   event emitted after a pointermove of the claimed pointer since the press —
 *   and only by comparing press identities (`pressKey`, E17), read-only, no ray.
 *   Only while ONE pointer is down (one claim, no extra finger): the single hover
 *   sample belongs to no finger of several, so concurrent touch presses end with
 *   their own pointer-up; back to one pointer, the claim needs a fresh move first.
 * - Detached runtime (E20): the integration tick that counts the momentary
 *   timers down is off while the runtime is detached, so this module drives
 *   `SceneButtonManager.update(dt)` with wall-clock time from its own frame loop
 *   while detached and no event clock owns the timers.
 *
 * Idle cost is zero: listeners and the press frame loop exist only while a
 * claim is active; the detached loop only while the runtime is detached.
 * The module never imports the viewer — everything arrives as injected lambdas
 * (`ScenePressDeps`); `scenePressDepsFromHost()` adapts a viewer-shaped host.
 */

import type { Object3D } from 'three';
import type { EventEmitter } from './rv-events';
import type { ViewerEvents } from './rv-viewer-events';
import { isInteractionLocked } from './hmi/usage-gate';

/** Why a press ended. */
export type PressEndReason =
  | 'pointerup' | 'pointercancel' | 'lostcapture' | 'leave-canvas' | 'leave-target'
  | 'blur' | 'hidden' | 'gate' | 'model-cleared' | 'dispose';

/** A component that accepted a press (`RVComponent.onPress`). */
export interface ScenePressTarget {
  onPress?(down: boolean): boolean;
  readonly pressKey?: object;
}

/** The part of `ComponentEventDispatcher` the controller uses. */
export interface ScenePressDispatcher {
  pressNode(node: Object3D | null): ScenePressTarget | null;
  resolvePressTarget(node: Object3D | null): object | null;
}

/** The part of `SceneButtonManager` the controller uses. */
export interface ScenePressButtons {
  members(): Iterable<object>;
  update(dt: number): boolean;
  readonly eventClock: unknown;
  readonly activeSize: number;
  onActivated?: (() => void) | null;
}

/** Frame scheduler (injectable for tests). */
export interface ScenePressFrameScheduler {
  request(cb: (time: number) => void): number;
  cancel(id: number): void;
}

/** Everything the controller needs, as lambdas — no viewer import (plugins R2). */
export interface ScenePressDeps {
  canvas: HTMLElement;
  /** The ONE pick pipeline (bake-picking R15): node under the pointer or null. */
  pick(e: PointerEvent): Object3D | null;
  /**
   * True when a linked WebLabel (visible, not occluded) is under the pointer. Such a
   * pointer-down belongs to the link, never to a button the label sits on: the
   * click path opens the URL on pointer-up (plan-529). Optional: no label manager = false.
   */
  linkAt?(e: PointerEvent): boolean;
  /** Current dispatcher — it is rebuilt per model (E19), so always a getter. */
  getDispatcher(): ScenePressDispatcher | null;
  /** logicRunState active && !pointerPickBlocked && runtime attached (E4). */
  gateOpen(): boolean;
  isAttached(): boolean;
  getHoveredNode(): Object3D | null;
  hoverEnabled(): boolean;
  getHoverSampleSequence(): number;
  /** Subscribe to runtime attach changes; returns unsubscribe. */
  onAttachChanged(cb: (attached: boolean) => void): () => void;
  sceneButtons(): ScenePressButtons | null;
  /** Called when the detached timer tick changed something visible. */
  markDirty?(): void;
  frames?: ScenePressFrameScheduler;
  win?: Window;
  doc?: Document;
}

const TERMINAL_WITHOUT_POINTER_EVENT: ReadonlySet<PressEndReason> =
  new Set<PressEndReason>(['blur', 'hidden', 'gate', 'model-cleared', 'dispose']);

/** Spent pointers whose late pointer-up is still suppressed (oldest forgotten first). */
const MAX_SPENT_POINTERS = 16;

/** One pointer gesture that belongs to a scene button (a claim) and its held press. */
interface PressClaim {
  readonly pointerId: number;
  /** Touch or pen: further touch claims may run beside it (plan-2738 P5). */
  readonly touch: boolean;
  /** The held button, or null once the press ended before the claim. */
  comp: ScenePressTarget | null;
  key: object | null;
  /** Fresh-hover tracking (E6, R2-1). */
  moved: boolean;
  moveSampleSequence: number;
}

export class ScenePressController {
  private readonly _deps: ScenePressDeps;
  private readonly _win: Window;
  private readonly _doc: Document;
  private readonly _frames: ScenePressFrameScheduler;

  // ── Claims (the gesture belongs to a button), one per pointer ──
  /**
   * A mouse claims alone. Touch and pen claim one button per finger, so two
   * thumbs hold two buttons at once (plan-2738 P5, multi-touch flippers). A
   * finger that lands beside the buttons during a claim stays an extra pointer.
   */
  private readonly _claims = new Map<number, PressClaim>();
  /** Further pointers that went down during a claim — their up makes no click. */
  private readonly _extraPointers = new Set<number>();
  /** Claimed pointers whose claim ended without their pointer-up (E10). */
  private readonly _spentPointers = new Set<number>();

  private _generation = 0;
  private _listening = false;
  private readonly _onActivated = (): void => {
    if (!this._deps.isAttached()) this._startDetachedLoop();
  };

  // ── tryBegin is asked twice per down (navigation + canvas) ──
  private _lastEvent: PointerEvent | null = null;
  private _lastResult = false;

  private _pressRaf = 0;
  private _detachedRaf = 0;
  private _detachedTicking = false;
  private _detachedLast = -1;
  private readonly _unsubAttach: () => void;
  private _disposed = false;

  // Bound once — no allocation per event or frame.
  private readonly _onWinPointerUp = (e: PointerEvent): void => {
    const claim = this._claims.get(e.pointerId);
    if (claim) { this._finish(claim, false); return; }
    // The canvas pointer-up (endIfOwned) normally consumes a spent id; a release
    // outside the canvas only reaches the window — forget it there too.
    this._spentPointers.delete(e.pointerId);
    this._dropExtra(e.pointerId);
  };
  private readonly _onWinPointerCancel = (e: PointerEvent): void => {
    this._onWinPointerUp(e);
  };
  private readonly _onWinPointerMove = (e: PointerEvent): void => {
    const claim = this._claims.get(e.pointerId);
    if (!claim) return;
    claim.moved = true;
    claim.moveSampleSequence = this._deps.getHoverSampleSequence();
  };
  private readonly _onBlur = (): void => { this.end('blur'); };
  private readonly _onVisibility = (): void => { if (this._doc.hidden) this.end('hidden'); };
  private readonly _onCanvasLeave = (e: PointerEvent): void => {
    const claim = this._claims.get(e.pointerId);
    if (claim) this._endPress(claim);
  };
  private readonly _onLostCapture = (e: PointerEvent): void => {
    const claim = this._claims.get(e.pointerId);
    if (claim) this._endPress(claim);
  };
  private readonly _onAttach = (attached: boolean): void => {
    if (!attached) {
      // E4: detaching ends the press immediately — WITH the minimum pulse,
      // which keeps running through the detached timer loop below (E20).
      if (this.pressing || this.claimed) this.end('gate');
      this._startDetachedLoop();
    } else {
      this._stopDetachedLoop();
    }
  };
  private readonly _pressFrame = (): void => {
    this._pressRaf = 0;
    if (this._disposed || !this._watching) return;
    this.tick();
    if (this._watching) this._pressRaf = this._frames.request(this._pressFrame);
  };
  private readonly _detachedFrame = (time: number): void => {
    this._detachedRaf = 0;
    if (this._disposed || this._deps.isAttached()) { this._detachedLast = -1; return; }
    const buttons = this._deps.sceneButtons();
    if (!buttons || buttons.eventClock || buttons.activeSize === 0) { this._detachedLast = -1; return; }
    if (this._detachedLast >= 0) {
      const dt = Math.max(0, (time - this._detachedLast) / 1000);
      this._detachedTicking = true;
      try {
        if (buttons.update(dt)) this._deps.markDirty?.();
      } finally { this._detachedTicking = false; }
    }
    if (this._disposed || this._deps.isAttached() || buttons.eventClock || buttons.activeSize === 0) { this._detachedLast = -1; return; }
    this._detachedLast = time;
    this._detachedRaf = this._frames.request(this._detachedFrame);
  };

  constructor(deps: ScenePressDeps) {
    this._deps = deps;
    this._win = deps.win ?? window;
    this._doc = deps.doc ?? document;
    this._frames = deps.frames ?? {
      request: (cb) => this._win.requestAnimationFrame(cb),
      cancel: (id) => this._win.cancelAnimationFrame(id),
    };
    // Permanent, event-driven (no per-frame cost): E4 gate on detach + E20 loop.
    this._unsubAttach = deps.onAttachChanged(this._onAttach);
    const buttons = deps.sceneButtons();
    if (buttons) buttons.onActivated = this._onActivated;
    if (!deps.isAttached()) this._startDetachedLoop();
  }

  /** True while at least one button is held by this controller. */
  get pressing(): boolean {
    for (const claim of this._claims.values()) if (claim.comp) return true;
    return false;
  }

  /** True while at least one pointer gesture belongs to a scene button. */
  get claimed(): boolean { return this._claims.size > 0; }

  /** Number of buttons held at once (one per finger on touch). */
  get pressCount(): number {
    let n = 0;
    for (const claim of this._claims.values()) if (claim.comp) n++;
    return n;
  }

  /**
   * Pointer-down hook for the navigation (`isPointerClaimed`) AND the canvas.
   * True = the pointer is claimed (a press started now, or any claim is active):
   * no gesture, no click start. Called twice per down — the second call of the
   * same event returns the first answer and casts no second ray.
   */
  tryBegin(e: PointerEvent): boolean {
    if (this._disposed) return false;
    if (e === this._lastEvent) return this._lastResult;
    this._lastEvent = e;
    this._lastResult = this._begin(e);
    return this._lastResult;
  }

  /**
   * Canvas pointer-up hook, called before the click logic. True = this pointer-up
   * belongs to a claimed gesture (or to a spent / extra pointer of one): no click.
   * Ends press and claim only for the pointer's own claim.
   */
  endIfOwned(e: PointerEvent): boolean {
    const claim = this._claims.get(e.pointerId);
    if (claim) { this._finish(claim, false); return true; }
    if (this._spentPointers.delete(e.pointerId)) return true;
    if (this.claimed || this._extraPointers.has(e.pointerId)) {
      this._dropExtra(e.pointerId);
      return true;
    }
    return false;
  }

  /**
   * Ends every press (`onPress(false)`, minimum pulse respected). Paths without a
   * terminal pointer event also end the claims and mark their pointers spent. Idempotent.
   */
  end(reason: PressEndReason): void {
    for (const claim of this._claims.values()) this._endPress(claim);
    if (!TERMINAL_WITHOUT_POINTER_EVENT.has(reason)) return;
    for (const claim of [...this._claims.values()]) this._finish(claim, true);
    // Extra fingers may never report their release either: spend them as well,
    // so no listener waits for a pointer-up that does not come.
    for (const id of this._extraPointers) this._spend(id);
    this._extraPointers.clear();
    this._stopIfIdle();
  }

  /**
   * Per-frame check while a claim is active (own frame loop): closes on the gate
   * and, for a single claim, releases when a FRESH hover shows another button or
   * nothing. With several fingers down the one hover sample belongs to none of
   * them, so held touch buttons then end only with their own finger. Allocation-free.
   */
  tick(): void {
    if (!this._watching) return;
    // Also with only extra fingers left: a closing gate (terms dialog) may swallow their pointer-up.
    if (!this._deps.gateOpen()) { this.end('gate'); return; }
    // The one hover sample belongs to a single pointer only when no other finger is down.
    if (this._claims.size !== 1 || this._extraPointers.size) return;
    const claim = this._claims.values().next().value as PressClaim;
    if (!claim.comp || !claim.moved
      || this._deps.getHoverSampleSequence() <= claim.moveSampleSequence) return;
    if (!this._deps.hoverEnabled()) return;
    const dispatcher = this._deps.getDispatcher();
    const key = dispatcher ? dispatcher.resolvePressTarget(this._deps.getHoveredNode()) : null;
    if (key !== claim.key) this._endPress(claim);
  }

  /**
   * Model change / dispose (E19): ends press and claim, then writes the false
   * flank of every momentary button that is still held or inside its minimum
   * pulse — the component goes away, nothing would release it later.
   */
  teardown(): void {
    this._generation++;
    this.end('model-cleared');
    const buttons = this._deps.sceneButtons();
    if (!buttons) return;
    for (const member of buttons.members()) {
      const m = member as { releaseForTeardown?: () => void };
      if (typeof m.releaseForTeardown !== 'function') continue;
      try { m.releaseForTeardown(); } catch (err) {
        console.error('[ScenePressController] releaseForTeardown threw:', err);
      }
    }
  }

  dispose(): void {
    if (this._disposed) return;
    this._generation++;
    this._disposed = true;
    this.end('dispose');
    this._removeListeners();
    const buttons = this._deps.sceneButtons();
    if (buttons?.onActivated === this._onActivated) buttons.onActivated = null;
    this._stopDetachedLoop();
    if (this._pressRaf) { this._frames.cancel(this._pressRaf); this._pressRaf = 0; }
    try { this._unsubAttach(); } catch { /* ignore */ }
    this._lastEvent = null;
    this._extraPointers.clear();
    this._spentPointers.clear();
  }

  // ── Internals ─────────────────────────────────────────────────────

  private _begin(e: PointerEvent): boolean {
    if (this.claimed) {
      if (this._claims.has(e.pointerId)) return true;
      // A further finger may hold its own button beside other touch claims.
      if (e.pointerType !== 'mouse' && this._onlyTouchClaims() && this._claim(e, true)) return true;
      // The press callback may have torn the model down (teardown ended every claim
      // and dropped the listeners): nothing is left this finger could belong to.
      if (this._disposed || !this.claimed) return false;
      this._extraPointers.add(e.pointerId);
      return true;
    }
    // Only a valid new down can reuse its own identifier.
    if (e.button !== 0) return false;
    if (e.pointerType !== 'mouse' && !e.isPrimary) return false;
    if (!this._deps.gateOpen()) return false;
    this._spentPointers.delete(e.pointerId);
    this._dropExtra(e.pointerId);
    return this._claim(e, false);
  }

  /** Pick, press and register one claim. `beside` = other touch claims are active. */
  private _claim(e: PointerEvent, beside: boolean): boolean {
    if (beside && (e.button !== 0 || !this._deps.gateOpen())) return false;
    const dispatcher = this._deps.getDispatcher();
    if (!dispatcher) return false;
    // A linked label wins over the button it sits on (it opened the URL before the
    // press pipeline existed): no claim, the pointer-up reaches the label click.
    if (this._deps.linkAt?.(e)) return false;
    const node = this._deps.pick(e);
    if (!node) return false;
    // A second finger on a button another finger already holds adds nothing:
    // releasing either finger must not end the other one's hold.
    if (beside) {
      const key = dispatcher.resolvePressTarget(node);
      for (const claim of this._claims.values()) if (claim.comp && claim.key === key) return false;
    }
    const generation = this._generation;
    const comp = dispatcher.pressNode(node);
    if (!comp) return false;
    if (this._disposed || generation !== this._generation) {
      try { comp.onPress?.(false); } finally {
        const base = (comp.pressKey ?? comp) as { releaseForTeardown?: () => void };
        base.releaseForTeardown?.();
      }
      return false;
    }
    this._spentPointers.delete(e.pointerId);
    this._extraPointers.delete(e.pointerId);
    this._claims.set(e.pointerId, {
      pointerId: e.pointerId,
      touch: e.pointerType !== 'mouse',
      comp,
      key: comp.pressKey ?? comp,
      moved: false,
      moveSampleSequence: this._deps.getHoverSampleSequence(),
    });
    this._addListeners();
    if (!this._pressRaf) this._pressRaf = this._frames.request(this._pressFrame);
    return true;
  }

  private _onlyTouchClaims(): boolean {
    for (const claim of this._claims.values()) if (!claim.touch) return false;
    return true;
  }

  /** End one press (minimum pulse respected); the claim lives on. Idempotent. */
  private _endPress(claim: PressClaim): void {
    const comp = claim.comp;
    if (!comp) return;
    claim.comp = null;
    claim.key = null;
    try { comp.onPress?.(false); } catch (err) {
      console.error('[ScenePressController] onPress(false) threw:', err);
    }
  }

  /** End press and claim of one pointer. `spent` = its pointer-up is still to come. */
  private _finish(claim: PressClaim, spent: boolean): void {
    this._endPress(claim);
    if (this._claims.get(claim.pointerId) !== claim) return;
    this._claims.delete(claim.pointerId);
    if (spent) this._spend(claim.pointerId);
    if (this._claims.size === 1) this._rebaseline();
    this._stopIfIdle();
  }

  /** Claims or extra fingers are down: listeners and the press loop stay. */
  private get _watching(): boolean { return this._claims.size > 0 || this._extraPointers.size > 0; }

  private _stopIfIdle(): void {
    if (this._watching) return;
    this._removeListeners();
    if (this._pressRaf) { this._frames.cancel(this._pressRaf); this._pressRaf = 0; }
  }

  /**
   * Back to one pointer: the last hover sample may belong to the finger that just
   * left. The lone claim needs its own move and a fresh hover before E6 judges it.
   */
  private _rebaseline(): void {
    if (this._claims.size !== 1 || this._extraPointers.size) return;
    const survivor = this._claims.values().next().value as PressClaim;
    survivor.moved = false;
    survivor.moveSampleSequence = this._deps.getHoverSampleSequence();
  }

  /** Forget one extra finger (unknown ids are ignored for the set, not for the idle check). */
  private _dropExtra(id: number): void {
    if (this._extraPointers.delete(id)) this._rebaseline();
    this._stopIfIdle();
  }

  /** Remember a pointer whose release is still to come; bounded, since it may never arrive. */
  private _spend(id: number): void {
    this._spentPointers.delete(id);
    this._spentPointers.add(id);
    if (this._spentPointers.size > MAX_SPENT_POINTERS) {
      this._spentPointers.delete(this._spentPointers.values().next().value as number);
    }
  }

  private _addListeners(): void {
    if (this._listening) return;
    this._listening = true;
    const w = this._win, c = this._deps.canvas;
    w.addEventListener('pointerup', this._onWinPointerUp);
    w.addEventListener('pointercancel', this._onWinPointerCancel);
    w.addEventListener('pointermove', this._onWinPointerMove);
    w.addEventListener('blur', this._onBlur);
    this._doc.addEventListener('visibilitychange', this._onVisibility);
    c.addEventListener('pointerleave', this._onCanvasLeave);
    c.addEventListener('lostpointercapture', this._onLostCapture);
  }

  private _removeListeners(): void {
    if (!this._listening) return;
    this._listening = false;
    const w = this._win, c = this._deps.canvas;
    w.removeEventListener('pointerup', this._onWinPointerUp);
    w.removeEventListener('pointercancel', this._onWinPointerCancel);
    w.removeEventListener('pointermove', this._onWinPointerMove);
    w.removeEventListener('blur', this._onBlur);
    this._doc.removeEventListener('visibilitychange', this._onVisibility);
    c.removeEventListener('pointerleave', this._onCanvasLeave);
    c.removeEventListener('lostpointercapture', this._onLostCapture);
  }

  private _startDetachedLoop(): void {
    const buttons = this._deps.sceneButtons();
    if (this._disposed || this._detachedRaf || this._detachedTicking || !buttons || buttons.eventClock || !buttons.activeSize) return;
    this._detachedLast = -1;
    this._detachedRaf = this._frames.request(this._detachedFrame);
  }

  private _stopDetachedLoop(): void {
    if (this._detachedRaf) { this._frames.cancel(this._detachedRaf); this._detachedRaf = 0; }
    this._detachedLast = -1;
  }
}

/** The viewer-shaped host `scenePressDepsFromHost` reads (structural, no viewer import). */
export interface ScenePressHost {
  on: EventEmitter<ViewerEvents>['on'];
  readonly raycastManager: {
    raycastForRVNodeDetailed(e: PointerEvent): { path: string } | null;
    readonly hoveredNode: Object3D | null;
    readonly hoverSampleSequence: number;
    readonly enabled: boolean;
  } | null;
  readonly registry: { getNode(path: string): Object3D | null | undefined } | null;
  readonly componentEventDispatcher: ScenePressDispatcher | null;
  readonly logicRunState: string;
  readonly pointerPickBlocked: boolean;
  readonly runtime: { readonly isAttached: boolean };
  readonly sceneButtonManager: ScenePressButtons;
  readonly webLabelManager?: { isLinkAt(clientX: number, clientY: number): boolean } | null;
  markRenderDirty(): void;
}

/** Builds the injected lambdas from a viewer-shaped host. Every read is lazy. */
export function scenePressDepsFromHost(host: ScenePressHost, canvas: HTMLElement): ScenePressDeps {
  return {
    canvas,
    pick: (e) => {
      const hit = host.raycastManager?.raycastForRVNodeDetailed(e);
      return hit && host.registry ? host.registry.getNode(hit.path) ?? null : null;
    },
    linkAt: (e) => host.webLabelManager?.isLinkAt(e.clientX, e.clientY) ?? false,
    getDispatcher: () => host.componentEventDispatcher,
    // plan-2738 P5: a terms dialog that holds the page also swallows the pointer-up,
    // so it closes the gate: held buttons end with their minimum pulse.
    gateOpen: () => host.logicRunState === 'active' && !host.pointerPickBlocked && host.runtime.isAttached
      && !isInteractionLocked(),
    isAttached: () => host.runtime.isAttached,
    getHoveredNode: () => host.raycastManager?.hoveredNode ?? null,
    hoverEnabled: () => !!host.raycastManager?.enabled,
    getHoverSampleSequence: () => host.raycastManager?.hoverSampleSequence ?? 0,
    onAttachChanged: (cb) => host.on('runtime-attach-changed', (d) => cb(d.attached)),
    sceneButtons: () => host.sceneButtonManager,
    markDirty: () => host.markRenderDirty(),
  };
}

/** Creates the controller for a viewer-shaped host (the one install line in the viewer). */
export function installScenePress(host: ScenePressHost, canvas: HTMLElement): ScenePressController {
  return new ScenePressController(scenePressDepsFromHost(host, canvas));
}
