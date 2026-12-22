// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { Object3D } from 'three';
import '../../src/behaviors/Source';
import type { RVViewer } from '../../src/core/rv-viewer';
import { CommandRegistry } from '../../src/core/hmi/rv-command-registry';
import { VariantsPlugin } from '../../src/plugins/variants';
import { ensureVariantCommandsRegistered } from '../../src/plugins/variants/variant-command-descriptors';

/** Real variant runtime, document and override application, with only the renderer omitted. */
export function variantLockFixture() {
  const root = new Object3D(); root.name = 'Root';
  const source = new Object3D(); source.name = 'Src'; source.userData.realvirtual = { Source: { Interval: 10 } }; root.add(source);
  root.userData.realvirtual = { Variants: { version: 1, active: 'teacher', variants: [
    { id: 'released', name: 'Released', revision: 1, overrides: [{ address: '#src', component: 'Source', field: 'Interval', value: 4 }] },
    { id: 'teacher', name: 'Teacher', revision: 1, overrides: [{ address: '#src', component: 'Source', field: 'Interval', value: 1 }] },
  ] } };
  const plugin = new VariantsPlugin();
  const viewer = {
    currentModelRoot: root, currentModelUrl: 'variant-lock.glb', simulationKernel: null,
    modes: { activeMode: 'viewer' }, isSimulationPaused: false,
    setSimulationPaused() {}, resetSimulation() {}, whenSceneReady: () => Promise.resolve(),
    async structuralEdit<T>(fn: () => T | Promise<T>) { return fn(); },
    registry: {
      getNode: (path: string) => path === 'Root/Src' ? source : null,
      findNodeForUser: (path: string) => path === 'Root/Src' ? { node: source } : null,
      getAddressForNode: (node: Object3D) => node === source ? '#src' : null,
      getPathForNode: (node: Object3D) => node === source ? 'Root/Src' : null,
      getNodeByAddress: (id: string, occurrence = '') => `${occurrence}#${id}` === '#src' ? source : null,
    },
    getPlugin: (id: string) => id === 'variants' ? plugin : undefined,
  } as unknown as RVViewer;
  const commands = new CommandRegistry(); commands.attachViewer(viewer); ensureVariantCommandsRegistered(commands);
  plugin.init(viewer); plugin.onModelLoaded({ root }, viewer);
  return { root, source, viewer, plugin, commands, dispose: () => plugin.dispose() };
}
