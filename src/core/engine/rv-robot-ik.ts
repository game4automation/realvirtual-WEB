// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-robot-ik.ts — TypeScript pendant of RobotIK.cs (realvirtual Robotics Pro).
 *
 * Marks a robot node and resolves its ordered axis drives + child IK paths.
 * Registering it makes "RobotIK" show as a component chip in the hierarchy /
 * inspector (like Drive, IKPath, IKTarget). The actual IK replay/motion is
 * driven by RVIKPath; RobotIK is the anchor that the path visualizer and (later)
 * the interactive solver hang off.
 *
 * Property parity: schema keys = GLB extras keys = C# field names (PascalCase).
 * Object refs (Axis[]) are read from raw node extras in init() (resolveComponentRefs
 * mutates instance ref fields — see RVIKPath for the same pattern).
 */

import { resolveRobotOrMount } from './rv-robot-mount-resolve';
import { clearRobotReferenceProblems, storedRobotNode } from './rv-ik-path-target';
import { storedReadOptions } from './rv-carried-root-keys';
import { robotToolTcpProvider } from './rv-robot-tool-tcp-port';
import type { Object3D } from 'three';
import type { ComponentSchema, ComponentContext, RVComponent } from './rv-component-registry';
import { registerComponent, loadSchemaFromSpec } from './rv-component-registry';
import { robotTools } from './rv-robot-tools-port';
import { NodeRegistry } from './rv-node-registry';
import type { RVDrive } from './rv-drive';
import type { RVIKPath } from './rv-ik-path';
import { isRef, resolveAxisDrivesFromNode } from './rv-ik-path';
import { storedReferenceForm, storedReferenceValue } from './rv-node-path-rewrite.mjs';
import { recordResolvedReference } from './rv-resolved-reference-holders';
import { isRotation } from './rv-coordinate-utils';
import { chainFromAxisDrives, refreshLinearChainUnits, robotChainFrameFailure, type RobotChainFrameRefusal } from './rv-robot-chain';
import { parentOfForRegistry, registerAuthoringKinematicRoot } from './rv-kinematic-logical-parents';
import { ikSolverRegistry, isSerialChain, pieperSelfCheckSamples, pieperToolTcpRefusal, preparePieperRobot, solvePieperForRobot, type JointChainParams, type OpwParams } from './rv-ik-solver';
import { chainFk } from './rv-robot-fk';
import { deriveOpwAdapter, unityFlangeChain, type OpwAdapter, type OpwAdapterRejection, type TcpOrientationSource } from './rv-opw-adapter';
import {
  clearRobotIkProblems,
  reportRobotIkAxesUnresolved,
  reportRobotIkChainUnresolved,
  reportRobotChainFrameNotRigid,
  reportRobotIkOpwUnusable,
  reportRobotIkTcpUnresolved,
  reportRobotIkWristTypeMissing,
  reportRobotIkSelfCheckFailed,
} from '../hmi/problems-store';
import { debug } from './rv-debug';

import { componentActivationPending, componentActivationState } from './rv-component-types';
import { externalAxisHooks } from './rv-external-axis-link';

const railDeclarations = new WeakMap<RVRobotIK, Object3D[]>();
const railDeclarationOffs = new WeakMap<RVRobotIK, Array<() => void>>();

export class RVRobotIK implements RVComponent {
  // Loaded from the rv-ODT specification (schema/v1/rv-odt.json, plan-187).
  static readonly schema: ComponentSchema = loadSchemaFromSpec('RobotIK');

  readonly node: Object3D;
  isOwner = true;

  WristType: 'Spherical' | 'NonSpherical' = 'Spherical';
  ElbowInUnityX = false;
  DrawGizmos = true;
  JogStepLinear = 0;
  JogStepAngular = 0;
  /** 0 is the schema's unset value: continuous, unlimited legacy Jog. */
  JogSpeed = 0;

  private _tcpOrientationSource: TcpOrientationSource = 'Flange';
  private _tcpFromTool = false;
  private _toolTcpSnapshot: { node: Object3D | null } | null = null;

