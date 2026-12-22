// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { Object3D, Quaternion, Vector3 } from 'three';
import { stripIdentity } from '../engine/rv-decode-identity';
import { computeTemplateAABBInfo, RVMovingUnit, spawnCloneScale } from '../engine/rv-mu';
import type { RVTransportManager } from '../engine/rv-transport-manager';
import { capturePreplacedState } from '../engine/rv-preplaced-state';
import type { RVDrive } from '../engine/rv-drive';
import type { NodeRegistry } from '../engine/rv-node-registry';
import type { SignalStore, SignalWriter } from '../engine/rv-signal-store';
import { MULTIUSER_WRITER_ID } from '../engine/rv-follower-flag';
import { clearProblem, reportProblem, type ProblemInput } from '../hmi/problems-store';
import { MuAcceptor } from './rv-mu-accept';
import { AddressTable, MuAddressBook, MuCodecError, decodeInner, encodeInner, validateInner } from './rv-mu-codec';
import { openMessage, validateEnvelope, type MuCryptoBackend, type MuSealHead } from './rv-mu-crypto';
import { MuInterpolation, lerpScalar, lerpVec3, slerpQuat, type MuInterpolationOptions } from './rv-mu-interpolation';
import type {
  CameraPose, DocRef, DriveSync, HostState, MuInner, MuLifecycle, MuState, MuStream, MuSync, PresenceInner, Quat, RunState,
  StateSnapshot, Vec3,
} from './rv-mu-protocol';
import { isPresenceType } from './rv-mu-protocol';

type FrameHook = (callback: (dtSeconds: number, nowMs: number) => void) => () => void;
/** Plaintext relay acknowledgement. selfId is the recipient id used in target. */
export interface MuRoomState { type: 'room_state'; selfId?: string; [key: string]: unknown }

/** Only model-ready services are needed; the session/plugin owns enter/exit and loading.
 * RVViewer calls its render-frame hook onBeforeFrame; adapters may call it onFrame. */
export interface FollowerApplierHost {
  readonly followerMode: {
    readonly active: boolean;
    reassert?(): void;
    registerRestoreHook?(fn: () => void): () => void;
  };
  readonly signalStore: Pick<SignalStore, 'get' | 'createWriter'> | null;
  readonly signalReapply: { reapplyAll(): void };
  readonly registry: Pick<NodeRegistry, 'resolveAddressIn'> | null;
  readonly currentModelRoot: Object3D | null;
  readonly drives: readonly Pick<RVDrive, 'node' | 'applySyncData'>[];
  readonly transportManager?: RVTransportManager | null;
  readonly simulationKernel?: { readonly mode: string } | null;
  onFrame?: FrameHook;
  onBeforeFrame?: FrameHook;
  /**
   * Ask the on-demand renderer for a frame (RVViewer.markRenderDirty). A follower runs no
   * simulation, so without this a received state waits for the next mouse move (plan-2620 A).
   */
  markRenderDirty?(): void;
}

/** Interpolation still moving towards (or extrapolating past) its newest target. */
function stillMoving(sample: { before: unknown; after: unknown; alpha: number } | undefined): boolean {
  return !!sample && sample.before !== sample.after && sample.alpha < 2;
}

export interface FollowerApplierOptions extends MuInterpolationOptions {
  sessionKey?: Uint8Array;
  /** Trusted, same-origin BroadcastChannel only; no encrypted envelope. */
  plaintext?: boolean;
  backend?: MuCryptoBackend;
  writer?: Pick<SignalWriter, 'writerId' | 'set'>;
  now?: () => number;
  onResyncNeeded?(reason: string): void;
  onRunState?(run: RunState): void;
  onHostState?(state: HostState | MuRoomState): void;
  /** Receive-order hook, before admitting subsequent snapshots; no scene mutations. */
  onRoomState?(state: MuRoomState): void;
  onProblem?(problem: ProblemInput): void;
  onView?(camera: CameraPose | undefined, selection: string[] | undefined): void;
  /**
   * plan-2620 P3: authenticated, accepted host presence (presence_pose/_selection/_roster). Called
   * right after admission, OUTSIDE the snapshot supersession of the render frame, so a later model
   * keyframe can never discard it. Presence state only: no scene, signal or document mutation here.
   */
  onPresence?(head: MuSealHead, inner: PresenceInner): void;
  /** plan-2620: what this follower loaded; a mismatching snapshot is not applied. */
  loadedDoc?(): LoadedDoc;
  /** Called when the document check verdict changes (initially only when not 'ok'). */
  onDocCheck?(verdict: DocCheck, doc: DocRef): void;
}

