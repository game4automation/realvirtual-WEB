// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-scene-button-base.ts — browser runtime counterpart of Unity's
 * `SceneButtonBase` (plan-417).
 *
 * This is the CLICK AND HOVER TARGET of a 3D scene button: in Unity the same
 * component carries the collider and `OnMouseDown`, and in the WebViewer the
 * `ComponentEventDispatcher` routes `object-clicked` / `object-hover` here. The
 * wrapper components (`PushButton3D`, `EmergencyButton3D`, `HandleSwitch3D`)
 * only configure it — they are never the event target themselves.
 *
 * Write model (plan-417 §2.5). A click is an OPERATOR interaction, so BOTH
 * flanks — the `true` on click and the timed `false` of a momentary button —
 * go through one writer of operator kind (`hmi`). Operator writers are allowed
 * through `authority: bound` (`rv-signal-store.ts` canWriteSlot), so the PLC
 * sees the full pulse in live mode; a `component`-kind writer would be rejected
 * there and the button would look dead. `liveControlled` gates only AUTONOMOUS
 * state changes (e.g. an `activeOnStart` self-click), never the operator pulse.
 *
 * Confirmed state. The base also SUBSCRIBES to its own `stateSignal`, so the
 * visual state follows the store value. After a reconnect, a force or a remote
 * echo the optics resynchronize instead of drifting on a private flag.
 *
 * Momentary press/release holds until release, with `simpleClickTime` as the
 * minimum pulse (Unity SimpleClickOff / request_release). ScenePressController
 * (src/core/rv-scene-press-controller.ts) connects pointer input. Toggle buttons switch on click
 * (pointerup), deliberately differing from Unity's OnMouseDown. Programmatic
 * and ray clicks (click/onClick) keep their timed pulse semantics.
 */

import type { Object3D } from 'three';
import type { ComponentContext, ComponentSchema, RVComponent } from './rv-component-registry';
import {
  loadSchemaFromSpec,
  registerComponent,
  removeComponentInstance,
  setComponentInstance,
} from './rv-component-registry';
import { NodeRegistry } from './rv-node-registry';
import { createSignalWriter, type SignalWriter } from './rv-signal-store';
import type { SceneButtonManager } from './rv-scene-button-manager';
import type { RVSceneButtonMoveable } from './rv-scene-button-moveable';
import { wireDisplaySignal } from './rv-signal-wiring';
import { slotWrite } from './rv-slot-io';
import { ceilEventTimeFor } from '../sim-event-facade';

/** Who caused a state change — decides whether `liveControlled` may gate it. */
export type SceneButtonClickSource = 'operator' | 'auto';

/** Browser runtime counterpart of Unity's SceneButtonBase component. */
export class RVSceneButtonBase implements RVComponent {
  static readonly schema: ComponentSchema = loadSchemaFromSpec('SceneButtonBase');

  readonly node: Object3D;
  isOwner = true;

  // Schema fields — exact Unity (camelCase) names. `moveable` is resolved from
  // its ComponentReference to the instance by resolveComponentRefs().
  moveable: RVSceneButtonMoveable | string | null = null;
  autoLight = true;
  isToggle = false;
  simpleClickTime = 0.5;

  /** Raised by the signal-binding manager while a live source owns this slot. */
  liveControlled = false;

  /**
   * plan-538 F4 — normally-closed signal: the store value is the INVERSE of the
   * pressed state (true = released). Set by a wrapper (EmergencyButton3D
   * `NormallyClosed`) before `setStateSignal()`. Default false.
   */
  invertSignal = false;

  private _ctx?: ComponentContext;
  private _manager?: SceneButtonManager;
  private _writer?: SignalWriter;
  private _stateSignal: string | null = null;
  /** Wrapper that declared `stateSignal` in SlotIO (null = none). */
  private _slotOwner: object | null = null;
  private _unsubState?: () => void;

  private _active = false;
  private _held = false;
  readonly pressKey: object = this;
  private _timerRemaining = 0;
  private _timerRunning = false;
  private _pulseEnd: number | null = null;

  pulseDeadline(now: number): number | null {
    if (!this._timerRunning) return null;
    if (this._pulseEnd === null) {
      const startMs = now * 1000, durationMs = this._timerRemaining * 1000;
      this._pulseEnd = ceilEventTimeFor(startMs + durationMs, ms => ms - startMs >= durationMs);
    }
    return this._pulseEnd;
  }

  releasePulse(now: number): boolean {
    const end = this.pulseDeadline(now);
    if (end === null || now < end) return false;
    this._timerRunning = false;
    this._timerRemaining = 0;
    this._pulseEnd = null;
    this._manager?.setActive(this, false);
    if (this._held || !this._active) return false;
    this._toggle(this._timerSource);
    return true;
  }

  leaveEventClock(now: number): void {
    if (this._pulseEnd !== null) this._timerRemaining = Math.max(0, this._pulseEnd - now);
    this._pulseEnd = null;
  }

