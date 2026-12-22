// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { expect, it, vi } from 'vitest';
import { Object3D } from 'three';
import { robotHoverWorld } from './helpers/robot-hover-world';
import { robotTools } from '../src/core/engine/rv-robot-tools-port';
import { hoverMenuFor, type HoverMenuContext } from '../src/core/hmi/hover-menu-registry';
import { robotHoverContextOf } from '../src/core/engine/rv-robot-hover-context';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { setNodeId } from '../src/core/engine/rv-node-id';
import type { PointEditKindAdapter } from '../src/core/engine/rv-robot-tools-types';
import { pointKindConfigurationCommand } from '../src/core/hmi/robot-point-kind-commands';
import { commandRegistry, type CommandContext } from '../src/core/hmi/rv-command-registry';

it.each([false, true])('real menu host resolves a point outside the robot hierarchy; toolbar=%s', async toolbar => {
  vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.pointGizmo', ...(toolbar ? ['robot.pointToolbar'] : [])]);
  const world = await robotHoverWorld('hmi');
  const viewer = world.viewer, node = new Object3D(); node.name = 'ForeignPoint'; viewer.scene.add(node);
  setNodeId(node, 'foreign-point'); const path = NodeRegistry.computeNodePath(node); viewer.registry!.registerNode(path, node);
  viewer.registry!.registerNodeId(node);
  let configuration = 0;
  const adapter: PointEditKindAdapter = {
    kind: 'test-point', ordinal: false, owns: n => n === node,
    candidate: n => ({ kind: 'adapter', adapter, node: n, robot: world.robots[0], group: viewer.scene, drives: [], params: null }),
    editRefusal: () => null, motionOwner: () => 'free', solve: () => ({ reachable: true, angles: [] }),
    configurations: () => [0, 1].map(index => ({ value: String(index), label: String(index), angles: [], selected: index === configuration, command: { id: 'test.point.set', args: { configuration: index } } })),
    commitGesture: async () => true, fields: () => [], label: () => node.name, poseCommand: () => ({ id: 'test.point.set', args: {} }),
  };
  const off = robotTools.pointKinds!(viewer).register(adapter, 'test-owner');
  try {
    const resolved = robotHoverContextOf(viewer.registry!, { node }, undefined, viewer);
    expect(resolved?.candidate?.adapter).toBe(adapter); expect(resolved?.point).toBeUndefined();
    const ctx = { viewer, node, contentNode: node, mesh: node, nodePath: path, nodeType: '', pointer: { x: 0, y: 0 }, hitPoint: null } as HoverMenuContext;
    const entries = hoverMenuFor(viewer).applicable(ctx);
    expect(entries.some(e => e.id === 'robot-quick-program:point-parameters')).toBe(true);
    expect(entries.some(e => e.id === 'robot-quick-program:insert-before' || e.id === 'robot-quick-program:remove' || e.id === 'robot-quick-program:interpolation')).toBe(false);
    expect(entries.filter(e => e.id === 'robot-quick-program:adapter-config-next')).toHaveLength(toolbar ? 1 : 0);
    const execute = vi.spyOn(commandRegistry, 'execute').mockImplementation(async (_id, args) => {
      configuration = (args as { configuration: number }).configuration;
      return { ok: true, value: undefined };
    });
    await pointKindConfigurationCommand.run({ viewer, origin: 'ui' } as CommandContext, { targetPath: path, index: 1 });
    expect(configuration).toBe(1); execute.mockRestore();
  } finally { off(); world.h.dispose(); vi.unstubAllGlobals(); }
}, 180_000);
