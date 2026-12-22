// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-sdk-flow.ts — continuous MU/flow backend for script components
 * (plan-210 §9 phase 1b).
 *
 * `createLocalFlowBackend()` is the CONTINUOUS-kernel implementation of the
 * Tier-1 MU surface (`self.transfer/spawn/mus/currentLoad`, `mu.park/
 * release`): a self-contained MU ledger with explicit host seams.
 *
 * Semantics (mirrors `MaterialFlowSelf` continuous behavior):
 *  - `spawn()`  — mints a tracked MU (structural; the host may attach a scene
 *    node via `nodeOf`). The MU is ADDED to the ledger (`accept` semantics).
 *  - `accept(mu)` — books an externally-arriving MU into the ledger (hosts /
 *    the DES station dispatch call this on onAccept).
 *  - `transfer(mu, portId?)` — removes the MU from the ledger and calls the
 *    optional `onTransfer` seam (continuous default: the transport surface
 *    moves the part — the hand-off itself is implicit, exactly like
 *    `MaterialFlowSelf.transfer` without a DES backend).
 *  - `park/release` — the generic Tier-1 primitive (§6b survey gap):
 *    CONTINUOUS = surface halt. The ledger flags the MU (`prop.__parked`) and
 *    calls the `onPark/onRelease` seam; live hosts wire it to the transport
 *    halt (the same hold mechanism Grip uses: `RVMovingUnit.isGripped` blocks
 *    transport + sink consumption). DES = capacity slot — a parked MU keeps
 *    counting against `currentLoad` so the station's `canAccept` back-pressure
 *    holds; that contract is implemented by the DES-side backend (documented,
 *    see plan §9 phase 1b).
 *
 * The DES kernel does NOT use this backend — there the runner's MU management
 * is authoritative (runner-injected `SdkFlowBackend`).
 */

import type { Object3D } from 'three';
import type { ScriptMuRef } from './rv-script-hook';
import type { SdkFlowBackend } from './rv-sdk-self';

/** A ledger MU — a `ScriptMuRef` with a mutable prop bag. */
export interface LocalFlowMu extends ScriptMuRef {
  readonly type: string;
  readonly prop: Record<string, unknown>;
}

export interface LocalFlowBackendOptions {
  /** MU template/type name stamped on spawned MUs. Default `''`. */
  muType?: string;
  /** Seed for the MU id counter (e.g. to avoid clashes across components). */
  firstId?: number;
  /** Downstream hand-off seam (`self.transfer`). Continuous default: none. */
  onTransfer?(mu: LocalFlowMu, portId: string | null): void;
  /** Surface-halt seam (`mu.park()`) — wire to the real transport hold. */
  onPark?(mu: LocalFlowMu): void;
  /** Surface-release seam (`mu.release()`). */
  onRelease?(mu: LocalFlowMu): void;
  /** Scene-node resolver for `mu.node` (optional). */
  nodeOf?(mu: LocalFlowMu): Object3D | null;
  /** Single-successor downstream interlock (`self.downstreamOccupied()`). */
  downstreamOccupied?(): boolean;
}

/** The continuous flow backend plus its host-side ledger controls. */
export interface LocalFlowBackend extends SdkFlowBackend {
  /** Always present on the local backend (optional on the base interface). */
  park(muId: number): void;
  /** Always present on the local backend (optional on the base interface). */
  release(muId: number): void;
  /** Book an externally-arriving MU into the ledger (accept semantics). */
  accept(mu: ScriptMuRef): LocalFlowMu;
  /** The live ledger (held MUs, including parked ones). */
  readonly held: readonly LocalFlowMu[];
  /** True when the MU with `muId` is currently parked. */
  isParked(muId: number): boolean;
  /**
   * Simulation-reset coupling (plan-259 §5.2): empty the ledger and the
   * parked set WITHOUT firing the park/release seams — the engine-side holds
   * are released by their own reset path (ConnectionHoldController).
   */
  reset(): void;
  /**
   * Drop the MU with `muId` from the ledger and the parked set WITHOUT firing
   * the seams (plan-567): the MU was deleted or teleported by hand, so its flow
   * membership ends here — the engine-side hold is released by the caller.
   * Returns true when the MU was booked in this ledger.
   */
  forget(muId: number): boolean;
}

// ─── Live ledger registry (plan-567) ─────────────────────────────────────

/** Ledgers of the live script components — what a hand-removed MU is struck from. */
const liveLedgers = new Set<Pick<LocalFlowBackend, 'forget'>>();

/** Track a live ledger; returns the untrack function (call it on teardown). */
export function trackFlowLedger(ledger: Pick<LocalFlowBackend, 'forget'>): () => void {
  liveLedgers.add(ledger);
  return () => { liveLedgers.delete(ledger); };
}

