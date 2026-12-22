// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Object3D } from 'three';
import { RV_OP_ORIGIN, type RvAssetOp, type RvAssetPrimitiveOp, type RvPrimitiveOp } from '../ops/rv-unified-ops';
import { isAssetSocket } from '../engine/rv-asset-socket';
import { socketLeafReason, socketParentRefusal } from './rv-socket-leaf-guard';

function isAssetPrimitiveOp(op: RvPrimitiveOp): op is RvAssetPrimitiveOp {
  return RV_OP_ORIGIN[op.kind] !== 'scene';
}

/** Preflight the entire op before the executor touches anything, including composites.
 * Planned nodes/declarations are included, so create+declare+create cannot bypass the rule.
 * This also covers document APIs, draft replay, duplicate/paste and CAD reparent batches. */
export function assertSocketLeafOp(op: RvAssetOp, resolve: (path: string) => Object3D | null, root: Object3D | null): void {
  interface Node { socket: boolean; children: Set<string>; mesh: boolean }
  const planned = new Map<string, Node>();
  const renamed = new Map<string, string>();
  const parentPath = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')));
  const leaf = (path: string) => path.slice(path.lastIndexOf('/') + 1);
  const originalPath = (path: string): string => {
    const match = [...renamed].reverse().find(([next]) => path === next || path.startsWith(next + '/'));
    return match ? match[1] + path.slice(match[0].length) : path;
  };
  const get = (path: string): Node => {
    let state = planned.get(path);
    if (state) return state;
    const node = path ? resolve(originalPath(path)) : root;
    // Only named children are document nodes: an unnamed runtime helper (the collider
    // display of an MU) has no path of its own — `parent/` resolves back to the parent,
    // and following it recursed until the stack overflowed (clone of MU + BoxCollider).
    state = { socket: !!node && isAssetSocket(node), children: new Set(node?.children.filter(n => n.name !== '').map(n => n.name)),
      mesh: !!(node as (Object3D & { isMesh?: boolean }) | null)?.isMesh };
    planned.set(path, state);
    return state;
  };
  const add = (path: string, name: string): void => {
    const parent = get(path);
    if (parent.socket) throw new Error(`Cannot add a child under AssetSocket "${path || root?.name}"; the socket node must be a leaf.`);
    parent.children.add(name);
  };
  const declare = (path: string): void => {
    const node = get(path);
    const child = node.children.values().next().value;
    if (node.socket) return;
    const offender = child !== undefined ? `child "${child}"` : node.mesh ? 'its own mesh' : null;
    if (offender) throw new Error(socketLeafReason(path, offender));
    node.socket = true;
  };
  const move = (from: string, to: string): void => {
    const state = get(from), original = originalPath(from);
    for (const [path, value] of [...planned]) {
      if (path.startsWith(from + '/')) planned.set(to + path.slice(from.length), value);
    }
    planned.set(to, state); renamed.set(to, original);
  };
  const visit = (step: RvAssetPrimitiveOp): void => {
    switch (step.kind) {
      case 'createNode': case 'placeReference': case 'cloneNode': {
        const source = step.kind === 'cloneNode' ? get(step.sourcePath) : null;
        planned.set(step.nodePath, { socket: source?.socket ?? false, children: new Set(source?.children), mesh: source?.mesh ?? false });
        if (step.kind === 'cloneNode') {
          const cloneChildren = (from: string, to: string): void => {
            for (const name of get(from).children) {
              const child = `${from}/${name}`, copy = `${to}/${name}`, state = get(child);
              planned.set(copy, { ...state, children: new Set(state.children) });
              cloneChildren(child, copy);
            }
          };
          cloneChildren(step.sourcePath, step.nodePath);
        }
        add(parentPath(step.nodePath), leaf(step.nodePath));
        break;
      }
      case 'importCad': {
        const refusal = socketParentRefusal(root, root?.name ?? '');
        if (refusal) throw new Error(refusal);
        add(parentPath(step.rootPath), leaf(step.rootPath));
        break;
      }
      case 'reparentNode':
        add(step.newParentPath, leaf(step.nodePath));
        get(parentPath(step.nodePath)).children.delete(leaf(step.nodePath));
        move(step.nodePath, [step.newParentPath, leaf(step.nodePath)].filter(Boolean).join('/'));
        break;
      case 'renameNode': {
        const next = [parentPath(step.nodePath), step.name].filter(Boolean).join('/');
        move(step.nodePath, next);
        get(parentPath(step.nodePath)).children.delete(leaf(step.nodePath));
        get(parentPath(step.nodePath)).children.add(step.name);
        break;
      }
      case 'separateMesh': add(step.sourcePath, step.childNames[0] ?? 'mesh'); break;
      case 'mergeMesh':
        if (get(step.rootPath).socket) throw new Error(socketLeafReason(step.rootPath, 'its own mesh'));
        for (const output of step.outputs) if (output.role === 'child') add(output.ownerPath, output.name);
        break;
      case 'deleteNode': get(parentPath(step.nodePath)).children.delete(leaf(step.nodePath)); break;
      case 'addComponent':
        if (/^AssetSocket(?:_\d+)?$/.test(step.componentType)) declare(step.nodePath);
        break;
      case 'setField':
        if (/^AssetSocket(?:_\d+)?$/.test(step.componentType) && !get(step.nodePath).socket) declare(step.nodePath);
        break;
      case 'removeComponent':
        if (step.componentType === 'AssetSocket') get(step.nodePath).socket = false;
        break;
    }
  };
  // The composite vocabulary permits scene primitives, but this executor
  // cannot apply them. Leave those steps to the existing executors; reject
  // socket-leaf violations before even the first asset child can mutate.
  if (op.kind === 'composite') {
    for (const step of op.ops) if (isAssetPrimitiveOp(step)) visit(step);
  } else visit(op);
}

