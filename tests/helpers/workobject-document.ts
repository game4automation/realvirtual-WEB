// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { Object3D } from 'three';
import type { RVViewer } from '../../src/core/rv-viewer';
import { WORKOBJECT_INPUTS } from '../../src/core/engine/rv-ik-path-workobject';
import type { WorkObjectRig } from './workobject-rig';
import { scratchAssetDocument } from './scratch-asset-document';

export function workobjectDocument(h: WorkObjectRig) {
  h.registry.register('IKPath', h.prefix, h.path);
  const raw = h.path.node.userData.realvirtual.IKPath as Record<string, unknown>;
  // Document edits reapply the entire schema, so wired rig slots need authored references.
  for (const field of [...WORKOBJECT_INPUTS, 'TrackFault', 'InSync', 'SignalHold', 'SignalStart', 'SignalEnded', 'SignalIsStarted'] as const) {
    const address = h.path[field];
    if (typeof address !== 'string' || Object.hasOwn(raw, field)) continue;
    const name = h.store.exactNameForPath(address);
    const type = name ? h.store.getType(name) : undefined;
    if (!name || !type) throw new Error(`Missing rig signal: ${address}`);
    const node = new Object3D(); node.name = field;
    node.userData.realvirtual = { [type]: { Name: name } };
    h.path.node.add(node);
    h.registry.registerNode(address, node);
    h.registry.register(type, address, { address, signalName: name });
    raw[field] = { type: 'ComponentReference', path: address, componentType: type };
  }
  const targetPaths = h.path.targets.map(target => {
    const path = `${h.prefix}/${target.node.name}`;
    h.registry.registerNode(path, target.node); h.registry.register('IKTarget', path, target);
    target.node.userData.realvirtual = { ...target.node.userData.realvirtual, IKTarget: {
      AxisPos: [...target.AxisPos], ExternalAxisPos: target.ExternalAxisPos,
      LinearSpeedToTarget: target.LinearSpeedToTarget, LinearAcceleration: target.LinearAcceleration,
      InterpolationToTarget: target.InterpolationToTarget, EnableBlending: target.EnableBlending,
      ToolChange: target.ToolChange,
    } };
    return path;
  });
  const framePath = `${h.prefix}/Frame`;
  h.registry.registerNode(framePath, h.nested);
  const viewer = {
    scene: h.scene, registry: h.registry, signalStore: h.store, currentModelRoot: h.placement,
    modes: { activeMode: 'editor' },
    emit: h.events.emit.bind(h.events), on: h.events.on.bind(h.events),
    markRenderDirty() {}, markShadowsDirty() {}, rebuildGroupedBvh() {}, refitRaycastSubtrees() {},
    getPlugin() { return undefined; },
    selectionManager: { getSnapshot: () => ({ selectedPaths: [] }), selectPaths() {}, clear() {} },
  } as unknown as RVViewer;
  return { doc: scratchAssetDocument(viewer), viewer, targetPaths, framePath };
}