  /** Runtime tool semantics never change the convention stored in the robot file. */
  effectiveTcpOrientationSource(): TcpOrientationSource {
    return this.hasToolTcp() ? 'TcpNode' : this.TcpOrientationSource;
  }

  /** Refresh the optional provider before choosing any solver or FK convention. */
  hasToolTcp(): boolean {
    this.readToolTcp();
    return this._tcpFromTool;
  }

  get TcpOrientationSource(): TcpOrientationSource { return this._tcpOrientationSource; }
  set TcpOrientationSource(value: TcpOrientationSource) {
    if (this._tcpOrientationSource === value) return;
    this._tcpOrientationSource = value;
    this._pieperChain = null;
    this._opwAdapter = null;
    this._adapterChain = null;
  }

  private _registry: NodeRegistry | null = null;
  private _axisDrives: RVDrive[] = [];
  private _jointChain: JointChainParams | null = null;
  private _pieperChain: JointChainParams | null = null;
  private _jointChainComputed = false;
  private _opwAdapter: OpwAdapter | OpwAdapterRejection | null = null;
  private _adapterChain: JointChainParams | null = null;
  private _opwParams: OpwParams | null = null;
  private _opwParamsComputed = false;
  /** Why the last derivation attempt returned null — the `detail` of the Problems entry. */
  private _chainFailure: string | null = null;
  private _chainFrameRefusal: { node: string; reason: string } | null = null;
  /** The rig shape the last FAILED attempt saw (see {@link chainShapeSignature}). */
  private _chainShape = 0;
  /** Resolved once in `init()` — the Problems entries key and display on it. */
  private _nodePath = '';
  private _diagnosticsReady = false;
  private _solverReadyOff: (() => void) | null = null;

  constructor(node: Object3D) {
    this.node = node;
  }

  /** A declared rail remains pending even after activation when a synchronous builder had no retry. */
  externalAxisDeclared(): boolean {
    let root = this.node;
    while (root.parent) root = root.parent;
    let nodes = railDeclarations.get(this);
    if (!nodes) {
      nodes = [];
      root.traverse(node => {
        if (this.railReferenceMatches(node)) nodes!.push(node);
      });
      railDeclarations.set(this, nodes);
    }
    return nodes.some(node => {
      let top = node;
      while (top.parent) top = top.parent;
      return top === root && this.railReferenceMatches(node);
    });
  }

  private railReferenceMatches(node: Object3D): boolean {
    const ref = node.userData?.realvirtual?.ExternalAxis?.Robot;
    if (!this._registry || ref == null) return false;
    const result = resolveRobotOrMount(this._registry, ref, { node, component: 'ExternalAxis', field: 'Robot' });
    return result.state === 'robot' && result.robot === this;
  }

  externalAxisRefusal(): string | null {
    const state = componentActivationState('ExternalAxis');
    if (state === 'failed') return 'external-axis-load-failed: The external-axis feature failed to load; retry the feature.';
    if (state === 'active' || (externalAxisHooks() && !componentActivationPending('ExternalAxis') && state !== 'loading' && state !== 'declared')) return externalAxisHooks()?.diagnostic?.(this) ?? 'ExternalAxis has no usable link.';
    return null;
  }

  init(context: ComponentContext): void {
    this._registry = context.registry;
    this._diagnosticsReady = false;
    this._solverReadyOff?.(); this._solverReadyOff = null;
    for (const off of railDeclarationOffs.get(this) ?? []) off();
    if (context.events) {
      const invalidate = () => railDeclarations.delete(this);
      railDeclarationOffs.set(this, [
        context.events.on('model-cleared', () => this.dispose()),
        context.events.on('layout-content-added', invalidate), context.events.on('layout-content-removed', invalidate),
        context.events.on('placements-materialized', invalidate), context.events.on('editor-structure-changed', invalidate),
        context.events.on('component-reloaded', invalidate), context.events.on('component-field-changed', event => {
          if (/^(ExternalAxis|AssetReference|AssetOverrides)(?:_\d+)?$/.test(event.componentType)) invalidate();
        }),
      ]);
    }
    if (context.authoring) registerAuthoringKinematicRoot(context.registry, context.root);
    this._axisDrives = resolveAxisDrivesFromNode(context.registry, this.node);
    recordResolvedReference(this, context.registry, this.node, 'RobotIK', { Axis: this._axisDrives }, true);
    this._nodePath = context.registry.getPathForNode(this.node) ?? NodeRegistry.computeNodePath(this.node);
    debug('loader', `  RobotIK: ${this.node.name} axes=${this._axisDrives.length} wrist=${this.WristType}`);
    // Paths WITHOUT an onSceneReady pass (createRuntimeNode, constructComponentOnNode)
    // have no re-parenting left to happen, so the rig is already final here and the
    // diagnosis can run — on the loading paths it waits for onSceneReady() below.
    if (!context.expectSceneReady) this.reportDiagnostics();
  }

