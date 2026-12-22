// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * Conveyor — a zone-accumulation belt (one part per zone).
 *
 * The rule, in one sentence: the belt RUNS, unless a part is sitting at its exit
 * sensor AND the next zone downstream is still full — then it STOPS so parts queue
 * up instead of crashing together. (This is "ZPA" — Zoned Part Accumulation.)
 * A zone that is handing its own part on is not "full": a released head pulls the
 * whole occupied queue behind it along in the same step (block move), in both modes.
 *
 * Like every material-flow component this ONE definition runs two ways:
 *   • Continuous — 60 Hz physics: the belt surface slides the part, the sensor
 *     fires on overlap, `continuous.fixedUpdate` jogs the belt.
 *   • DES — events: `des.onAccept` schedules the part's arrival after its transit
 *     time (length / speed) and the handshake hands it downstream.
 * The shared decision (`zoneMayRun`, exported through `logic`) is written once and
 * used by both: per tick in continuous, per hand-over event in DES.
 *
 * DES capacity follows the belt: floor(belt length / (PartLength + PartGap)), at
 * least 1. A belt that holds one part is the single-zone model above; a longer
 * belt queues its parts one behind the other and hands them on in order — that
 * part lives in `_shared/conveyor-lane.ts`. The continuous mode is unaffected.
 *
 * How to read this file: SIGNALS (the PLC contract) → the `logic` functions (the
 * shared brain) → the `def` object (schema, signals, state, setup, continuous, des).
 *
 * The Transport drive carries a `Drive_Simple` model (added in setup via
 * `self.addComponent`): its standard control/feedback signals live in the
 * component's `Signals` folder and mirror the real belt state every tick.
 *
 * Full authoring guide: doc-behavior-modelling.md
 */

import type { SignalValue } from '../interfaces/base-industrial-interface';
import type { BindContextDrive } from '../core/behavior-runtime';
import { captureConveyor, restoreConveyor, validateConveyor } from './_shared/conveyor-snapshot';
import {
  defineLibraryComponent,
  createTransitTimer,
  POSE_ALIGN_TOLERANCE_M,
  type RV,
  type TransitTimer,
  type PoseProjection,
} from './_shared/behavior-kit';
import type { AcceptContext, Port } from '../core/material-flow/material-flow-self';
import { reportProblem, clearProblem } from '../core/hmi/problems-store';
import { isDesRestoring } from '../core/material-flow/des-restore-guard';
import { isSurfaceOccupiedByOwner } from './_shared/surface-occupancy';
import { createDownstreamInterlock, inputPortIds, portOccupiedSignal } from './_shared/transport-links';
import { behaviorWaitEdges } from '../core/diagnostics/rv-behavior-wait-sources';
import { findOutputPairings } from './_shared/snap-graph-helpers';
// The DES lane (several parts on one belt) loads with the DES runner; only a DES run reaches it.
import { conveyorLane } from './_shared/conveyor-lane-seam';
import type { LaneEntry } from './_shared/conveyor-lane';

// Public 4-signal material-flow contract — auto-declared (by createSelf) as
// `Flow.<key>` (signalNamespace: 'Flow') and exposed as typed `self.sig.<key>`
// accessors. The namespace is type-neutral (`Flow`, not `Conveyor`) because
// turntables and sinks publish/read the SAME interop signals to join the line.
const SIGNALS = {
  Run:       'PLCInputBool',
  Occupied:  'PLCOutputBool',
  Running:   'PLCOutputBool',
  PartCount: 'PLCOutputInt',
} as const;

