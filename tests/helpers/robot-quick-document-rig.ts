// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { vi } from 'vitest';
import { getProjectStore } from '../../src/core/project/project-store';
import type { ProjectBackend } from '../../src/core/project/backends/project-backend';
import { robotEditorRig } from './robot-point-editor-rig';
import { createRuntimeNode, removeRuntimeNode, type RuntimeNodeSpec } from '../../src/core/engine/rv-scene-loader';
import { RVTransportManager } from '../../src/core/engine/rv-transport-manager';
import { RvDocument } from '../../src/core/ops/rv-document';
import { RvUnifiedExecutor } from '../../src/core/ops/rv-unified-executors';
import { pointEditorDocument } from '../../src/core/engine/rv-robot-point-editor';
import { setSceneStore } from '../../src/core/hmi/scene/scene-store-ref';
import type { SceneStore } from '../../src/core/hmi/scene/scene-store';
import { CommandRegistry, commandRegistry } from '../../src/core/hmi/rv-command-registry';
import { robotQuickDescriptors } from '../../src/core/hmi/robot-command-descriptors';
import { createIkCommandDescriptors } from '../../src/plugins/mcp-bridge/rv-mcp-robot-tools';

/** Real document queue, scene executors, runtime node construction and reference binding. */
export async function robotQuickDocumentRig(withPath = true) {
  const r = robotEditorRig(), a = r.robots[0], transportManager = new RVTransportManager();
  const deps = { registry: r.registry, scene: r.scene, signalStore: r.signalStore, transportManager };
  if (!withPath) {
    a.path.dispose(); r.registry.unregisterSubtree(a.path.node); a.path.node.removeFromParent();
  }
  const create = (spec: RuntimeNodeSpec, id?: string) => createRuntimeNode(deps, spec, id);
  Object.assign(r.viewer, { currentModelRoot: r.scene, runtime: { isAttached: true }, isSimulationPaused: false,
    signalStore: r.signalStore, transportManager, markRenderDirty() {},
    createComponentNode: create, removeComponentNode: (path: string) => removeRuntimeNode(r.registry, path),
    rebuildIKPaths: () => { for (const { instance } of r.registry.getAll<import('../../src/core/engine/rv-ik-path').RVIKPath>('IKPath')) instance.rebuildTargets(r.registry); },
  });
  const doc = new RvDocument({ id: 'robot-doc', name: 'Robot program', mode: 'scene', executor: new RvUnifiedExecutor(r.viewer, 'scene') });
  const store = { document: doc, applyOp: doc.applyOp.bind(doc), withTransaction: doc.withTransaction.bind(doc),
    isTransient: () => false, getSnapshot: () => ({ draft: true }) } as unknown as SceneStore;
  // A durable scene fixture also needs the writable project used by Save authority.
  const backend = { kind: 'folder' as const, writable: true };
  const projectBackend = vi.spyOn(getProjectStore(), 'getBackend').mockReturnValue(backend as ProjectBackend);
  setSceneStore(store); pointEditorDocument.refusal = () => undefined;
  const commands = new CommandRegistry();
  const previousDelete = commandRegistry.get('ik.target.remove');
  const descriptors = createIkCommandDescriptors();
  const unregisterDelete = commandRegistry.register(descriptors.find(d => d.id === 'ik.target.remove')!);
  for (const d of descriptors) commands.register(d);
  for (const d of robotQuickDescriptors()) commands.register(d);
  await commands.preload(['ik.robot.teach', 'ik.robot.goTo', 'ik.target.remove']);
  return { ...r, a, doc, store, backend, create, commands,
    robotPath: r.registry.getPathForNode(a.robot.node)!,
    async teach() { return commands.execute('ik.robot.teach', { robotPath: r.registry.getPathForNode(a.robot.node)! }, { viewer: r.viewer, origin: 'mcp' }); },
    dispose() { unregisterDelete(); if (previousDelete) commandRegistry.register(previousDelete);
      projectBackend.mockRestore(); doc.dispose(); setSceneStore(null as unknown as SceneStore); r.dispose(); },
  };
}
