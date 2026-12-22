// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { Vector3 } from 'three';
import { MAX_PICK_CANDIDATES, type PickAllInput } from '../engine/rv-raycast-manager';
import { isReleased } from '../rv-release-gate';
import type { RVViewer } from '../rv-viewer';
import { CommandError, type CommandImpl } from './rv-command-registry';
import { finiteNumber, stringArg, vec3 } from './command-arg-validation';
import type { SelectionPickAllArgs, SelectionSelectArgs } from './selection-commands';

/** User paths (including authored aliases) always resolve through the registry. */
export function resolveCommandNode(viewer: RVViewer, path: string) {
  stringArg('path', path);
  const hit = viewer.registry?.findNodeForUser(path);
  if (!hit) throw new CommandError(`Node '${path}' not found`);
  return hit.node;
}

export function selectCommandNode(viewer: RVViewer, path: string): string {
  const node = resolveCommandNode(viewer, path);
  const resolvedPath = viewer.registry!.getPathForNode(node);
  if (!resolvedPath) throw new CommandError(`Node '${path}' has no selectable path`);
  viewer.selectionManager.select(resolvedPath);
  return resolvedPath;
}

export const selectionSelect: CommandImpl<SelectionSelectArgs> = {
  enabled: ({ viewer }) => viewer?.registry ? true : { reason: 'No model loaded' },
  run: ({ viewer }, args) => {
    stringArg('path', args?.path);
    if (args.frame !== undefined && typeof args.frame !== 'boolean') throw new CommandError('frame must be a boolean');
    const path = selectCommandNode(viewer, args.path);
    if (args.frame) viewer.selectionManager.frameSelectionOrScene();
    return { path, selected: true };
  },
};

function pickAllInput(viewer: RVViewer, args: SelectionPickAllArgs): PickAllInput {
  const screen = args?.x !== undefined || args?.y !== undefined;
  const ray = args?.origin !== undefined || args?.direction !== undefined;
  if (screen === ray) throw new CommandError('Supply either x and y or origin and direction');
  const { limit } = args;
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 0 || limit > MAX_PICK_CANDIDATES)) {
    throw new CommandError(`limit must be an integer between 0 and ${MAX_PICK_CANDIDATES}`);
  }
  if (screen) {
    const x = finiteNumber('x', args.x), y = finiteNumber('y', args.y);
    const rect = viewer.renderer.domElement.getBoundingClientRect();
    return { clientX: rect.left + x, clientY: rect.top + y, limit };
  }
  const origin = new Vector3(...vec3('origin', args.origin));
  const [x, y, z] = vec3('direction', args.direction);
  const scale = Math.max(Math.abs(x), Math.abs(y), Math.abs(z));
  if (scale === 0) throw new CommandError('direction must be non-zero');
  // Keep the manager's normalization stable even for very large or small finite components.
  return { origin, direction: new Vector3(x / scale, y / scale, z / scale), limit };
}

const PICK_ALL_UNAVAILABLE = 'unavailable: Select other is an internal development feature';

export const selectionPickAll: CommandImpl<SelectionPickAllArgs> = {
  enabled: ({ viewer }) => {
    if (!isReleased('selection.selectOther')) return { reason: PICK_ALL_UNAVAILABLE };
    return viewer?.raycastManager ? true : { reason: 'Picking unavailable' };
  },
  run: ({ viewer }, args) => {
    if (!isReleased('selection.selectOther')) throw new CommandError(PICK_ALL_UNAVAILABLE, undefined, 'unavailable');
    const hits = viewer.raycastManager!.pickAll(pickAllInput(viewer, args), []);
    return { candidates: hits.map(({ path, name, types, distance, rank }) => ({ path, name, types, distance, rank })) };
  },
};
