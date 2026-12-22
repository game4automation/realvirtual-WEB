// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * The CONNECT panel's own windows in the panel registry (plan-2578 P4,
 * ui-surfaces W2/W3/W11): Settings (`connect-options`), Log (`connect-log`) and
 * the signal Browser (`connect-browse`, target = the interface id).
 *
 * Thin openers over stores, registered by the connect plugin with its docked
 * CONNECT window and released with it on deactivation and dispose (plugins 4,
 * ui-surfaces 6) — never by the lazily mounted panel (Codex P4-6). The windows
 * render inside the docked CONNECT panel, so opening one opens its host first,
 * and a window counts as open only while its host shows. Start layouts wait for
 * the host chunk through the panel-host readiness of each id.
 *
 * The browser's target is an interface id, not a node address: the opener has
 * no `currentTarget`, so a start layout never records it as a node reference.
 * A targeted close closes only the window showing that interface (Codex P4-8).
 *
 * Location: a startup thin entry (ui-surfaces 10), so it lives beside
 * `connect-state.ts`, not in `connect/` — that folder is the lazily loaded panel
 * body, which `connect-write-seat-command.node.test.ts` keeps out of startup.
 */

import type { LeftPanelManager } from './left-panel-manager';
import { getViewLockPolicy, subscribeViewLockPolicy } from '../rv-view-lock-policy';
import { registerStoreWindow } from './register-window';
import { registerPanelHostReadiness } from './panel-registry';
import { getConnectSnapshot, getConnectBridges, setActiveInterface, setConnectLogOpen, subscribeConnectStore, subscribeConnectBridges } from './connect-state';
import { connectModelValuesAllowed, subscribeConnectLease } from './connect-document-lease';
import { getStoredConnectPanelWidth } from './layout-constants';
import {
  closeConnectOptionsWindow, getConnectOptionsWindow, openConnectOptionsWindow,
  subscribeConnectOptionsWindow, takeConnectOptionsIntent,
} from './connect-options-window-store';

const bridgeListeners = new Set<() => void>();
let bridgesOpen = false;
export const getConnectBridgesOpen = (): boolean => bridgesOpen;
export const subscribeConnectBridgesOpen = (fn: () => void): (() => void) => {
  bridgeListeners.add(fn); return () => { bridgeListeners.delete(fn); };
};
function setConnectBridgesOpen(value: boolean): void {
  bridgesOpen = value; for (const fn of bridgeListeners) fn();
}

/** Registry and lazy body share this availability rule (W11). */
export function getConnectBridgesUnavailableReason(): string | null {
  if (getViewLockPolicy().readOnlyConnect) return 'Bridges are unavailable in the read-only Signals panel';
  if (getConnectSnapshot().state !== 'connected') return 'Connect to a CONNECT gateway to open Bridges';
  if (!getConnectBridges().supported) return 'Bridges are unavailable on this CONNECT gateway';
  if (!connectModelValuesAllowed()) return 'Bridges are unavailable without an active CONNECT configuration for this model';
  return null;
}

export function subscribeConnectBridgesAvailability(fn: () => void): () => void {
  const offs = [subscribeConnectStore(fn), subscribeConnectBridges(fn), subscribeConnectLease(fn), subscribeViewLockPolicy(fn)];
  return () => { for (const off of offs) off(); };
}

/** The docked CONNECT window that hosts the three. */
export const CONNECT_HOST_WINDOW = 'connect';
export const CONNECT_SUB_WINDOWS = ['connect-options', 'connect-log', 'connect-browse', 'connect-bridges'] as const;

export interface ConnectSubWindowHost {
  /** Load the CONNECT panel chunk (the windows' host), for start-layout readiness. */
  preloadHost(): Promise<void>;
}

/**
 * Deactivation and dispose of the connect plugin (plugins 4, ui-surfaces 6,
 * Codex P4 6): the openers leave AND nothing they opened stays behind — the
 * three windows close, the core-rendered host closes, so no orphaned window
 * and no stack entry of one outlives its feature.
 */
