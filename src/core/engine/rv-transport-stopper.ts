// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { Box3, Vector3, type Object3D } from 'three';
import type { ComponentContext, ComponentSchema, RVComponent } from './rv-component-registry';
import {
  getComponentInstances,
  loadSchemaFromSpec,
  registerComponent,
  removeComponentInstance,
  setComponentInstance,
} from './rv-component-registry';
import type { RVTransportManager } from './rv-transport-manager';
import type { AABB } from './rv-aabb';
import type { RVMovingUnit } from './rv-mu';
import { sweptClamp } from './rv-swept-aabb';
import { clearProblem, reportProblem } from '../hmi/problems-store';
import {
  isRuntimeReplica,
  isRuntimeTemplateNode,
  notifyReplicatingComponentChanged,
  syncRuntimeReplicas,
  type RuntimeReplicaInfo,
} from './rv-runtime-clone-replicas';
import { trackInitWork } from './rv-init-work';
import { updateWorldMatrixForStep } from './rv-world-matrix';

/** Problems code: a pushing stopper presses a part into a fixed obstacle (plan-2325 F4). */
export const STOPPER_PUSH_BLOCKED_CODE = 'transport-stopper-push-blocked';

type StopperPushModule = typeof import('./rv-stopper-push');
let _pushModule: StopperPushModule | null = null;
let _pushLoading: Promise<void> | null = null;

/** The push step module once loaded, else null (plan-2325: loaded on demand). */
export function stopperPushModule(): StopperPushModule | null { return _pushModule; }

/**
 * Load the push step (`rv-stopper-push.ts`); `init` reports it as init work
 * (`rv-init-work.ts`), a live edit only requests it. Idempotent; may retry.
 */
export function loadStopperPush(): Promise<void> {
  return _pushLoading ??= import('./rv-stopper-push').then((m) => { _pushModule = m; }, (e) => {
    _pushLoading = null;
    console.warn('[TransportStopper] loading the push step failed:', e);
  });
}

/** True when `mu` is the carrier of `stopper` or carries that carrier (plan-2325 F10). */
export function isOwnCarrier(stopper: RVTransportStopper, mu: object): boolean {
  for (let c: RVMovingUnit | null = stopper.carrier; c; c = c.loadedOn) {
    if (c === mu) return true;
  }
  return false;
}

let _nextStopperId = 1;

/** Something whose position jumps are counted (an `RVDrive`, a `Chain` forwarding its drive). */
interface MotionRevSource { readonly discontinuityRev?: number }

/**
 * A moving box collider that arrests kinematically transported MUs at contact
 * — or, with `Push`, pushes free MUs it moves into (plan-2325).
 *
 * `Push` turns the stopper into a kinematic pusher (a chain dog): every
 * transport tick the box's horizontal motion since the previous tick is swept
 * against the free MUs, a part in its way is moved to the box's front face and
 * parts touching it ahead are pushed along (`rv-stopper-push.ts`). Push needs a
 * continuous pose history: {@link markDiscontinuity} (reset, model change, a
 * layout transform, a jump of a drive or chain that moves it) drops it for one
 * tick, so a teleport never pushes. The component declares
 * `runtimeClone: 'replicate'`, so a stopper on a chain-element or MU template
 * rides on every runtime clone (`rv-runtime-clone-replicas.ts`).
 */
export class RVTransportStopper implements RVComponent {
  static readonly schema: ComponentSchema = loadSchemaFromSpec('TransportStopper');
  readonly node: Object3D;
  isOwner = true;
  Enabled = true;
  /** Collider center in local glTF coordinates, millimetres. */
  Center = new Vector3();
  Size = new Vector3(100, 100, 100);
  /** If set to true, the stopper pushes free MUs it moves into (plan-2325). */
  Push = false;
  readonly bounds = new Box3();
  /** World bounds at the end of the previous transport tick (valid while {@link hasPrev}). */
  readonly prevBounds = new Box3();
  /** True while {@link prevBounds} is a continuous predecessor of {@link bounds}. */
  hasPrev = false;
  /** The MU this stopper rides on (a replica on a Source MU), else null — F10: never pushed or braked by it. */
  carrier: RVMovingUnit | null = null;
  /** Stable id for the Problems entry (replicas have no node path). */
  readonly stopperId = _nextStopperId++;
  private readonly localBounds = new Box3();
  private manager: RVTransportManager | null = null;
  private _boundsValid = false;
  private _discontinuous = true;
  private _runtimeTemplate = false;
  private _disposed = false;
  private _layoutUnsub: (() => void) | null = null;
  private _motionSources: MotionRevSource[] | null = null;
  private _motionRev = Number.NaN;
  private _pushBlockedReported = false;

