// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { Object3D } from 'three';
import type { NodeRegistry } from '../engine/rv-node-registry';
import type { RVRobotIK } from '../engine/rv-robot-ik';
import type { RVIKPath } from '../engine/rv-ik-path';
import type { RVIKTarget } from '../engine/rv-ik-target';

type Registry = NodeRegistry | null | undefined;
type Hit = { node: Object3D; path: string; address: string };
type Miss = { error: string; code: 'target-not-found' | 'target-ambiguous'; candidates: { path: string; address: string }[] };
type Components = { RobotIK: RVRobotIK; IKPath: RVIKPath; IKTarget: RVIKTarget };
type Kind = keyof Components | 'Grip' | 'Drive' | 'MotionGroup';

/** Typed input is relative to the open document. Only diagnostics look at suffixes.
 * A placement root can have a forward-only content address as well as its own. */
export function robotInput(registry: Registry, input: string | undefined, type?: Kind,
  accept?: (node: Object3D) => boolean, implicit = false): Hit | Miss {
  const value = typeof input === 'string' ? input.trim() : '';
  const eligible = (node: Object3D) => (!type || registry?.componentOn<{ node: Object3D }>(node, type)?.node === node) && (!accept || accept(node));
  const hit = (node: Object3D | null | undefined): Hit | undefined => {
    if (!node || !registry) return;
    const path = registry.getPathForNode(node), address = registry.getAddressForNode(node);
    if (path != null && address && eligible(node)) return { node, path, address };
  };
  if (registry && value) {
    if (value.includes('#')) {
      const read = registry.resolveRefInOccurrence('', { address: value });
      const result = read.status === 'resolved' && hit(read.node);
      if (result) return result;
    } else {
      const result = hit(registry.getNodeExact(value));
      if (result?.path === value) return result;
    }
  }

  const rows: Hit[] = [];
  if (registry) {
    if (type) {
      for (const { instance } of registry.getAll<{ node: Object3D }>(type)) {
        const row = hit(instance.node);
        if (row) rows.push(row);
      }
    } else registry.forEachNode((path, node) => {
      if (!path || path !== registry.getPathForNode(node)) return;
      const row = hit(node);
      if (row) rows.push(row);
    });
  }
  if (implicit && input === undefined && rows.length === 1) return rows[0];
  const matches = !value ? rows : rows.filter(r => r.path.endsWith('/' + value) || r.node.name === value);
  const candidates = (matches.length ? matches : rows.slice(0, 10)).map(({ path, address }) => ({ path, address }));
  const code = matches.length > 1 ? 'target-ambiguous' : 'target-not-found';
  const list = candidates.map(c => c.path + ' ' + c.address).join(', ') || '(none)';
  return { code, candidates, error: `${code}: No ${type ?? 'node'} at "${value}". Choose a full path or address. Candidates: ${list}` };
}

/** Older macro lines stored the canonical path of the project root as an empty parentPath. */
export function robotParentInput(registry: Registry, input: string | undefined): Hit | Miss {
  if (registry && input === '') {
    const node = registry.rootOfOccurrence('');
    if (node && registry.getPathForNode(node) === '') {
      const address = registry.getAddressForNode(node);
      if (address) return { node, path: '', address };
    }
  }
  return robotInput(registry, input);
}

export function inputRefusal(result: Hit | Miss) {
  return 'error' in result ? { reason: result.error, details: { code: result.code, candidates: result.candidates } } : true as const;
}

export function robotInputError(registry: Registry, input: string | undefined, type: Kind) {
  const result = robotInput(registry, input, type);
  return 'error' in result ? result.error : undefined;
}

/** A recorded argument must identify a node even after a rename. */
export function robotAddress(registry: Registry, input: string | undefined, type?: Kind): string {
  const result = robotInput(registry, input, type);
  if ('error' in result) throw new Error(result.error);
  return result.address;
}

export function robotComponent<K extends keyof Components>(registry: Registry, input: string | undefined, type: K) {
  const result = robotInput(registry, input, type);
  return 'error' in result ? undefined : registry!.componentOn<Components[K]>(result.node, type) ?? undefined;
}

export function resolveBoundPath(registry: Registry, input?: string) {
  const result = robotInput(registry, input, 'IKPath', node => !!registry!.componentOn<RVIKPath>(node, 'IKPath')?.robot, true);
  if ('error' in result) return result;
  const ikPath = registry!.componentOn<RVIKPath>(result.node, 'IKPath')!, robot = ikPath.robot!;
  return { ...result, ikPath, robot, robotPath: registry!.getPathForNode(robot.node)! };
}

export function boundPathAddress(registry: Registry, input?: string): string {
  const result = resolveBoundPath(registry, input);
  if ('error' in result) throw new Error(result.error);
  return result.address;
}

/** A shared point has one identity. An explicit membership is a separate input. */
export function resolveRobotPoint(registry: Registry, input: string, pathPath?: string, owner?: RVRobotIK) {
  const selected = pathPath === undefined ? undefined : resolveBoundPath(registry, pathPath);
  if (selected && 'error' in selected) return selected;
  const paths = selected ? [selected.ikPath] : owner ? owner.getPaths()
    : registry?.getAll<RVIKPath>('IKPath').map(p => p.instance).filter(p => p.robot) ?? [];
  const membership = (node: Object3D) => paths.find(p => p.targets.some(t => t.node === node));
  const result = robotInput(registry, input, 'IKTarget', node => !!membership(node));
  if ('error' in result) return result;
  const ikPath = membership(result.node)!, robot = ikPath.robot!;
  return { ...result, target: registry!.componentOn<RVIKTarget>(result.node, 'IKTarget')!,
    ikPath, ikPathPath: registry!.getPathForNode(ikPath.node)!, robot, robotPath: registry!.getPathForNode(robot.node)! };
}

