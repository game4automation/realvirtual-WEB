// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Object3D } from 'three';
import { afterEach } from 'vitest';
import { _resetFollowerBootForTests } from '../../src/core/engine/rv-follower-flag';
import { setFollowerNavigator } from '../../src/core/multiuser/rv-follower-navigation';
import { resetSlotAuthority } from '../../src/core/engine/rv-slot-authority';
import { FollowerApplier, type FollowerApplierOptions } from '../../src/core/multiuser/rv-mu-follower-applier';
import { createTestViewer } from './create-test-viewer';
import { V1_MODEL } from './laserwelding-versions';
import { MultiuserPlugin } from '../../src/plugins/multiuser-plugin';
import { deliverMu, MuTestSender, type MuTestPacket } from './mu-test-sender';

afterEach(() => { _resetFollowerBootForTests(null); setFollowerNavigator(); resetSlotAuthority(); });

/** Real model, renderer, registry and render hook; only the leader is test-only. */
export async function muBrowserViewerFixture() {
  _resetFollowerBootForTests(true);
  setFollowerNavigator(() => {});
  const handle = await createTestViewer('webgl', { desRunner: false });
  const viewer = handle.viewer;
  try {
    viewer.loop.stop();
    if (!viewer.modes.has('commissioning')) viewer.modes.register({ id: 'commissioning', label: 'Commissioning', runtime: 'simulation' });
    viewer.modes.setMode('commissioning');
    await viewer.loadModel(V1_MODEL);
    await viewer.whenSceneReady(); viewer.loop.stop();
    viewer.renderFrameForCapture();
    const tm = viewer.transportManager!, root = viewer.currentModelRoot!, registry = viewer.registry!;
    if (!tm || !root || !registry || !viewer.signalStore) throw new Error('Laser Welding services are missing');
    return {
      viewer, tm, root, registry, store: viewer.signalStore,
      address(node: Object3D) {
        const a = registry.getAddressForNode(node);
        if (!a) throw new Error(`Fixture node has no occurrence address: ${node.name}`);
        return a;
      },
      frame() { viewer.renderFrameForCapture(); },
      dispose() { handle.dispose(); },
    };
  } catch (error) { handle.dispose(); throw error; }
}

/** Session integration fixture: the real viewer supplies PluginContext. */
export async function muBrowserSessionFixture() {
  const f = await muBrowserViewerFixture();
  // A follower boot loads the multiuser feature at model load, which registers the plugin itself.
  await f.viewer.features.ensure('multiuser', 'command:multiuser.join');
  let plugin = f.viewer.getPlugin<MultiuserPlugin>('multiuser');
  if (!plugin) { plugin = new MultiuserPlugin(); f.viewer.use(plugin, 'core'); }
  const session = plugin;
  return { ...f, plugin: session, dispose() { session.dispose(); f.dispose(); } };
}

/** Applier rendering unit fixture; intentionally excludes session negotiation. */
export async function muBrowserFixture(id = 'self', options: Partial<FollowerApplierOptions> = {}) {
  const f = await muBrowserViewerFixture();
  await f.viewer.features.ensure('multiuser', 'command:multiuser.join');
  const applier = new FollowerApplier(f.viewer, id, { plaintext: true, ...options });
  const sender = new MuTestSender({ plaintext: true });
  return {
    ...f, applier, sender,
    async apply(packet: Promise<MuTestPacket>) {
      const accepted = await deliverMu(await packet, applier); f.frame(); return accepted[0];
    },
    dispose() { applier.dispose(); f.viewer.followerMode.dispose(); f.dispose(); },
  };
}

export function sceneNodeCount(root: Object3D): number {
  let count = 0; root.traverse(() => { count++; }); return count;
}
