// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { Quaternion, Vector3, type Object3D } from 'three';
import type { RVDrive } from '../engine/rv-drive';
import type { RVMovingUnit, InstancedMovingUnit } from '../engine/rv-mu';
import { getMuSource } from '../engine/rv-source';
import type { RVTransportManager } from '../engine/rv-transport-manager';
import type { NodeRegistry } from '../engine/rv-node-registry';
import type { SignalStore } from '../engine/rv-signal-store';
import { installMuLifecycleHooks, uninstallMuLifecycleHooks, type MuLifecycleHooks } from '../engine/rv-mu-lifecycle-hooks';
import { getDriveSpeedOverride, subscribeDriveSpeedOverride } from '../engine/rv-speed-override';
import { MuAddressBook, MuCodecError, decodeInner, encodeInner } from './rv-mu-codec';
import { SerialSealer, b64uEncode, sealModelMessage, type MuCryptoBackend, type MuSealHead } from './rv-mu-crypto';
import type { ModelChunk } from './rv-mu-protocol';
import { MU_TYPE_CLASS, MU_TYPE_STREAM, type CameraPose, type DocRef, type MuInner, type MuLifecycle, type MuState, type PresenceInner, type RunState, type StateSnapshot } from './rv-mu-protocol';
import type { MuTransport } from './rv-mu-transport';
import type { SimLoadSnapshot } from '../engine/rv-sim-load-meter';

type LiveMU = RVMovingUnit | InstancedMovingUnit;
type State = Pick<StateSnapshot, 'drives' | 'mus' | 'signals' | 'run' | 'simTime' | 'camera' | 'selection'> & {
  preplaced: Array<StateSnapshot['preplaced'][number] & Pick<MuState, 'pos' | 'rot'>>;
};

/** Read-only scene capability, supplied after whenSceneReady. No viewer import. */
export interface LeaderPublisherHost {
  readonly signalStore: Pick<SignalStore, 'getAll' | 'get' | 'subscribe' | 'onCatalogChanged' | 'onSignalAdded'> | null;
  readonly registry: Pick<NodeRegistry, 'getAddressForNode'> | null;
  readonly drives: readonly Pick<RVDrive, 'node' | 'currentPosition' | 'currentSpeed'>[];
  readonly transportManager?: RVTransportManager | null;
  readonly simTime: number;
  readonly isSimulationPaused: boolean;
  /** plan-2676 F6: the loop's load meter; `loopPace` is the reached speed factor. */
  readonly simLoad?: Pick<SimLoadSnapshot, 'loopPace' | 'active' | 'sampleAtMs'>;
  readonly runtime: { readonly isAttached: boolean };
  on(event: string, cb: () => void): () => void;
}

export interface LeaderPublisherOptions {
  doc: DocRef;
  plaintext?: boolean;
  sessionKey?: Uint8Array;
  backend?: MuCryptoBackend;
  sendRateHz?: number;
  keyframeIntervalS?: number;
  /** Reserve/persist a room epoch before returning it, including after reload. */
  nextEpochNo(): number;
  onTick(callback: () => void): () => void;
  /** Test/embedding scheduler; default is an independent sender timer. */
  schedule?(callback: () => void, intervalMs: number): () => void;
  now?: () => number;
  getView?(): { camera?: CameraPose; selection?: string[] } | undefined;
  onError?(error: unknown): void;
  /**
   * plan-2620 P3: a new host epoch was started (constructor and every reset). Called after its
   * keyframe was queued, so presence queued from here follows the keyframe on the wire.
   */
  onEpoch?(): void;
}

/** Scene sampling/JSON/crypto run on the sender timer, never in a fixed tick.
 * Every queued batch owns its captured values. A single chain owns the address
 * namespace and encryption, so late joins cannot change another follower's base. */
