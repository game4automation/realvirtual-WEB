// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { Quaternion, Vector3, type Object3D } from 'three';
import { loadSchemaFromSpec, registerComponent, removeComponentInstance, type ComponentContext, type RVComponent } from './rv-component-registry';
import { createSignalWriter, type SignalWriter } from './rv-signal-store';
import { isSignalLiveControlled, subscribeLiveControl } from './rv-slot-authority';
import { slotDeclare, slotUndeclare, slotWrite } from './rv-slot-io';
import { NodeRegistry } from './rv-node-registry';
import { isComponentReference } from './rv-node-path-rewrite.mjs';
import { storedReadOptions, hasCarriedRootComponent } from './rv-carried-root-keys';
import { getAssetReference } from './rv-asset-reference';
import { RV_PLACEMENT_DISABLED_KEY } from './rv-authored-keys';
import { refreshWorldMatrix } from './rv-world-matrix';
import { chainToPose } from './rv-robot-pose';
import { clearResolvedReferences, recordResolvedReference } from './rv-resolved-reference-holders';
import { clearProblem, reportProblem } from '../hmi/problems-store';

const SLOTS = ['X', 'Y', 'Z', 'A', 'B', 'C', 'Valid'] as const;
type Mode = 'continuous' | 'des';
type Events = NonNullable<ComponentContext['events']>;
type State = 'resolved' | 'pending' | 'disabled' | 'missing' | 'ambiguous';
const SOURCE_PROBLEMS = { pending: 'pose-signals-source-pending', disabled: 'pose-signals-source-disabled',
  missing: 'pose-signals-source-missing', ambiguous: 'pose-signals-source-ambiguous' } as const;
const REFERENCE_PROBLEMS = { pending: 'pose-signals-reference-pending', disabled: 'pose-signals-reference-disabled',
  missing: 'pose-signals-reference-missing', ambiguous: 'pose-signals-reference-ambiguous' } as const;
interface Hub { components: Set<RVPoseSignals>; mode: Mode; readMode: (() => Mode) | null; suspended: boolean; }
const hubs = new WeakMap<Events, Hub>();
function hubFor(events: Events): Hub {
  let hub = hubs.get(events);
  if (!hub) { hub = { components: new Set(), mode: 'continuous', readMode: null, suspended: false }; hubs.set(events, hub); }
  return hub;
}

/** Per-viewer hub: the plugin needs no model scan and no viewer access (plugins 1–3). */
export function samplePoseSignals(events: Events, mode: Mode): void {
  const hub = hubFor(events); hub.mode = mode;
  for (const component of hub.components) component.sample(mode);
}
/** Set host mode without inspecting any model content during plugin init. */
export function setPoseSignalsMode(events: Events, mode: Mode, readMode?: (() => Mode) | null): void {
  const hub = hubFor(events); hub.mode = mode;
  if (readMode !== undefined) hub.readMode = readMode;
}
export function disposePoseSignals(events: Events, modelCleared = false): void {
  const hub = hubs.get(events);
  if (hub) for (const component of hub.components) component.dispose(modelCleared);
  // Keep only mode/activation state for the next model. No model object remains.
}
export function suspendPoseSignals(events: Events, suspended: boolean): void {
  const hub = hubFor(events); hub.suspended = suspended;
  for (const component of hub.components) component.setSuspended(suspended);
}

function disabled(node: Object3D): boolean {
  for (let n: Object3D | null = node; n; n = n.parent) {
    if (n.userData[RV_PLACEMENT_DISABLED_KEY] === true || getAssetReference(n)?.enabled === false) return true;
  }
  return false;
}
function under(node: Object3D | null, root: Object3D): boolean {
  for (let n = node; n; n = n.parent) if (n === root) return true;
  return false;
}

