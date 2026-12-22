// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>
import { Object3D } from 'three';
import { vi } from 'vitest';
import type { RVViewer } from '../../src/core/rv-viewer';
import { RV_PLACEMENT_DISABLED_KEY } from '../../src/core/engine/rv-authored-keys';

export const ref = (path: string) => ({ type: 'ComponentReference', path, componentType: 'Drive' });
export function referenceChipFixture() {
  const root = new Object3D(); root.name = 'Cell';
  const child = (name: string, type: string, parent = root) => {
    const node = new Object3D(); node.name = name; node.userData.realvirtual = { [type]: {} }; parent.add(node); return node;
  };
  const owner = child('Owner', 'RobotIK');
  const a = child('A1', 'Drive'), b = child('A2', 'Drive'), c = child('A3', 'Drive');
  const sensor = child('Sensor', 'Sensor');
  const placement = child('Module', 'AssetReference'), placed = child('Carriage', 'Drive', placement);
  const nodes = [root, owner, a, b, c, sensor, placement, placed];
  const path = (node: Object3D) => node === root ? 'Cell' : node === placed ? 'Cell/Module/Carriage' : `Cell/${node.name}`;
  let state: 'resolved' | 'pending' | 'disabled' | 'missing' = 'resolved';
  const reveal = vi.fn(), highlight = vi.fn(), clear = vi.fn();
  const listeners = new Map<string, Set<() => void>>();
  const viewer = { on: (event: string, callback: () => void) => {
    const set = listeners.get(event) ?? new Set<() => void>(); set.add(callback); listeners.set(event, set);
    return () => { set.delete(callback); };
  }, currentModelRoot: root, documentOpenId: 1,
    registry: {
      getNode: (p: string) => nodes.find(n => path(n) === p) ?? null,
      getPathForNode: path,
      forEachNode: (cb: (p: string, n: Object3D) => void) => nodes.forEach(n => cb(path(n), n)),
      readStoredRef: (_owner: Object3D, value: string | { path?: string; address?: string; unresolvedPath?: string }) => {
        const written = typeof value === 'string' ? value : value.path ?? value.address ?? value.unresolvedPath;
        if (state === 'missing' || written === 'Missing') return { status: 'unresolved', reason: 'missing' };
        if (state === 'pending' || state === 'disabled') return { status: 'pending', blocking: placement, address: 'module#target', occurrence: 'module' };
        const node = nodes.find(n => n.name === written || path(n) === written || written === 'Module/Carriage' && n === placed);
        return node ? { status: 'resolved', node, address: '#target', via: 'address' } : { status: 'unresolved', reason: 'missing' };
      },
    }, highlighter: { highlight, clear },
    getPlugin: (id: string) => id === 'rv-extras-editor' ? { selectAndReveal: reveal }
      : id === 'layout-planner' ? { findPlacedAncestor: (n: Object3D) => n === placed ? { root: placement, id: 'module' } : null } : undefined,
  } as unknown as RVViewer;
  return { viewer, root, owner, placement, reveal, highlight, clear,
    emit(event: string) { listeners.get(event)?.forEach(callback => callback()); },
    state(next: typeof state) { state = next; placement.userData[RV_PLACEMENT_DISABLED_KEY] = next === 'disabled'; } };
}