  /** Warm the joint-chain cache while the drives are still at their home pose.
   *  Runs AFTER the loader's kinematic re-parenting (Phase 8b) — computing in
   *  init() would snapshot a hierarchy that re-parenting may still change. */
  onSceneReady(): void {
    // matrixWorld may not have been computed yet at this loader phase (the
    // global refresh runs later). Pre-freeze (Phase 11) the local transforms
    // are still authoritative, so refreshing here is safe — post-freeze it
    // would corrupt baked matrices and must never be done (see edit plugin).
    this.node.updateWorldMatrix(true, true);
    this.invalidateKinematics();
    this.getJointChain();
    this.reportDiagnostics();
  }

  /**
   * Put everything this robot quietly cannot do into the Problems panel.
   *
   * Runs ONCE per load (after the kinematic re-parenting, so a chain that only
   * becomes serial there is not blamed), clears first so a repaired rig loses
   * its entry, and reports nothing when the rig is sound. It is pure
   * diagnosis — no fallback, no correction, no change to any computed value.
   */
  private reportDiagnostics(): void {
    this._diagnosticsReady = true;
    this._solverReadyOff?.(); this._solverReadyOff = null;
    // The document root has the valid registry path ''. Keep that key across
    // renames so a repaired diagnostic clears the entry previously reported.
    const path = this._nodePath;
    clearRobotIkProblems(path);
    const label = this.node.name || path;
    const subject = { nodePath: path, label };
    const raw = this.rawExtras();

    // No axes at all: the robot cannot move by any route, so it is reported on
    // its own rather than as a chain reason the user cannot act on.
    const declaredAxes = Array.isArray(raw?.['Axis']) ? (raw['Axis'] as unknown[]).length : 0;
    if (this._axisDrives.length === 0) {
      reportRobotIkAxesUnresolved({ ...subject, declared: declaredAxes });
    } else if (!this.getJointChain()) {
      if (this._chainFrameRefusal) {
        reportRobotChainFrameNotRigid({ ...subject, ...this._chainFrameRefusal });
      } else {
        reportRobotIkChainUnresolved({
          ...subject,
          reason: this._chainFailure ?? 'The axis drives do not form a supported serial chain.',
        });
      }
    }

    // A TCP written in the file that names nothing is a silent whole-tool pose
    // error (the chain collapses onto the axis-6 flange). A robot with NO TCP at
    // all is the documented flange-plus-toolOffset case and not a problem.
    const writtenTcp = this.writtenTcpReference();
    if (writtenTcp !== null && !this.resolveTcpNode()) {
      reportRobotIkTcpUnresolved({ ...subject, written: writtenTcp });
    }

    // A verified measured model can work without serialized OPW seeds.
    if (this._axisDrives.length === 6 && !this.hasToolTcp() && !this.getOpwParams()
      && !preparePieperRobot(this)) reportRobotIkOpwUnusable(subject);

    // The schema default is 'Spherical', so an export that predates the field
    // silently solves a cobot with the wrong model.
    if (this._axisDrives.length === 6 && raw && raw['WristType'] === undefined) {
      reportRobotIkWristTypeMissing({ ...subject, assumed: this.WristType });
    }
    // A failed own-pose solve is evidence about this analytic model, never a
    // claim that an arbitrary requested target is reachable. Wait for a loaded
    // provider; this runs on init/config or deferred readiness, never per solve.
    if (this._axisDrives.length === 6 && this.WristType === 'Spherical' && !ikSolverRegistry.available) {
      this._solverReadyOff = ikSolverRegistry.onProviderChanged(() => {
        if (ikSolverRegistry.available) this.reportDiagnostics();
      });
    }
    if (this._axisDrives.length === 6 && this.WristType === 'Spherical' && ikSolverRegistry.available && !pieperToolTcpRefusal(this)) {
      const prep = preparePieperRobot(this);
      if (prep) {
        const samples = pieperSelfCheckSamples(prep.chain);
        const closes = samples.some(joints => {
          const tcp = chainFk(prep.chain, joints).tcp;
          return solvePieperForRobot(this, tcp.pos, tcp.quat)?.some(s => s.reachable);
        });
        if (samples.length > 0 && !closes) reportRobotIkSelfCheckFailed({
          ...subject, reason: this.getOpwAdapterRejection() ?? 'No analytic configuration passed the physical FK guard.',
        });
      }
    }
  }