export function closeConnectWindows(lpm: LeftPanelManager | null | undefined): void {
  closeConnectOptionsWindow();
  setConnectBridgesOpen(false);
  if (getConnectSnapshot().logOpen) setConnectLogOpen(false);
  if (getConnectSnapshot().activeInterfaceId !== null) setActiveInterface(null);
  if (lpm?.isOpen(CONNECT_HOST_WINDOW)) lpm.close(CONNECT_HOST_WINDOW);
}

export function registerConnectSubWindows(lpm: LeftPanelManager | null | undefined, host: ConnectSubWindowHost): () => void {
  if (!lpm) return () => {};
  const hostOpen = (): boolean => lpm.isOpen(CONNECT_HOST_WINDOW);
  const ensureHost = (): void => { if (!hostOpen()) lpm.open(CONNECT_HOST_WINDOW, getStoredConnectPanelWidth()); };
  const both = (a: (fn: () => void) => () => void) => (fn: () => void): (() => void) => {
    const offA = a(fn), offB = lpm.subscribe(fn);
    return () => { offA(); offB(); };
  };
  const offs = [
    registerStoreWindow('connect-options', {
      kind: 'tool',
      title: 'CONNECT Settings',
      shown: () => hostOpen() && getConnectOptionsWindow().open,
      subscribe: both(subscribeConnectOptionsWindow),
      close: closeConnectOptionsWindow,
      open: () => {
        const intent = takeConnectOptionsIntent();
        ensureHost();
        openConnectOptionsWindow(intent?.section ?? 'connection', intent?.trigger ?? null, intent?.activate ?? false);
      },
    }),
    registerStoreWindow('connect-bridges', {
      kind: 'tool', title: 'CONNECT Bridges',
      shown: () => hostOpen() && getConnectBridgesUnavailableReason() === null && getConnectBridgesOpen(),
      subscribe: (fn) => {
        const offState = both(subscribeConnectBridgesOpen)(fn), offAvailability = subscribeConnectBridgesAvailability(fn);
        return () => { offState(); offAvailability(); };
      },
      close: () => setConnectBridgesOpen(false),
      open: () => {
        const reason = getConnectBridgesUnavailableReason();
        if (reason) return reason;
        ensureHost();
        setConnectBridgesOpen(true);
      },
    }),
    registerStoreWindow('connect-log', {
      kind: 'tool',
      title: 'CONNECT Log',
      shown: () => hostOpen() && getConnectSnapshot().logOpen === true,
      subscribe: both(subscribeConnectStore),
      close: () => setConnectLogOpen(false),
      open: () => { ensureHost(); setConnectLogOpen(true); },
    }),
    // A targeted close closes only the browser of THAT interface.
    registerStoreWindow('connect-browse', {
      kind: 'context',
      title: 'Browse',
      targetRequired: 'Pass the interface id as target',
      shown: () => hostOpen() && getConnectSnapshot().activeInterfaceId,
      subscribe: both(subscribeConnectStore),
      close: () => setActiveInterface(null),
      open: (target) => {
        if (!getConnectSnapshot().interfaces.some(i => i.id === target)) return `No CONNECT interface '${target}'`;
        ensureHost();
        setActiveInterface(target!);
        // Discovery runs on (its body loads on demand); the window is open as
        // soon as the interface is active.
        void import('./connect-signal-ops').then(m => m.startDiscovery(target!))
          .catch((error: unknown) => console.warn('[connect-browse] discovery failed:', error));
      },
    }),
    // Closing the docked CONNECT host hides the Settings window with it (`shown`
    // needs the host) but keeps its state: reopening CONNECT shows it again, as
    // the mounted-after-first-open panel always did (plan-344, ui-lazy-panels test).
    ...CONNECT_SUB_WINDOWS.map(id => registerPanelHostReadiness(id, host.preloadHost)),
  ];
  return () => { for (const off of offs) off(); };
}
