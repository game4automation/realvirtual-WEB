// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Loaded by the RobotIK feature, never by startup or the generic socket service. */
import type { Object3D } from 'three';
import { identityIdOf } from './rv-decode-identity';
import { fullNodeAddress, parseNodeAddress } from './rv-node-id';
import type { RVRobotIK } from './rv-robot-ik';
import type { RVIKPath } from './rv-ik-path';
import { solvePoint } from '../hmi/robot-point-policy';
import { preferredReference } from './rv-ik-config-policy';
import { solveSwapPaths, type SwapPoint } from './rv-robot-swap-paths';
import { addressedReferenceValue, storingContextFor } from './rv-reference-live-writer';
import { rememberPointConfiguration } from './rv-ik-arm-configuration';
import { getProblems, reportProblem } from '../hmi/problems-store';
import { registerSwapRebinder, type SwapContext, type SwapRebinder } from './rv-swap-rebinder-registry';
import {
  cloneStored, inRobotOccurrence, isRecord, planRobotSwapRelations,
  type JsonRecord, type RobotSwapRelations, type RobotSwapRoles,
} from './rv-robot-swap-relations';

interface RobotDeclaration { node: Object3D; id: string; data: JsonRecord; axes: Object3D[]; socket: Object3D | null }
interface PreparedRobotSwap {
  roles: RobotSwapRoles;
  next: RobotDeclaration;
  relations: RobotSwapRelations;
  joints: Array<{ joint: number; from: string; to: string }>;
  paths: SwapPoint[][];
}