  /** The raw `RobotIK` extras of this node — the untouched export, as every
   *  other reader here uses them (instance ref fields are mutated before init). */
  private rawExtras(): Record<string, unknown> | undefined {
    return (this.node.userData?.realvirtual as Record<string, Record<string, unknown>> | undefined)?.['RobotIK'];
  }

  /** The TCP reference AS WRITTEN, for the Problems detail — null when the file
   *  carries none (which is a supported rig, not a defect). */
  private writtenTcpReference(): string | null {
    const ref = this.rawExtras()?.['TCP'];
    if (typeof ref === 'string') return ref.length > 0 ? ref : null;
    // plan-2305 B12: a web save writes this path field's migrated target as a
    // bare `{ address }` (no `type`), so read every stored form, not only a
    // ComponentReference.
    if (!isRef(ref) && storedReferenceForm(ref) === null) return null;
    const stored = storedReferenceValue(ref);
    return typeof stored === 'string' && stored.length > 0 ? stored : JSON.stringify(stored);
  }

  /** Ordered axis drives (Axis[0..5]) resolved from the serialized RobotIK.Axis. */
  getAxisDrives(): RVDrive[] {
    return this._axisDrives;
  }

  /**
   * The serialized `RobotIK.ToolOffset`, verbatim — a raw Unity Vector3 in
   * TCP-local orientation, Unity coordinate convention and metres, without a
   * conversion to the glTF frame.
   * Used by the Unity flange convention independently of the OPW geometry.
   */
  getToolOffset(): [number, number, number] {
    const to = this.rawExtras()?.['ToolOffset'] as { x?: number; y?: number; z?: number } | undefined;
    return [+(to?.x ?? 0), +(to?.y ?? 0), +(to?.z ?? 0)];
  }

  /** OPW/Pieper solver parameters from the serialized RobotIK extras.
   *  Returns null if the robot has no analytical params (non-OPW / not rigged). */
  getOpwParams(): OpwParams | null {
    // Stored OPW seeds include ToolOffset and cannot describe a measured tool frame.
    if (this.hasToolTcp()) return null;
    if (this._opwParamsComputed) return this._opwParams;
    this._opwParamsComputed = true;
    const raw = (this.node.userData?.realvirtual as Record<string, Record<string, unknown>> | undefined)?.['RobotIK'];
    if (!raw || !Number.isFinite(+(raw['a1'] as number))) return null;
    const to = (raw['ToolOffset'] as { x?: number; y?: number; z?: number } | undefined) ?? {};
    return this._opwParams = {
      a1: +(raw['a1'] as number), a2: +(raw['a2'] as number), b: +(raw['b'] as number),
      c1: +(raw['c1'] as number), c2: +(raw['c2'] as number), c3: +(raw['c3'] as number), c4: +(raw['c4'] as number),
      elbowInUnityX: !!raw['ElbowInUnityX'],
      toolOffset: [to.x ?? 0, to.y ?? 0, to.z ?? 0],
    };
  }

  /** Cheap cache key for inspections of the rig's authored kinematics. */
  kinematicsRevision = 0;