/** Runtime scratch only: never captures a world pose at build time (component-model 10). */
export class RVPoseSignals implements RVComponent {
  static readonly schema = loadSchemaFromSpec('PoseSignals');
  isOwner = true;
  Active = true;
  Source: unknown = null;
  Frame = 'World';
  Reference: unknown = null;
  X: unknown = null; Y: unknown = null; Z: unknown = null;
  A: unknown = null; B: unknown = null; C: unknown = null; Valid: unknown = null;
  private context: ComponentContext | null = null;
  private writer: SignalWriter | null = null;
  private source: Object3D | null = null;
  private reference: Object3D | null = null;
  private sourceState: State = 'missing';
  private referenceState: State = 'missing';
  private targets: Array<string | null> = SLOTS.map(() => null);
  private published: Array<number | boolean | undefined> = SLOTS.map(() => undefined);
  private readonly batch: Record<string, number | boolean> = Object.create(null);
  private readonly changed: number[] = [];
  private readonly values = [0, 0, 0, 0, 0, 0];
  private readonly position = new Vector3();
  private readonly framePosition = new Vector3();
  private readonly rotation = new Quaternion();
  private readonly frameRotation = new Quaternion();
  private readonly pos = [0, 0, 0];
  private readonly quat = [0, 0, 0, 1];
  private offs: Array<() => void> = [];
  private targetOffs: Array<() => void> = [];
  private nodePath = '';
  private problemCode: string | null = null;
  private ready = false;
  private suspended = false;
  private resetting = false;
  private refreshing = false;
  private sampling = false;
  private resample = false;
  private revision = 0;

  constructor(readonly node: Object3D) {}
  private config(): Record<string, unknown> { return this.node.userData.realvirtual?.PoseSignals ?? {}; }
  private mode(): Mode {
    const hub = this.context?.events ? hubFor(this.context.events) : null;
    return hub?.readMode?.() ?? hub?.mode ?? 'continuous';
  }

  init(context: ComponentContext): void {
    this.context = context;
    // This address lifecycle owns the resolved objects, including the loader's
    // reference-holder bookkeeping. Never retain an earlier materialisation.
    this.Source = null; this.Reference = null; clearResolvedReferences(this);
    this.nodePath = context.registry.getPathForNode(this.node) ?? NodeRegistry.computeNodePath(this.node);
    this.writer = createSignalWriter(context.signalStore, `component:PoseSignals:${this.nodePath}`, 'component', { slotContext: this.nodePath });
    for (const slot of SLOTS) slotDeclare(this, slot, 'feedback', { initial: slot === 'Valid' ? false : 0 });
    if (context.events) {
      const hub = hubFor(context.events); hub.components.add(this); this.suspended = hub.suspended;
    }
    this.listen();
    if (!context.expectSceneReady) this.onSceneReady();
  }

  private listen(): void {
    const events = this.context?.events;
    if (!events || this.offs.length || this.suspended) return;
    this.offs.push(events.on('layout-content-removed', ({ root }) => {
      // This event precedes registry removal. Release departed objects immediately;
      // retry only after the registry has removed them, using the unchanged address.
      if (under(this.node, root)) { this.dispose(); return; }
      const sourceRemoved = under(this.source, root), referenceRemoved = under(this.reference, root);
      if (sourceRemoved || referenceRemoved) {
        if (sourceRemoved) { this.source = null; this.sourceState = 'pending'; }
        if (referenceRemoved) { this.reference = null; this.referenceState = 'pending'; }
        this.rememberResolved(); this.invalidate(); this.sample(this.mode());
      }
      const context = this.context;
      queueMicrotask(() => { if (this.context === context && !this.suspended) this.refresh(); });
    }));
    for (const event of ['layout-content-added', 'placements-materialized', 'socket-swap-completed',
      'editor-structure-changed', 'component-reloaded', 'signal-binding-applied'] as const) {
      this.offs.push(events.on(event, () => this.refresh()));
    }
    this.offs.push(events.on('component-field-changed', ({ nodePath, componentType }) => {
      if (componentType.replace(/_\d+$/, '') === 'PoseSignals'
        && nodePath === this.context?.registry.getPathForNode(this.node)) this.refresh();
    }));
    this.offs.push(events.on('simulation-reset', () => {
      this.resetting = true; this.invalidate();
      // Reset phases are synchronous. If one throws, reset-complete is omitted;
      // release the gate after that stack unwinds so the next tick can republish.
      queueMicrotask(() => { this.resetting = false; });
    }));
    // Reset-complete is AFTER drive resets and input replay, regardless of listener order.
    this.offs.push(events.on('simulation-reset-complete', () => { this.resetting = false; this.invalidate(); this.refresh(); }));
    // ModelLoadController.clearModel drops the viewer's store/registry and resets
    // slot authority BEFORE this event. Writing to that retired store is pointless.
    this.offs.push(events.on('model-cleared', () => this.dispose(true)));
    this.offs.push(this.context!.signalStore.subscribeForce(() => this.sample(this.mode())));
    this.offs.push(this.context!.signalStore.onRenameEnded(() => this.refresh()));
  }