export class MuLeaderPublisher {
  private readonly book = new MuAddressBook();
  private readonly sizingBook = new MuAddressBook();
  private readonly utf8 = new TextEncoder();
  private readonly sealer: SerialSealer | undefined;
  private readonly off: Array<() => void> = [];
  private readonly signals = new Map<string, { value: StateSnapshot['signals'][number]['value']; dirty: boolean; off: () => void }>();
  private readonly keys = new Map<number, number>();
  private nextKey = 0;
  private readonly position = new Vector3();
  private readonly rotation = new Quaternion();
  private readonly dirtyDrives = new Set<string>();
  private readonly dirtyMus = new Set<number>();
  private readonly dirtyPreplaced = new Set<string>();
  private previous: State | undefined;
  private lastState: State | undefined;
  private lifecycle: MuLifecycle[] = [];
  private readonly hooks: MuLifecycleHooks = {};
  private readonly manager: RVTransportManager | null | undefined;
  private tail: Promise<void> = Promise.resolve();
  private disposed = false;
  private failed = false;
  private epoch = '';
  private epochNo = 0;
  private reservedEpochNo = -1;
  private seq = 0;
  private kf = 0;
  private resetCount = 0;
  /** plan-2676 F6: the reached factor last sent and when (sender clock). */
  private publishedReached: number | undefined;
  private lastReachedAt = -Infinity;
  private simTime = 0;
  private lastKeyframe = -Infinity;
  private keyframeBytes = 0;
  private lastView = -Infinity;
  private previousView = '';
  private readonly now: () => number;
  private doc: DocRef;
  private readonly options: Omit<LeaderPublisherOptions, 'sessionKey'>;

  constructor(private readonly host: LeaderPublisherHost, private readonly transport: MuTransport, options: LeaderPublisherOptions) {
    if (!options.plaintext && options.sessionKey?.length !== 32) throw new Error('The publisher requires a session key');
    const { sessionKey, ...configuration } = options;
    this.options = configuration;
    this.now = options.now ?? (() => performance.now());
    this.doc = structuredClone(options.doc);
    this.manager = host.transportManager;
    this.sealer = options.plaintext ? undefined : new SerialSealer(sessionKey!, { book: this.book, backend: options.backend });
    try {
      this.refreshSignals();
      if (host.signalStore) this.off.push(host.signalStore.onCatalogChanged(() => this.refreshSignals()));
      if (host.signalStore) this.off.push(host.signalStore.onSignalAdded(() => this.refreshSignals()));
      this.hooks = {
        onLogicalSpawn: mu => {
          if (mu.isInstanced || !(mu as RVMovingUnit).preplaced) {
            try {
              const state = this.muState(mu as LiveMU);
              this.lifecycle.push({ v: 2, type: 'mu_lifecycle', simTime: host.simTime, baseKf: this.kf, spawned: [state] });
            } catch (error) { this.enqueue(async () => { throw error; }); }
          }
        },
        onLogicalConsume: mu => {
          try {
            const address = !mu.isInstanced && (mu as RVMovingUnit).preplaced ? this.address(mu.node) : undefined;
            this.lifecycle.push({ v: 2, type: 'mu_lifecycle', simTime: host.simTime, baseKf: this.kf,
              ...(address ? { preplacedRemoved: [address] } : { removed: [this.key(mu.id)] }) });
          } catch (error) { this.enqueue(async () => { throw error; }); }
        },
      };
      if (this.manager) installMuLifecycleHooks(this.manager.muLifecycleScope, this.hooks);
      // This callback has no arrays, objects, promises, scene traversal or encoding.
      this.off.push(options.onTick(this.fixedTick));
      this.off.push(host.on('simulation-reset-complete', () => this.reset()));
      this.off.push(host.on('simulation-pause-changed', () => this.runChanged()));
      this.off.push(host.on('runtime-attach-changed', () => this.runChanged()));
      this.off.push(subscribeDriveSpeedOverride(() => this.runChanged()));
      this.newEpoch();
      const interval = 1000 / Math.max(10, Math.min(60, options.sendRateHz ?? 30));
      const schedule = options.schedule ?? ((cb: () => void, ms: number) => { const id = setInterval(cb, ms); return () => clearInterval(id); });
      this.off.push(schedule(() => {
        try { this.flush(); } catch (error) { this.enqueue(async () => { throw error; }); }
      }, interval));
    } catch (error) { this.dispose(); throw error; }
  }

  private readonly fixedTick = (): void => { this.simTime = this.host.simTime; };

