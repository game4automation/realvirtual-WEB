// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-chain.ts — `Chain` / `ChainElement`, the browser runtime counterpart of
 * Unity's `Chain` + `ChainElement` (plan-733).
 *
 * A chain is N identical elements riding a spline, all driven by ONE `Drive`.
 * Unity defines it; the GLB carries the baked spline sample table plus the
 * configuration; this component rebuilds the elements at load time and poses
 * them every fixed tick from `drive.currentPosition`.
 *
 * ## Three things in here are load-bearing
 *
 * 1. **The elements are BUILT, not loaded.** Unity's `Chain.CreateElements()`
 *    instantiates them at runtime too, so a GLB exported with
 *    `CreateElementeInEditMode` would otherwise deliver a second, stale set.
 *    Children matching the `NameChainElement_<n>` convention are dropped before
 *    cloning (the TEMPLATE itself is never dropped), and the clone count comes
 *    solely from `NumberOfElements`.
 *
 * 2. **Never clone in an authoring load.** The asset editor loads with
 *    `preserveHierarchy` and saves what it sees; cloning there would bake N
 *    copies into the file, and N² on the next round trip. Both halves of the
 *    defence are implemented: no cloning when `ComponentContext.authoring` is
 *    set, AND every clone carries `userData._rvChainElement` so
 *    `pruneRuntimeHelpers()` drops it even if it ever reaches an export.
 *
 * 3. **Cloning follows the `rv-source.ts` MU pattern.** `Object3D.clone()`
 *    JSON-round-trips `userData`, so the clone inherits the template's rv_extras
 *    and would be re-instantiated as a live `ChainElement` by `processExtras`.
 *    The clone's `realvirtual` block is stripped immediately after cloning.
 *
 * 4. **Declared components ride along (plan-2325).** A component on the template
 *    that declares `runtimeClone: 'replicate'` (a pushing `TransportStopper` —
 *    a chain dog) gets a live replica on every element after parenting
 *    (`rv-runtime-clone-replicas.ts`); the template's own instance goes inert.
 *    The replicas are disposed BEFORE their element leaves the scene.
 *
 * The curve mathematics lives in `rv-chain-path.ts`; this file only wires it to
 * the scene graph. Positions and lengths are millimetres (Unity convention)
 * everywhere except the baked sample table, which is metres — the ONE conversion
 * is {@link RVChain._lengthMm}.
 */

import { Object3D, Quaternion, Vector3 } from 'three';
import type { ComponentContext, ComponentSchema, RVComponent } from './rv-component-registry';
import {
  loadSchemaFromSpec,
  notifyPoseDiscontinuity,
  registerComponent,
  removeComponentInstance,
  resolveComponentRefs,
  setComponentInstance,
} from './rv-component-registry';
import { ChainPathTable, relativePosition } from './rv-chain-path';
import type { ChainManager } from './rv-chain-manager';
import type { RVDrive } from './rv-drive';
import { asDrive } from './rv-drive-utils';
import { recordResolvedReference } from './rv-resolved-reference-holders';
import { applyShadowFlags } from './rv-mesh-classifier';
// The marker lives in the marker module, not here: the asset exporter's prune
// pass needs it and must not import a component module (see rv-traverse-utils.ts).
import { RV_CHAIN_ELEMENT } from './rv-traverse-utils';
import { stripRuntimeCloneExtras } from './rv-runtime-clone';
import { freezeScrolledMaterials } from './rv-texture-scroll';
import {
  rebuildCloneReplicas,
  registerRuntimeTemplate,
  replicateCloneComponents,
  unregisterRuntimeTemplate,
  type ReplicaHandle,
  type RuntimeTemplateOwner,
} from './rv-runtime-clone-replicas';

export { RV_CHAIN_ELEMENT };

/** Millimetres per baked sample-table unit (glTF metres). The ONE conversion. */
const MM_PER_UNIT = 1000;

// ── Pre-allocated scratch: the per-tick pose path allocates nothing ──
const _pos = new Vector3();
const _quat = new Quaternion();

/**
 * Per-element configuration, authored on the TEMPLATE node in Unity.
 *
 * It is a registered component so the template's rv_extras are consumed (no
 * dev-mode parity warnings) and editable in the inspector, but it has no
 * behaviour of its own: the owning {@link RVChain} reads these fields and poses
 * every clone. That mirrors Unity, where `Chain` batch-updates its elements and
 * the per-element `Start()` subscription is disabled (`UseBatchUpdate`).
 */
export class RVChainElement implements RVComponent {
  static readonly schema: ComponentSchema = loadSchemaFromSpec('ChainElement');