  onSceneReady(): void { this.ready = true; this.refresh(); }
  reapplyConfig(field?: string): void {
    // Undo/redo uses this same path. A binding changes its publication baseline even
    // if its source rests; a frame/source edit invalidates the complete pose + Valid.
    const index = SLOTS.indexOf(field as typeof SLOTS[number]);
    if (index >= 0) this.published[index] = undefined;
    else this.invalidate();
    this.published[6] = undefined;
    this.refresh();
  }
  private invalidate(): void { this.revision++; this.published.fill(undefined); }

  private resolve(field: string): { node: Object3D | null; state: State } {
    const context = this.context!, ref = this.config()[field];
    if (field === 'Source' && ref == null) return { node: this.node, state: disabled(this.node) ? 'disabled' : 'resolved' };
    if (!isComponentReference(ref)) return { node: null, state: 'missing' };
    // Address only. An explicitly unresolved legacy reference retains its verdict;
    // no name, path or best-effort lookup can select a pose source.
    if (!ref.address) return { node: null, state: ref.reason === 'ambiguous' ? 'ambiguous' : 'missing' };
    const options = storedReadOptions(this.node, 'PoseSignals', field, ref)
      ?? (hasCarriedRootComponent(this.node, 'PoseSignals') ? { scope: this.node } : undefined);
    const read = context.registry.readStoredRef(options?.scope ? null : this.node, ref, options);
    if (read.status === 'resolved') return disabled(read.node)
      ? { node: null, state: 'disabled' } : { node: read.node, state: 'resolved' };
    if (read.status === 'pending') return { node: null, state: disabled(read.blocking) ? 'disabled' : 'pending' };
    return { node: null, state: read.status === 'unresolved' && read.reason === 'ambiguous' ? 'ambiguous' : 'missing' };
  }

  private refresh(): void {
    if (!this.context || !this.ready || this.suspended || this.refreshing) return;
    this.refreshing = true;
    try {
      const source = this.resolve('Source'), reference = this.resolve('Reference');
      if (source.node !== this.source || reference.node !== this.reference
        || source.state !== this.sourceState || reference.state !== this.referenceState) this.invalidate();
      this.source = source.node; this.reference = reference.node;
      this.rememberResolved();
      this.sourceState = source.state; this.referenceState = reference.state;
      const next = SLOTS.map((slot, index) => {
        const result = this.resolve(slot), path = result.node && this.context!.registry.getPathForNode(result.node);
        const name = path ? this.context!.signalStore.exactNameForPath(path) ?? null : null;
        const expected = index === 6 ? 'PLCInputBool' : 'PLCInputFloat';
        return name && this.context!.signalStore.getType(name) === expected ? name : null;
      });
      if (next.some((name, index) => name !== this.targets[index])) {
        this.revision++;
        for (const off of this.targetOffs) off(); this.targetOffs = [];
        for (let i = 0; i < next.length; i++) {
          if (next[i] !== this.targets[i]) this.published[i] = undefined;
          const name = next[i];
          if (name) this.targetOffs.push(subscribeLiveControl(name, () => { this.published[i] = undefined; this.sample(this.mode()); }));
        }
        this.targets = next;
      }
      this.sample(this.mode());
    } finally { this.refreshing = false; }
  }

