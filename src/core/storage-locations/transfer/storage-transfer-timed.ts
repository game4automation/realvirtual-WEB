// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { Vector3 } from 'three';
import type { JsonValue, MaterialFlowSelf, MU, ReservationHandle } from '../../material-flow/material-flow-self';
import type { NodeRegistry } from '../../engine/rv-node-registry';
import { fieldReferenceContext } from '../../engine/rv-reference-context';
import { getSchemaDefaults } from '../../engine/rv-component-registry';
import { cycleAtPositions, moveSection, type CranePosition } from '../stacker-crane-time';
import type { StorageMu } from '../rv-storage-model';
import type { TimedTransferContext, TimedTransferController, SpawnInitial } from './storage-transfer-timed-runtime';
import { clearTransferProblem, transferProblem } from './storage-transfer-booking';
import { timedTransferDrives } from './storage-transfer-timed-drives';

export interface TimedTransferJob {
  kind: 'store' | 'retrieve' | 'double';
  storeSlot: number | null;
  retrieveSlot: number | null;
  storeReservation: number;
  retrieveReservation: number;
  outReservationId: number | null;
  start: number;
  duration: number;
}
export interface TimedTransferState {
  pendingRetrievals: number;
  lostRetrievals: number;
  storeCycles: number;
  retrieveCycles: number;
  doubleCycles: number;
  totalCycleTime: number;
  meanCycleTime: number;
  initialStock: number;
  received: number;
  stored: number;
  retrieved: number;
  job: TimedTransferJob | null;
  outReservationId: number | null;
  demandDue: number | null;
}
export const TIMED_STATE = '__storageTransferTimed';
type Event = { timed?: 'demand' | 'store' | 'retrieve' | 'complete' | 'motion'; due?: number; motion?: number };