  /** Targeted snapshots retain both the shared keyframe number and address table. */
  /** plan-2620: the leader provided a new model; the next snapshots name it. */
  setDoc(doc: DocRef): void {
    this.doc = structuredClone(doc);
    const state = this.capture();
    this.enqueue(() => this.keyframe(state));
  }

  snapshot(target: string): void {
    if (!target || this.disposed) return;
    try {
      const state = this.capture();
      this.enqueue(async () => {
        const inner = this.snapshotOf(state, this.kf, true);
        await this.addAddresses(inner);
        await this.emit(inner, target);
      });
    } catch (error) { this.enqueue(async () => { throw error; }); }
  }

  reset(): void {
    if (this.disposed) return;
    try {
      this.resetCount++;
      this.newEpoch();
      this.runChanged();
    } catch (error) { this.enqueue(async () => { throw error; }); }
  }

  private newEpoch(): void {
    const state = this.capture(), epochNo = this.options.nextEpochNo();
    if (!Number.isSafeInteger(epochNo) || epochNo <= this.reservedEpochNo) throw new Error('The room epoch must increase monotonically');
    this.reservedEpochNo = epochNo;
    this.keyframeBytes = this.utf8.encode(encodeInner(this.snapshotOf(state, 0), this.sizingBook, { keyframe: true })).length;
    const epoch = b64uEncode(crypto.getRandomValues(new Uint8Array(16)));
    this.lifecycle.length = 0;
    this.enqueue(async () => {
      this.epoch = epoch; this.epochNo = epochNo; this.seq = this.kf = 0;
      await this.keyframe(state);
    });
    this.previous = state;
    this.lastState = state;
    this.dirtyDrives.clear(); this.dirtyMus.clear(); this.dirtyPreplaced.clear();
    this.lastKeyframe = this.now();
    this.options.onEpoch?.();
  }

  /**
   * plan-2620 P3: send a host presence envelope through the ONE host sequence generator and the
   * normal sealing chain (no second counter). Queued behind earlier keyframes/snapshots, so a
   * joining guest receives its targeted snapshot before its presence initialisation.
   */
  emitPresence(inner: Exclude<PresenceInner, { type: 'peer_state' }>, target?: string): void {
    if (this.disposed || this.failed) return;
    const captured = structuredClone(inner);
    this.enqueue(() => this.emit(captured, target));
  }

  /** Model packets share the host sequence and send chain, but use an epoch-independent key. */
  emitModelChunk(inner: ModelChunk, target: string, key: Uint8Array, current: () => boolean): Promise<boolean> {
    const captured = structuredClone(inner);
    let sent = false;
    this.enqueue(async () => {
      if (current()) sent = await this.emit(captured, target, false, key, current);
    });
    return this.tail.then(() => sent);
  }

  /** plan-2620 P3: the epoch of the envelopes sent so far ('' before the first keyframe). */
  get currentEpoch(): string { return this.epoch; }