  /** Authored edits/replay discard all geometry and configuration derived from the rig. */
  invalidateKinematics(): void {
    ++this.kinematicsRevision;
    robotTools.current?.invalidate(this);
    railDeclarations.delete(this);
    this._jointChain = null;
    this._pieperChain = null;
    this._jointChainComputed = false;
    this._chainFailure = null;
    this._chainFrameRefusal = null;
    this._opwAdapter = null;
    this._adapterChain = null;
    this._opwParams = null;
    this._opwParamsComputed = false;
    if (this._registry) {
      this._axisDrives = resolveAxisDrivesFromNode(this._registry, this.node);
      recordResolvedReference(this, this._registry, this.node, 'RobotIK', { Axis: this._axisDrives }, true);
    }
  }

  reapplyConfig(): void {
    const raw = this.rawExtras();
    this.WristType = raw?.['WristType'] === 'NonSpherical' ? 'NonSpherical' : 'Spherical';
    this.ElbowInUnityX = raw?.['ElbowInUnityX'] === true;
    this.DrawGizmos = raw?.['DrawGizmos'] !== false;
    this.TcpOrientationSource = raw?.['TcpOrientationSource'] === 'TcpNode' ? 'TcpNode' : 'Flange';
    this.invalidateKinematics();
    if (this._diagnosticsReady) this.reportDiagnostics();
  }

  /** Target-semantic FK shared by Pieper guards and pose prediction. Flange
   * attaches the inverse Unity/ABI convention to the physical chain; TcpNode
   * and the Cobot solver retain the measured node chain unchanged.
   */
  getPieperJointChain(): JointChainParams | null {
    const chain = this.getJointChain();
    if (!chain || isSerialChain(chain)) return null;
    if (!this._pieperChain) {
      this._pieperChain = this.effectiveTcpOrientationSource() === 'TcpNode' ? chain
        : unityFlangeChain(chain, this.getToolOffset(), this.getOpwAdapter(), this.getOpwParams(), this.getAxisDrives().map(d => d.Offset));
    }
    return this._pieperChain;
  }

  /** Verified chain geometry takes precedence over the serialized Unity OPW fields. */
  getOpwAdapter(): OpwAdapter | null {
    // Derive B/C solely from the physical chain. Flange target semantics are
    // attached afterwards; using their non-rigid pose mapping here is circular.
    const chain = this.getJointChain();
    if (!chain || isSerialChain(chain)) return null;
    if (chain !== this._adapterChain) {
      this._adapterChain = chain;
      this._opwAdapter = deriveOpwAdapter(chain, this.effectiveTcpOrientationSource() === 'Flange' ? this.getAxisDrives().map(d => d.Offset) : undefined);
      if ('rejected' in this._opwAdapter) debug('config', `RobotIK ${this.node.name}: adapter rejected: ${this._opwAdapter.rejected}`);
    }
    return this._opwAdapter && !('rejected' in this._opwAdapter) ? this._opwAdapter : null;
  }

  /** Read-only diagnosis; a failed chain is also an explicit adapter rejection. */
  getOpwAdapterRejection(): string | null {
    this.getOpwAdapter();
    return this._opwAdapter && 'rejected' in this._opwAdapter
      ? this._opwAdapter.rejected : this._chainFailure;
  }

  /**
   * Per-axis kinematic chain for the numerical Cobot solver (plan-233 Phase 2).
   * Derived from the scene graph: for each axis the home transform relative to
   * the PREVIOUS axis node (i=0: relative to the robot root), with any static
   * intermediate nodes folded into the segment. Computed once and cached — the
   * cache is warmed in onSceneReady() while all drives are at their home pose
   * (the derivation itself is joint-state independent, see computeJointChain).
   * Returns null when the drives do not form a supported chain → callers
   * fall back to the analytic Pieper solve.
   */
  getJointChain(): JointChainParams | null {
    this.readToolTcp();
    if (this._jointChain) {
      if (isSerialChain(this._jointChain)) refreshLinearChainUnits(this.node, this._axisDrives, this._jointChain);
      return this._jointChain;
    }
    // A FAILED derivation must not be frozen. It used to be: `_jointChainComputed`
    // was set BEFORE the computation, so a rig whose axes were not yet nested when
    // the cache was warmed could never solve again — not after a re-parent, not
    // after a repair, never. A failure is therefore repeated, but only when the
    // shape it depends on actually changed; a per-frame caller asking a genuinely
    // broken rig pays one allocation-free integer fold.
    const shape = this.chainShapeSignature();
    if (this._jointChainComputed && shape === this._chainShape) return null;
    this._jointChainComputed = true;
    this._chainShape = shape;
    this._chainFailure = null;
    this._jointChain = this.computeJointChain();
    return this._jointChain;
  }