/**
 * Strike the MU with `muId` from every live ledger (plan-567 SOL #1): a deleted
 * MU must not stay parked in a station, a teleported one has left the station
 * it was booked in. Returns the number of ledgers that held it.
 */
export function forgetMuInFlowLedgers(muId: number): number {
  let n = 0;
  for (const ledger of liveLedgers) if (ledger.forget(muId)) n++;
  return n;
}

/** Undo-capable forget of each local backend, keyed by the backend (engine-internal, LOP #655). */
const forgetUndoable = new WeakMap<object, (muId: number) => (() => void) | null>();

/**
 * {@link forgetMuInFlowLedgers} that returns the undo (LOP #655): the hand-move group
 * commit strikes members one by one, and a later member that throws must book the
 * earlier ones back — same ledger position, same parked flag, no seam fired. A ledger
 * without undo support (not created by {@link createLocalFlowBackend}) is only struck.
 * @internal engine-only (hand-move rollback)
 */
export function forgetMuInFlowLedgersUndoable(muId: number): () => void {
  const undos: Array<() => void> = [];
  for (const ledger of liveLedgers) {
    const forget = forgetUndoable.get(ledger);
    if (!forget) { ledger.forget(muId); continue; }
    const undo = forget(muId);
    if (undo) undos.push(undo);
  }
  return () => { for (let i = undos.length - 1; i >= 0; i--) undos[i](); };
}

export function createLocalFlowBackend(opts: LocalFlowBackendOptions = {}): LocalFlowBackend {
  const held: LocalFlowMu[] = [];
  const parked = new Set<number>();
  let nextId = opts.firstId ?? 1;

  const find = (muId: number): LocalFlowMu | undefined => held.find((m) => m.id === muId);

  const backend: LocalFlowBackend = {
    // ── SdkFlowBackend ─────────────────────────────────────────────────
    spawn(): ScriptMuRef {
      const mu: LocalFlowMu = { id: nextId++, generation: 0, type: opts.muType ?? '', prop: {} };
      held.push(mu);
      return mu;
    },
    transfer(mu: ScriptMuRef | null, portId?: string | null): void {
      if (!mu) return;
      const i = held.findIndex((m) => m.id === mu.id);
      const ledgerMu = i >= 0 ? held[i] : { ...mu, type: mu.type ?? '', prop: { ...(mu.prop ?? {}) } };
      if (i >= 0) held.splice(i, 1);
      parked.delete(mu.id);
      opts.onTransfer?.(ledgerMu, portId ?? null);
    },
    mus(): readonly ScriptMuRef[] {
      return held;
    },
    currentLoad(): number {
      return held.length;
    },
    downstreamOccupied: opts.downstreamOccupied,
    park(muId: number): void {
      if (parked.has(muId)) return;
      parked.add(muId);
      const mu = find(muId);
      if (mu) {
        mu.prop['__parked'] = true;
        opts.onPark?.(mu);
      }
    },
    release(muId: number): void {
      if (!parked.delete(muId)) return;
      const mu = find(muId);
      if (mu) {
        mu.prop['__parked'] = false;
        opts.onRelease?.(mu);
      }
    },
    muNode(muId: number): Object3D | null {
      const mu = find(muId);
      return mu ? (opts.nodeOf?.(mu) ?? null) : null;
    },

    // ── Ledger controls (host side) ─────────────────────────────────────
    accept(mu: ScriptMuRef): LocalFlowMu {
      const existing = find(mu.id);
      if (existing) return existing;
      const ledgerMu: LocalFlowMu = { ...mu, type: mu.type ?? '', prop: { ...(mu.prop ?? {}) } };
      held.push(ledgerMu);
      return ledgerMu;
    },
    get held(): readonly LocalFlowMu[] {
      return held;
    },
    isParked(muId: number): boolean {
      return parked.has(muId);
    },
    reset(): void {
      held.length = 0;
      parked.clear();
    },
    forget(muId: number): boolean {
      const i = held.findIndex((m) => m.id === muId);
      const wasParked = parked.delete(muId);
      if (i >= 0) held.splice(i, 1);
      return i >= 0 || wasParked;
    },
  };
  forgetUndoable.set(backend, (muId) => {
    const i = held.findIndex((m) => m.id === muId);
    const entry = i >= 0 ? held[i] : null;
    const wasParked = parked.has(muId);
    if (!backend.forget(muId)) return null;
    return () => {
      if (entry && !find(muId)) held.splice(Math.min(i, held.length), 0, entry);
      if (wasParked) parked.add(muId);
    };
  });
  return backend;
}
