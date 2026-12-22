// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { Object3D, Scene } from 'three';
import { createFollowerMode } from '../../src/core/engine/rv-follower-flag';
import { RVDrive } from '../../src/core/engine/rv-drive';
import { RVTransportManager } from '../../src/core/engine/rv-transport-manager';
import { resetSlotAuthority } from '../../src/core/engine/rv-slot-authority';
import { SignalStore } from '../../src/core/engine/rv-signal-store';
import { SignalReapplyRegistry } from '../../src/core/engine/rv-signal-reapply-registry';
import { PluginContextImpl } from '../../src/core/rv-plugin-context';
import type { RVViewer } from '../../src/core/rv-viewer';
import { MultiuserPlugin } from '../../src/plugins/multiuser-plugin';

/** Renderer-free production session services; authority changes only via the plugin. */
export function muSessionHost(initialize = true) {
  const store = new SignalStore(), tm = new RVTransportManager(), root = new Scene();
  const drive = new RVDrive(new Object3D()); root.add(drive.node);
  const addresses = new Map<string, Object3D>([['#drive', drive.node]]);
  const frames = new Set<(dt: number, now: number) => void>();
  const host = {
    signalStore: store, signalReapply: new SignalReapplyRegistry(), drives: [drive],
    transportManager: tm, currentModelRoot: root,
    registry: { resolveAddressIn: (_root: Object3D, address: string) => addresses.get(address) ?? null },
    onBeforeFrame(cb: (dt: number, now: number) => void) { frames.add(cb); return () => { frames.delete(cb); }; },
    whenSceneReady: async () => {},
    emit: () => {},
  };
  const mode = createFollowerMode();
  const followerHost = Object.assign(host, { followerMode: mode });
  const plugin = new MultiuserPlugin();
  const viewer = followerHost as unknown as RVViewer;
  const context = new PluginContextImpl(viewer).forPlugin('multiuser');
  if (initialize) plugin.init(viewer, context);
  return {
    host: followerHost, store, tm, root, drive, mode, plugin, addresses, viewer, context,
    frame(now = performance.now()) { for (const cb of frames) cb(1 / 60, now); },
    dispose() { plugin.dispose(); mode.dispose(); tm.reset(true); resetSlotAuthority(); },
  };
}
