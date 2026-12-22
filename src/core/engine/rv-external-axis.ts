// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Object3D } from 'three';
import type { ComponentContext, RVComponent } from './rv-component-registry';
import { loadSchemaFromSpec, registerComponent, removeComponentInstance } from './rv-component-registry';
import { resolveRobotOrMount } from './rv-robot-mount-resolve';
import { clearRobotMountProblem, reportRobotMountResolution } from './rv-robot-mount-problems';
import { NodeRegistry } from './rv-node-registry';
import { isComponentReference } from './rv-node-path-rewrite.mjs';
import type { RVRobotIK } from './rv-robot-ik';
import type { RVDrive } from './rv-drive';
import { DriveDirection, isRotation } from './rv-coordinate-utils';
import { isSerialChain } from './rv-ik-solver';
import { solveExternalForRobot } from './rv-ik-external-solve';
import { createExternalPathDriver } from './rv-ik-path-external';
import { solveExternalAuthoring } from './rv-ik-authoring-external';
import { computeExternalAxisFrame } from './rv-external-axis-frame';
import { setExternalAxisHooks } from './rv-external-axis-link';
import { externalAxisLimits, externalAxisLinkOf, registerExternalAxisLink, usableExternalAxisLink } from './rv-external-axis-registry';
import { reachOfExternalAxis } from './rv-ik-authoring-external';
import type { ExternalAxisLink, ExternalAxisUnusable } from './rv-external-axis-types';
import { reportProblem } from '../hmi/problems-store';
import { clearExternalAxisProblems, EXTERNAL_AXIS_CONFIG_CODE } from '../hmi/external-axis-problems';

const diagnosticReasons = new WeakMap<RVRobotIK, string>();

/** Lazy runtime owner of the eager external axis read interface. */
export class RVExternalAxis implements RVComponent {
  static readonly schema = loadSchemaFromSpec('ExternalAxis');
  isOwner = true;
  Robot: unknown = null;
  Role = 'RobotBase';
  private context: ComponentContext | null = null;
  private link: ExternalAxisLink | null = null;
  private unregister: (() => void) | null = null;
  private unbindEvents: Array<() => void> = [];
  private nodePath = '';

  constructor(readonly node: Object3D) {}

  init(context: ComponentContext): void {
    this.context = context;
    this.nodePath = context.registry.getPathForNode(this.node) ?? NodeRegistry.computeNodePath(this.node);
    for (const off of this.unbindEvents) off();
    this.unbindEvents = [];
    const events = context.events;
    if (events) {
      // Removal precedes registry removal: never resolve the departing robot again here.
      this.unbindEvents.push(events.on('layout-content-removed', (event) => {
        const root = (event as { root: Object3D }).root;
        const ref = this.robotReference();
        if (isComponentReference(ref) && ref.componentType === 'AssetSocket') queueMicrotask(() => {
          if (this.context === context) this.refresh();
        });
        for (let n: Object3D | null = this.link?.robot.node ?? null; n; n = n.parent) {
          if (n === root) { this.release(); clearExternalAxisProblems(this.nodePath); break; }
        }
      }));
      this.unbindEvents.push(events.on('layout-content-added', () => this.refresh()));
      this.unbindEvents.push(events.on('placements-materialized', () => this.refresh()));
      this.unbindEvents.push(events.on('socket-swap-completed', () => this.refresh()));
      this.unbindEvents.push(events.on('editor-structure-changed', () => this.refresh()));
      this.unbindEvents.push(events.on('component-reloaded', () => this.refresh()));
      // Only a field of THIS rail node (ExternalAxis, its Drive) or of its robot can change the link; any other
      // component edit in the scene must not touch a running path.
      this.unbindEvents.push(events.on('component-field-changed', (event) => {
        const ref = this.robotReference();
        if (isComponentReference(ref) && ref.componentType === 'AssetSocket' && /^(AssetReference|AssetOverrides)(?:_\d+)?$/.test(event.componentType)) {
          this.refresh(); return;
        }
        if (!/^(ExternalAxis|RobotIK|Drive)(?:_\d+)?$/.test(event.componentType)) return;
        const robotNode = this.link?.robot.node;
        const robotPath = robotNode ? this.context?.registry.getPathForNode(robotNode) : null;
        if (event.nodePath === this.nodePath || (robotPath && event.nodePath === robotPath)) this.refresh();
      }));
      this.unbindEvents.push(events.on('model-cleared', () => this.dispose()));
    }
    this.refresh();
  }

  onSceneReady(): void { this.refresh(); }
  reapplyConfig(): void { this.refresh(); }

  /** Reference resolution rewrites instance fields; raw extras stay authoritative. */
  private robotReference(): unknown { return this.node.userData?.realvirtual?.ExternalAxis?.Robot; }

