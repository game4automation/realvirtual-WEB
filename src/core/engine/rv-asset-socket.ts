// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Socket policy shared by authoring and the planner-independent loader.
 * No seating is performed: the nested root IS the authored socket node. */
export { socketContentRoot, socketContentRevision } from './rv-socket-content';

import { Matrix4, Quaternion, Vector3, type Object3D } from 'three';
import { parseSnapName } from '../connect/snap-name-parser';
import { RV_ORIG_NAME_KEY } from './rv-authored-keys';
import { getSchemaDefaults } from './rv-component-registry';

export function isAssetSocket(node: Object3D): boolean {
  const value = node.userData?.realvirtual?.AssetSocket;
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function socketAccepts(node: Object3D): readonly string[] {
  if (!isAssetSocket(node)) return [];
  const value = node.userData.realvirtual.AssetSocket.Accepts ?? getSchemaDefaults('AssetSocket').Accepts;
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

export interface SocketCounterSnap {
  node: Object3D;
  positionMm: number;
  rotationRad: number;
  matches: number;
}

/** Explicit ownSnapName, or the first Accepts-matching counter-snap in template order. A socket on
 * another carrier is an output port, never a tool counter-snap. Flow letters
 * and position heuristics are deliberately irrelevant here: the declared
 * counter-snap +Z points INTO the tool, matching the socket's own +Z frame.
 * Flip is reserved until a separate instance root supports seating.
 * Read matrices only; never update or transform a baked template/partition. */
export function socketCounterSnap(socket: Object3D, template: Object3D, ownSnapName?: string | null): SocketCounterSnap | null {
  const accepts = socketAccepts(socket);
  let first: SocketCounterSnap | null = null;
  let matches = 0;
  const visit = (node: Object3D, parentFrame: Matrix4): void => {
    const frame = new Matrix4().multiplyMatrices(parentFrame, node.matrix);
    const authoredName = node.userData?.[RV_ORIG_NAME_KEY];
    const snap = parseSnapName(typeof authoredName === 'string' ? authoredName : node.name);
    if (snap && accepts.includes(snap.typeId) && !isAssetSocket(node)) {
      matches++;
      if (!first && (ownSnapName == null || node.name === ownSnapName)) {
        const position = new Vector3(), rotation = new Quaternion(), scale = new Vector3();
        frame.decompose(position, rotation, scale);
        first = { node, positionMm: position.length() * 1000,
          rotationRad: rotation.angleTo(new Quaternion()), matches: 0 };
      }
    }
    for (const child of node.children) visit(child, frame);
  };
  visit(template, new Matrix4());
  if (first) (first as SocketCounterSnap).matches = matches;
  return first;
}

export function socketCounterSnapRefusal(counter: SocketCounterSnap | null): string | null {
  if (!counter || (counter.positionMm <= 0.1 && counter.rotationRad <= 0.01)) return null;
  return `Counter-snap "${counter.node.name}" must be at the tool origin until seating is supported `
    + `(+Z into the tool; offset ${counter.positionMm.toFixed(3)} mm, rotation ${counter.rotationRad.toFixed(5)} rad; `
    + 'limits 0.1 mm / 0.01 rad).';
}