  /**
   * Allocation-free fingerprint of everything a FAILED chain derivation depends
   * on: how many axis drives there are and which node each axis hangs under.
   * Re-parenting — the one thing that turns a non-serial rig into a serial one —
   * changes it; a frame in which nothing moved does not. `Object3D.id` is a
   * stable integer per object, so this is integer arithmetic only.
   */
  private chainShapeSignature(): number {
    const drives = this._axisDrives;
    let h = drives.length;
    for (let i = 0; i < drives.length; i++) {
      h = (h * 31 + (drives[i].node.parent?.id ?? 0)) | 0;
    }
    return h;
  }

  /** The resolved TCP node (serialized RobotIK.TCP), or null when the robot has
   *  no TCP — used by the LIN replay to read the current tool pose.
   *  A declared socket's active tool port takes precedence (plan-2439). */
  getTcpNode(): Object3D | null {
    return this.resolveTcpNode();
  }

  /** Synchronous read of one TCP observation, shared by nested FK/pose getters.
   * A state query must not observe the provider separately for source and pose. */
  withTcpState<T>(read: (node: Object3D | null, source: 'tool' | 'tcp' | 'flange') => T): T {
    const previous = this._toolTcpSnapshot;
    if (!previous) this._toolTcpSnapshot = { node: this.readToolTcp() };
    try {
      const node = this.resolveTcpNode();
      return read(node, this._tcpFromTool ? 'tool' : node ? 'tcp' : 'flange');
    } finally {
      this._toolTcpSnapshot = previous;
    }
  }

  /** The same logical hierarchy used to validate the runtime joint chain. */
  getKinematicParentOf(): (node: Object3D) => Object3D | null {
    return this._registry ? parentOfForRegistry(this._registry) : node => node.parent;
  }

  /** All registered paths effectively bound to this instance, wherever stored. */
  getPaths(): RVIKPath[] {
    if (!this._registry) return [];
    return this._registry.getAll<RVIKPath>('IKPath')
      .map((r) => r.instance).filter((path) => path.robot === this);
  }

  dispose(): void {
    this._diagnosticsReady = false;
    this._solverReadyOff?.(); this._solverReadyOff = null;
    clearRobotIkProblems(this._nodePath);
    robotTools.current?.removed(this);
    for (const off of railDeclarationOffs.get(this) ?? []) off();
    railDeclarationOffs.delete(this); railDeclarations.delete(this);
    for (const path of this.getPaths()) path.unbindRobot(this);
    this._registry = null;
  }

  activeToolTcp() {
    return this._registry && robotToolTcpProvider()?.active?.(this.node, this._registry);
  }

  private readToolTcp(): Object3D | null {
    if (this._toolTcpSnapshot) return this._toolTcpSnapshot.node;
    const active = this._registry && robotToolTcpProvider()?.(this.node, this._registry);
    const fromTool = !!active?.node;
    const sourceChanged = fromTool !== this._tcpFromTool;
    this._tcpFromTool = fromTool;
    if (active?.changed || (sourceChanged && this._jointChainComputed)) this.invalidateKinematics();
    return active?.node ?? null;
  }

