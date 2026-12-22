// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/** CONNECT historian navigation plugin, gated by live historian health. */

import { useEffect, useSyncExternalStore } from 'react';
import { Timeline } from '@mui/icons-material';
import type { RVViewerPlugin } from '../core/rv-plugin';
import type { UISlotEntry, UISlotProps } from '../core/rv-ui-plugin';
import { NavButton } from '../core/hmi/NavButton';
import { HISTORIAN_WINDOW, HistorianTrendPanel } from '../core/hmi/HistorianTrendPanel';
import { registerStoreWindow, toggleWindow } from '../core/hmi/register-window';
import { historianStore, type HistorianStatus } from '../core/hmi/historian-store';
import { getConnectSnapshot, subscribeConnectStore } from '../core/hmi/connect-state';
import { onGatewayLicensed } from '../core/hmi/license-store';

const STATUS_POLL_MS = 10_000;

/** The button is available only when CONNECT confirms a usable historian. */
export function historianStatusAllowsPlugin(status: HistorianStatus | null): boolean {
  return status?.enabled === true && status.connected === true;
}

export class HistorianTrendPlugin implements RVViewerPlugin {
  readonly id = 'historian-trend';
  readonly order = 165;
  readonly slots: UISlotEntry[] = [
    { slot: 'button-group', component: HistorianTrendButton, order: 55 },
  ];

  /** plan-2044: the one license-edge subscription of this plugin; null when none. */
  private _licenseUnsubscribe: (() => void) | null = null;

  /** Release of the trend window's opener (plan-2578 fix 5). */
  private _offWindow: (() => void) | null = null;

  init(): void { this._watchLicense(); this._registerWindow(); }
  onActivate(): void { this._watchLicense(); this._registerWindow(); }
  onDeactivate(): void { this._unwatchLicense(); this._releaseWindow(); }
  dispose(): void { this._unwatchLicense(); this._releaseWindow(); }

  /**
   * The trend window in the panel registry (W2/W11), for the plugin's lifetime
   * (plugins 4): the toolbar button is its toggle, the X its close; the REC dot
   * of a recorded signal opens it with that signal as target (preselected).
   */
  private _registerWindow(): void {
    this._releaseWindow();
    this._offWindow = registerStoreWindow(HISTORIAN_WINDOW, {
      kind: 'tool',
      title: 'Historian',
      shown: () => historianStore.getSnapshot().panelOpen,
      subscribe: historianStore.subscribe,
      open: (signal) => historianStore.openPanel(signal),
      close: () => historianStore.setPanelOpen(false),
    });
  }

  private _releaseWindow(): void {
    this._offWindow?.();
    this._offWindow = null;
  }

  /**
   * plan-2044: re-read `/history/status` once on every local `unlicensed -> licensed` edge.
   * An unlicensed CONNECT answers that route with 403 LICENSE_REQUIRED, which the store keeps
   * as `disabledReason` and the CONNECT panel shows as "Historian not recording". The 10 s
   * poll that would replace it lives in the toolbar button below, and the toolbar is not
   * mounted in a recording, in focused workspace modes (planner, editor, ...) or in the
   * viewer mode — the CONNECT panel is. So the edge is owned here, for the plugin's lifetime.
   */
  private _watchLicense(): void {
    this._unwatchLicense();
    this._licenseUnsubscribe = onGatewayLicensed(() => { void historianStore.refreshStatus(); });
  }

  private _unwatchLicense(): void {
    this._licenseUnsubscribe?.();
    this._licenseUnsubscribe = null;
  }
}

function HistorianTrendButton({ viewer }: UISlotProps) {
  const connect = useSyncExternalStore(subscribeConnectStore, getConnectSnapshot, getConnectSnapshot);
  const historian = useSyncExternalStore(
    historianStore.subscribe,
    historianStore.getSnapshot,
    historianStore.getSnapshot,
  );
  // Panel-open lives in the store so other surfaces (ConnectPanel REC dot) can
  // deep-link into the panel with a signal preselected.
  const open = historian.panelOpen;

  useEffect(() => {
    if (connect.state !== 'connected' || connect.gatewayUnreachable) {
      historianStore.markConnectUnavailable();
      return;
    }
    void historianStore.refreshStatus();
    const interval = window.setInterval(() => void historianStore.refreshStatus(), STATUS_POLL_MS);
    return () => window.clearInterval(interval);
  }, [connect.gatewayUnreachable, connect.serverUrl, connect.state]);

  // The toolbar button is gated by historian health, but the panel always
  // renders: a ConnectPanel REC-dot deep-link must work even while the
  // historian is disabled — the panel then explains its own status.
  const allowed = historianStatusAllowsPlugin(historian.status);

  return (
    <>
      {allowed && (
        <NavButton
          icon={<Timeline />}
          label="Historian"
          active={open}
          onClick={() => { void toggleWindow(HISTORIAN_WINDOW, undefined, viewer); }}
        />
      )}
      <HistorianTrendPanel open={open} />
    </>
  );
}