/** What this follower has loaded, for the snapshot document check (plan-2620 F9). */
export type LoadedDoc =
  | { kind: 'blob'; revision: string }
  | { kind: 'document'; projectId: string; documentId: string }
  | null;
export type DocCheck = 'ok' | 'different-document' | 'leader-model-changed';
export const DOC_CHECK_MESSAGES: Record<Exclude<DocCheck, 'ok'>, string> = {
  'different-document': 'Different document than the leader. Open the invitation link without a project of your own.',
  'leader-model-changed': 'Leader model changed. Reload to load the new version.',
};

/**
 * Compare the leader's snapshot document with what this follower loaded. A blob guest checks the
 * revision; a guest with its own project checks project and document id. A guest with its own
 * project facing a blob share cannot verify it (no hash of its own document) and is accepted,
 * as before plan-2620.
 */
export function compareDocRef(doc: DocRef | undefined, loaded: LoadedDoc): DocCheck {
  if (!doc || !loaded) return 'ok';
  if (doc.kind === 'connect-blob') {
    if (loaded.kind !== 'blob') return 'ok';
    return doc.revision.toLowerCase() === `sha256:${loaded.revision.toLowerCase()}` ? 'ok' : 'leader-model-changed';
  }
  if (doc.kind === 'url') {
    if (loaded.kind === 'blob') return 'different-document';
    return doc.projectId === loaded.projectId && doc.documentId === loaded.documentId ? 'ok' : 'different-document';
  }
  return 'ok';
}

interface Pending { head: MuSealHead; inner: MuInner; arrivalMs: number; replay: boolean }
type DriveValues = DriveSync['drives'][number];
type DriveFrame = Map<string, DriveValues>;
type MuPose = { pos: Vec3; rot: Quat; parent?: string };
type MuFrame = { mus: Map<number, MuState>; preplaced: Map<string, MuPose> };
interface Mirror { mu: RVMovingUnit; source: string; parent: Object3D }
const STREAMS = ['drive', 'mu', 'view'] as const;

/** Phase-2 receive pipeline; the only model mutations occur in the render hook.
 * Authentication/decode are serial, and rejected heads never reach mutable
 * address-book APIs or advance the acceptor's counters. */
export class FollowerApplier {
  private readonly acceptor: MuAcceptor;
  private book = new MuAddressBook();
  private tail: Promise<void> = Promise.resolve();
  private readonly reliable: Pending[] = [];
  private readonly latest: Record<MuStream, Pending | undefined> = { drive: undefined, mu: undefined, view: undefined };
  private acceptedEpochNo: number | undefined;
  private readonly controls: Array<HostState | MuRoomState> = [];
  private readonly interpolation: MuInterpolation<DriveFrame>;
  private readonly muInterpolation: MuInterpolation<MuFrame>;
  private readonly mirrors = new Map<number, Mirror>();
  private readonly muValues = new Map<number, MuState>();
  private readonly preplaced = new Map<string, {
    mu: RVMovingUnit; parent: Object3D | null; present: boolean;
    position: Vector3; quaternion: Quaternion; scale: Vector3;
  }>();
  private muManager: RVTransportManager | undefined;
  private restorePreplaced: (() => void) | undefined;
  private preplacedValues = new Map<string, MuPose>();
  private readonly posePosition: Vec3 = [0, 0, 0];
  private readonly poseRotation: Quat = [0, 0, 0, 1];
  private readonly localPosition = new Vector3();
  private readonly localRotation = new Quaternion();
  private readonly parentRotation = new Quaternion();
  private readonly now: () => number;
  private readonly key: Uint8Array | undefined;
  private readonly unhook: () => void;
  private readonly unrestored: () => void;
  private readonly problems = new Set<string>();
  private readonly unresolved = new Set<string>();
  private readonly driveCache = new Map<string, Pick<RVDrive, 'node' | 'applySyncData'>>();
  private writerStore: FollowerApplierHost['signalStore'] = null;
  private writer: Pick<SignalWriter, 'writerId' | 'set'> | undefined;
  private driveValues: DriveFrame = new Map();
  private baseKf: number | undefined;
  private appliedSnapshotSeq = -1;
  private acceptedEpoch: string | undefined;
  private generation = 0;
  private disposed = false;
  /** Set by a final `gone`: the follower keeps its last applied state and accepts nothing more. */
  private frozen = false;
  private snapshotBeforeIdentity = false;
  /** plan-2620: the last snapshot named another document; nothing is applied until one matches. */
  private docVerdict: DocCheck = 'ok';

