// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { describe, expect, it, vi } from 'vitest';
import { robotHoverWorld } from './helpers/robot-hover-world';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { pointEditorDocument } from '../src/core/engine/rv-robot-point-editor';
import { SceneStore } from '../src/core/hmi/scene/scene-store';
import { getSceneStore, setSceneStore } from '../src/core/hmi/scene/scene-store-ref';
import { hoverMenuFor, type HoverMenuContext } from '../src/core/hmi/hover-menu-registry';
import { robotActivePaths } from '../src/core/engine/rv-robot-active-path';
import { robotTools } from '../src/core/engine/rv-robot-tools-port';

// Observe the import boundary while retaining the complete production body.
// This file deliberately never registers the MCP command family.
const loads = vi.hoisted(() => ({ robotTools: 0 }));
vi.mock('../src/plugins/mcp-bridge/rv-mcp-robot-tools', async importOriginal => {
  loads.robotTools++;
  return await importOriginal();
});

describe('robot quick-program activation without the MCP plugin', () => {
  it('registers the remove descriptor before bake and loads its real body only on execution', async () => {
    const previousStore = getSceneStore(), previousRefusal = pointEditorDocument.refusal;
    const world = await robotHoverWorld('hmi'), { viewer } = world;
    const store = new SceneStore(viewer); setSceneStore(store);
    try {
      expect(viewer.getPlugin('mcp-bridge')).toBeUndefined();
      expect(viewer.features.isActive('robot-quick-program')).toBe(true);
      const descriptor = commandRegistry.get('ik.target.remove');
      expect(descriptor).toBeDefined(); expect(descriptor?.eagerImpl).toBeDefined();
      expect(descriptor).toMatchObject({ id: 'ik.target.remove', macro: true, readOnly: false, scope: 'none',
        mcp: { tool: 'web_robot_target_remove' } });
      const featureIds = ['ik.robot.teach', 'ik.robot.goTo', 'ik.robot.stop', 'ik.path.run', 'ik.target.remove', 'ik.path.check', 'ik.path.selectFirstProblem'];
      const featureDescriptors = featureIds.map(id => commandRegistry.get(id));
      const create = commandRegistry.get('ik.path.create');
      expect(create).toMatchObject({ id: 'ik.path.create', macro: true, readOnly: false, scope: 'none',
        mcp: { tool: 'web_robot_path_create' } });
      expect(create?.eagerImpl).toBeDefined();
      expect(loads.robotTools).toBe(0);
      pointEditorDocument.refusal = () => undefined;
      const registry = viewer.registry!, robot = world.robots[0], path = robot.getPaths()[0], point = path.targets[0];
      const ctx = { viewer, node: robot.node, contentNode: robot.node } as HoverMenuContext;
      const newPath = hoverMenuFor(viewer).applicable(ctx).find(e => e.label === 'New path')!;
      expect(newPath.command.id).toBe('ik.path.create');
      expect(commandRegistry.enabled('ik.path.create', newPath.command.args(ctx), viewer)).toBe(true);
      await commandRegistry.preload(['ik.path.create']);
      expect(loads.robotTools).toBe(0);
      const targetPath = registry.getPathForNode(point.node)!, address = registry.getAddressForNode(point.node);
      const args = { robotPath: registry.getPathForNode(robot.node)!, pathPath: registry.getPathForNode(path.node)!, index: 0, keepNode: true };
      expect(commandRegistry.enabled('ik.target.remove', args, viewer)).toBe(true);
      await commandRegistry.preload(['ik.target.remove']);
      expect(loads.robotTools, 'preloading the descriptor must not import the execution body').toBe(0);
      const version = commandRegistry.getSnapshot();
      const result = await commandRegistry.execute('ik.target.remove', args, { viewer, origin: 'ui' });
      expect(result).toMatchObject({ ok: true, value: { ok: true, nodeDeleted: false, targetCount: 0, persistence: 'scene' } });
      expect(loads.robotTools).toBe(1);
      expect(viewer.getPlugin('mcp-bridge')).toBeUndefined();
      expect(commandRegistry.get('ik.target.remove')).toBe(descriptor);
      for (const [i, id] of featureIds.entries()) expect(commandRegistry.get(id), id).toBe(featureDescriptors[i]);
      expect(commandRegistry.getSnapshot(), 'execution must not re-register commands or invalidate their implementations').toBe(version);
      expect(commandRegistry.get('ik.path.create')).toBe(create);
      expect(create?.eagerImpl).toBeDefined();
      expect(path.targets).toHaveLength(0); expect(registry.getNode(targetPath)).toBe(point.node);
      expect(registry.getAddressForNode(point.node)).toBe(address); expect(store.document.opCount).toBe(1);
      await store.document.undo(); expect(path.targets[0]).toBe(point);
      expect(commandRegistry.enabled('ik.target.remove', args, viewer)).toBe(true);
      await store.document.redo(); expect(path.targets).toHaveLength(0); expect(registry.getNode(targetPath)).toBe(point.node);
    } finally {
      store.dispose(); world.h.dispose(); setSceneStore(previousStore as SceneStore); pointEditorDocument.refusal = previousRefusal;
    }
  }, 180_000);
  it.each([true, false])('creates a project path from the planner menu without the MCP plugin or editor (tools port: %s)', async withPort => {
    const previousStore = getSceneStore(), previousRefusal = pointEditorDocument.refusal;
    const world = await robotHoverWorld('nested'), { viewer } = world;
    const store = new SceneStore(viewer); setSceneStore(store);
    const port = robotTools.current;
    try {
      expect(viewer.getPlugin('mcp-bridge')).toBeUndefined();
      pointEditorDocument.refusal = () => undefined;
      const registry = viewer.registry!, robot = world.robots[0];
      const ctx = { viewer, node: robot.node, contentNode: robot.node } as HoverMenuContext;
      const entry = hoverMenuFor(viewer).applicable(ctx).find(e => e.label === 'New path')!;
      expect(entry.command.id).toBe('ik.path.create');
      const descriptor = commandRegistry.get(entry.command.id);
      if (!withPort) robotTools.current = undefined;
      const result = await commandRegistry.execute(entry.command.id, entry.command.args(ctx), { viewer, origin: 'ui' });
      expect(result).toMatchObject({ ok: true, value: { name: 'Program1', boundToRobot: true, active: true, persistence: 'scene' } });
      expect(commandRegistry.get(entry.command.id)).toBe(descriptor);
      expect(viewer.getPlugin('mcp-bridge')).toBeUndefined();
      const created = robot.getPaths().find(p => p.node.name === 'Program1')!;
      expect(created.node.parent).toBe(viewer.currentModelRoot);
      expect(robotActivePaths(registry).resolve(robot).path).toBe(created);
      expect(store.document.opCount).toBe(1);
    } finally {
      robotTools.current = port;
      store.dispose(); world.h.dispose(); setSceneStore(previousStore as SceneStore); pointEditorDocument.refusal = previousRefusal;
    }
  }, 180_000);
});