  private rememberResolved(): void {
    this.Source = this.source; this.Reference = this.reference;
    if (this.context) recordResolvedReference(this, this.context.registry, this.node, 'PoseSignals',
      { Source: this.source, Reference: this.reference }, true);
  }

  /** Validate EVERY local scale before composing rotation: decomposing a sheared
   * world matrix and discarding its scale changes the angle (2534 R2-1). */
  private rigid(node: Object3D, position: Vector3, rotation: Quaternion): boolean {
    // Residual (2534 cross-review): finite, nonzero quaternions are normalized;
    // rejecting non-unit authored quaternions remains a separate validation task.
    rotation.identity();
    for (let n: Object3D | null = node; n; n = n.parent) {
      const { x, y, z } = n.scale, q = n.quaternion, p = n.position;
      const tolerance = Math.max(x, y, z) * 1e-6;
      if (!Number.isFinite(x + y + z + q.x + q.y + q.z + q.w + p.x + p.y + p.z)
        || Math.min(x, y, z) <= 0 || Math.abs(x - y) > tolerance || Math.abs(x - z) > tolerance
        || q.lengthSq() < Number.EPSILON) return false;
      rotation.premultiply(q).normalize();
    }
    refreshWorldMatrix(node);
    for (let i = 0; i < 16; i++) if (!Number.isFinite(node.matrixWorld.elements[i])) return false;
    position.setFromMatrixPosition(node.matrixWorld);
    return true;
  }

  sample(mode: Mode): void {
    // setMany and SlotIO notify synchronously. A subscriber may rewire a slot or
    // change authority; it must never mutate this sample's scratch batch.
    if (this.sampling) { this.resample = true; return; }
    this.sampling = true;
    try { this.publish(mode); }
    finally {
      for (const name in this.batch) delete this.batch[name];
      this.sampling = false;
      if (this.resample) {
        this.resample = false;
        const context = this.context;
        queueMicrotask(() => { if (context && this.context === context) this.sample(this.mode()); });
      }
    }
  }

  private publish(mode: Mode): void {
    const context = this.context;
    if (!context || !this.ready || this.suspended || this.resetting || !this.isOwner) return;
    const config = this.config();
    const targets = this.targets, revision = this.revision;
    let code: string | null = null;
    let valid = config.Active !== false;
    if (mode === 'des') { valid = false; code = 'pose-signals-des-unsupported'; }
    else if (valid && this.sourceState !== 'resolved') { valid = false; code = SOURCE_PROBLEMS[this.sourceState]; }
    const frame = config.Frame ?? 'World';
    if (valid && frame !== 'World' && frame !== 'Parent' && frame !== 'Node') {
      valid = false; code = 'pose-signals-frame-invalid';
    }
    const frameNode = frame === 'Parent' ? this.source?.parent : frame === 'Node' ? this.reference : null;
    if (valid && frame === 'Node' && this.referenceState !== 'resolved') {
      valid = false; code = REFERENCE_PROBLEMS[this.referenceState];
    }
    if (valid && frame === 'Node' && frameNode === this.source) { valid = false; code = 'pose-signals-reference-is-source'; }
    if (valid) {
      this.framePosition.set(0, 0, 0); this.frameRotation.identity();
      if (!this.source || !this.rigid(this.source, this.position, this.rotation)
        || (frameNode && !this.rigid(frameNode, this.framePosition, this.frameRotation))) {
        valid = false; code = 'pose-signals-frame-not-rigid';
      } else {
        this.frameRotation.invert();
        this.position.sub(this.framePosition).applyQuaternion(this.frameRotation);
        this.rotation.premultiply(this.frameRotation).normalize();
        this.position.toArray(this.pos); this.rotation.toArray(this.quat);
        // Same public helper as Private rv-motion-kinematics / MC_GroupReadPosition:
        // physical mm and right-handed glTF Euler XYZ degrees, without mirroring.
        chainToPose(this.pos, this.quat, this.values);
        for (let i = 0; i < 6; i++) if (!Number.isFinite(this.values[i])) { valid = false; code = 'pose-signals-frame-not-rigid'; }
      }
    }
    this.problem(code);
    this.changed.length = 0;
    let writes = 0;
    for (let i = 0; i < 7; i++) {
      const name = targets[i];
      if (name && (isSignalLiveControlled(name) || context.signalStore.isForced(name))) { this.published[i] = undefined; continue; }
      if (i < 6 && !valid) { this.published[i] = undefined; continue; }
      const value = i === 6 ? valid : this.values[i], previous = this.published[i];
      if (previous !== undefined && (typeof value === 'boolean' ? value === previous : Math.abs(value - (previous as number)) < 0.001)) continue;
      if (name) { this.batch[name] = value; writes++; }
      this.changed.push(i);
    }
    // The store notifies AFTER applying the entire batch. Cache against the last
    // published value, never against the previous sample (summed micro-movements).
    // Residual (2534 cross-review): SlotIO listeners can feed binding-manager
    // targets individually below; atomicity across those mapped channels is not
    // guaranteed by this direct-target batch and needs a binding-layer change.
    if (writes) this.writer!.setMany(this.batch);
    for (let j = 0; j < this.changed.length; j++) {
      if (revision !== this.revision || this.resample) break;
      const i = this.changed[j], value = i === 6 ? valid : this.values[i];
      this.published[i] = value;
      slotWrite(this, SLOTS[i], null, value, this.writer);
    }
  }