  constructor(
    private readonly host: FollowerApplierHost,
    private selfId: string | undefined,
    private readonly options: FollowerApplierOptions,
  ) {
    if (options.plaintext ? options.sessionKey !== undefined : options.sessionKey?.length !== 32) {
      throw new Error('Choose a 32-byte session key or trusted plaintext mode');
    }
    if (options.writer && options.writer.writerId !== MULTIUSER_WRITER_ID) {
      throw new Error('Follower writes require replication:multiuser');
    }
    const hook = host.onFrame ?? host.onBeforeFrame;
    if (!hook) throw new Error('FollowerApplier requires a render-frame hook');
    this.key = options.sessionKey?.slice();
    this.now = options.now ?? (() => performance.now());
    this.acceptor = new MuAcceptor(selfId);
    this.interpolation = new MuInterpolation({ ...options, broadcastChannel: options.plaintext });
    this.muInterpolation = new MuInterpolation({ ...options, broadcastChannel: options.plaintext });
    this.unhook = hook.call(host, (_dt, nowMs) => this.applyFrame(nowMs));
    this.unrestored = host.followerMode.registerRestoreHook?.(() => this.clearSession()) ?? (() => {});
  }

  /** Resolves after authentication/admission, before render-frame application. */
  ingest(envelope: unknown): Promise<boolean> {
    if (!this.active || this.frozen) return Promise.resolve(false);
    // Relay controls are deliberately unencrypted and have no host sequence.
    if (this.isControl(envelope)) {
      const control = structuredClone(envelope);
      if (control.type === 'host_state' && control.state === 'gone') {
        // Final (plan-2383 Phase 4B): freeze the model at once, synchronously, so payload
        // work queued in the same turn cannot be admitted. Roster/status controls still flow.
        this.frozen = true;
        this.reliable.length = 0; this.clearLatest();
        return this.serial(async () => { this.options.onHostState?.(control); return true; }, undefined, true);
      }
      return this.serial(async () => {
        if (control.type === 'room_state') this.options.onRoomState?.(control);
        this.controls.push(control); return true;
      }, undefined, true);
    }
    if (!this.key) return Promise.resolve(false);
    let head: ReturnType<typeof validateEnvelope>;
    try { head = validateEnvelope(envelope); }
    catch (error) { this.invalidMessage(error); return Promise.resolve(false); }
    // Stream chunks use a different key and acceptor. Followers discard them before queueing/decryption.
    if (head.type === 'model_chunk') return Promise.resolve(false);
    const arrival = this.now(), generation = this.generation;
    return this.serial(async () => {
      const inner = await openMessage(this.key!, head, { backend: this.options.backend, book: this.book });
      if (generation !== this.generation) return false;
      return this.admit(head, inner, arrival);
    }, head);
  }

  /** Logical Phase-2 payload, without iv/ct; caller must be a trusted local BC. */
  ingestPlain(head: object, inner: unknown): Promise<boolean> {
    if (!this.active || this.frozen || !this.options.plaintext) return Promise.resolve(false);
    // Reuse the Phase-2 header validator without creating an encrypted message.
    let routing: MuSealHead;
    try { routing = validateEnvelope({ ...head, iv: 'AAAAAAAAAAAAAAAA', ct: 'AAAAAAAAAAAAAAAAAAAAAA' }); }
    catch (error) { this.invalidMessage(error); return Promise.resolve(false); }
    if (routing.type === 'model_chunk') return Promise.resolve(false);
    const captured = structuredClone(inner), arrival = this.now();
    return this.serial(async () => {
      validateInner(captured);
      // Validation uses a private copy. encodeInner may intern addresses, so it
      // must never run against the live receiver book before acceptance.
      const book = new MuAddressBook();
      if (this.book.baseKf !== undefined) {
        book.startKeyframe(this.book.baseKf);
        for (const address of this.book.table.toArray()) book.internForEncode(address);
        book.takePendingAdds();
      }
      let decoded: MuInner;
      if (captured.type === 'state_snapshot') {
        decoded = decodeInner(encodeInner(captured));
        // A targeted snapshot includes the whole broadcast namespace, including
        // currently unreferenced entries; keep its original index order.
        if (captured.addr) {
          decoded = { ...decoded as StateSnapshot, addr: AddressTable.fromArray(captured.addr).toArray() };
        }
      } else decoded = decodeInner(encodeInner(captured, book), book);
      if (routing.type !== decoded.type) throw new Error('Inner and header types differ');
      return this.admit(routing, decoded, arrival);
    }, routing);
  }