  resetButton(): void {
    this._held = false;
    this._timerRunning = false;
    this._timerRemaining = 0;
    this._pulseEnd = null;
    this._manager?.setActive(this, false);
    this._applyActive(false, 'auto');
    this._writeState(false, 'auto');
  }
  /** Source of the click that armed the running timer — the release flank
   *  belongs to the same interaction and must be written the same way. */
  private _timerSource: SceneButtonClickSource = 'operator';

  constructor(node: Object3D) {
    this.node = node;
  }

  init(ctx: ComponentContext): void {
    this._ctx = ctx;
    this._manager = ctx.sceneButtonManager;
    this._manager?.register(this);
    const path = NodeRegistry.computeNodePath(this.node);
    // Operator kind on purpose — see the write model in the file header.
    this._writer = createSignalWriter(
      ctx.signalStore,
      `hmi:SceneButton:${path}`,
      'hmi',
      { slotContext: path },
    );
  }

  /** True while the button is pressed / latched. */
  get active(): boolean {
    return this._active;
  }

  /** True while an operator holds this momentary button. */
  get held(): boolean { return this._held; }

  /** Claim a momentary press without restarting a pending minimum pulse. */
  press(): boolean {
    if (this.isToggle) return false;
    if (this._active) {
      this._held = true;
      this._timerSource = 'operator';
      return true;
    }
    this._simpleClickOn('operator');
    this._held = this._active;
    return true;
  }

  /** Release once both the operator and the minimum pulse have finished. */
  release(): void {
    if (!this._held) return;
    this._held = false;
    if (!this._timerRunning && this._active) this._toggle(this._timerSource);
  }

  /** Model teardown cannot leave a pulse waiting for a future timer tick. */
  releaseForTeardown(): void {
    if (this.isToggle || (!this._held && !this._timerRunning)) return;
    this._held = false;
    this._timerRunning = false;
    this._timerRemaining = 0;
    this._pulseEnd = null;
    this._manager?.setActive(this, false);
    if (this._active) this._toggle('operator');
  }

  /** Component press hook, also available without a wrapper. */
  onPress(down: boolean): boolean {
    if (down) return this.press();
    this.release();
    return true;
  }

  /** Remaining hold time of a running momentary click, in seconds. */
  get timerRemaining(): number {
    if (this._timerRunning && this._manager?.eventClock && this._pulseEnd !== null)
      return Math.max(0, this._pulseEnd - this._manager.eventClock.now);
    return this._timerRunning ? this._timerRemaining : 0;
  }

  /** The resolved cap, or undefined while the reference is still raw/unresolved.
   *  Duck-typed rather than `instanceof`: the loader resolves refs per component
   *  in traversal order, so an early caller can still see the raw ComponentRef. */
  get cap(): RVSceneButtonMoveable | undefined {
    const m = this.moveable as RVSceneButtonMoveable | undefined;
    return m && typeof (m as { setLight?: unknown }).setLight === 'function' ? m : undefined;
  }

  /**
   * Wire the PLC input signal this button writes. Called by the wrapper
   * component (Unity: `SceneButtonBase.SetInputSignal`). Passing null unwires.
   * `slotOwner` is the wrapper that declared `stateSignal` in SlotIO: every
   * written flank is published to its slot too, so an unwired button can be
   * bound directly in the viewer.
   */
  setStateSignal(address: string | null, slotOwner: object | null = null): void {
    this._unsubState?.();
    this._unsubState = undefined;
    this._stateSignal = address;
    this._slotOwner = slotOwner;
    if (!address || !this._ctx) return;

    // plan-538 F4: an NC button writes its released value (true) at start, so
    // the PLC sees "OK" without a first click — before the read-back below,
    // which would otherwise take the GLB's `false` for "pressed". Not while a
    // live source owns the slot: its value stands.
    if (this.invertSignal && !this.liveControlled && this._writer) {
      this._writer.setByPath(address, !this._active);
    }

    // plan-427: BIDIRECTIONAL slot — the button writes this address on click and
    // reads it back here. `_syncFromSignal` returns early when the value already
    // matches, so a replay of the button's own last write is a pure no-op; what
    // it does buy is resynchronisation after a reset or a reconnect, where the
    // store may hold a state the optics no longer reflect.
    const store = this._ctx.signalStore;
    this._unsubState = wireDisplaySignal(store, address, (value) => {
      this._syncFromSignal(Boolean(value));
    }, undefined, this._ctx.reapply).unsubscribe;
  }

  // ── Event hooks (ComponentEventDispatcher) ───────────────────────

  /** Pointer entered / left the button — Unity `OnMouseEnter` / `OnMouseExit`. */
  onHover(hovered: boolean): void {
    const cap = this.cap;
    if (!cap) return;
    if (hovered) cap.hover();
    else cap.unhover();
  }

  /** Unity `OnMouseDown` — the operator pressed the button. */
  onClick(): void {
    this.click('operator');
  }

