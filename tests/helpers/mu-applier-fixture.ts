// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { Object3D, Scene } from 'three';
import { FollowerMode } from '../../src/core/engine/rv-follower-mode';
import { RVDrive } from '../../src/core/engine/rv-drive';
import { RVTransportManager } from '../../src/core/engine/rv-transport-manager';
import { resetSlotAuthority } from '../../src/core/engine/rv-slot-authority';
import { SignalStore } from '../../src/core/engine/rv-signal-store';
import { SignalReapplyRegistry } from '../../src/core/engine/rv-signal-reapply-registry';
import { FollowerApplier, type FollowerApplierOptions } from '../../src/core/multiuser/rv-mu-follower-applier';
import { deliverMu, MuTestSender, type MuTestPacket } from './mu-test-sender';

/** Applier unit fixture: stub resolver, real MU manager/authority/store.
 * Its fixed recipient id deliberately excludes relay/session negotiation. */
export function muApplierFixture(input: {
  tm?: RVTransportManager; root?: Object3D; store?: SignalStore; drives?: RVDrive[];
  options?: Partial<FollowerApplierOptions>;
} = {}) {
  const root = input.root ?? new Scene();
  const tm = input.tm ?? new RVTransportManager();
  const store = input.store ?? new SignalStore();
  const drive = new RVDrive(new Object3D());
  const addresses = new Map<string, Object3D>([['#drive', drive.node]]);
  const frames = new Set<(dt: number, now: number) => void>();
  let now = 1000;
  const host = {
    signalStore: store, drives: input.drives ?? [drive], transportManager: tm,
    currentModelRoot: root, simulationKernel: { mode: 'continuous' },
    registry: { resolveAddressIn: (_root: Object3D, address: string) => addresses.get(address) ?? null },
    signalReapply: new SignalReapplyRegistry(),
    onFrame(cb: (dt: number, now: number) => void) { frames.add(cb); return () => { frames.delete(cb); }; },
  };
  const mode = new FollowerMode(host);
  const applier = new FollowerApplier(Object.assign(host, { followerMode: mode }), 'self', {
    plaintext: true, now: () => now, ...input.options,
  });
  const sender = new MuTestSender({ plaintext: true });
  function frame(time = now) { now = time; for (const cb of frames) cb(1 / 60, now); }
  return {
    root, tm, store, drive, addresses, host, mode, applier, sender, frame,
    async apply(packet: Promise<MuTestPacket>) {
      const accepted = await deliverMu(await packet, applier); frame(); return accepted[0];
    },
    dispose() { applier.dispose(); mode.dispose(); resetSlotAuthority(); },
  };
}
