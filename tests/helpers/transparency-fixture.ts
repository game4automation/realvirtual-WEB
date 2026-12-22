// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { BoxGeometry, DataTexture, Mesh, MeshStandardMaterial, Scene, type Material, type Object3D } from 'three';
import { vi } from 'vitest';
import { bakeAndPlace, group, withComponent } from '../fixtures/bake-fixture';
import { BakeRegistry } from '../../src/core/engine/rv-bake-registry';
import { NodeRegistry } from '../../src/core/engine/rv-node-registry';
import { SignalStore } from '../../src/core/engine/rv-signal-store';
import { SignalReapplyRegistry } from '../../src/core/engine/rv-signal-reapply-registry';
import { RVTransportManager } from '../../src/core/engine/rv-transport-manager';
import { constructComponentOnNode, type RuntimeNodeDeps } from '../../src/core/engine/rv-scene-loader';
import '../../src/core/engine/rv-transparency'; // registers the factory (the class import below is type-only)
import type { RVTransparency } from '../../src/core/engine/rv-transparency';
import { TransparencyManager } from '../../src/core/engine/rv-transparency-manager';
import { TextureScrollManager } from '../../src/core/engine/rv-texture-scroll';
import '../../src/core/engine/rv-drive-texture-scrolling'; // registers the factory
import type { RVDriveTextureScrolling } from '../../src/core/engine/rv-drive-texture-scrolling';
import { FakeDrive, driveRef } from '../chain-fixture';
import type { ComponentContext } from '../../src/core/engine/rv-component-registry';

export const signalRef = (path = 'Root/Signal') => ({ type: 'ComponentReference', path, componentType: 'realvirtual.PLCOutputBool' });
export const materials = (mesh: Mesh): Material[] => Array.isArray(mesh.material) ? mesh.material : [mesh.material];
export function printedMaterial(): MeshStandardMaterial {
  const map = new DataTexture(new Uint8Array([200, 100, 50, 255]), 1, 1);
  map.needsUpdate = true;
  return new MeshStandardMaterial({ map });
}

/** Material/lifecycle tests start with a real destructive bake and placement. */
export async function transparencyFixture(options: {
  material?: Material | Material[]; config?: Record<string, unknown>; bound?: boolean;
  ready?: boolean; authoring?: boolean; decorate?: (owner: Object3D) => void;
  events?: ComponentContext['events'];
} = {}) {
  const source = group('Root');
  const config = { ...(options.bound === false ? {} : { SignalTransparent: signalRef() }), ...options.config };
  const owner = withComponent(group('Housing'), 'Transparency', config);
  const shared = options.material ?? new MeshStandardMaterial({ opacity: 0.8 });
  const mesh = new Mesh(new BoxGeometry(), shared); mesh.name = 'Panel';
  owner.add(mesh);
  options.decorate?.(owner);
  const neighbour = withComponent(new Mesh(new BoxGeometry(), shared), 'Lamp', { LampOn: false });
  neighbour.name = 'Neighbour'; neighbour.position.x = 3;
  source.add(owner, neighbour, withComponent(group('Signal'), 'PLCOutputBool'), withComponent(group('Drive'), 'Drive'));
  const bakeRegistry = new BakeRegistry();
  const placed = await bakeAndPlace(source, bakeRegistry);
  const scene = new Scene(); scene.add(placed.template); scene.updateMatrixWorld(true);
  const node = placed.node('Housing');
  const panel = placed.node('Panel') as Mesh;
  const original = panel.material;
  const registry = new NodeRegistry();
  placed.template.traverse((n) => registry.registerNode(NodeRegistry.computeNodePath(n), n));
  const store = new SignalStore(); store.register('Transparent', 'Root/Signal', false, 'PLCOutputBool');
  const reapply = new SignalReapplyRegistry();
  const dirty = vi.fn();
  const manager = new TransparencyManager(dirty);
  const scrollManager = new TextureScrollManager();
  const transportManager = new RVTransportManager(); transportManager.scene = scene;
  const deps: RuntimeNodeDeps = {
    registry, signalStore: store, scene, transportManager, reapply,
    transparency: { manager }, textureScrollManager: scrollManager, authoring: options.authoring, events: options.events,
  };
  const ctx = { ...deps, root: placed.template };
  const component = constructComponentOnNode(deps, node, 'Transparency', config) as RVTransparency;
  const drive = new FakeDrive(); registry.register('Drive', 'Root/Drive', drive);
  if (options.ready !== false) component.onSceneReady(ctx);
  return {
    ...placed, scene, node, panel, original, neighbour: placed.node('Neighbour') as Mesh,
    registry, store, manager, scrollManager, reapply, dirty, deps, ctx, component, drive, bakeRegistry,
    set(value: boolean) { store.set('Transparent', value); },
    scroll(config: Record<string, unknown> = {}) {
      const data = { drive: driveRef('Root/Drive'), scrollSpeedX: 0.01, ...config };
      node.userData.realvirtual.DriveTextureScrolling = data;
      return constructComponentOnNode(deps, node, 'DriveTextureScrolling', data) as RVDriveTextureScrolling;
    },
    dispose() { component.dispose(); scrollManager.clear(); bakeRegistry.release(placed.instance); placed.baked.dispose(); },
  };
}
