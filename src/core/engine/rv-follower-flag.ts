// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Dependency-free follower state and lazy service slots. */

export const MULTIUSER_WRITER_ID = 'replication:multiuser';
export const followerWriteGate = (writer: { writerId: string }): boolean => writer.writerId === MULTIUSER_WRITER_ID;
export const FOLLOWER_MODE = 'FOLLOWER_MODE';
export const FOLLOWER_MODE_REASON = 'Simulation controls are unavailable in follower mode.';

export class FollowerModeError extends Error {
  readonly code = FOLLOWER_MODE;
  constructor() { super(FOLLOWER_MODE_REASON); this.name = 'FollowerModeError'; }
}

export const FOLLOWER_ROLE_PARAM = 'muRole';
let followerBoot: boolean | undefined;
const skippedSubsystems = new Set<string>();

export function isFollowerBoot(): boolean {
  return followerBoot ??= typeof window !== 'undefined'
    && new URLSearchParams(window.location?.search ?? '').get(FOLLOWER_ROLE_PARAM) === 'follower';
}

export function isFollowerModeActive(): boolean { return isFollowerBoot(); }

/** Early-return guard for a subsystem start site: true in a follower boot (id is recorded), false otherwise. No closure, no allocation. */
export function bootSkips(id: string): boolean { if (!isFollowerBoot()) return false; skippedSubsystems.add(id); return true; }

// A follower boot never activates a document on a gateway (plan-2383 Phase 3, review 7).
export function skipsConnectGateway(): boolean { return bootSkips('connect-gateway'); }

export function bootSubsystem<T>(id: string, start: () => T): T | undefined {
  if (bootSkips(id)) return;
  return start();
}

export function followerSkippedSubsystems(): string[] { return [...skippedSubsystems].sort(); }

export function _resetFollowerBootForTests(value?: boolean | null): void {
  followerBoot = value ?? undefined;
  skippedSubsystems.clear();
}

/** Lifecycle facade installed by the lazy feature. */
export type FollowerMode = Pick<import('./rv-follower-mode').FollowerMode,
  'active' | 'registerRestoreHook' | 'enter' | 'reassert' | 'clearModel' | 'dispose'>;

const installers = new WeakMap<FollowerMode, (create: () => FollowerMode) => void>();

export function createFollowerMode(): FollowerMode {
  let implementation: FollowerMode | undefined;
  let disposed = false;
  const subscriptions = new Set<() => void>();
  const subscribe = (attach: (service: FollowerMode) => () => void): (() => void) => {
    let off: (() => void) | undefined;
    const install = () => { if (implementation) off = attach(implementation); };
    if (!disposed) { subscriptions.add(install); install(); }
    return () => { subscriptions.delete(install); off?.(); };
  };
  const mode: FollowerMode = {
    get active() { return isFollowerBoot() || (implementation?.active ?? false); },
    registerRestoreHook: fn => subscribe(service => service.registerRestoreHook(fn)),
    enter() {
      if (disposed) return;
      if (!implementation) throw new Error('Activate the multiuser feature before entering follower mode.');
      implementation.enter();
    },
    reassert() { implementation?.reassert(); },
    clearModel() { implementation?.clearModel(); },
    dispose() { disposed = true; implementation?.dispose(); subscriptions.clear(); installers.delete(mode); },
  };
  installers.set(mode, create => {
    if (implementation || disposed) return;
    implementation = create();
    for (const install of subscriptions) install();
  });
  return mode;
}

export function installFollowerMode(mode: FollowerMode, create: () => FollowerMode): void {
  installers.get(mode)?.(create);
}
