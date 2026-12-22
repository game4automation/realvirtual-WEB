// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * Transport-link helpers — encapsulate a transport asset's snap connections and
 * the Occupied-interlock signal convention (per-port `@<id>`, else root).
 *
 * Behaviors never build signal names by hand again: they ask a `TransportLink`
 * for `occupied()` / `upstreamWaiting()` / `setOccupied()`. Under the hood
 * everything stays signal-backed (Standalone/Live/Direct).
 *
 * Separation of concerns: this module is topology + signal-name ADDRESSING of
 * the interlock. Occupancy DETECTION (is a good physically on the belt) lives in
 * `_shared/surface-occupancy.ts`; the surface-based PUBLICATION of
 * `Flow.Occupied` stays in the behavior, not here.
 */
import { Vector3, type Object3D } from 'three';
import type { RVSink } from '../../core/engine/rv-sink';
import type { RVBindContext, SignalOpts } from '../../core/behavior-runtime';
import { findOutputPairings, listOwnSnaps, type OutputPairing, type PortConnection } from './snap-graph-helpers';
import { RVTransportSurface } from '../../core/engine/rv-transport-surface';

/**
 * SSOT for the type-neutral downstream-occupancy interlock signal. This is the
 * generic material-flow back-pressure signal — NOT conveyor-specific (turntables
 * and sinks publish/read it too). Every internal user (makeLink,
 * createDownstreamInterlock, material-flow-self's makeLinkLike) addresses through
 * THIS constant; no module hand-builds the literal `'Flow.Occupied'`.
 */
export const FLOW_OCCUPIED = 'Flow.Occupied';

/**
 * Build the fully-qualified (`/`-prefixed) per-root Occupied interlock SYMBOL for
 * a partner LayoutObject root. The leading `/` is the "already-qualified" marker
 * (scopeSignalName strips it, never re-prefixes); the root name and the
 * `Flow.Occupied` token are joined by the SAME `.`-separator the dot-symbol
 * convention uses (`/RollConveyor-1m.Flow.Occupied`).
 *
 * SSOT for the interlock symbol: makeLink, createDownstreamInterlock AND
 * material-flow-self's makeLinkLike ALL address through this — no module
 * hand-builds the `/${root}.${FLOW_OCCUPIED}` literal, so producer and consumer
 * can never diverge on the separator (a silent self-deadlock otherwise).
 */
export function flowOccupiedRootSignal(rootName: string): string {
  return `/${rootName}.${FLOW_OCCUPIED}`;
}

export interface TransportLink {
  /** Stable snap id on my side (Object3D.uuid). */
  readonly mySnapId: string;
  /** Stable snap id on the partner side (== Plan-194 Port.id). */
  readonly partnerSnapId: string;
  /** Partner LayoutObject root. */
  readonly partnerRoot: Object3D;
  /** Forward-compat to Plan-194 Port: the partner's MaterialFlowInstance.
   *  Always null today (signal path); Plan 194 fills it for the DES handshake. */
  readonly partnerComponent: unknown | null;

  /** true = downstream cannot accept: partner per-port Occupied (key = partnerSnapId),
   *  else its root Occupied, is explicitly true. */
  occupied(): boolean;
  /** true = a part waits on the connected upstream side (its root Occupied === true). */
  upstreamWaiting(): boolean;
  /** Publishes my per-port Occupied for exactly this connection (key = mySnapId). */
  setOccupied(v: boolean): void;
}

function makeLink(rv: RVBindContext, mySnapId: string, partnerSnapId: string, partnerRoot: Object3D): TransportLink {
  const partnerRootSig = flowOccupiedRootSignal(partnerRoot.name);
  return {
    mySnapId, partnerSnapId, partnerRoot,
    partnerComponent: null,    // Plan 194 fills this for the DES handshake
    occupied() {
      const perPort = `${partnerRootSig}@${partnerSnapId}`;
      const name = rv.signals.get(perPort) !== undefined ? perPort : partnerRootSig;
      return rv.signals.get<boolean>(name) === true;
    },
    upstreamWaiting() {
      return rv.signals.get<boolean>(partnerRootSig) === true;
    },
    setOccupied(v: boolean) {
      rv.signals.set(`${FLOW_OCCUPIED}@${mySnapId}`, v);
    },
  };
}

/** All downstream connections (flow 'out'), fresh from the snap graph. */
export function outputLinks(rv: RVBindContext): TransportLink[] {
  return findOutputPairings(rv.viewer, rv.root).map((p: OutputPairing) =>
    makeLink(rv, p.snap.id, p.pairedSnap.id, p.ownerRoot));
}

/** The single downstream connection (Conveyor convenience). null at end of line. */
export function outputLink(rv: RVBindContext): TransportLink | null {
  return outputLinks(rv)[0] ?? null;
}

/** Link from a direction-classified turntable port connection. */
export function linkOf(rv: RVBindContext, conn: PortConnection): TransportLink {
  return makeLink(rv, conn.snap.id, conn.pairedSnap.id, conn.ownerRoot);
}

/** Stable snap ids of ALL own ports (paired and unpaired) — mirror of
 *  listOwnSnaps, for the turntable's initial up-front per-port block. */
export function portIds(rv: RVBindContext): string[] {
  return listOwnSnaps(rv.viewer, rv.root).map(s => s.id);
}