  readonly node: Object3D;
  isOwner = true;

  /** Align the element with the chain tangent while moving. */
  AlignWithChain = true;
  /** Additional up reference for the alignment (unused on the spline path — see
   *  {@link RVChain.updatePose}); kept so the field round-trips. */
  AlignVector: Vector3 = new Vector3(1, 0, 0);
  /** mm — start offset of this element along the chain. */
  InitialPosition = 0;
  /** mm — offset relative to the drive position. */
  OffsetToDrivePosition = 0;

  constructor(node: Object3D) {
    this.node = node;
  }

  init(): void {
    // Nothing to do: the owning Chain drives every element.
  }
}

/** Browser runtime counterpart of Unity's `Chain` component. */
export class RVChain implements RVComponent, RuntimeTemplateOwner {
  static readonly schema: ComponentSchema = loadSchemaFromSpec('Chain');

  readonly node: Object3D;
  isOwner = true;

  // ── Schema fields (PascalCase == C# field names == GLB extras keys) ──
  /** Drive that moves the chain. Wire: `ComponentReference`. */
  ConnectedDrive: unknown = null;
  chainOrientation: 'Horizontal' | 'Vertical' = 'Horizontal';
  NumberOfElements = 0;
  /** mm — position of the FIRST element along the chain. */
  StartPosition = 0;
  CalculatedDeltaPosition = true;
  /** mm — spacing between elements when {@link CalculatedDeltaPosition} is false. */
  DeltaPosition = 0;
  ScaledOnFixedLength = false;
  /** mm — the length the position fraction is scaled over. */
  FixedLength = 1500;
  /** Element template node. Wire: `ComponentReference` (`UnityEngine.Transform`). */
  ChainElement: unknown = null;
  /** Name prefix of the generated elements. */
  NameChainElement = '';
  /** The baked spline block — structured JSON, parsed by `ChainPathTable`. */
  Spline: unknown = null;

  // ── Runtime state ──
  private _table: ChainPathTable | null = null;
  private _drive: RVDrive | null = null;
  private _template: Object3D | null = null;
  private _elements: Object3D[] = [];
  /** mm — the element start offsets, index-parallel to {@link _elements}. */
  private _starts: number[] = [];
  /** mm — the real arc length of the baked curve (the ONE m→mm conversion). */
  private _lengthMm = 0;
  /** mm — per-element offset taken from the template's `ChainElement` extras. */
  private _offsetMm = 0;
  private _alignWithChain = true;
  private _manager: ChainManager | null = null;
  private _lastDrivePos = Number.NaN;
  /** Set when the component could not be made functional (F5). */
  private _inert = false;
  /** Context of the build — the replicas of the elements init with it (plan-2325). */
  private _ctx: ComponentContext | null = null;
  /** Replica handles, index-parallel to {@link _elements} (null = nothing replicated). */
  private _replicas: (ReplicaHandle | null)[] = [];
  /** Frozen-print material copies, index-parallel to {@link _elements} (null = nothing scrolled).
   *  The chain OWNS them and frees each exactly once in {@link dispose} (plan-2333 R2-2). */
  private _frozen: ({ dispose(): void } | null)[] = [];
  /** True while any element carries a replica — only then is the path wrap tracked. */
  private _anyReplica = false;
  /** Path fraction of each element at its last pose (wrap detection), index-parallel to {@link _elements}. */
  private _lastRel: number[] = [];
  /** Bumped by {@link reset}: a re-pose is a jump, not a motion (stopper push history). */
  private _poseRev = 0;

  constructor(node: Object3D) {
    this.node = node;
  }

  /** True when the chain is set up and moving (diagnostics + tests). */
  get isActive(): boolean {
    return !this._inert && this._table !== null;
  }

  /** The runtime element clones, in chain order (diagnostics + tests). */
  get elements(): readonly Object3D[] {
    return this._elements;
  }

  /**
   * Jump counter of the element poses (plan-2325 F14): the drive's
   * `discontinuityRev` plus the chain's own re-poses. A pushing stopper on an
   * element drops its push history when it changes.
   */
  get discontinuityRev(): number {
    const rev = (this._drive as { discontinuityRev?: number } | null)?.discontinuityRev;
    return (typeof rev === 'number' ? rev : 0) + this._poseRev;
  }

  /** mm — the real arc length of the baked curve. */
  get lengthMm(): number {
    return this._lengthMm;
  }

  /** mm — spacing between two consecutive elements. */
  get deltaPositionMm(): number {
    if (!this.CalculatedDeltaPosition) return this.DeltaPosition;
    return this.NumberOfElements > 0 ? this._lengthMm / this.NumberOfElements : 0;
  }