  private computeJointChain(): JointChainParams | null {
    this._chainFrameRefusal = null;
    const tcp = this.resolveTcpNode();
    const drives = this.getAxisDrives();
    if (drives.length < 3 || drives.length > 7) {
      this._chainFailure = `kinematics not supported yet: ${drives.map(d => isRotation(d.Direction) ? 'R' : 'P').join(',')}`;
      return null;
    }

    try {
      const parentOf = this.getKinematicParentOf();
      for (let i = 0; i < drives.length; i++) {
        const drive = drives[i];
        if (drives.length === 6 && !isRotation(drive.Direction)) {
          this._chainFailure = `${axisLabel(i, drive.node)} is a ${drive.Direction} drive; the solver models revolute joints only.`;
          return null;
        }
        const previous = i === 0 ? this.node : drives[i - 1].node;
        const seen = new Set<Object3D>([drive.node]);
        let parent = parentOf(drive.node);
        while (parent && parent !== previous) {
          if (seen.has(parent)) throw new Error('Kinematic logical hierarchy contains a cycle.');
          seen.add(parent);
          parent = parentOf(parent);
        }
        if (!parent) {
          this._chainFailure = `${axisLabel(i, drive.node)} is not a descendant of "${previous.name}" in the kinematic hierarchy.`;
          return null;
        }
      }
      const allDrives = this._registry?.getAll<RVDrive>('Drive').map(entry => entry.instance) ?? drives;
      const refusal: Partial<RobotChainFrameRefusal> = {};
      const chain = chainFromAxisDrives(this.node, drives, tcp, allDrives, refusal);
      if (chain && this._tcpFromTool) chain.toolTcp = true;
      if (!chain) {
        if (refusal.code && refusal.node && refusal.reason) {
          this._chainFrameRefusal = { node: refusal.node.name || '(unnamed)', reason: refusal.reason };
          this._chainFailure = robotChainFrameFailure(refusal.node, refusal.reason);
        } else {
          this._chainFailure = `kinematics not supported yet: ${drives.map(d => isRotation(d.Direction) ? 'R' : 'P').join(',')}`;
        }
      }
      return chain;
    } catch (error) {
      this._chainFailure = error instanceof Error ? error.message : String(error);
      return null;
    }
  }

  /** Resolve the serialized RobotIK.TCP node ref from the raw extras (same
   *  raw-read pattern as getOpwParams — instance ref fields are mutated by
   *  resolveComponentRefs and must not be trusted).
   *
   *  TCP is a GameObject reference in Unity, which the exporter serializes as a
   *  plain node-path STRING (component refs become ComponentReference objects).
   *  Accept both forms — rejecting the string silently collapsed the chain TCP
   *  to the A6 flange (~0.24 m / 180° gripper pose error on the CRX).
   *  The socket derivation runs first; this legacy path remains the fallback. */
  private resolveTcpNode(): Object3D | null {
    if (!this._registry) return null;
    const tool = this.readToolTcp();
    if (tool) return tool;
    clearRobotReferenceProblems(this._registry, this.node, 'RobotIK', 'TCP');
    const raw = (this.node.userData?.realvirtual as Record<string, Record<string, unknown>> | undefined)?.['RobotIK'];
    const ref = raw?.['TCP'];
    // plan-769 Phase 1b / 3: a stored reference of this file in any form — its
    // verdict, never a guess (a path string, a ComponentReference, an address).
    // plan-2305 B12: `RobotIK.TCP` is a GameObject (path) field. Unity writes a
    // path string; a web save writes the migrated target as a bare `{ address }`
    // without `type` (bake-survival already claims that form). Every stored form
    // is read through `storedReferenceValue`; an unknown shape stays null.
    const stored = storedReferenceValue(ref);
    if (stored === null) return null;
    const options = storedReadOptions(this.node, 'RobotIK', 'TCP', ref);
    return storedRobotNode(this._registry, this.node, 'RobotIK', 'TCP', stored, options);
  }

}

/** `Axis[2] "J3"` — how a chain-derivation failure names the axis it tripped on. */
function axisLabel(index: number, node: Object3D): string {
  return `Axis[${index}] "${node.name || '(unnamed)'}"`;
}

registerComponent({
  type: 'RobotIK',
  schema: RVRobotIK.schema,
  capabilities: {
    pick: 'select',
    ui: { badge: '#7e57c2', filter: 'Robots', category: 'robotics' },
    // The rig of a library robot sits on its asset root (the chain base), so a
    // placed robot needs it on the placement root (2026-10-25, library CRX).
    carriesToPlacementRoot: true,
  },
  create: (node: Object3D) => new RVRobotIK(node),
});