  /**
   * Re-evaluate the link. An UNCHANGED link keeps its object and its registration: a replaced link would notify the
   * paths, which cancel a running segment although nothing about their rail changed.
   */
  refresh(): void {
    clearExternalAxisProblems(this.nodePath);
    const registry = this.context?.registry;
    if (!registry) { this.release(); return; }
    const ref = this.robotReference();
    const resolution = resolveRobotOrMount(registry, ref, { node: this.node, component: 'ExternalAxis', field: 'Robot' });
    const robot = resolution.state === 'robot' ? resolution.robot : null;
    clearRobotMountProblem(this.nodePath, 'ExternalAxis');
    if (!robot) {
      this.release();
      if (isComponentReference(ref) && ref.componentType === 'AssetSocket') {
        reportRobotMountResolution(resolution, this.nodePath, 'ExternalAxis');
        return;
      }
      if (resolution.state === 'pending' || resolution.state === 'disabled') return;
      this.problem('robot-unresolved: Robot is empty or cannot be resolved.');
      return;
    }
    // Addresses cannot escape their document. Legacy paths can still resolve globally;
    // refuse that outward relation explicitly (node-identity 4/9), without guessing a target.
    // An axis in the containing document MAY address a robot inside a placement.
    const sourceOccurrence = registry.docOccurrenceOf(this.node);
    const robotOccurrence = registry.docOccurrenceOf(robot.node);
    if (sourceOccurrence && robotOccurrence !== null && robotOccurrence !== sourceOccurrence
        && !robotOccurrence.startsWith(`${sourceOccurrence}/`)) {
      this.release();
      this.problem('robot-outside-placement: Robot is outside the placement containing this external axis.');
      return;
    }
    diagnosticReasons.delete(robot);
    const drive = registry.componentOn<RVDrive>(this.node, 'Drive');
    const existing = externalAxisLinkOf(robot);
    if (existing && existing !== this.link && existing.drive !== drive) {
      this.release();
      this.problem('multiple-axes: Another external axis already carries this robot.');
      return;
    }
    // A missing drive cannot form the typed link; retain the named diagnostic.
    if (!drive) { this.release(); diagnosticReasons.set(robot, 'drive-not-linear: No Drive is attached to this node.'); this.problem('drive-not-linear: No Drive is attached to this node.'); return; }
    let unusable: ExternalAxisUnusable | null = null;
    const candidate: ExternalAxisLink = { robot, drive, unusable: null };
    if (isRotation(drive.Direction) || drive.Direction === DriveDirection.Virtual) unusable = 'drive-not-linear';
    else if (!computeExternalAxisFrame(candidate)) unusable = 'robot-not-carried';
    else if (isSerialChain(robot.getJointChain())) unusable = 'serial-chain-unsupported';
    const previous = this.link;
    if (!(previous && previous.robot === robot && previous.drive === drive && previous.unusable === unusable)) {
      this.release();
      this.link = { robot, drive, unusable };
      this.unregister = registerExternalAxisLink(this.link);
    }
    if (unusable) this.problem(`${unusable}: External axis configuration cannot carry this robot as a linear seventh axis.`);
    else if (!externalAxisLimits(candidate)) this.problem('Auto needs rail limits; Fixed values and replay work without');
  }

  private problem(detail: string): void {
    reportProblem({ id: `external-axis:${this.nodePath}`, code: EXTERNAL_AXIS_CONFIG_CODE,
      severity: 'warning', title: 'External axis configuration', detail,
      nodePath: this.nodePath, componentType: 'ExternalAxis' });
  }

  private release(): void { this.unregister?.(); this.unregister = null; this.link = null; }
  getLiveState(): Record<string, unknown> {
    return { PositionMm: this.context?.registry.componentOn<RVDrive>(this.node, 'Drive')?.currentPosition };
  }
  dispose(): void {
    this.release();
    for (const off of this.unbindEvents) off();
    this.unbindEvents = [];
    clearExternalAxisProblems(this.nodePath);
    removeComponentInstance(this.node, this);
    clearRobotMountProblem(this.nodePath, 'ExternalAxis');
    this.context = null;
  }
}

// The solve, the IKPath segment driver and the authoring solve load with this feature only (NF8); the engine reaches
// them through the hooks of the link module.
setExternalAxisHooks({ diagnostic: robot => {
  const diagnostic = diagnosticReasons.get(robot);
  if (diagnostic) return diagnostic;
  const reason = externalAxisLinkOf(robot)?.unusable;
  return reason ? `${reason}: External axis configuration cannot carry this robot as a linear seventh axis.`
    : 'ExternalAxis has been loaded but no usable link was constructed; check the component and its Drive.';
}, linkOf: usableExternalAxisLink, solve: solveExternalForRobot, createPathDriver: createExternalPathDriver,
  authoringSolve: solveExternalAuthoring, reach: reachOfExternalAxis });

registerComponent({ type: 'ExternalAxis', schema: RVExternalAxis.schema,
  create: (node: Object3D) => new RVExternalAxis(node) });