  expectSnapshot(): void { this.acceptor.expectSnapshot(); }
  /** plan-2620 P3: the host epoch this follower accepted; a guest's peer_state names it. */
  get hostEpoch(): { epoch: string; epochNo: number } | undefined {
    return this.acceptedEpoch !== undefined && this.acceptedEpochNo !== undefined
      ? { epoch: this.acceptedEpoch, epochNo: this.acceptedEpochNo } : undefined;
  }
  /** Adopt only a relay acknowledgement (or an explicit legacy relay fallback). */
  adoptSelfId(id: string): void {
    if (this.disposed) return;
    this.acceptor.setSelfId(id);
    this.selfId = id;
    if (this.snapshotBeforeIdentity) {
      this.snapshotBeforeIdentity = false;
      this.expectResync('identity-adopted');
    }
  }
  expectResync(reason = 'resync'): void {
    if (this.disposed) return;
    this.expectSnapshot(); this.options.onResyncNeeded?.(reason);
  }
  requestSnapshot(reason = 'snapshot-request'): void { this.expectResync(reason); }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unhook(); this.unrestored(); this.clearSession();
    for (const id of this.problems) clearProblem(id);
    this.problems.clear();
    this.key?.fill(0);
    // Cleanup only: follower mode is a boot property and is never switched off at runtime.
    // Leaving a session is an explicit navigation (buildLeaveUrl) that reloads without muRole=follower.
  }

  private get active(): boolean { return !this.disposed && this.host.followerMode.active; }

  /** `control` work (roster, status, the final gone) still runs on a frozen follower; payload work never does. */
  private serial(work: () => Promise<boolean>, head?: MuSealHead, control = false): Promise<boolean> {
    const generation = this.generation;
    const result = this.tail.then(async () => {
      if (!this.active || generation !== this.generation || (this.frozen && !control)) return false;
      try { return await work(); }
      catch (error) {
        if (this.active && generation === this.generation) this.invalidMessage(error, head);
        return false;
      }
    });
    this.tail = result.then(() => undefined, () => undefined);
    return result;
  }

  private admit(head: MuSealHead, inner: MuInner, arrivalMs: number): boolean {
    if (!this.active || this.frozen) return false;
    // Drop deterministically without consuming counters or the pending join.
    // Adoption requests a fresh snapshot if the relay sent state too early.
    if (head.type === 'state_snapshot' && head.target !== undefined && this.selfId === undefined) {
      this.snapshotBeforeIdentity = true;
      return false;
    }
    // plan-2620 P3: peer_state is guest → host only; a follower never admits it (no counter use).
    if (inner.type === 'peer_state') return false;
    const synchronising = this.acceptor.expectsSnapshot;
    const accepted = this.acceptor.accept(head);
    if (!accepted.ok) return false;
    if (accepted.startsEpoch) {
      this.reliable.length = 0; this.clearLatest();
      this.acceptedEpoch = head.epoch; this.acceptedEpochNo = head.epochNo;
    }
    if (isPresenceType(inner.type)) {
      // Own presence store, never the model queues: no keyframe can supersede it (Gate P3, round 3).
      this.options.onPresence?.(head, inner as PresenceInner);
      this.host.markRenderDirty?.();
      return true;
    }
    // These operations affect decoding only; no Store/Viewer mutation here.
    if (inner.type === 'state_snapshot') this.book.adoptSnapshot(inner);
    else if (inner.type === 'addr_add') this.book.applyAddrAdd(inner);
    const pending: Pending = {
      head, inner, arrivalMs,
      // Signals 7: replay belongs to the receiver's synchronisation, not the
      // packet's target. Either snapshot kind can discharge that replay debt.
      replay: inner.type === 'state_snapshot' && (accepted.startsEpoch || synchronising),
    };
    if (head.stream === 'drive' || head.stream === 'mu' || head.stream === 'view') this.latest[head.stream] = pending;
    else this.reliable.push(pending);
    // Applied in the render hook only: request that frame now (plan-2620 A).
    this.host.markRenderDirty?.();
    return true;
  }

  private applyFrame(nowMs: number): void {
    if (!this.active) return;
    if (this.frozen) {
      // Model state stays frozen at the last applied pose; roster/status controls still dispatch.
      for (const control of this.controls) this.options.onHostState?.(control);
      this.controls.length = 0;
      return;
    }
    this.host.followerMode.reassert?.();
    const queue = this.reliable;
    for (const stream of STREAMS) {
      const pending = this.latest[stream];
      if (pending) queue.push(pending);
    }
    this.clearLatest();
    queue.sort((a, b) => a.head.seq - b.head.seq);
    // A full snapshot supersedes buffered older state. Preserve the replay debt
    // if several keyframes arrived before this render (e.g. join + periodic).
    let snapshotSeq = -1, replay = false;
    for (const p of queue) if (p.inner.type === 'state_snapshot') {
      snapshotSeq = p.head.seq; replay ||= p.replay;
    }
    for (const p of queue) {
      if (p.head.seq < snapshotSeq || p.head.epoch !== this.acceptedEpoch) continue;
      if (p.inner.type !== 'state_snapshot' && p.head.seq <= this.appliedSnapshotSeq) continue;
      try { this.apply(p, replay); }
      catch (error) { this.invalidMessage(error); }
    }
    queue.length = 0;
    const sample = this.interpolation.sample('drive', nowMs);
    if (sample) for (const [address, after] of sample.after) {
      const before = sample.before.get(address) ?? after;
      this.resolveDrive(address)?.applySyncData(
        lerpScalar(before.p, after.p, sample.alpha), lerpScalar(before.s, after.s, sample.alpha),
      );
    }
    const musMoving = this.sampleMus(nowMs);
    // Keep frames coming until the interpolation has reached its target (plan-2620 A).
    if (stillMoving(sample) || musMoving) this.host.markRenderDirty?.();
    for (const control of this.controls) this.options.onHostState?.(control);
    this.controls.length = 0;
  }

  private apply(pending: Pending, replay: boolean): void {
    const { inner, head, arrivalMs } = pending;
    if (inner.type === 'state_snapshot' && this.options.loadedDoc) {
      const verdict = compareDocRef(inner.doc, this.options.loadedDoc());
      if (verdict !== this.docVerdict) { this.docVerdict = verdict; this.options.onDocCheck?.(verdict, inner.doc); }
    }
    // A mismatching document gets no snapshot and no delta applied (F9).
    if (this.docVerdict !== 'ok') return;
    if ('baseKf' in inner && inner.type !== 'state_snapshot' && inner.baseKf !== this.baseKf) {
      this.expectResync('base-mismatch'); return;
    }
    switch (inner.type) {
      case 'state_snapshot': {
        this.baseKf = inner.baseKf ?? inner.kf;
        this.appliedSnapshotSeq = head.seq;
        this.interpolation.reset(); this.driveValues = new Map(); this.driveCache.clear();
        this.syncSignals(inner.signals);
        // reapplyAll supplies the registry's shared { replay: true } context.
        if (replay) this.host.signalReapply.reapplyAll();
        for (const drive of inner.drives) {
          this.driveValues.set(drive.a, drive);
          this.resolveDrive(drive.a)?.applySyncData(drive.p, drive.s);
        }
        this.interpolation.push('drive', head.epoch, inner.simTime, arrivalMs, new Map(this.driveValues));
        this.applyMuSnapshot(inner, head, arrivalMs);
        this.options.onRunState?.(inner.run);
        if (inner.camera || inner.selection) this.options.onView?.(inner.camera, inner.selection);
        break;
      }
      case 'signal_delta': this.syncSignals(inner.signals); break;
      case 'sim_state': this.options.onRunState?.(inner.run); break;
      case 'drive_sync':
        for (const drive of inner.drives) this.driveValues.set(drive.a, drive);
        this.interpolation.push('drive', head.epoch, inner.simTime, arrivalMs, new Map(this.driveValues));
        break;
      case 'view_sync': this.options.onView?.(inner.camera, inner.selection); break;
      case 'mu_lifecycle': this.applyMuLifecycle(inner); break;
      case 'mu_sync': this.applyMuSync(inner, head, arrivalMs); break;
      case 'addr_add': break; // Already admitted into the decoding namespace.
    }
  }

  private syncSignals(signals: StateSnapshot['signals']): void {
    const store = this.host.signalStore;
    if (!store) throw new Error('Follower signal store is unavailable');
    if (this.writerStore !== store) {
      this.writerStore = store;
      this.writer = this.options.writer ?? store.createWriter(MULTIUSER_WRITER_ID, 'remote');
    }
    // The Store is edge-driven. Periodic keyframes write only changed levels;
    // historian/edge subscribers never receive a synthetic replay broadcast.
    for (const signal of signals) if (store.get(signal.name) !== signal.value) {
      this.writer!.set(signal.name, signal.value);
    }
  }

  private resolveDrive(address: string): Pick<RVDrive, 'node' | 'applySyncData'> | undefined {
    const cached = this.driveCache.get(address);
    if (cached) return cached;
    const root = this.host.currentModelRoot, registry = this.host.registry;
    // Wire locators are occurrence addresses. Never call a name/suffix lookup
    // or findNodeForUser's guessing stages on this stored reference.
    let node: Object3D | null | undefined;
    try { node = root && registry?.resolveAddressIn(root, address); }
    catch { node = null; } // A malformed/unresolved locator is a Problem, never a frame failure.
    const drive = node ? this.host.drives.find(d => d.node === node) : undefined;
    if (drive) { this.driveCache.set(address, drive); return drive; }
    this.unresolvedAddress(address, 'drive');
    return undefined;
  }

  private unresolvedAddress(address: string, kind: string): void {
    if (!this.unresolved.has(address)) {
      this.unresolved.add(address);
      this.problem({
        id: `multiuser:${this.selfId}:address:${address}`, severity: 'warning', code: 'multiuser-unresolved-address',
        title: `Replicated ${kind} address could not be resolved`, detail: `Address: ${address}`, componentType: 'Multiuser',
      });
    }
  }

  private resolveNode(address: string, kind: string): Object3D | undefined {
    let node: Object3D | null | undefined;
    try { node = this.host.currentModelRoot && this.host.registry?.resolveAddressIn(this.host.currentModelRoot, address); }
    catch { node = null; }
    if (!node) this.unresolvedAddress(address, kind);
    return node ?? undefined;
  }

  private prepareMus(): RVTransportManager | undefined {
    // DES owns a different MU collection; continuous replication must leave it alone.
    if (this.host.simulationKernel?.mode === 'des') return undefined;
    const tm = this.host.transportManager;
    if (this.muManager && this.muManager !== tm) this.clearMuState();
    if (!tm) return undefined;
    if (!this.muManager) {
      this.muManager = tm;
      this.restorePreplaced = capturePreplacedState(tm);
    }
    return tm;
  }

  private reconcileMirrors(mus: MuState[], complete: boolean): void {
    const tm = this.muManager!;
    if (complete) {
      const keys = new Set(mus.map(mu => mu.k));
      for (const key of this.mirrors.keys()) if (!keys.has(key)) this.removeMirror(key);
    }
    for (const state of mus) {
      const old = this.mirrors.get(state.k);
      if (old && old.source === state.src && !old.mu.markedForRemoval && tm.hasMU(old.mu)) continue;
      if (old && !complete) { this.expectResync('mu-source-mismatch'); continue; }
      if (old) this.removeMirror(state.k);
      const sourceNode = this.resolveNode(state.src, 'MU source');
      const source = sourceNode && tm.sources.find(source => source.node === sourceNode);
      if (!source?.muTemplate || !source.spawnParent) {
        this.unresolvedAddress(state.src, 'MU source'); this.expectResync('mu-source-unavailable'); continue;
      }
      if (state.parent && !this.resolveNode(state.parent, 'MU grip')) {
        this.expectResync('mu-parent-unavailable'); continue;
      }
      const template = source.muTemplate;
      const clone = template.clone();
      stripIdentity(clone);
      clone.traverse(child => { child.visible = true; child.matrixWorldAutoUpdate = true; });
      // A wire key is only a session counter. It never enters the authored id index.
      clone.name = `Multiuser MU ${state.k}`;
      clone.matrixAutoUpdate = clone.matrixWorldAutoUpdate = true;
      spawnCloneScale(template, source.spawnParent, clone.scale);
      source.spawnParent.add(clone);
      const info = computeTemplateAABBInfo(clone);
      const mu = new RVMovingUnit(clone, state.src, info.halfSize, info.localCenter);
      tm.trackSpawnedMU(mu);
      this.mirrors.set(state.k, { mu, source: state.src, parent: source.spawnParent });
      this.applyPose(mu, source.spawnParent, state);
    }
  }

  private removeMirror(key: number): void {
    const mirror = this.mirrors.get(key);
    if (!mirror) return;
    mirror.mu.markedForRemoval = true;
    // The follower has no fixed tick, so the manager's deferred removal never runs.
    this.muManager!.removeMU(mirror.mu, false);
    mirror.mu.node.removeFromParent();
    this.mirrors.delete(key);
    this.muValues.delete(key);
  }

  private resolvePreplaced(address: string) {
    const cached = this.preplaced.get(address);
    if (cached) return cached;
    const node = this.resolveNode(address, 'preplaced MU');
    const mu = node && this.muManager!.preplacedMUs.find(mu => mu.node === node);
    if (!mu) { this.unresolvedAddress(address, 'preplaced MU'); return undefined; }
    const entry = {
      mu, parent: node!.parent, present: node!.visible,
      position: node!.position.clone(), quaternion: node!.quaternion.clone(), scale: node!.scale.clone(),
    };
    this.preplaced.set(address, entry);
    return entry;
  }

  private setPreplacedPresent(address: string, present: boolean): void {
    const entry = this.resolvePreplaced(address);
    if (!entry) return;
    if (present && !entry.present) {
      const node = entry.mu.node;
      if (entry.parent) entry.parent.add(node); else node.removeFromParent();
      node.position.copy(entry.position); node.quaternion.copy(entry.quaternion); node.scale.copy(entry.scale);
      node.matrixAutoUpdate = node.matrixWorldAutoUpdate = true;
      node.updateWorldMatrix(true, true); entry.mu.updateAABB();
    }
    entry.present = present;
    entry.mu.node.visible = present;
    // Authored nodes never enter the mirrored clone removal pass.
    if (!present) this.preplacedValues.delete(address);
  }

  protected applyMuSnapshot(snapshot: StateSnapshot, head: MuSealHead, arrivalMs: number): void {
    if (!this.prepareMus()) return;
    this.muInterpolation.reset(); this.preplacedValues.clear();
    this.muValues.clear();
    this.reconcileMirrors(snapshot.mus, true);
    for (const state of snapshot.preplaced) {
      this.setPreplacedPresent(state.a, state.present);
      if (state.present && state.pos && state.rot) this.preplacedValues.set(state.a, { pos: state.pos, rot: state.rot, parent: state.parent });
    }
    this.pushMus(snapshot.mus, head, snapshot.simTime, arrivalMs);
    this.sampleMus(arrivalMs);
  }

  protected applyMuLifecycle(lifecycle: MuLifecycle): void {
    if (!this.prepareMus()) return;
    // A reliable topology change is a discontinuity, never interpolate across it.
    this.muInterpolation.reset();
    this.reconcileMirrors(lifecycle.spawned ?? [], false);
    for (const state of lifecycle.spawned ?? []) {
      const mirror = this.mirrors.get(state.k);
      if (mirror?.source === state.src) {
        this.muValues.set(state.k, state);
        this.applyPose(mirror.mu, mirror.parent, state);
      }
    }
    for (const key of lifecycle.removed ?? []) this.removeMirror(key);
    for (const address of lifecycle.preplacedRemoved ?? []) this.setPreplacedPresent(address, false);
    for (const address of lifecycle.preplacedRestored ?? []) this.setPreplacedPresent(address, true);
    this.muManager!.updatePoolMatrices();
  }

  protected applyMuSync(sync: MuSync, head: MuSealHead, arrivalMs: number): void {
    if (!this.prepareMus()) return;
    // Cumulative deltas omit unchanged MUs. Only reliable despawns and complete
    // snapshots can remove a mirror; an empty delta leaves every pose intact.
    this.reconcileMirrors(sync.mus, false);
    for (const state of sync.preplaced ?? []) {
      if (this.resolvePreplaced(state.a)?.present) this.preplacedValues.set(state.a, state);
    }
    this.pushMus(sync.mus, head, sync.simTime, arrivalMs);
  }

  private pushMus(mus: MuState[], head: MuSealHead, simTime: number, arrivalMs: number): void {
    for (const state of mus) if (this.mirrors.get(state.k)?.source === state.src) this.muValues.set(state.k, state);
    this.muInterpolation.push('mu', head.epoch, simTime, arrivalMs, {
      mus: new Map(this.muValues), preplaced: new Map(this.preplacedValues),
    });
  }

  /** Returns whether the MU interpolation is still moving. */
  private sampleMus(nowMs: number): boolean {
    if (this.host.simulationKernel?.mode === 'des') return false;
    const sample = this.muInterpolation.sample('mu', nowMs);
    if (!sample) return false;
    for (const [key, after] of sample.after.mus) {
      const mirror = this.mirrors.get(key);
      if (mirror) this.applyPose(mirror.mu, mirror.parent, after, sample.before.mus.get(key), sample.alpha);
    }
    for (const [address, after] of sample.after.preplaced) {
      const entry = this.preplaced.get(address);
      if (entry?.present) this.applyPose(entry.mu, entry.parent, after, sample.before.preplaced.get(address), sample.alpha);
    }
    this.muManager?.updatePoolMatrices();
    return stillMoving(sample);
  }

  private applyPose(mu: RVMovingUnit, defaultParent: Object3D | null, after: MuPose, before = after, alpha = 1): void {
    const parent = after.parent ? this.resolveNode(after.parent, 'MU grip') : defaultParent;
    if (after.parent && !parent) return;
    const node = mu.node;
    if (parent && node.parent !== parent) parent.add(node);
    else if (!parent) node.removeFromParent();
    // Local grip poses and free world poses are different coordinate frames.
    if (before.parent !== after.parent) before = after;
    lerpVec3(this.posePosition, before.pos, after.pos, alpha);
    slerpQuat(this.poseRotation, before.rot, after.rot, alpha);
    this.localPosition.fromArray(this.posePosition); this.localRotation.fromArray(this.poseRotation);
    if (!after.parent && parent) {
      parent.updateWorldMatrix(true, false);
      parent.worldToLocal(this.localPosition);
      parent.getWorldQuaternion(this.parentRotation).invert();
      this.localRotation.premultiply(this.parentRotation);
    }
    node.matrixAutoUpdate = node.matrixWorldAutoUpdate = true;
    mu.setPosition(this.localPosition); mu.setQuaternion(this.localRotation);
    node.updateWorldMatrix(true, true); mu.updateAABB();
  }

  protected clearMuState(): void {
    for (const key of this.mirrors.keys()) this.removeMirror(key);
    this.restorePreplaced?.();
    this.muManager?.updatePoolMatrices();
    this.muInterpolation.reset(); this.preplaced.clear(); this.preplacedValues.clear();
    this.muValues.clear();
    this.muManager = undefined; this.restorePreplaced = undefined;
  }

  private clearLatest(): void { this.latest.drive = this.latest.mu = this.latest.view = undefined; }
  private clearSession(): void {
    this.generation++;
    this.reliable.length = this.controls.length = 0; this.clearLatest();
    this.acceptor.reset(); this.book = new MuAddressBook(); this.interpolation.reset();
    this.snapshotBeforeIdentity = false;
    this.baseKf = this.acceptedEpoch = this.acceptedEpochNo = undefined; this.appliedSnapshotSeq = -1;
    this.driveValues.clear(); this.driveCache.clear(); this.unresolved.clear();
    this.writer = undefined; this.writerStore = null;
    this.clearMuState();
    for (const id of this.problems) clearProblem(id);
    this.problems.clear();
  }

  private isControl(value: unknown): value is HostState | MuRoomState {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const v = value as Record<string, unknown>;
    return v.type === 'room_state' || (v.type === 'host_state' && ['present', 'reconnecting', 'gone'].includes(String(v.state)));
  }
  private invalidMessage(error: unknown, head?: MuSealHead): void {
    if (error instanceof MuCodecError && (error.code === 'resync-required'
      || (error.code === 'invalid-field' && head?.type === 'mu_sync'))) {
      // Old addressed packets may no longer decode against the current table.
      // They cannot advance the acceptor, and must not provoke a new resync.
      if (head && ((this.acceptedEpoch !== undefined && head.epoch !== this.acceptedEpoch)
        || head.seq <= this.acceptor.lastSnapshotSeq)) return;
      this.expectResync(error.code === 'invalid-field' ? 'mu-state-incomplete' : 'base-mismatch'); return;
    }
    this.problem({
      id: `multiuser:${this.selfId}:message`, severity: 'warning', code: 'multiuser-invalid-message',
      title: 'Replicated message was rejected', detail: String(error), componentType: 'Multiuser',
    });
  }
  private problem(problem: ProblemInput): void {
    this.problems.add(problem.id); reportProblem(problem); this.options.onProblem?.(problem);
  }
}