  /** Public to allow deterministic sender clocks in embedders and tests. */
  flush(): void {
    if (this.disposed || this.failed) return;
    // plan-2676 F6: the reached factor changes without a speed command (overload); publish a change
    // of more than 5 % at most twice per second.
    const reached = this.reached(), sent = this.publishedReached;
    if (reached !== undefined && this.now() - this.lastReachedAt >= 500
      && (sent === undefined || Math.abs(reached - sent) > 0.05 * Math.max(sent, 0.01))) this.runChanged();
    const state = this.capture(), before = this.previous, last = this.lastState;
    const lifecycle = this.lifecycle; this.lifecycle = [];
    if (before) {
      for (const d of state.drives) {
        const old = before.drives.find(x => x.a === d.a);
        if (!old || Math.abs(d.p - old.p) >= .01 || Math.abs(d.s - old.s) >= .01) this.dirtyDrives.add(d.a);
      }
      for (const mu of state.mus) {
        const old = before.mus.find(x => x.k === mu.k);
        if (!old || this.poseChanged(old, mu)) this.dirtyMus.add(mu.k);
        if (!last?.mus.some(x => x.k === mu.k) && !lifecycle.some(l => l.spawned?.some(s => s.k === mu.k))) lifecycle.push({ v: 2, type: 'mu_lifecycle', simTime: this.simTime, baseKf: 0, spawned: [mu] });
      }
      const removed = (last?.mus ?? []).filter(mu => !state.mus.some(x => x.k === mu.k) && !lifecycle.some(l => l.removed?.includes(mu.k))).map(mu => mu.k);
      if (removed.length) lifecycle.push({ v: 2, type: 'mu_lifecycle', simTime: this.simTime, baseKf: 0, removed });
      for (const p of state.preplaced) {
        const old = before.preplaced.find(x => x.a === p.a);
        const lastPlaced = last?.preplaced.find(x => x.a === p.a);
        if (lastPlaced && p.present !== lastPlaced.present && !lifecycle.some(l => l.preplacedRemoved?.includes(p.a) || l.preplacedRestored?.includes(p.a))) lifecycle.push({ v: 2, type: 'mu_lifecycle', simTime: this.simTime, baseKf: 0,
          ...(p.present ? { preplacedRestored: [p.a] } : { preplacedRemoved: [p.a] }) });
        if (p.present && (!old || this.poseChanged(old, p))) this.dirtyPreplaced.add(p.a);
      }
    }
    this.lastState = state;
    // Keep the comparison baseline until a threshold is crossed: slow movement
    // must accumulate instead of being discarded anew at each sender interval.
    const drives = state.drives.filter(d => this.dirtyDrives.has(d.a));
    const mus = state.mus.filter(mu => this.dirtyMus.has(mu.k));
    const preplaced = state.preplaced.filter(p => p.present && this.dirtyPreplaced.has(p.a))
      .map(p => ({ a: p.a, pos: p.pos, rot: p.rot, ...(p.parent ? { parent: p.parent } : {}) }));
    const signals = state.signals.filter(s => this.signals.get(s.name)?.dirty);
    for (const signal of this.signals.values()) signal.dirty = false;
    const periodic = this.now() - this.lastKeyframe >= Math.max(1, Math.min(10, this.options.keyframeIntervalS ?? 2)) * 1000;
    // Compare rounded, short-address encoded content, rather than object counts.
    // The full signal catalog is encoded only at a keyframe, not every interval.
    // A separate codec book lets sizing run ahead of slow asynchronous sealing.
    const deltaBytes = (drives.length ? this.measure({ v: 2, type: 'drive_sync', simTime: state.simTime, baseKf: 0, drives }) : 0)
      + (mus.length || preplaced.length ? this.measure({ v: 2, type: 'mu_sync', simTime: state.simTime, baseKf: 0, mus, preplaced }) : 0);
    const pullForward = (drives.length + mus.length + preplaced.length > 0) && deltaBytes >= this.keyframeBytes * .5;
    if (periodic || pullForward) {
      this.previous = state; this.lastKeyframe = this.now();
      this.keyframeBytes = this.utf8.encode(encodeInner(this.snapshotOf(state, 0), this.sizingBook, { keyframe: true })).length;
      this.dirtyDrives.clear(); this.dirtyMus.clear(); this.dirtyPreplaced.clear();
      this.enqueue(() => this.keyframe(state));
    } else {
      this.enqueue(async () => {
        for (const l of lifecycle) { l.baseKf = this.kf; await this.addAddresses(l); await this.emit(l); }
        if (signals.length) await this.emit({ v: 2, type: 'signal_delta', simTime: stateTime(state), signals });
        if (drives.length) await this.addressed({ v: 2, type: 'drive_sync', simTime: stateTime(state), baseKf: this.kf, drives });
        if (mus.length || preplaced.length) await this.addressed({ v: 2, type: 'mu_sync', simTime: stateTime(state), baseKf: this.kf, mus, preplaced });
      });
    }
    if (this.now() - this.lastView >= 100) {
      this.lastView = this.now();
      const requestedView = this.options.getView?.();
      const view = requestedView ? structuredClone(requestedView) : undefined;
      const encoded = JSON.stringify(view) ?? '';
      if (view && encoded !== this.previousView) {
        this.previousView = encoded;
        this.enqueue(() => this.addressed({ v: 2, type: 'view_sync', simTime: stateTime(state), baseKf: this.kf, ...view }));
      }
    }
  }