// Local state slot (type-inferred from `state`). `belt`/`sensor` are resolved
// path-agnostically in setup() (the finders work on BOTH the continuous and DES
// paths) and stored here.
export interface ConveyorLocal {
  belt: RV.Node | null;
  sensor: RV.Node | null;
  beltHandle: RV.BeltHandle | null;
  commandedDrive: BindContextDrive | null;
  interlock: { occupied(): boolean } | null;
  partAtSensor: boolean;
  partCount: number;
  blockedMUs: RV.MU[];
  blockedTarget: Port | null;
  /** Resolved DES transit-timing model (speed/length/transitTime + entry/exit tween). */
  timer: TransitTimer | null;
  /** MUs currently in transit → their DES arrival event id (cancel-on-reset). */
  transitMUs: Map<number, number>;
  /** plan-645 L7: the DES `Flow.Run` edge subscription exists for this bind (once per self). */
  runWakeSubscribed: boolean;
  /** Last seen `Flow.Run` value (edge detection). */
  runWasOn: boolean;
  /** Re-entrancy guard of {@link wakeOnRun}: a nested wake is a no-op. */
  waking: boolean;
  /** DES capacity from belt length, PartLength and PartGap (1 = single zone). */
  slots: number;
  /** DES accumulation lane: the parts on the belt in FIFO order (only when `slots` > 1). */
  lane: LaneEntry[];
  /** Continuous: my input snap ids, whose per-port `Flow.Occupied@<id>` carries the entry gate. */
  entryIds: string[] | null;
}
export type ConveyorSelf = RV.Self<ConveyorLocal, typeof SIGNALS>;

// ── ZPA rule (shared: continuous + DES) — the ONE source of truth ──
/** Plain inputs of the zone decision; the same in both kernels. */
export interface ZoneInputs {
  /** `Flow.Run` of this zone. */
  run: boolean;
  /** A part stands at this zone's exit sensor (the local discharge trigger). */
  partAtSensor: boolean;
  /** The next zone holds a part (or nothing downstream can take one). */
  successorOccupied: boolean;
  /** The next zone hands its own part on in this step (block move). */
  successorReleasing: boolean;
}
/** A zone blocks its entry while it holds a part it is NOT handing on. */
export function zoneBlocksEntry(occupied: boolean, releasing: boolean): boolean {
  return occupied && !releasing;
}
/**
 * May this zone run / hand its part over? It runs unless a part sits at its sensor AND
 * the next zone blocks its entry. Continuous: evaluated every tick; DES: at the hand-over
 * event, where the successor's release is the event itself (`successorReleasing` false,
 * `successorOccupied` = it cannot accept now).
 */