  /** mm — `ScaledOnFixedLength ? FixedLength : Length`, as in Unity. */
  get relevantLengthMm(): number {
    return this.ScaledOnFixedLength ? this.FixedLength : this._lengthMm;
  }

  init(context: ComponentContext): void {
    this._ctx = context;
    this._manager = context.chainManager ?? null;
    this._table = ChainPathTable.from(this.Spline);
    if (this._table) this._lengthMm = this._table.lengthM * MM_PER_UNIT;
    // The element build waits for `onSceneReady()`: the Kinematic re-parenting
    // pass (loader Phase 8b) runs between init and onSceneReady, so the template
    // may still move. On paths without an onSceneReady pass
    // (`constructComponentOnNode`) there is nothing left to re-parent and the
    // build happens immediately.
    if (!context.expectSceneReady) this._build(context);
  }

  onSceneReady(context: ComponentContext): void {
    this._build(context);
  }

  reapplyConfig(): void {
    // Schema edits and late delivery replace ConnectedDrive, but never rebind
    // _drive. Admission must protect the actual cache, including an empty one.
    // A null schema edit also leaves ConnectedDrive as-is; generic command
    // readbacks can still read it, so protect both surviving references.
    if (this._ctx) recordResolvedReference(this, this._ctx.registry, this.node, 'Chain', { ConnectedDrive: [this._drive, this.ConnectedDrive] }, true);
  }

  // ── Build ──────────────────────────────────────────────────────

  private _build(context: ComponentContext): void {
    if (this._inert || this._elements.length > 0) return;
    resolveComponentRefs(this as unknown as Record<string, unknown>, context.registry);

    if (!this._table) {
      this._goInert('the baked Spline sample table is missing or has fewer than two samples');
      return;
    }

    this._drive = asDrive(this.ConnectedDrive);
    this.reapplyConfig();
    if (!this._drive) {
      // Unity logs an error and keeps running (elements sit at their start
      // pose). Same here: not inert, just never moving.
      console.warn(
        `[Chain] "${this.node.name}" has no resolvable ConnectedDrive — `
        + 'elements are placed at their start positions but will not move.',
      );
    }

    this._template = asTemplateNode(this.ChainElement);
    recordResolvedReference(this, context.registry, this.node, 'Chain', { ChainElement: this._template }, false, true);
    if (!this._template) {
      this._goInert('the ChainElement template node could not be resolved');
      return;
    }
    if (!this.NameChainElement) this.NameChainElement = this._template.name;

    // Per-element configuration from the template's own rv_extras.
    const elementExtras = extrasOf(this._template, 'ChainElement');
    if (elementExtras) {
      this._alignWithChain = elementExtras['AlignWithChain'] !== false;
      this._offsetMm = numberOr(elementExtras['OffsetToDrivePosition'], 0);
    }

    // Authoring load: the editor saves the tree it sees, so this component must
    // not touch the document at all. Cloning would bake the runtime elements into
    // the file (and N² of them on the next round trip) — and the pruning below
    // would silently DELETE authored nodes from the saved GLB, which is the same
    // class of bug in the other direction. Return before both.
    if (context.authoring) return;

    // Editor-generated elements from a Unity export with
    // `CreateElementeInEditMode = true`. Dropped BEFORE cloning so the chain
    // never ends up with two overlapping sets.
    this._dropAuthoredElements();

    // plan-2325: the template's replicating components (a pushing stopper) act
    // on the elements only — the template's own instances go inert.
    registerRuntimeTemplate(this._template, this);

    if (!(this.NumberOfElements > 0)) {
      // N == 0 is a legitimate authoring state (chain not configured yet) and
      // Unity's loop simply does nothing. Stay registered so a later reset /
      // inspector edit is not silently dead, but build nothing.
      return;
    }

    this._cloneElements();
    this._manager?.register(this);
    this.reset();
  }

  /**
   * Remove direct children whose name follows Unity's generated-element
   * convention `<NameChainElement>_<n>`, tolerating the glTF `_N` de-dup and the
   * Unity `(N)` duplicate suffix (memory `webviewer-duplicate-node-name-suffixes`).
   * The TEMPLATE is never removed, even when it matches.
   */
  private _dropAuthoredElements(): void {
    const prefix = this.NameChainElement;
    if (!prefix) return;
    const pattern = new RegExp(`^${escapeRegExp(prefix)}_\\d+(?:_\\d+|\\s*\\(\\d+\\))*$`);
    const doomed: Object3D[] = [];
    for (const child of this.node.children) {
      if (child === this._template) continue;
      if (pattern.test(child.name)) doomed.push(child);
    }
    for (const node of doomed) node.removeFromParent();
  }

