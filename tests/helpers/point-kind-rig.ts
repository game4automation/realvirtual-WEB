// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { Object3D } from 'three';
import { vi } from 'vitest';
import { robotEditorRig } from './robot-point-editor-rig';
import { NodeRegistry } from '../../src/core/engine/rv-node-registry';
import { setNodeId } from '../../src/core/engine/rv-node-id';
import { robotTools } from '../../src/core/engine/rv-robot-tools-port';
import { pointEditorDocument } from '../../src/core/engine/rv-robot-point-editor';
import type { PointEditCandidate, PointEditKindAdapter } from '../../src/core/engine/rv-robot-tools-types';

export function pointKindRig() {
  const rig = robotEditorRig(), node = new Object3D(); node.name = 'AdapterPoint'; rig.scene.add(node);
  setNodeId(node, 'adapter-point');
  const path = NodeRegistry.computeNodePath(node); rig.registry.registerNode(path, node);
  pointEditorDocument.refusal = () => undefined;
  let reachable = true, accepted = true, owner: 'free' | 'group' | 'other' = 'free', selected = 0;
  const commit = vi.fn(async (_c: PointEditCandidate, _world: unknown, _previous: unknown, current: () => boolean) => accepted && current());
  const command = (index: number) => ({ id: 'test.point.configuration', args: { configuration: index } });
  const adapter: PointEditKindAdapter = {
    kind: 'test-point', ordinal: false, owns: n => n === node,
    candidate: n => ({ kind: 'adapter', node: n, robot: rig.robots[0].robot, params: rig.robots[0].robot.getOpwParams(), drives: rig.robots[0].drives, group: rig.scene, adapter }),
    editRefusal: () => null, motionOwner: () => owner,
    solve: vi.fn(() => ({ reachable, angles: reachable ? [1, 2, 3, 4, 5, 6] : null })),
    configurations: () => [0, 1].map(index => ({ value: String(index), label: `Choice ${index}`, angles: [1, 2, 3, 4, 5, 6], selected: selected === index, command: command(index) })),
    commitGesture: commit, fields: () => [{ kind: 'readonly', id: 'published', label: 'Published pose', value: 'ready' }],
    label: () => 'Test point', poseCommand: () => ({ id: 'test.point.set', args: { target: rig.registry.getAddressForNode(node) } }),
  };
  const off = robotTools.pointKinds!(rig.viewer).register(adapter, 'test-owner');
  return { ...rig, node, path, adapter, commit, unregister: off, selectPoint: () => rig.select(path),
    setReachable(value: boolean) { reachable = value; }, setAccepted(value: boolean) { accepted = value; },
    setOwner(value: 'free' | 'group' | 'other') { owner = value; }, setConfiguration(value: number) { selected = value; },
    dispose() { off(); rig.dispose(); },
  };
}