  private measure(inner: MuInner): number {
    let encoded: string;
    try { encoded = encodeInner(inner, this.sizingBook); }
    catch (error) {
      if (!(error instanceof MuCodecError) || error.code !== 'resync-required' || !this.sizingBook.hasPending) throw error;
      this.sizingBook.takePendingAdds();
      encoded = encodeInner(inner, this.sizingBook);
    }
    return this.utf8.encode(encoded).length;
  }

  private poseChanged(a: { pos?: number[]; rot?: number[]; parent?: string }, b: { pos?: number[]; rot?: number[]; parent?: string }): boolean {
    if (a.parent !== b.parent || !a.pos || !b.pos || !a.rot || !b.rot) return true;
    for (let i = 0; i < 3; i++) if (Math.abs(a.pos[i] - b.pos[i]) >= .0001) return true;
    let dot = 0; for (let i = 0; i < 4; i++) dot += a.rot[i] * b.rot[i];
    return Math.abs(dot) < Math.cos(.05 * Math.PI / 360);
  }

  private run(): RunState {
    const reachedSpeed = this.reached();
    return { running: this.host.runtime.isAttached, paused: this.host.isSimulationPaused, speed: getDriveSpeedOverride(), resetCount: this.resetCount,
      ...(reachedSpeed !== undefined ? { reachedSpeed } : {}) };
  }
  /** The reached factor of a fresh load measurement (under 1 s old, sender clock), else undefined. */
  private reached(): number | undefined {
    const load = this.host.simLoad, age = load ? this.now() - load.sampleAtMs : -1;
    return load?.active && age >= 0 && age < 1000 && Number.isFinite(load.loopPace)
      ? Math.round(load.loopPace * 1000) / 1000 : undefined;
  }
  private runChanged(): void {
    if (this.disposed) return;
    const run = this.run();
    // The throttle of F6 counts the sim_state messages (every flush captures a run state too).
    this.publishedReached = run.reachedSpeed;
    this.lastReachedAt = this.now();
    const inner: MuInner = { v: 2, type: 'sim_state', simTime: this.host.simTime, run };
    this.enqueue(() => this.emit(inner));
  }
  private address(node: Object3D): string {
    const address = this.host.registry?.getAddressForNode(node);
    if (!address) throw new Error('Multiuser cannot publish a node without its full occurrence address');
    return address;
  }
  private key(id: number): number {
    let key = this.keys.get(id);
    if (key === undefined) { key = ++this.nextKey; this.keys.set(id, key); }
    return key;
  }
  private pose(mu: LiveMU): Pick<MuState, 'pos' | 'rot' | 'parent'> {
    const grip = !mu.isInstanced && mu.heldBy === 'grip' ? mu.node.parent : null;
    const parent = grip ? this.address(grip) : undefined;
    const pos = grip ? this.position.copy(mu.node.position) : mu.getWorldPosition(this.position);
    const rot = mu.isInstanced ? this.rotation.copy(mu.getQuaternion()) : grip ? this.rotation.copy(mu.node.quaternion) : mu.node.getWorldQuaternion(this.rotation);
    return { pos: [pos.x, pos.y, pos.z], rot: [rot.x, rot.y, rot.z, rot.w], ...(parent ? { parent } : {}) };
  }
  private muState(mu: LiveMU): MuState {
    const source = getMuSource(mu);
    if (!source) throw new Error('Multiuser cannot publish a spawned MU without its source occurrence');
    return { k: this.key(mu.id), src: this.address(source.node), ...this.pose(mu) };
  }
  private capture(): State {
    this.simTime = this.host.simTime;
    const requestedView = this.options.getView?.();
    const state: State = { simTime: this.simTime, run: this.run(), signals: [], drives: this.host.drives.map(d => ({ a: this.address(d.node), p: d.currentPosition, s: d.currentSpeed })), mus: [], preplaced: [], ...(requestedView ? structuredClone(requestedView) : {}) };
    for (const [name, signal] of this.signals) state.signals.push({ name, value: signal.value });
    const visit = (mu: LiveMU): void => {
      if (mu.logicalLifecycleEnded) return;
      if (mu.isInstanced || !mu.preplaced) state.mus.push(this.muState(mu));
      if (!mu.isInstanced) for (const load of mu.loadedMus) visit(load);
    };
    if (this.manager) {
      for (const mu of this.manager.mus) visit(mu);
      for (const mu of this.manager.preplacedMUs) {
        state.preplaced.push({ a: this.address(mu.node), present: !mu.logicalLifecycleEnded, ...this.pose(mu) });
        if (!mu.loadedOn && !this.manager.hasMU(mu)) visit(mu);
      }
    }
    return state;
  }
  private refreshSignals(): void {
    const store = this.host.signalStore;
    const all = store?.getAll() ?? new Map();
    // Rebuild on catalog edits so renamed subscription closures use the new name.
    for (const entry of this.signals.values()) entry.off();
    this.signals.clear();
    for (const [name] of all) {
      const entry = { value: store!.get(name)!, dirty: true, off: () => {} };
      entry.off = store!.subscribe(name, value => { entry.value = value; entry.dirty = true; });
      this.signals.set(name, entry);
    }
  }
  private snapshotOf(state: State, kf: number, targeted = false): StateSnapshot {
    return { v: 2, type: 'state_snapshot', kf, ...(targeted ? { baseKf: kf } : {}), doc: this.doc, ...state };
  }
  private async keyframe(state: State): Promise<void> { await this.emit(this.snapshotOf(state, ++this.kf), undefined, true); }
  private async addressed(inner: MuInner): Promise<void> { await this.addAddresses(inner); await this.emit(inner); }
  private async addAddresses(inner: MuInner): Promise<void> {
    if (inner.type === 'state_snapshot') {
      for (const d of inner.drives) this.book.internForEncode(d.a);
      for (const p of inner.preplaced) { this.book.internForEncode(p.a); if (p.parent) this.book.internForEncode(p.parent); }
      for (const mu of inner.mus) { this.book.internForEncode(mu.src); if (mu.parent) this.book.internForEncode(mu.parent); }
      for (const a of inner.selection ?? []) this.book.internForEncode(a);
    } else {
      try { encodeInner(inner, this.book); }
      catch (error) { if (!(error instanceof MuCodecError) || error.code !== 'resync-required' || !this.book.hasPending) throw error; }
    }
    const add = this.book.takePendingAdds();
    if (add.length) await this.emit({ v: 2, type: 'addr_add', simTime: inner.simTime, baseKf: this.kf, add });
  }
  private async emit(inner: MuInner, target?: string, keyframe = false, modelKey?: Uint8Array, current = () => true): Promise<boolean> {
    const head: MuSealHead = { type: inner.type, cls: MU_TYPE_CLASS[inner.type], stream: MU_TYPE_STREAM[inner.type], epoch: this.epoch, epochNo: this.epochNo, seq: ++this.seq, ...(target ? { target } : {}) };
    const data = modelKey && inner.type === 'model_chunk'
      ? await sealModelMessage(modelKey, inner.rev, head, inner, { backend: this.options.backend })
      : this.sealer ? await this.sealer.seal(head, inner, { keyframe })
      : { ...decodeInner(encodeInner(inner, this.book, { keyframe }), this.book), ...head };
    if (this.disposed || this.failed || !current()) return false;
    this.transport.send(JSON.stringify(data));
    return true;
  }
  private enqueue(work: () => Promise<unknown>): void {
    this.tail = this.tail.then(async () => { if (!this.disposed && !this.failed) await work(); }).catch(error => {
      if (!this.disposed) { this.failed = true; this.dispose(); this.options.onError?.(error); }
    });
  }
  /** Drain queued encryption in tests/shutdown callers, never from a simulation tick. */
  settled(): Promise<void> { return this.tail; }
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.sealer?.dispose();
    for (const off of this.off.splice(0)) off();
    for (const signal of this.signals.values()) signal.off();
    this.signals.clear(); this.lifecycle.length = 0;
    this.keys.clear(); this.dirtyDrives.clear(); this.dirtyMus.clear(); this.dirtyPreplaced.clear();
    this.previous = this.lastState = undefined;
    if (this.manager) uninstallMuLifecycleHooks(this.manager.muLifecycleScope, this.hooks);
  }
}

// Captured time belongs to each batch; later ticks cannot change queued headers.
function stateTime(state: State): number { return state.simTime; }