/** MY per-port Occupied signal for one own snap (`Flow.Occupied@<snapId>`, instance scope). */
export function portOccupiedSignal(snapId: string): string {
  return `${FLOW_OCCUPIED}@${snapId}`;
}

/** Stable ids of my own INPUT snaps (flow 'in'); null while there are none. */
export function inputPortIds(rv: InterlockHost): string[] | null {
  const ids: string[] = [];
  for (const s of listOwnSnaps(rv.viewer as { getPlugin?(id: string): unknown }, rv.root)) {
    if (s.flow === 'in') ids.push(s.id);
  }
  return ids.length > 0 ? ids : null;
}

/** A `signal`-declarer (subset of rv / self): registers one signal by name. */
type SignalDeclarer = (name: string, opts: SignalOpts) => void;

/** Registers the public 4-signal contract via any declarer (rv.signal or self.signal). */
export function declareFlowSignalsWith(signal: SignalDeclarer): void {
  signal('Flow.Run',       { type: 'PLCInputBool',  initialValue: true });
  signal('Flow.Occupied',  { type: 'PLCOutputBool', initialValue: false });
  signal('Flow.Running',   { type: 'PLCOutputBool', initialValue: false });
  signal('Flow.PartCount', { type: 'PLCOutputInt',  initialValue: 0 });
}

/** Registers the public 4-signal contract (instance-scoped). */
export function declareFlowSignals(rv: RVBindContext): void {
  declareFlowSignalsWith((n, o) => rv.signal(n, o));
}

/** Minimal interlock host — satisfied by both `rv` and the material-flow `self`. */
export interface InterlockHost {
  readonly viewer: unknown;
  readonly root: Object3D;
  readonly signals: { get<T = unknown>(name: string): T };
}

/** How far (m) an output snap may lie outside a sink's box and still discharge into it. */
const SINK_TOLERANCE_M = 0.001;

/**
 * Downstream interlock for the hot path (Conveyor). Build once in setup().
 *
 * The snap-pairing resolution + interlock signal NAMES are memoized per
 * transport tick (`RVTransportSurface.currentTickId`): Conveyor evaluates the
 * interlock twice per tick (`shouldFlow` + `conveyorStat`), and pairings only
 * change on snap connect/disconnect. The signal VALUES are read fresh on every
 * call — occupancy can flip between two reads of the same tick (and tests tick
 * behaviors without a transport manager advancing the tick id).
 * `sinkAtOutput` lets continuous conveyors discharge through an unpaired output
 * inside an unconditional sink's world AABB. Other callers keep snap-only semantics.
 */
export function createDownstreamInterlock(
  rv: InterlockHost,
  options: { sinkAtOutput?: boolean } = {},
): { occupied(): boolean } {
  let memoTickId = Number.NEGATIVE_INFINITY;
  let memoHasPairing = false;
  let memoRootSig = '';
  let memoPerPort = '';
  const outputPosition = new Vector3();
  // Continuous Conveyor opt-in only. Use the real consumer volume, not a
  // nearest-node/radius guess. Paired successors always retain precedence.
  const sinkAcceptsOutput = (): boolean => {
    if (!options.sinkAtOutput) return false;
    const sinks = (rv.viewer as { transportManager?: { sinks: readonly RVSink[] } | null }).transportManager?.sinks;
    if (!sinks?.length) return false;
    for (const port of listOwnSnaps(rv.viewer as { getPlugin?(id: string): unknown }, rv.root)) {
      if (port.flow !== 'out' || port.pairedSnapId) continue;
      port.object3D.getWorldPosition(outputPosition);
      for (const sink of sinks) {
        // No MU is supplied by this interlock: only unconditional acceptance
        // is safe. A tag-filtered sink must use an explicit connection instead.
        if (!sink.isOwner || !sink.DeleteMus || sink.DeleteOnlyTag) continue;
        // 1 mm tolerance: a sink set down at transport height (box bottom 0.5 m) must take a
        // lane whose output snap the placement puts a few hundredths of a mm lower.
        const { min, max } = sink.aabb, e = SINK_TOLERANCE_M;
        if (outputPosition.x >= min.x - e && outputPosition.x <= max.x + e
          && outputPosition.y >= min.y - e && outputPosition.y <= max.y + e
          && outputPosition.z >= min.z - e && outputPosition.z <= max.z + e) return true;
      }
    }
    return false;
  };
  return {
    occupied(): boolean {
      const tickId = RVTransportSurface.currentTickId;
      if (tickId !== memoTickId) {
        memoTickId = tickId;
        // Inline scan instead of findOutputPairings().map(): take the first out
        // pairing; no successor → blocked.
        const pairing = findOutputPairings(rv.viewer as { getPlugin?(id: string): unknown }, rv.root)[0];   // small/no alloc; 1-4 snaps
        memoHasPairing = !!pairing;
        if (pairing) {
          memoRootSig = flowOccupiedRootSignal(pairing.ownerRoot.name);
          memoPerPort = `${memoRootSig}@${pairing.pairedSnap.id}`;
        }
      }
      if (!memoHasPairing) return !sinkAcceptsOutput();
      // Per-port-then-root, always freshly read.
      const name = rv.signals.get(memoPerPort) !== undefined ? memoPerPort : memoRootSig;
      return rv.signals.get<boolean>(name) === true;
    },
  };
}