  constructor(node: Object3D) { this.node = node; }

  /** True on the template of a runtime clone owner — the stopper then never acts. */
  get isRuntimeTemplate(): boolean { return this._runtimeTemplate; }

  init(ctx: ComponentContext): void {
    this.manager = ctx.transportManager;
    const replica = isRuntimeReplica(this);
    // A stopper constructed on a clone template later (editor add / undo) is
    // inert from the start; the owner rebuilds its clones' replicas below.
    if (!replica && isRuntimeTemplateNode(this.node)) this._runtimeTemplate = true;
    if (!this._runtimeTemplate) this.manager.stoppers.add(this);
    if (this.Push && !_pushModule) trackInitWork(loadStopperPush());
    // F14: a layout transform (planner move, inspector, snap flip) is no motion.
    if (typeof ctx.events?.on === 'function') {
      this._layoutUnsub = ctx.events.on('layout-transform-update', () => this.markDiscontinuity());
    }
    if (!replica) notifyReplicatingComponentChanged(this.node);
  }

  /** IMPLEMENTS RuntimeReplicaAware::setRuntimeTemplate — inert on a clone template (plan-2325). */
  setRuntimeTemplate(inert: boolean): void {
    if (this._runtimeTemplate === inert) return;
    this._runtimeTemplate = inert;
    this.markDiscontinuity();
    if (inert) this.manager?.stoppers.delete(this);
    else if (this.manager && !this._disposed) this.manager.stoppers.add(this);
  }

  /** IMPLEMENTS RuntimeReplicaAware::onRuntimeReplica — remember the carrier MU (F10). */
  onRuntimeReplica(info: RuntimeReplicaInfo): void {
    this.carrier = info.carrier;
  }

  /**
   * Refresh once per transport tick, after the owning axis has moved.
   * `shiftPrev = false` only recomputes the current box (the second push pass
   * of a stopper riding an MU, after its carrier moved) and keeps the history.
   */
  updateBounds(shiftPrev = true): void {
    if (!shiftPrev) {
      if (!this._computeBounds()) {
        this._boundsValid = false;
        this.hasPrev = false;
      }
      return;
    }
    const continuous = this._boundsValid && !this._discontinuous;
    if (this._boundsValid) this.prevBounds.copy(this.bounds);
    this._discontinuous = false;
    if (!this._computeBounds()) {
      this._boundsValid = false;
      this.hasPrev = false;
      return;
    }
    this._boundsValid = true;
    let jumped = false;
    if (this.Push) {
      const rev = this._readMotionRev();
      jumped = rev !== this._motionRev;
      this._motionRev = rev;
    }
    this.hasPrev = continuous && !jumped;
  }

  /** Box from Center/Size under the node's world matrix; false (and empty) when disabled or degenerate. */
  private _computeBounds(): boolean {
    if (!this.Enabled || !Number.isFinite(this.Size.x + this.Size.y + this.Size.z)
      || this.Size.x <= 0 || this.Size.y <= 0 || this.Size.z <= 0) {
      this.bounds.makeEmpty();
      return false;
    }
    this.localBounds.min.copy(this.Center).addScaledVector(this.Size, -0.5).multiplyScalar(0.001);
    this.localBounds.max.copy(this.Center).addScaledVector(this.Size, 0.5).multiplyScalar(0.001);
    updateWorldMatrixForStep(this.node); // previous step's pose on every step (plan-2330 3b, plan-2676 F8)
    this.bounds.copy(this.localBounds).applyMatrix4(this.node.matrixWorld);
    return true;
  }