export function zoneMayRun(z: ZoneInputs): boolean {
  return z.run && !(z.partAtSensor && zoneBlocksEntry(z.successorOccupied, z.successorReleasing));
}
// Continuous: the successor folds its own release into its per-port entry signal
// (`zoneBlocksEntry`, published in fixedUpdate), so the interlock already reads
// "blocks entry"; a successor without that signal (Sink) reads its root Occupied.
// partAtSensor is the LOCAL discharge trigger — NOT the published Flow.Occupied.
function shouldFlow(self: ConveyorSelf): boolean {
  const l = self.local;
  return zoneMayRun({
    run: self.sig.Run.get(), partAtSensor: l.partAtSensor,
    successorOccupied: l.interlock?.occupied() ?? true, successorReleasing: false,
  });
}
// Continuous: publish my entry gate on every input port — occupied and not handing
// my own part on (running with the part at the exit sensor = releasing).
function publishEntry(self: ConveyorSelf, occupied: boolean, moving: boolean): void {
  const l = self.local;
  if (l.entryIds === null) l.entryIds = inputPortIds(self);
  if (l.entryIds === null) return;
  const blocks = zoneBlocksEntry(occupied, moving && l.partAtSensor);
  for (const id of l.entryIds) self.signals.set(portOccupiedSignal(id), blocks);
}
function onPartAtSensor(self: ConveyorSelf, present: boolean): void {
  const l = self.local;
  if (present && !l.partAtSensor) self.sig.PartCount.set(++l.partCount);
  l.partAtSensor = present;
}
function tryRelease(self: ConveyorSelf, mu: RV.MU): boolean {
  // ZPA release: hand off only when the belt runs AND the downstream can accept.
  // Otherwise park the part on the belt and retry on onDownstreamReady / run-signal.
  const out = self.outputs()[0];
  const run = self.sig.Run.get();
  // The shared zone rule with the part at the exit. DES frees the successor in the
  // event it hands on, so "cannot accept now" is the whole successor state.
  if (zoneMayRun({ run, partAtSensor: true,
    successorOccupied: !run || !self.downstreamCanAccept(mu, out), successorReleasing: false })) {
    // Out of the lane BEFORE the transfer: the freed slot can pull the next part
    // in from upstream within the same call, and that part must see the new order.
    const queued = conveyorLane().laneRemove(self.local, mu);
    self.transfer(mu, out);
    self.local.partAtSensor = false;
    self.local.blockedTarget = null;
    if (queued) conveyorLane().laneAdvance(self); // the parts parked behind move up one slot
    return true;
  }
  conveyorLane().parkInOrder(self.local, mu); // a lane part keeps its place; otherwise the end of the list
  self.local.blockedTarget = out ?? null;
  return false;
}
// With several parts on the belt only the one standing at the exit is handed on
// (FIFO); the parts behind it move up by themselves once it has left.
function releaseParkedHead(self: ConveyorSelf): void {
  const head = conveyorLane().parkedHead(self);
  if (!head) return;
  self.local.blockedMUs.shift();
  tryRelease(self, head);
}
// plan-645 L7 — Flow.Run false→true in DES releases what the stopped belt parked.
// Bounded: the list is detached (work list = the parked MUs at this moment), each
// MU gets at most ONE try, the first refusal ends the pass and the refused MU and
// everything behind it go back in their order (FIFO). A nested wake (a transfer
// that re-enters) is a no-op. Every parked MU is kept: `self.mus` is not
// authoritative for every DES holder (a PalletYard input conveyor parks MUs that
// are not in its adapter view; plan-645 regression fix, 2026-10-21).
function wakeOnRun(self: ConveyorSelf): void {
  const l = self.local;
  if (l.waking || l.blockedMUs.length === 0 || !self.sig.Run.get()) return;
  l.waking = true;
  try {
    if (conveyorLane().laneActive(l)) {
      releaseParkedHead(self);               // several parts on the belt: the head only
    } else {
      const work = l.blockedMUs.splice(0);
      for (let i = 0; i < work.length; i++) {
        if (!tryRelease(self, work[i])) {      // refused → pushed back once by tryRelease
          for (let j = i + 1; j < work.length; j++) l.blockedMUs.push(work[j]);
          break;
        }
      }
    }
  } finally {
    l.waking = false;
  }
  conveyorStat(self, false);
}
function onRunChanged(self: ConveyorSelf, value: SignalValue): void {
  const on = !!value;
  const edge = on && !self.local.runWasOn;
  self.local.runWasOn = on;
  if (!edge) return;
  // plan-2059 phase 8: a Run value written by a restore is restored state, not an edge. The
  // restored blocked list and queue already are the uninterrupted run; a catch-up wake would
  // add one extra release attempt (blockedCount, utilization) that the uninterrupted run never made.
  if (isDesRestoring()) return;
  wakeOnRun(self);
}

// Canonical utilization category (shared: continuous + DES). Blocked = a part sits at
// the exit and the downstream zone is full (DES: parked in blockedMUs; continuous: the
// interlock is occupied). Working = a part is on the belt (in transit, at the sensor,
// or overlapping the surface). Empty = no part. Reported via self.statState so the
// continuous StateStatistics AND the DES component both capture it (de-duped).
function conveyorStat(self: ConveyorSelf, occ: boolean): void {
  const l = self.local;
  const blocked = l.blockedMUs.length > 0 || (l.partAtSensor && (l.interlock?.occupied() ?? false));
  const hasPart = blocked || l.partAtSensor || l.transitMUs.size > 0 || occ;
  self.statState(blocked ? 'Blocked' : hasPart ? 'Working' : 'Empty');
}

// ── Pose take-over (plan-631, DES only) ──
// Problems id of a refused pose hand-over — one entry per conveyor, re-reported
// (not appended) while the cause persists, cleared by the next good take-over.
function poseProblemId(self: ConveyorSelf): string {
  return `transfer-pose-off-belt:${self.root.name}`;
}
const mm = (m: number): string => (m * 1000).toFixed(1);
function reportPoseOffBelt(self: ConveyorSelf, p: PoseProjection): void {
  const tol = mm(POSE_ALIGN_TOLERANCE_M);
  reportProblem({
    id: poseProblemId(self),
    severity: 'warning',
    code: 'transfer-pose-off-belt',
    title: `Hand-over pose is off the belt of '${self.root.name}'`,
    detail:
      `reason ${p.reason}; actual: along ${mm(p.along)} mm, lateral ${mm(p.lateral)} mm, ` +
      `height ${mm(p.height)} mm (MU underside − roller top ${p.rollerTop.toFixed(4)} m); ` +
      `expected: along ${mm(-p.bug)}…${mm(p.lengthM - p.bug)} mm, lateral 0, height 0 (±${tol} mm each)`,
    nodePath: self.root.name,
  });
}

