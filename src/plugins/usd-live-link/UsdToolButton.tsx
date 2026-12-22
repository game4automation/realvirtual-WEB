// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * UsdToolButton — the USD entry of the main menu (activity bar) (plan-637 F1/F2/F9).
 *
 * Only the icon button lives in the entry chunk. The USD window (Export /
 * Import / Sync, status, connection settings, the export and import dialogs) is
 * `UsdToolMenu`, loaded by `React.lazy` on the first open and kept mounted
 * afterwards so an open dialog or message survives closing the window.
 *
 * Since plan-2578 fix 10 (Thomas: "the USD window has no X") it is a tool
 * window (contract ui-surfaces W1/W2/W7/W11/W12): a `FloatingPanel` with the X
 * "Close", Escape through the window stack, registered by the plugin under
 * {@link USD_WINDOW_ID}; this button is its toggle (`ui.panel.toggle`,
 * `aria-pressed`).
 *
 * Like the CONNECT button, a status dot on the icon carries the link state
 * (green live, amber connecting / transferring / token needed, red error, none
 * while off); the icon itself turns primary only while the window is open.
 */

import { lazy, Suspense, useState, useSyncExternalStore } from 'react';
import { Box, IconButton, Tooltip } from '@mui/material';
import { Layers } from '@mui/icons-material';
import type { UISlotProps } from '../../core/rv-ui-plugin';
import { ERROR, SUCCESS, WARN } from '../../core/hmi/shared-sx';
import { useWindowToggle } from '../../core/hmi/register-window';
import type { UsdLiveLinkPlugin } from './usd-live-link-plugin';
import type { LiveLinkState } from './live-link-store';

const UsdToolMenu = lazy(() => import('./UsdToolMenu').then((m) => ({ default: m.UsdToolMenu })));

/** Fixed id of the USD tool window (W11): `ui.panel.*`, geometry and the window stack key on it. */
export const USD_WINDOW_ID = 'usd';
/** Id of the window's content (the `USD` dialog region). */
export const USD_MENU_ID = 'usd-menu-popover';

/** Colour of the status dot on the button, or null (no dot while off). */
export function usdStatusDotColor(state: LiveLinkState): string | null {
  switch (state.status) {
    case 'live': return SUCCESS;
    case 'error': return ERROR;
    case 'off': return null;
    default: return WARN; // needs-token, connecting, mounting
  }
}

export function UsdToolButton({ viewer }: UISlotProps) {
  const plugin = viewer.getPlugin<UsdLiveLinkPlugin>('usd-live-link') ?? null;
  const state = useSyncExternalStore(
    plugin?.store.subscribe ?? (() => () => {}),
    plugin?.store.getSnapshot ?? (() => null),
  );
  // The toggle is the view of `ui.panel.toggle {panelId: 'usd'}` (W2/W7).
  const { open, toggle } = useWindowToggle(USD_WINDOW_ID);
  const [menuMounted, setMenuMounted] = useState(false);
  // Mounted on the first open (lazy chunk), however it was opened (button or command).
  if (open && !menuMounted) setMenuMounted(true);

  if (!plugin || !state) return null;
  const live = state.status === 'live';
  const dot = usdStatusDotColor(state);

  return (
    <>
      <Tooltip title={`USD — export, import, record animation, sync to Isaac Sim${live ? ' (live)' : ''}`} placement="right">
        <IconButton
          size="medium"
          color={open ? 'primary' : 'inherit'}
          sx={{ position: 'relative' }}
          data-testid="usd-tool-button"
          aria-label="USD"
          aria-pressed={open}
          onClick={() => { setMenuMounted(true); void toggle(); }}
        >
          <Layers />
          {dot && (
            <Box
              data-testid="usd-status-dot"
              data-color={dot}
              sx={{ position: 'absolute', top: 6, right: 6, width: 6, height: 6, borderRadius: '50%', bgcolor: dot }}
            />
          )}
        </IconButton>
      </Tooltip>
      {menuMounted && (
        <Suspense fallback={null}>
          <UsdToolMenu viewer={viewer} open={open} />
        </Suspense>
      )}
    </>
  );
}