  /** Clone the template `NumberOfElements` times and compute their start offsets. */
  private _cloneElements(): void {
    const template = this._template!;
    const delta = this.deltaPositionMm;
    for (let i = 0; i < this.NumberOfElements; i++) {
      const clone = template.clone();
      clone.name = `${this.NameChainElement}_${i + 1}`;

      // `Object3D.clone()` JSON-round-trips userData, so the clone inherits the
      // template's rv_extras and would be turned into a live component by a later
      // `processExtras` — the shared runtime-clone strip (same as the MU path)
      // removes them and keeps the `chunk` role the ChainElement declares, so the
      // load-time static freeze, which runs AFTER this, keeps the clone a mover.
      // plan-769 Inventory C: a chain element is no node of any file — no identity.
      stripRuntimeCloneExtras(clone);
      // The runtime marker: `pruneRuntimeHelpers()` drops anything carrying it
      // before an editor save.
      clone.userData[RV_CHAIN_ELEMENT] = true;
      // plan-2333 R1-7: a map the template's owner scrolls (DriveTextureScrolling,
      // TransportSurface) is shared by `Object3D.clone()` — the element keeps the print
      // it had at this moment instead of scrolling along, as a Source MU does.
      this._frozen.push(freezeScrolledMaterials(clone));

      // The template may have been frozen as static geometry by
      // `processMeshes()` (it is not under a Drive). The clone ROOT is the node
      // this component writes every tick, so its local matrix must be rebuilt
      // from position/quaternion. Descendants keep the template's baked matrices.
      clone.matrixAutoUpdate = true;
      clone.matrixWorldAutoUpdate = true;
      clone.visible = true;
      applyShadowFlags(clone);

      this.node.add(clone);
      this._elements.push(clone);
      this._starts.push(this.StartPosition + i * delta);
      // plan-2325: replicas of the declared components, after parenting.
      this._replicas.push(this._ctx ? replicateCloneComponents(clone, template, this._ctx) : null);
      this._lastRel.push(Number.NaN);
    }
    this._anyReplica = this._replicas.some((h) => h !== null);
  }

  /**
   * IMPLEMENTS RuntimeTemplateOwner::rebuildRuntimeReplicas — a replicating
   * component was added to, removed from or restored on the template (editor
   * op, undo, redo): drop every element's replicas and build them again from the
   * template's current components (plan-2325, contract-inspector-editors rule 6).
   */
  rebuildRuntimeReplicas(): void {
    const template = this._template;
    const ctx = this._ctx;
    if (!template || !ctx) return;
    for (let i = 0; i < this._elements.length; i++) {
      this._replicas[i]?.dispose();
      this._replicas[i] = rebuildCloneReplicas(this._elements[i], template, ctx);
      this._lastRel[i] = Number.NaN;
    }
    this._anyReplica = this._replicas.some((h) => h !== null);
  }

  /** The replica handles of the elements, index-parallel to {@link elements} (diagnostics + tests). */
  get replicaHandles(): readonly (ReplicaHandle | null)[] {
    return this._replicas;
  }

  private _goInert(reason: string): void {
    this._inert = true;
    console.warn(`[Chain] "${this.node.name}" is inactive: ${reason}.`);
  }

  // ── Tick ───────────────────────────────────────────────────────

  /**
   * Pose every element from the CURRENT drive position. Returns `true` when the
   * poses actually changed — the manager turns that into the render/shadow dirty
   * flags. A chain whose drive has not moved since the last tick costs one float
   * comparison.
   */
  updatePose(): boolean {
    if (this._inert || !this._table || this._elements.length === 0) return false;
    const drivePos = this._drive ? this._drive.currentPosition : 0;
    if (drivePos === this._lastDrivePos) return false;
    const prevDrivePos = this._lastDrivePos;
    this._lastDrivePos = drivePos;
    this._applyPoses(drivePos, prevDrivePos);
    return true;
  }

  /**
   * Re-pose every element from the drive's CURRENT position. Called by
   * `ChainManager.resetAll()` from `RVViewer.resetSimulation()` — AFTER the
   * `drive.reset()` loop, never from the `simulation-reset` event, which fires
   * before the drives are reset.
   */
  reset(): void {
    if (this._inert || !this._table) return;
    this._poseRev++;
    const drivePos = this._drive ? this._drive.currentPosition : 0;
    this._lastDrivePos = drivePos;
    this._applyPoses(drivePos);
  }