function robotNodes(template: Object3D | null): Object3D[] {
  const nodes: Object3D[] = [];
  template?.traverse(node => {
    for (const [type, data] of Object.entries(node.userData?.realvirtual ?? {})) {
      if (/^RobotIK(?:_\d+)?$/.test(type) && isRecord(data)) nodes.push(node);
    }
  });
  return nodes;
}
function declaration(template: Object3D, node: Object3D): RobotDeclaration {
  const byId = new Map<string, Object3D | null>();
  template.traverse(n => {
    const id = identityIdOf(n);
    if (id) byId.set(id, byId.has(id) ? null : n);
  });
  const sameFile = (ref: unknown): Object3D | null => {
    if (!isRecord(ref) || typeof ref.address !== 'string' || !/^#[^/#]+$/.test(ref.address)) return null;
    return byId.get(parseNodeAddress(ref.address).nodeId) ?? null;
  };
  const data = node.userData.realvirtual.RobotIK as JsonRecord;
  const id = identityIdOf(node);
  if (!id || byId.get(id) !== node) throw new Error('robot-swap-binding-missing: RobotIK has no unique file identity');
  const axes = Array.isArray(data.Axis) ? data.Axis.map(sameFile) : [];
  if (axes.some(n => !n || !isRecord(n.userData?.realvirtual?.Drive)) || new Set(axes).size !== axes.length) {
    throw new Error('robot-swap-binding-missing: RobotIK.Axis must declare distinct same-file drives');
  }
  const socket = sameFile(data.ToolSocket);
  return { node, id, data, axes: axes as Object3D[], socket: socket && isRecord(socket.userData?.realvirtual?.AssetSocket) ? socket : null };
}

/** A solver seam for behavioral tests; production uses the shared authoring entry. */
export function createRobotSwapRebinder(solve = solvePoint): SwapRebinder {
  const prepared = new WeakMap<SwapContext, PreparedRobotSwap>();
  return {
    preflight(old, next, ctx) {
      const oldNodes = robotNodes(old.template);
      const nextNodes = robotNodes(next.template);
      const refuse = (code: string, detail: string) => {
        reportProblem({ id: `${code}:${ctx.socketAddress}`, code, severity: 'error',
          title: 'Robot replacement refused', detail, nodePath: ctx.command.viewer.registry?.getPathForNode(ctx.socket) ?? undefined });
        return `${code}: ${detail}`;
      };
      if (!oldNodes.length) {
        const nestedRobot = ctx.command.viewer.registry?.getAll<RVRobotIK>('RobotIK').some(({ instance }) => {
          for (let node: Object3D | null = instance.node; node; node = node.parent) if (node === ctx.socket) return true;
          return false;
        });
        if (nestedRobot) return refuse('robot-swap-binding-missing', 'The old RobotIK belongs to a nested source; no same-file joint roles can be prepared.');
        return;
      }
      if (oldNodes.length !== 1 || nextNodes.length !== 1 || !old.template || !next.template) {
        return refuse('robot-swap-binding-missing', 'Both socket contents must declare exactly one RobotIK.');
      }
      let a: RobotDeclaration, b: RobotDeclaration;
      try { a = declaration(old.template, oldNodes[0]); b = declaration(next.template, nextNodes[0]); }
      catch (error) { return refuse('robot-swap-binding-missing', String(error)); }
      if (!ctx.target.setFieldAsync) return refuse('robot-swap-binding-missing', 'Robot swap requires an awaitable document target.');
      const viewer = ctx.command.viewer, registry = viewer.registry!;
      const occurrence = registry.contentOccurrenceOf(ctx.socket);
      if (!occurrence) return refuse('robot-swap-binding-missing', 'The old robot occurrence is unavailable.');
      const liveNode = registry.getNodeByAddress(a.id, occurrence);
      const robot = liveNode && registry.componentOn<RVRobotIK>(liveNode, 'RobotIK');
      const axes = robot?.getAxisDrives();
      if (!axes || axes.length !== a.axes.length) return refuse('robot-swap-binding-missing', 'The old robot axes are unresolved.');
      if (!axes.length || axes.length !== b.axes.length) {
        return refuse('robot-swap-axis-count', `Robot A declares ${axes.length} axes; B declares ${b.axes.length}. Nothing was changed.`);
      }
      const addresses = new Map<string, string>(), components = new Map<string, Set<string>>();
      function role(from: string, to: string, node: Object3D) {
        if (addresses.has(from) && addresses.get(from) !== to) throw new Error('robot-swap-binding-missing: Conflicting robot roles');
        addresses.set(from, to);
        components.set(to, new Set(Object.keys(node.userData?.realvirtual ?? {}).map(t => t.replace(/_\d+$/, ''))));
      }
      role(fullNodeAddress(occurrence, a.id), fullNodeAddress(occurrence, b.id), b.node);
      const joints = axes.map((drive, i) => {
        const from = registry.getAddressForNode(drive.node), id = identityIdOf(b.axes[i]);
        if (!from || !id || from !== fullNodeAddress(occurrence, identityIdOf(a.axes[i])!)) {
          throw new Error('robot-swap-binding-missing: Joint order does not match the authored RobotIK.Axis declaration');
        }
        const to = fullNodeAddress(occurrence, id);
        role(from, to, b.axes[i]);
        return { joint: i + 1, from, to };
      });
      const roles: RobotSwapRoles = { occurrence, addresses, components };
      if (a.socket) {
        const oldId = identityIdOf(a.socket)!;
        if (b.socket) {
          const nextId = identityIdOf(b.socket)!;
          const socketAddress = fullNodeAddress(occurrence, nextId);
          role(fullNodeAddress(occurrence, oldId), socketAddress, b.socket);
          // A declared empty socket admits its value and that value's nested
          // overrides/mappings; they need not already be authored in B's file.
          for (const type of ['AssetReference', 'AssetOverrides', 'PlacementMeta']) components.get(socketAddress)!.add(type);
          roles.tool = { old: `${occurrence}/${oldId}`, next: `${occurrence}/${nextId}` };
        } else roles.missingToolSocket = fullNodeAddress(occurrence, oldId);
      }
      const paths = registry.getAll<RVIKPath>('IKPath').map(row => row.instance);
      const robotPaths: SwapPoint[][] = [];
      for (const path of paths.filter(path => path.robot === robot)) {
        const points: SwapPoint[] = [];
        // Points inside the replaced robot belong to its source file, not the open document.
        for (const target of path.targets) {
          const address = registry.getAddressForNode(target.node);
          if (!address || inRobotOccurrence(parseNodeAddress(address).occurrence, occurrence)) continue;
          const raw = target.node.userData?.realvirtual?.IKTarget ?? {};
          points.push({ address, prev: cloneStored(raw.AxisPos), linear: target.InterpolationToTarget === 'Linear',
            rail: cloneStored(raw.ExternalAxisPos), mode: raw.ExternalAxisMode === 'Auto' ? 'Auto' : 'Fixed',
            shared: paths.some(other => other.robot !== robot && other.targets.includes(target)) });
        }
        robotPaths.push(points);
      }
      const relations = planRobotSwapRelations(registry, roles, name => viewer.signalStore?.getPath(name));
      for (const field of relations.fields) {
        const path = registry.getPathForNode(field.owner);
        if (path === null) return refuse('robot-swap-binding-missing', 'A relation owner is no longer indexed.');
        const admitted = ctx.target.trySetField?.(path, field.component, field.field, field.value);
        if (admitted && !admitted.ok) return admitted.reason;
      }
      prepared.set(ctx, { roles, next: b, relations, joints, paths: robotPaths });
    },
    async prepare(ctx) {
      const plan = prepared.get(ctx);
      if (!plan) return;
      const registry = ctx.command.viewer.registry!;
      for (const field of plan.relations.fields.filter(field => field.component === 'AssetOverrides' || field.component === 'PlacementMeta')) {
        const path = registry.getPathForNode(field.owner);
        if (path === null) throw new Error('robot-swap-binding-missing: A storing node disappeared');
        if (JSON.stringify(field.owner.userData?.realvirtual?.[field.component]?.[field.field]) !== JSON.stringify(field.prev)) {
          throw new Error('robot-swap-binding-missing: A stored relation changed during preflight');
        }
        const value = addressedReferenceValue(registry, field.owner, field.component, field.field, field.value, {
          storingContext: storingContextFor(registry, field.owner, ctx.command.viewer.currentModelRoot),
          inputRoot: ctx.command.viewer.currentModelRoot,
        });
        if (!ctx.target.setFieldAsync) throw new Error('Robot swap requires an awaitable document target');
        await ctx.target.setFieldAsync(path, field.component, field.field, value, field.prev);
      }
    },
    async apply(ctx) {
      const plan = prepared.get(ctx);
      if (!plan) return;
      const registry = ctx.command.viewer.registry!;
      const node = registry.getNodeByAddress(plan.next.id, plan.roles.occurrence);
      const robot = node && registry.componentOn<RVRobotIK>(node, 'RobotIK');
      if (!robot) throw new Error('robot-swap-binding-missing: B did not materialize a RobotIK');
      // These consumers now see the complete materialized B/tool. In particular
      // signal mappings must not bind against the empty preparation interval.
      for (const field of plan.relations.fields.filter(field => field.component !== 'AssetOverrides' && field.component !== 'PlacementMeta')) {
        const path = registry.getPathForNode(field.owner);
        if (path === null || !ctx.target.setFieldAsync) throw new Error('robot-swap-binding-missing: A storing node disappeared');
        if (JSON.stringify(field.owner.userData?.realvirtual?.[field.component]?.[field.field]) !== JSON.stringify(field.prev)) {
          throw new Error('robot-swap-binding-missing: A stored relation changed during preflight');
        }
        const value = addressedReferenceValue(registry, field.owner, field.component, field.field, field.value, {
          storingContext: storingContextFor(registry, field.owner, ctx.command.viewer.currentModelRoot),
          inputRoot: ctx.command.viewer.currentModelRoot,
        });
        await ctx.target.setFieldAsync(path, field.component, field.field, value, field.prev);
      }
      // This is the only live resolution of B joint n, exactly like typed input.
      // The preflight used the same authored Axis list to prepare the keys.
      const axes = robot.getAxisDrives();
      if (axes.length !== plan.joints.length || axes.some((drive, i) => registry.getAddressForNode(drive.node) !== plan.joints[i].to)) {
        throw new Error('robot-swap-axis-count: B materialized different joints than its declaration');
      }
      const targetOf = (point: SwapPoint) => {
        const p = parseNodeAddress(point.address), target = registry.getNodeByAddress(p.nodeId, p.occurrence);
        if (!target || !isRecord(target.userData?.realvirtual?.IKTarget)) throw new Error(`robot-swap-binding-missing: Target ${point.address} disappeared`);
        if (JSON.stringify(target.userData.realvirtual.IKTarget.AxisPos) !== JSON.stringify(point.prev)) {
          throw new Error(`robot-swap-binding-missing: Target ${point.address} changed during preflight`);
        }
        return target;
      };
      // D31: start each path in B's reserve-first preferred pose. A's angles
      // belong only to the preflight check and the inverse document op.
      const results = solveSwapPaths(plan.paths, preferredReference(axes), (point, ref) => {
        const target = targetOf(point);
        target.updateWorldMatrix(true, false);
        return solve(robot, target.matrixWorld, ref, undefined, { claim: false,
          external: { mode: point.mode, valueMm: Number(point.rail ?? 0), previousMm: Number(point.rail ?? 0) } });
      });
      const targets: Array<{ address: string; reachable: boolean; axisPos: number[] }> = [];
      const cleared = new Set<string>();
      for (const { point, solved, change } of results.values()) {
        const target = targetOf(point);
        const angles = solved?.reachable && solved.angles ? solved.angles : [];
        const path = registry.getPathForNode(target)!;
        await ctx.target.setFieldAsync!(path, 'IKTarget', 'AxisPos', angles, point.prev);
        if (solved?.externalAxisMm !== undefined && angles.length) {
          await ctx.target.setFieldAsync!(path, 'IKTarget', 'ExternalAxisPos', solved.externalAxisMm, point.rail);
        }
        rememberPointConfiguration(target, angles.length ? solved?.configuration : undefined, angles, target.position.toArray(), target.quaternion.toArray());
        targets.push({ address: point.address, reachable: angles.length > 0, axisPos: [...angles] });
        const changeId = `robot-swap-configuration:${point.address}`;
        cleared.add(changeId);
        cleared.add(`robot-swap-target-unreachable:${point.address}`);
        if (change) {
          const subject = { id: changeId, nodePath: path, componentType: 'IKTarget',
            title: `Arm configuration changes at "${target.name}"` };
          const location = `${point.address} (${path})`;
          if (change.code === 'lin-config') plan.relations.problems.push({ ...subject,
            code: 'lin-config', severity: 'error', detail: `${location}: ${change.refusal}` });
          else plan.relations.problems.push({ ...subject,
            code: 'config-change', severity: 'warning', detail: `${location}: ${change.reason}` });
        }
        if (!angles.length) plan.relations.problems.push({ id: `robot-swap-target-unreachable:${point.address}`, code: 'robot-swap-target-unreachable',
          severity: 'warning', title: `Robot cannot reach target "${target.name}"`, nodePath: path, componentType: 'IKTarget',
          detail: `${point.address} (${path}): AxisPos cleared for B. ${point.shared ? 'The target is shared with another robot; no single solution can be stored.' : solved?.refusal ?? 'No solution within the joint limits.'}` });
      }
      ctx.result = { ...ctx.result, robotSwap: { robotAddress: fullNodeAddress(plan.roles.occurrence, plan.next.id), joints: plan.joints, targets } };
      ctx.clearProblems = getProblems().filter(p => p.id.includes(`:${plan.roles.occurrence}:`) && p.code.startsWith('robot-swap-')
        || cleared.has(p.id)
        || p.id === `robot-swap-axis-count:${ctx.socketAddress}` || p.id === `robot-swap-binding-missing:${ctx.socketAddress}`).map(p => p.id);
      (ctx.problems ??= []).push(...plan.relations.problems);
      prepared.delete(ctx);
    },
  };
}

let installed = false;
export function registerRobotSwapRebinder(): void {
  if (installed) return;
  registerSwapRebinder('RobotIK', createRobotSwapRebinder());
  installed = true;
}
