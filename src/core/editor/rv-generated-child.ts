// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Object3D } from 'three';
import type { AssetDocument } from './rv-asset-document';
import { assetOpHeader, type CADLinkExtras, type NodeTransform } from './rv-asset-ops';
import { NodeRegistry } from '../engine/rv-node-registry';

export function generatedChildTransform(node: Object3D): NodeTransform {
  return {
    position: node.position.toArray() as NodeTransform['position'],
    quaternion: node.quaternion.toArray() as NodeTransform['quaternion'],
    scale: node.scale.toArray() as NodeTransform['scale'],
  };
}

/** Caller owns the transaction and finishes generating the bytes before entering. */
export async function replaceGeneratedChild(doc: AssetDocument, req: {
  owner: Object3D; ownerPath: string; oldChild: Object3D | null;
  name: string; glb: ArrayBuffer; cadlink: CADLinkExtras;
  localTransform: NodeTransform | null; removeCadLink?: boolean;
}): Promise<string> {
  const { viewer } = doc;
  if (req.oldChild) await doc.applyOp({ ...assetOpHeader(), kind: 'deleteNode', nodePath: NodeRegistry.computeNodePath(req.oldChild) });
  let path = await doc.importCad({ glb: req.glb, cadlink: req.cadlink }, { name: req.name });
  if (req.removeCadLink) {
    const prevFields = viewer.registry?.getNode(path)?.userData.realvirtual?.CADLink;
    await doc.applyOp({ ...assetOpHeader(), kind: 'removeComponent', nodePath: path, componentType: 'CADLink', prevFields });
  }
  if (req.owner !== viewer.currentModelRoot) {
    const [moved] = await doc.reparentNodes([path], req.ownerPath);
    path = moved ?? path;
  }
  const node = viewer.registry?.getNode(path);
  if (!node) throw new Error(`regenerated subtree vanished: ${path}`);
  const prev = generatedChildTransform(node);
  const same = (a: readonly number[], b: readonly number[]) => a.every((v, i) => Math.abs(v - b[i]) < 1e-9);
  const next = req.localTransform;
  if (next && !(same(prev.position, next.position) && same(prev.quaternion, next.quaternion) && same(prev.scale, next.scale))) {
    await doc.applyOp({ ...assetOpHeader(), kind: 'transformNode', nodePath: path, transform: next, prev });
  }
  if (node.name !== req.name && !req.owner.children.some(child => child.name === req.name)) {
    path = (await doc.renameNodeAwaited(path, req.name)).path;
  }
  return path;
}
