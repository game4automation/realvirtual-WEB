// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * MultiuserButton — the startup part of Multiuser: the activity-bar button and the window's
 * registration in the panel registry. The panel itself loads on first open (plan-789).
 */

import { lazy, Suspense, useSyncExternalStore } from 'react';
import { Box, IconButton, Tooltip } from '@mui/material';
import { People } from '@mui/icons-material';
import { registerPanelOpener } from './panel-registry';
import { toggleWindow } from './register-window';
import { useViewer } from '../../hooks/use-viewer';
import { useMultiuser } from '../../hooks/use-multiuser';
import { loadMultiuserSettings, useMultiuserEnabled } from './multiuser-settings-store';
import { ISA_GREEN } from './isa-colors';

const MultiuserPanel = lazy(() => import('./MultiuserPanel').then(m => ({ default: m.MultiuserPanel })));

export type MultiuserPlacement = 'right' | 'top';

// ── The window in the panel registry (plan-2578 P4, W2/W11) ──────────────

const MULTIUSER_WINDOW = 'multiuser';
export const MULTIUSER_WINDOW_REF = { panelId: MULTIUSER_WINDOW } as const;
let multiuserOpen = false;
const multiuserListeners = new Set<() => void>();
const subscribeMultiuserWindow = (fn: () => void): (() => void) => {
  multiuserListeners.add(fn);
  return () => { multiuserListeners.delete(fn); };
};
const isMultiuserWindowOpen = (): boolean => multiuserOpen;
function setMultiuserWindowOpen(open: boolean): void {
  if (multiuserOpen === open) return;
  multiuserOpen = open;
  for (const fn of [...multiuserListeners]) fn();
}

registerPanelOpener(MULTIUSER_WINDOW, {
  kind: 'tool',
  title: 'Multiuser',
  isOpen: isMultiuserWindowOpen,
  subscribe: subscribeMultiuserWindow,
  setOpen: (open, _target, ctx) => {
    if (open) {
      if (!loadMultiuserSettings().enabled) return 'Multiuser is switched off in the settings';
      // The plugin is an on-demand feature: load it with the window.
      void ctx.viewer.features?.ensure('multiuser', 'command:multiuser.panel').catch(() => {});
    }
    setMultiuserWindowOpen(open);
  },
});

// ── Activity-bar button ─────────────────────────────────────────────────────

/**
 * MultiuserButton — the activity-bar entry point for Multiuser: a People icon
 * (with a green dot when connected) that toggles the {@link MultiuserPanel}
 * popup. Renders when the feature is enabled or a session is active.
 */
export function MultiuserButton({ placement = 'right' }: { placement?: MultiuserPlacement }) {
  const viewer = useViewer();
  const enabled = useMultiuserEnabled();
  const mu = useMultiuser();
  const open = useSyncExternalStore(subscribeMultiuserWindow, isMultiuserWindowOpen);

  if (!enabled && !mu.sessionActive) return null;

  return (
    <>
      <Tooltip title="Multiuser" placement={placement}>
        <IconButton
          size="medium"
          aria-label="Multiuser"
          aria-pressed={open}
          color={open ? 'primary' : 'inherit'}
          onClick={() => { void toggleWindow(MULTIUSER_WINDOW, undefined, viewer); }}
          sx={{ position: 'relative' }}
        >
          <People />
          {mu.connected && !open && (
            <Box sx={{ position: 'absolute', top: 2, right: 2, width: 6, height: 6, borderRadius: '50%', bgcolor: ISA_GREEN }} />
          )}
        </IconButton>
      </Tooltip>
      {open && <Suspense fallback={null}><MultiuserPanel placement={placement} /></Suspense>}
    </>
  );
}