/** DES-only order machine. All configurable values come from component properties. */
export function timedTransferController(self: MaterialFlowSelf<any>, ctx: TimedTransferContext,
  spawnInitial: SpawnInitial): TimedTransferController {
  const { storage, group } = ctx, model = storage.model;
  const registry = (self.viewer as { registry: NodeRegistry }).registry;
  const owner = registry.getAddressForNode(self.root);
  if (!owner) throw new Error('StorageTransferAddressRequired');
  const initial: TimedTransferState = {
    pendingRetrievals: 0, lostRetrievals: 0, storeCycles: 0, retrieveCycles: 0, doubleCycles: 0,
    totalCycleTime: 0, meanCycleTime: 0, initialStock: 0, received: 0, stored: 0, retrieved: 0,
    job: null, outReservationId: null, demandDue: null,
  };
  self.prop[TIMED_STATE] = initial as unknown as JsonValue;
  const state = () => self.prop[TIMED_STATE] as unknown as TimedTransferState;
  let started = false, fillSlot: number | null = null, costsKey = '';
  let invalidConfiguration = false, fillProblem: string | null = null;
  const refOf = (mu: MU): StorageMu => ({ id: mu.id, gen: mu.generation ?? 0 });
  const number = (field: string): number => {
    const value = self.prop[field];
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new Error(`StorageTransferInvalid${field}`);
    return value;
  };
  const geometry = () => {
    const travel = { speed: number('TravelSpeed'), acceleration: number('TravelAcceleration') };
    const lift = { speed: number('LiftSpeed'), acceleration: number('LiftAcceleration') };
    if (![travel.speed, travel.acceleration, lift.speed, lift.acceleration].every(v => v > 0)) throw new Error('StorageTransferInvalidKinematics');
    return { handover: { x: 0, z: 0 }, travel, lift, forkTime: number('ForkTime') };
  };
  const configuration = (recoverable = true) => {
    try {
      const geo = geometry();
      number('RetrievalInterval'); number('MaxPendingRetrievals');
      if (invalidConfiguration) {
        invalidConfiguration = false;
        if (fillProblem) transferProblem(self, 'configuration', fillProblem);
        else clearTransferProblem(self);
      }
      return geo;
    } catch (error) {
      if (!recoverable) throw error;
      invalidConfiguration = true;
      transferProblem(self, 'configuration', String(error));
      self.statState('Blocked');
      return null;
    }
  };
  const position = (slot: number): CranePosition => {
    const p = storage.poseOf(slot, self.root);
    if (!p) throw new Error(`StorageTransferPlacePoseMissing:${slot}`);
    return { x: p.x, z: p.y }; // Crane model's z is vertical, poseOf's y is vertical.
  };
  const random = (purpose: string) => {
    const rng = self.rngFor(purpose);
    if (!rng) throw new Error('StorageTransferRandomStreamRequired');
    return () => rng.next();
  };
  const schedule = (delay: number, timed: Event['timed'], due?: number) =>
    self.in(delay, 'ProcessComplete', null, { timed, ...(due === undefined ? {} : { due }) });
  const armDemand = () => {
    const s = state(), interval = number('RetrievalInterval');
    if (!interval) { s.demandDue = null; return; }
    if (s.demandDue !== null) return;
    s.demandDue = self.now + interval;
    schedule(interval, 'demand', s.demandDue);
  };
  const placeMu = (mu: MU, slot: number) => {
    const world = storage.worldOf(slot);
    if (!world) throw new Error(`StorageTransferPlacePoseMissing:${slot}`);
    ctx.setDown(mu, world);
  };
  const handover = (mu: MU) => ctx.setDown(mu, self.root.getWorldPosition(new Vector3()));

  function fill(): void {
    const percent = storage.InitialFill;
    if (!percent) return;
    // Component instances may already hold a resolved Source. Read the authored
    // address in its storing document, just like the transfer's other references.
    const ref = storage.node.userData.realvirtual?.StorageLocations?.FillFromSource;
    if (ref == null) return; // The field already explains that an empty source disables fill.
    if (typeof ref !== 'object' || typeof ref.address !== 'string') throw new Error('StorageTransferFillSourceAddressRequired');
    const resolved = registry.resolveRef(storage.node, ref, {
      context: fieldReferenceContext(storage.node, 'StorageLocations', 'FillFromSource'),
    });
    if (resolved.status !== 'resolved') throw new Error(`StorageTransferFillSourceUnresolved:${resolved.status}`);
    const slots = storage.slotsOfGroup(group).filter(slot => model.isEnabled(slot)), draw = random('initialFill');
    // Fisher-Yates: stable place order, one isolated stream, no Math.random.
    for (let i = slots.length - 1; i > 0; i--) {
      const j = Math.floor(draw() * (i + 1));
      [slots[i], slots[j]] = [slots[j], slots[i]];
    }
    const count = Math.floor(slots.length * percent / 100);
    // Validate every selected pose before spawning, so a missing place cannot
    // leave initial stock half booked or an accepted MU without a place.
    for (let i = 0; i < count; i++) {
      if (!storage.worldOf(slots[i])) throw new Error(`StorageTransferPlacePoseMissing:${slots[i]}`);
    }
    try {
      for (let i = 0; i < count; i++) {
        fillSlot = slots[i];
        spawnInitial(resolved.node);
      }
    } finally { fillSlot = null; }
  }

  function discharge(): void {
    const s = state(), t = ctx.state(), mu = ctx.held(t.outfeed);
    if (t.outfeed && !mu) t.outfeed = null;
    if (!mu || mu.inTransfer) return;
    let reservation = s.outReservationId === null ? null : self.reservation(s.outReservationId);
    if (!reservation) {
      if (!self.downstreamCanAccept(mu) || self.downstreamFreeCapacity() < 1) return;
      try { reservation = self.reserveDownstream(1); }
      catch { return; }
    }
    const ref = t.outfeed;
    t.outfeed = null; // A successful commit can synchronously wake this holder.
    s.outReservationId = null;
    if (reservation.commitMany([mu])) return;
    reservation.rollback();
    t.outfeed = ref;
  }

  function pump(): void {
    if (!started) return;
    const geo = configuration();
    if (!geo) return;
    const s = state(), t = ctx.state();
    armDemand();
    if (s.job) return;
    discharge();
    // Read poses live. Only the free-place ordering is cached between parameter edits.
    storage.node.updateWorldMatrix(true, false); self.root.updateWorldMatrix(true, false);
    const key = JSON.stringify([geo.travel, geo.lift, storage.node.matrixWorld.elements, self.root.matrixWorld.elements]);
    if (key !== costsKey) {
      try { model.setTravelCosts(group, slot => moveSection(geo.handover, position(slot), geo).duration); }
      catch (error) {
        invalidConfiguration = true;
        transferProblem(self, 'configuration', String(error));
        return;
      }
      costsKey = key;
    }
    const free = t.infeed ? model.findFree(group, storage.StorageStrategy, random('storage')) : 'GroupFull';
    let storeSlot = typeof free === 'number' ? free : null;
    let occupied = s.pendingRetrievals && !t.outfeed
      ? model.locate(group, storage.RetrievalStrategy, random('retrieval')) : 'GroupEmpty';
    if (typeof occupied === 'number' && model.state.slots[occupied].reservation && storage.RetrievalStrategy === 'Fifo') {
      // Only scan when the oldest place is reserved; keep the usual indexed path.
      occupied = 'GroupEmpty';
      for (const slot of storage.slotsOfGroup(group)) {
        const place = model.state.slots[slot];
        if (place.mu && !place.reservation && (typeof occupied !== 'number'
          || place.seq < model.state.slots[occupied].seq)) occupied = slot;
      }
    }
    let retrieveSlot = typeof occupied === 'number' && !model.state.slots[occupied].reservation ? occupied : null;
    let output: ReservationHandle | null = null;
    if (retrieveSlot !== null) {
      const mu = ctx.held(model.state.slots[retrieveSlot].mu);
      if (!mu || !self.downstreamCanAccept(mu) || self.downstreamFreeCapacity() < 1) retrieveSlot = null;
      else {
        try { output = self.reserveDownstream(1); }
        catch { retrieveSlot = null; } // Occupied/reserved downstream: retain the request.
      }
    }
    if (storeSlot !== null && retrieveSlot !== null && self.prop.DoubleCycle !== true) {
      // Serve the oldest pending retrieve first; the waiting infeed follows as a single store.
      storeSlot = null;
    }
    if (storeSlot === null && retrieveSlot === null) {
      self.statState(t.infeed || t.outfeed || s.pendingRetrievals ? 'Blocked' : 'Empty');
      return;
    }
    const storeReservation = storeSlot === null ? 0 : model.reserve(storeSlot, owner!);
    const retrieveReservation = retrieveSlot === null ? 0 : model.reserve(retrieveSlot, owner!);
    if (typeof storeReservation !== 'number' || typeof retrieveReservation !== 'number') {
      if (typeof storeReservation === 'number' && storeReservation) model.cancel(storeReservation, owner!);
      if (typeof retrieveReservation === 'number' && retrieveReservation) model.cancel(retrieveReservation, owner!);
      output?.rollback();
      return;
    }
    const plan = cycleAtPositions(storeSlot === null ? null : position(storeSlot), retrieveSlot === null ? null : position(retrieveSlot), geo);
    const job: TimedTransferJob = {
      kind: storeSlot === null ? 'retrieve' : retrieveSlot === null ? 'store' : 'double',
      storeSlot, retrieveSlot, storeReservation, retrieveReservation,
      outReservationId: output?.record.id ?? null, start: self.now, duration: plan.duration,
    };
    s.job = job;
    if (retrieveSlot !== null) s.pendingRetrievals--;
    if (storeSlot !== null) {
      t.carry = t.infeed; t.infeed = null;
      self.setState('InfeedFree'); // Wake upstream only after assigning the job and carry.
    }
    self.statState('Working');
    motion.start(plan, storeSlot, retrieveSlot);
    let elapsed = 0, puts = 0;
    for (const part of plan.steps) {
      elapsed += part.duration;
      if (part.kind === 'put' && storeSlot !== null && puts++ === 0) schedule(elapsed, 'store');
      if (part.kind === 'pick' && retrieveSlot !== null && part.at !== geo.handover) schedule(elapsed, 'retrieve');
    }
    schedule(plan.duration, 'complete');
  }

  function process(data: unknown): void {
    const event = (data ?? {}) as Event, s = state(), t = ctx.state(), job = s.job;
    if (event.timed === 'motion') {
      motion.process(event);
      return;
    }
    // Booking/completion events can precede a section barrier at the same time.
    motion.advance();
    if (event.timed === 'demand') {
      if (event.due !== s.demandDue) return;
      s.demandDue = null;
      if (!configuration()) { ctx.publish(); return; }
      if (number('RetrievalInterval') > 0) {
        if (s.pendingRetrievals < number('MaxPendingRetrievals')) s.pendingRetrievals++;
        else s.lostRetrievals++;
      }
    } else if (event.timed === 'store' && job && job.storeSlot !== null) {
      const mu = ctx.held(t.carry);
      if (!mu) throw new Error('StorageTransferStoreMuMissing');
      const error = model.occupy(job.storeSlot, refOf(mu), job.storeReservation);
      if (error) throw new Error(`StorageTransferTimedStore:${error}`);
      t.carry = null;
      s.stored++;
      placeMu(mu, job.storeSlot);
    } else if (event.timed === 'retrieve' && job && job.retrieveSlot !== null) {
      const ref = model.vacate(job.retrieveSlot, job.retrieveReservation);
      if (typeof ref === 'string') throw new Error(`StorageTransferTimedRetrieve:${ref}`);
      t.carry = { ...ref };
      const mu = ctx.held(t.carry);
      if (!mu) throw new Error('StorageTransferRetrieveMuMissing');
      delete mu.restoredPosition;
      handover(mu);
      s.retrieved++;
    } else if (event.timed === 'complete' && job) {
      if (job.retrieveSlot !== null) {
        t.outfeed = t.carry; t.carry = null;
        s.outReservationId = job.outReservationId;
      }
      s[`${job.kind}Cycles`]++;
      s.totalCycleTime += job.duration;
      s.meanCycleTime = s.totalCycleTime / (s.storeCycles + s.retrieveCycles + s.doubleCycles);
      // Keep job while committing: downstream may synchronously wake the holder.
      discharge();
      s.job = null;
    }
    pump();
    ctx.publish();
  }

  // Invalid initial settings fail setup before signals bind. Once setup succeeds,
  // invalid live edits pause new orders and recover when corrected.
  configuration(false);
  const motion = timedTransferDrives(self, storage);
  const liveFields = new Set(['TravelSpeed', 'LiftSpeed', 'TravelAcceleration', 'LiftAcceleration',
    'ForkTime', 'ForkLift', 'DoubleCycle', 'RetrievalInterval', 'MaxPendingRetrievals']);
  const host = self.viewer as { on?: (event: 'component-field-changed', fn: (change: {
    nodePath: string; componentType: string; fieldName: string;
  }) => void) => () => void };
  const offFields = host.on?.('component-field-changed', change => {
    if (!/^StorageTransfer(?:_\d+)?$/.test(change.componentType) || registry.getNode(change.nodePath) !== self.root || !liveFields.has(change.fieldName)) return;
    const field = change.fieldName;
    self.prop[field] = (self.root.userData.realvirtual?.[change.componentType]?.[field]
      ?? getSchemaDefaults('StorageTransfer')[field]) as JsonValue;
    if (field === 'RetrievalInterval') state().demandDue = null;
    ctx.queue();
  });
  return {
    start() {
      if (started) return;
      try { fill(); }
      catch (error) {
        fillProblem = String(error);
        transferProblem(self, 'configuration', fillProblem);
      }
      started = true;
      if (configuration()) armDemand();
      ctx.queue(); ctx.publish();
    },
    canAccept: () => fillSlot !== null || (!invalidConfiguration && ctx.state().infeed === null),
    accept(mu) {
      if (fillSlot !== null) {
        const world = storage.worldOf(fillSlot);
        if (!world) return false;
        const error = model.occupy(fillSlot, refOf(mu));
        if (error) return false;
        state().initialStock++; ctx.setDown(mu, world);
        return true;
      }
      const t = ctx.state();
      if (t.infeed) return false;
      t.infeed = refOf(mu); state().received++;
      handover(mu); self.setState('InfeedOccupied'); ctx.queue();
      return true;
    },
    process,
    downstream() { if (started) { discharge(); ctx.queue(); } },
    snapshotDrives: motion.snapshotDrives,
    snapshot: () => ({ started, motion: motion.snapshot() }),
    restore(saved) {
      started = saved.started;
      costsKey = ''; // Recompute the live geometry cache at the next pump.
      motion.restore(saved.motion);
    },
    dispose() {
      started = false;
      motion.dispose();
      offFields?.();
      const s = state();
      if (s.job?.storeReservation) model.cancel(s.job.storeReservation, owner!);
      if (s.job?.retrieveReservation) model.cancel(s.job.retrieveReservation, owner!);
      for (const id of [s.job?.outReservationId, s.outReservationId]) if (id != null) self.reservation(id)?.rollback();
    },
  };
}