  private problem(code: string | null): void {
    if (code === this.problemCode) return;
    const id = `pose-signals:${this.nodePath}`; clearProblem(id); this.problemCode = code;
    // A pending Source/Reference is readiness, not a refusal: the address waits for a nested placement that is
    // still loading. Quiet info (listed, never opens the panel); it turns into the *-missing warning if the
    // content really does not arrive.
    const pending = code === SOURCE_PROBLEMS.pending || code === REFERENCE_PROBLEMS.pending;
    if (code) reportProblem({ id, code, severity: code === 'pose-signals-des-unsupported' || pending ? 'info' : 'warning',
      ...(pending ? { quiet: true } : {}),
      title: 'Pose signals unavailable', detail: code === 'pose-signals-des-unsupported' ? 'PoseSignals supports continuous simulation only.' : code,
      nodePath: this.nodePath, componentType: 'PoseSignals' });
  }
  setSuspended(suspended: boolean, modelCleared = false): void {
    if (this.suspended === suspended) return;
    this.suspended = suspended; this.invalidate();
    if (suspended) {
      // Close the publication gate before notifying synchronous store/SlotIO
      // consumers. Publish once while writer, targets and feedback still exist.
      const name = this.targets[6], context = this.context;
      if (!modelCleared && context && this.writer
        && !(name && (isSignalLiveControlled(name) || context.signalStore.isForced(name)))) {
        if (name) this.writer.setMany({ [name]: false });
        slotWrite(this, 'Valid', null, false, this.writer);
      }
      for (const off of this.offs.splice(0)) off();
      for (const off of this.targetOffs.splice(0)) off();
      this.source = null; this.reference = null; this.targets.fill(null); this.problem(null);
      this.Source = null; this.Reference = null; clearResolvedReferences(this);
    } else { this.listen(); this.refresh(); }
  }
  dispose(modelCleared = false): void {
    if (!this.context) return;
    if (this.context.events) hubs.get(this.context.events)?.components.delete(this);
    this.setSuspended(true, modelCleared); slotUndeclare(this); removeComponentInstance(this.node, this);
    this.context = null; this.writer = null;
  }
}

registerComponent({ type: 'PoseSignals', schema: RVPoseSignals.schema,
  capabilities: { authorable: true, claimsNode: true, pick: 'none', bake: 'merge' },
  create: node => new RVPoseSignals(node) });