  /**
   * F14: the next tick has no continuous predecessor — reset, model change, a
   * layout / transform op, a jump of the drive moving this stopper. The push
   * resumes one tick later; a teleport never pushes. No path-length heuristic.
   */
  markDiscontinuity(): void {
    this._discontinuous = true;
    this.hasPrev = false;
    this._motionSources = null;
  }

  /** Sum of the jump counters of every motion source above this node (drives, chains). */
  private _readMotionRev(): number {
    let sources = this._motionSources;
    if (!sources) {
      sources = [];
      for (let n: Object3D | null = this.node; n; n = n.parent) {
        for (const inst of getComponentInstances(n)) {
          if (typeof (inst as MotionRevSource).discontinuityRev === 'number') sources.push(inst as MotionRevSource);
        }
      }
      this._motionSources = sources;
    }
    let rev = 0;
    for (let i = 0; i < sources.length; i++) rev += sources[i].discontinuityRev ?? 0;
    return rev;
  }

  /** Swept AABB contact; returns the allowed travel without tunnelling.
   *  Delegates to the shared swept-AABB kernel (plan-521), unchanged behaviour. */
  clampTravel(mu: AABB, direction: Vector3, distance: number): number {
    return sweptClamp(this.bounds, mu, direction, distance);
  }

  /** F4: a part pushed by this stopper ran into a fixed obstacle — one Problems entry per stopper. */
  reportPushBlocked(): void {
    if (this._pushBlockedReported) return;
    this._pushBlockedReported = true;
    reportProblem({
      id: this._problemId(),
      severity: 'warning',
      code: STOPPER_PUSH_BLOCKED_CODE,
      title: `Pushing stopper on "${this.node.name}" presses a part into an obstacle`,
      detail: 'A Transport Stopper with Push moved a part into a fixed obstacle (a stopper without Push or a '
        + 'blocking Zone). The pusher is kinematic and cannot be held, so the part now overlaps the obstacle. '
        + 'Release the obstacle in time or change the layout.',
    });
  }

  /** True once this stopper reported {@link STOPPER_PUSH_BLOCKED_CODE} (diagnostics, tests). */
  get pushBlockedReported(): boolean { return this._pushBlockedReported; }

  /** Drop the Problems entry and the push history (sim reset, model change, dispose). */
  resetPush(): void {
    this.markDiscontinuity();
    this._boundsValid = false;
    if (this._pushBlockedReported) {
      this._pushBlockedReported = false;
      clearProblem(this._problemId());
    }
  }

  private _problemId(): string {
    return `${STOPPER_PUSH_BLOCKED_CODE}:${this.stopperId}`;
  }

  /**
   * Live inspector edit, undo and redo end here. A changed `Center` / `Size`
   * moves the box without any motion, so the pose history is dropped (no
   * phantom push); then the values go to the runtime replicas, which do the same.
   */
  reapplyConfig(): void {
    this.markDiscontinuity();
    if (this.Push) void loadStopperPush();
    syncRuntimeReplicas(this);
  }

  /** IMPLEMENTS PoseDiscontinuityAware::onPoseDiscontinuity — a transform op or path wrap moved the node. */
  onPoseDiscontinuity(): void {
    this.markDiscontinuity();
  }

  dispose(): void {
    if (this._disposed) return;
    this._disposed = true;
    this.manager?.stoppers.delete(this);
    this.manager = null;
    this._layoutUnsub?.();
    this._layoutUnsub = null;
    this.resetPush();
    this.carrier = null;
    removeComponentInstance(this.node, this);
    // A template stopper removed in the editor: the clone owner drops its replicas.
    if (!isRuntimeReplica(this)) notifyReplicatingComponentChanged(this.node);
  }
}

registerComponent({
  type: 'TransportStopper',
  displayName: 'Transport Stopper',
  schema: RVTransportStopper.schema,
  capabilities: {
    authorable: true,
    // plan-2325: a stopper on a chain-element / MU template rides on every runtime clone.
    runtimeClone: 'replicate',
    ui: { badge: '#e88a32', filter: 'Transport Stoppers', category: 'transport' },
  },
  create: node => new RVTransportStopper(node),
  afterCreate: (instance, node) => setComponentInstance(node, instance),
});