  /** Programmatic click (Unity `SceneButtonBase.Click()`). */
  click(source: SceneButtonClickSource = 'operator'): void {
    // `liveControlled` blocks AUTONOMOUS state changes completely — not just
    // their write. Flipping the optics while the live source keeps the signal
    // at its own value would desynchronize the button from the PLC and, for a
    // momentary button, the local "already active" guard would then swallow the
    // operator's next real click.
    if (source === 'auto' && this.liveControlled) return;
    if (this.isToggle) {
      this._toggle(source);
      return;
    }
    this._simpleClickOn(source);
  }

  // ── Light ────────────────────────────────────────────────────────

  /** Unity `SetLight` — drive the cap light from outside (lightSignal). */
  setLight(on: boolean): void {
    this.cap?.setLight(on);
  }

  // ── Per-frame timer (driven by SceneButtonManager) ───────────────

  updateButton(dt: number): boolean {
    if (this._manager?.eventClock) return false;
    if (!this._timerRunning) return false;
    this._timerRemaining -= Math.max(0, dt);
    if (this._timerRemaining > 0) return false;
    this._timerRunning = false;
    this._timerRemaining = 0;
    this._manager?.setActive(this, false);
    this._pulseEnd = null;
    // Unity SimpleClickOff → ToggleClick: the release flank of the SAME
    // interaction, hence the same source.
    if (this._held || !this._active) return false;
    this._toggle(this._timerSource);
    return true;
  }

  // ── Internals ────────────────────────────────────────────────────

  private _simpleClickOn(source: SceneButtonClickSource): void {
    // Unity parity: a re-click while the button is still held is ignored and
    // does NOT restart the timer.
    if (this._active) return;
    this._toggle(source);
    // A signal subscriber may synchronously release the accepted press.
    if (!this._active) {
      this._held = false;
      return;
    }
    this._timerRemaining = Math.max(0, this.simpleClickTime);
    this._timerSource = source;
    if (this._timerRemaining <= 0) {
      // Degenerate configuration: release on the next tick rather than never.
      this._timerRemaining = 0;
    }
    this._timerRunning = true;
    this._manager?.setActive(this, true);
    if (this._manager?.eventClock) {
      this._pulseEnd = null;
      this.pulseDeadline(this._manager.eventClock.now);
      this._manager.eventClock.wake('core.buttons');
    }
  }

  /** Unity `ToggleClick()` — flip state, animate, write the signal, light. */
  private _toggle(source: SceneButtonClickSource): void {
    const next = !this._active;
    this._applyActive(next, source);
    this._writeState(next, source);
  }

  /** Apply one state to the visuals (idempotent — also used by the signal echo). */
  private _applyActive(active: boolean, source: SceneButtonClickSource): void {
    const cap = this.cap;
    if (this._active !== active) {
      this._active = active;
      cap?.click();
    }
    // Unity ToggleClick calls Click() then Hover(): the cap keeps the hover
    // bonus while the pointer is still on the button. A self-click has no
    // pointer on it, so it settles on the plain state offset instead.
    if (source === 'operator') cap?.hover();
    else cap?.release();
    if (this.autoLight) cap?.setLight(active);
  }

  /** Write one flank of the operator pulse. Autonomous flanks respect the live gate. */
  private _writeState(value: boolean, source: SceneButtonClickSource): void {
    if (!this._stateSignal && !this._slotOwner) return;
    // Defense in depth: `click()` already refuses an autonomous change while
    // live-controlled, but the release flank of a pulse started BEFORE the gate
    // was raised still passes through here.
    if (source === 'auto' && this.liveControlled) return;
    // plan-538 F4: a normally-closed button writes the inverse of "pressed".
    // Wired: into the store as before; declared: into the SlotIO slot as well.
    slotWrite(this._slotOwner ?? this, 'stateSignal', this._stateSignal,
      this.invertSignal ? !value : value, this._writer ?? null);
  }

  /** Confirmed state from the store (own write echo, force, remote, PLC). */
  private _syncFromSignal(signalValue: boolean): void {
    const value = this.invertSignal ? !signalValue : signalValue;
    if (!value) this._held = false;
    if (this._active === value) return;
    this._active = value;
    this.cap?.setPressed(value);
    if (this.autoLight) this.cap?.setLight(value);
    // A remote/forced release also ends a pending momentary timer.
    if (!value && this._timerRunning) {
      this._pulseEnd = null;
      this._timerRunning = false;
      this._timerRemaining = 0;
      this._manager?.setActive(this, false);
    }
  }

  dispose(): void {
    this._held = false;
    this._pulseEnd = null;
    this._unsubState?.();
    this._unsubState = undefined;
    this._slotOwner = null;
    this._manager?.unregister(this);
    this._manager = undefined;
    this._writer = undefined;
    this._ctx = undefined;
    this._timerRunning = false;
    this._timerRemaining = 0;
    removeComponentInstance(this.node, this);
  }
}

registerComponent({
  type: 'SceneButtonBase',
  schema: RVSceneButtonBase.schema,
  capabilities: {
    authorable: true,
    pick: 'select',
    ui: { filter: 'Buttons', category: 'hmi', badge: '#7e57c2' },
  },
  create: (node) => new RVSceneButtonBase(node),
  afterCreate: (inst, node) => {
    setComponentInstance(node, inst);
  },
});