const def = {
  type: 'Conveyor' as const,
  carriesToPlacementRoot: true,
  authorable: true,
  kind: 'conveyor' as const,
  description: 'Straight conveyor that transports parts along its length.',
  mcpDocs:
    'Straight transport conveyor. Material flows along its local +Z: input snap ' +
    'Snap-ZN-convroll (-Z end), output snap Snap-ZP-convroll (+Z end). Chain a run by ' +
    'snap-attaching the next conveyor to the previous output (Snap-ZP-convroll). For a 90° ' +
    'turn, insert a Turntable. Speed comes from the embedded Transport Drive (TargetSpeed); ' +
    'the central drive-speed override scales it. DES capacity = floor(belt length / ' +
    '(PartLength + PartGap)), at least 1 (both in mm; PartLength 0 = one part per belt): ' +
    'parts queue one behind the other and leave in order.',
  models: [],
  // No DES timing fields: the transit timing is derived from the real belt
  // geometry (length) and the Transport Drive's TargetSpeed (speed). See
  // _shared/transit-timing.ts. The two DES fields below size the accumulation:
  // capacity = floor(belt length / (PartLength + PartGap)), at least 1.
  schema: {
    /** Length of one part along the flow, used for the DES capacity. 0 = one part per belt.
     *  DEMO: default 0 (Thomas 2026-11-19): our conveyors run zone control, one pallet per belt, in the
     *  continuous simulation; DES must match it. A value > 0 switches the queue on for that conveyor. */
    PartLength: { type: 'number' as const, default: 0, unit: 'mm', min: 0, scope: 'des' as const },
    /** Free distance kept between two queued parts. */
    PartGap:    { type: 'number' as const, default: 50, unit: 'mm', min: 0, scope: 'des' as const },
  },
  // DES capacity (the runner's MaxCapacity) — read after setup resolved the belt.
  // Published as prop.MaxCapacity too: a re-seed of the properties from rv_extras
  // during a run (planning parameters) re-applies prop.MaxCapacity, and without it
  // would shrink a belt holding two parts back to 1 and throw.
  capacity(self: ConveyorSelf): number {
    self.local.slots = conveyorLane().conveyorSlots(self);
    self.prop.MaxCapacity = self.local.slots;
    return self.local.slots;
  },

  // Type-neutral interop signals — auto-declared as `Flow.<key>` + typed self.sig.
  signalNamespace: 'Flow' as const,
  signals: SIGNALS,

  // Per-instance state slot (type-inferred). Used by BOTH the continuous shim and
  // the DES model-load binding so a directly-created self gets its local fields.
  state: (): ConveyorLocal => ({
    belt: null, sensor: null, beltHandle: null, commandedDrive: null, interlock: null,
    partAtSensor: false, partCount: 0, blockedMUs: [], blockedTarget: null, timer: null, transitMUs: new Map(),
    runWakeSubscribed: false, runWasOn: false, waking: false,
    slots: 1, lane: [], entryIds: null,
  }),

  // `logic` methods take the self first (material-flow convention); the zone rule ignores it.
  logic: {
    shouldFlow, onPartAtSensor,
    zoneMayRun: (_self: ConveyorSelf, z: ZoneInputs): boolean => zoneMayRun(z),
  },

  // Runs once for continuous AND DES: resolve nodes, add components, wire signals.
  setup(self: ConveyorSelf): void {
    const l = self.local;
    l.belt = self.find('transport');
    l.sensor = self.find('sensor');
    if (!l.belt || !l.sensor) return self.disable('missing Transport-*/Sensor-* node');
    self.registerWaitSource({ id: `conveyor:${self.root.uuid}`, edges: () => {
      if (self.disabled || !self.sig.Run.get()) return [];
      if (self.mode === 'des') {
        if (l.blockedMUs.length === 0) return [];
        const out = l.blockedTarget;
        return behaviorWaitEdges(self, out?.ownerRoot ?? null,
          out?.id ?? `output:${self.root.uuid}`, 'conveyor-interlock');
      }
      if (!l.partAtSensor || !(l.interlock?.occupied() ?? true)) return [];
      const out = findOutputPairings(self.viewer as { getPlugin?(id: string): unknown }, self.root)[0];
      return behaviorWaitEdges(self, out?.ownerRoot ?? null,
        out?.pairedSnap.id ?? `output:${self.root.uuid}`, 'conveyor-interlock');
    } });

    l.partAtSensor = false;
    l.blockedMUs.length = 0;
    l.blockedTarget = null;
    l.transitMUs.clear();
    l.lane.length = 0;

    // The belt runs unless told to stop (a live CONNECT source owns Run when bound).
    if (!self.isWired) self.sig.Run.set(true);
    self.stamp('ConveyorBehavior', { Belt: l.belt.name, Sensor: l.sensor.name });

    // AddComponent (Unity-style): attach a Drive_Simple to the belt and create +
    // wire its control signals — visibly. A PLC binds Transport.Forward/Backward to
    // drive the belt (see the isWired guard); the drive's other standard slots
    // auto-provision under the belt node.
    self.addComponent(l.belt, 'Drive_Simple', {
      Forward:  self.addSignal(l.belt, 'Transport.Forward',  'PLCOutputBool'),
      Backward: self.addSignal(l.belt, 'Transport.Backward', 'PLCOutputBool'),
    });

    // DES transit timing: speed from the Transport drive, length from the belt geometry.
    l.timer = createTransitTimer(self, l.belt);
    // plan-645 L7: DES releases parked MUs on a Run edge. Subscribed once per
    // bind (setup re-runs on every start; the bind context drops it on unbind).
    l.runWasOn = !!self.sig.Run.get();
    if (self.mode === 'des' && !l.runWakeSubscribed) {
      l.runWakeSubscribed = true;
      self.signals.on('Flow.Run', (v) => onRunChanged(self, v));
    }
    self.contextMenu(l.belt, [
      { id: 'run',  label: 'Run',  action: () => self.sig.Run.set(true) },
      { id: 'stop', label: 'Stop', danger: true, dividerBefore: true,
        action: () => self.sig.Run.set(false) },
    ]);
  },

  reset(self: ConveyorSelf): void {
    const l = self.local;
    l.partAtSensor = false;
    l.partCount = 0;
    l.blockedMUs.length = 0;
    l.blockedTarget = null;
    l.transitMUs.clear();
    l.lane.length = 0;
    self.sig.PartCount.set(0);
    self.sig.Occupied.set(false);
    self.sig.Running.set(false);
    // Only a continuous zone publishes its entry gate (DES leaves the store untouched).
    if (self.mode !== 'des' && l.entryIds) for (const id of l.entryIds) self.signals.set(portOccupiedSignal(id), false);
  },
  start(self: ConveyorSelf): void {
    if (!self.isWired) self.sig.Run.set(true);
  },

  continuous: {
    setup(self: ConveyorSelf): void {
      const l = self.local;
      l.beltHandle = self.attachBelt(l.belt!);
      l.entryIds = inputPortIds(self);
      l.interlock = createDownstreamInterlock(self, { sinkAtOutput: true });
      self.onSensorChanged(l.sensor!, (occupied) => onPartAtSensor(self, occupied));
    },
    fixedUpdate(self: ConveyorSelf): void {
      const l = self.local;
      if (self.isWired) return;          // an interface controls the belt → stay silent
      const occ = isSurfaceOccupiedByOwner(self.viewer, l.belt!);
      self.sig.Occupied.set(occ);
      const moving = shouldFlow(self);
      self.sig.Running.set(moving);
      publishEntry(self, occ, moving);
      l.commandedDrive ??= self.drive(l.belt!);
      l.beltHandle!.run(moving);
      conveyorStat(self, occ); // utilization: Working / Blocked / Empty (de-duped)
    },
    teardown(self: ConveyorSelf): void {
      const l = self.local;
      const drive = l.commandedDrive;
      l.commandedDrive = null;
      // Release only our autonomous command; a live interface retains authority.
      if (!drive || self.isWired) return;
      drive.jogForward = false;
      drive.jogBackward = false;
      drive.stop();
    },
  },

  des: {
    arrivalAt: { hook: 'Arrival' as const },
    // plan-631: canAccept/onAccept honour ctx.acceptPose (take-over where the MU
    // was set down). Without a pose both hooks run exactly the legacy path.
    acceptsPose: true,
    // Capacity stays the runner's global MaxCapacity check (F4); a belt that
    // queues several parts adds the physical check (the stacked parts must fit).
    // A pose hand-over is additionally checked for plausibility BEFORE the owner
    // changes (F3): off the belt → refuse, report, the current owner keeps the MU.
    canAccept(self: ConveyorSelf, mu: RV.MU, _port?: RV.Port, ctx?: AcceptContext): boolean {
      if (!conveyorLane().laneHasRoom(self, mu)) return false;
      const pose = ctx?.acceptPose;
      if (!pose) return true;
      const p = self.local.timer!.fromPose(mu, pose);
      if (p.ok) return true;
      reportPoseOffBelt(self, p);
      return false;
    },
    // Accept = enter transit. Schedule the arrival at the discharge point (the
    // belt exit) after the full-belt transit time of SIM time (NOT an immediate
    // release), and attach a straight entry→exit position tween. The runner's
    // canAccept already enforces MaxCapacity, so returning true here accepts the
    // MU into transit. With a take-over pose the transit starts AT the pose:
    // remaining time (L − s)/v, tween pose → exit. A belt with capacity > 1 hands
    // the part to the lane instead: it travels to its slot behind the parts ahead.
    onAccept(self: ConveyorSelf, mu: RV.MU, _port?: RV.Port, ctx?: AcceptContext): boolean {
      const l = self.local;
      const pose = ctx?.acceptPose;
      if (pose) {
        const p = l.timer!.fromPose(mu, pose, { commit: true });
        if (!p.ok) { reportPoseOffBelt(self, p); return false; }
        clearProblem(poseProblemId(self));
        if (!conveyorLane().laneAccept(self, mu, { s: p.s, position: pose.position })) {
          l.transitMUs.set(mu.id, self.in(p.remaining, 'Arrival', mu, p.tween!));
        }
      } else if (!conveyorLane().laneAccept(self, mu)) {
        l.transitMUs.set(mu.id, self.in(l.timer!.transitTime, 'Arrival', mu, l.timer!.tween(mu)));
      }
      conveyorStat(self, false); // part entered transit → Working
      return true;
    },
    // Arrival at the discharge point (belt exit): mark the part present (the
    // local discharge trigger), then run the existing release handshake. A
    // downstream block parks the MU in blockedMUs (back-pressure).
    // On a belt with several parts the Arrival is the part reaching its slot:
    // only the head at the exit runs the handshake, a follower parks behind it
    // (or travels on when the way ahead opened meanwhile).
    onArrival(self: ConveyorSelf, mu: RV.MU): void {
      self.local.transitMUs.delete(mu.id);
      if (conveyorLane().laneArrival(self, mu) === 'exit') {
        onPartAtSensor(self, true);
        tryRelease(self, mu);
      }
      conveyorStat(self, false); // released → Empty, or parked → Blocked
    },
    onDownstreamReady(self: ConveyorSelf): void {
      if (conveyorLane().laneActive(self.local)) {
        releaseParkedHead(self);
      } else {
        const mu = self.local.blockedMUs.shift();
        if (mu) tryRelease(self, mu);
      }
      conveyorStat(self, false); // unblocked → Empty/Working, or re-parked → Blocked
    },
    validateSnapshot: validateConveyor,
    onSnapshot(self: ConveyorSelf): unknown {
      return captureConveyor(self.local, self.mus);
    },
    onRestore(self: ConveyorSelf, state?: unknown): void {
      restoreConveyor(self, state);
      self.local.blockedTarget = null;
      // No catch-up wake (plan-2059 phase 8, replaces plan-645 L7): the v4 restore is exact.
      self.local.runWasOn = !!self.sig.Run.get();
    },
  },
};

/** Conveyor — zone-accumulation conveyor (factory-built; behaviour identical to the def). */
const ConveyorBehavior = defineLibraryComponent(def);

/** The material-flow definition (schema + logic + continuous + des) — for DES tests / runner. */
export const ConveyorFlow = def;

export default ConveyorBehavior;