  /**
   * `prevDrivePos` (NaN = unknown, e.g. a reset) lets an OPEN path report its
   * wrap: an element that leaves one end reappears at the other — a jump, not a
   * motion — so the components riding it (replicas) get
   * `notifyPoseDiscontinuity` for that element only (plan-2325). A closed path
   * wraps without a jump. Tracked only while replicas exist.
   */
  private _applyPoses(drivePos: number, prevDrivePos = Number.NaN): void {
    const table = this._table!;
    const relevant = this.relevantLengthMm;
    const vertical = this.chainOrientation === 'Vertical';
    const trackWrap = this._anyReplica && !table.closed && relevant > 0;
    const expected = (drivePos - prevDrivePos) / relevant;
    for (let i = 0; i < this._elements.length; i++) {
      const element = this._elements[i];
      // Unity: `drive.CurrentPosition + element.StartPosition + element.OffsetToDrivePosition`.
      const position = drivePos + this._starts[i] + this._offsetMm;
      table.poseAt(position, relevant, vertical, _pos, _quat);
      element.position.copy(_pos);
      if (this._alignWithChain) element.quaternion.copy(_quat);
      if (trackWrap) {
        const rel = relativePosition(position, relevant);
        // A fraction step that differs from the drive's by more than half a lap is a wrap.
        if (Math.abs(rel - this._lastRel[i] - expected) > 0.5) notifyPoseDiscontinuity(element);
        this._lastRel[i] = rel;
      }
    }
  }

  // ── Teardown ───────────────────────────────────────────────────

  dispose(): void {
    // plan-2325: replicas first — they leave the transport before their element
    // leaves the scene. The template stays inert (re-activating it here could
    // re-register a stale stopper into the next model's transport manager).
    for (const handle of this._replicas) handle?.dispose();
    this._replicas = [];
    this._anyReplica = false;
    // plan-2333 R2-2: the frozen material copies of the elements, each exactly once.
    for (const handle of this._frozen) handle?.dispose();
    this._frozen = [];
    this._lastRel = [];
    if (this._template) unregisterRuntimeTemplate(this._template, this);
    this._ctx = null;
    for (const element of this._elements) element.removeFromParent();
    this._elements = [];
    this._starts = [];
    this._manager?.unregister(this);
    this._manager = null;
    this._table = null;
    this._drive = null;
    this._template = null;
    this._lastDrivePos = Number.NaN;
    removeComponentInstance(this.node, this);
  }
}

// ─── helpers ─────────────────────────────────────────────────────

function asNode(value: unknown): Object3D | null {
  const candidate = value as Object3D | null;
  return candidate && (candidate as unknown as { isObject3D?: boolean }).isObject3D ? candidate : null;
}

/**
 * The template reference resolves to a plain node when the exporter writes the
 * documented `UnityEngine.Transform` wire contract. Unity's field is a
 * `GameObject`, though, and a template carrying `ChainElement` extras also
 * resolves generically to the {@link RVChainElement} instance — accept both and
 * unwrap to the node, so a componentType change on the exporter side cannot
 * silently kill the chain.
 */
function asTemplateNode(value: unknown): Object3D | null {
  const direct = asNode(value);
  if (direct) return direct;
  const owner = (value as { node?: unknown } | null)?.node;
  return asNode(owner);
}

function extrasOf(node: Object3D, key: string): Record<string, unknown> | null {
  const rv = node.userData?.realvirtual as Record<string, unknown> | undefined;
  const data = rv?.[key];
  return data && typeof data === 'object' ? data as Record<string, unknown> : null;
}

function numberOr(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

registerComponent({
  type: 'Chain',
  schema: RVChain.schema,
  capabilities: {
    pick: 'select',
    // Clones its element template N times at load and re-poses every clone per
    // tick: the originals stay individual meshes, never baked (plan-753 §2.3).
    bake: 'keep',
    ui: { filter: 'Chains', category: 'transport', badge: '#78909c' },
  },
  create: (node) => new RVChain(node),
  afterCreate: (inst, node) => {
    setComponentInstance(node, inst);
  },
});

registerComponent({
  type: 'ChainElement',
  schema: RVChainElement.schema,
  capabilities: {
    pick: 'select',
    bake: 'chunk',   // one element = one mover along the chain
    ui: { filter: 'Chains', category: 'transport', badge: '#78909c' },
  },
  create: (node) => new RVChainElement(node),
  afterCreate: (inst, node) => {
    setComponentInstance(node, inst);
  },
});
