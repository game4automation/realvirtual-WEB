// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * SpeedMenu — the open part of the toolbar speed selector (plan-2676 F4): the speed levels,
 * the live-controller note and the DES speed warning. Loaded on the first click of the
 * selector (`SimControllerToolbar.tsx` → `SpeedSelector`); the segment itself, its
 * requested → reached label and the live icon stay in the toolbar.
 *
 * Every level dispatches `sim.speedOverride` through the registry, so the span, the old-value
 * mapping and the live warning are the command's rule (commands-mcp 1).
 */

import { useState } from 'react';
import { Menu, MenuItem, Box, Snackbar, Alert, Button, Portal, Typography } from '@mui/material';
import type { UISlotProps } from '../../core/rv-ui-plugin';
import { commandRegistry } from '../../core/hmi/rv-command-registry';
import { shouldWarnDesSpeed, dismissDesSpeedWarningForSession, switchToDesMode } from './sim-speed-des-warning';
import { SPEED_LIVE_WARNING } from './sim-commands';

/** plan-2676 T2: the toolbar levels (the command accepts any value in [0.25, 20]). */
export const SPEED_STEPS: readonly number[] = [0.25, 0.5, 1, 2, 5, 10, 20];

/** Text of the DES speed warning (plan decision 2026-10-25, Thomas: variant B). */
export const DES_SPEED_WARNING_TEXT =
  'Running DES blocks faster in continuous mode is limited by the computer. '
  + 'For long runs use DES mode (event jumps, fast forward). Switching resets moving parts.';

export interface SpeedMenuProps {
  readonly viewer?: UISlotProps['viewer'];
  /** The requested factor (checked item). */
  readonly factor: number;
  /** A real controller drives the model (T1): the menu repeats the warning. */
  readonly live: boolean;
  readonly anchor: HTMLElement | null;
  onClose(): void;
}

export function SpeedMenu({ viewer, factor, live, anchor, onClose }: SpeedMenuProps) {
  const [desWarnOpen, setDesWarnOpen] = useState(false);
  const closeDesWarn = () => setDesWarnOpen(false);
  return (
    <>
      <Menu
        anchorEl={anchor}
        open={!!anchor}
        onClose={onClose}
        MenuListProps={{ dense: true }}
        anchorOrigin={{ vertical: 'bottom', horizontal: 'center' }}
        transformOrigin={{ vertical: 'top', horizontal: 'center' }}
      >
        {live && (
          <Typography
            data-testid="sim-speed-menu-live-warning"
            variant="caption"
            sx={{ display: 'block', px: 1.5, py: 0.5, maxWidth: 220, color: 'warning.main' }}
          >
            {SPEED_LIVE_WARNING}
          </Typography>
        )}
        {SPEED_STEPS.map(o => (
          <MenuItem
            key={o}
            data-testid={`sim-speed-step-${o}`}
            selected={o === factor}
            onClick={() => {
              // Non-blocking: the speed is applied either way; the warning only
              // points DES scenes to DES mode. UI-only — MCP calls never get here.
              const warn = shouldWarnDesSpeed(viewer, o, factor);
              void commandRegistry.execute('sim.speedOverride', { factor: o }, { origin: 'ui', ...(viewer ? { viewer } : {}) });
              onClose();
              if (warn) setDesWarnOpen(true);
            }}
            sx={{ fontSize: 13, minHeight: 0, py: 0.5, justifyContent: 'center' }}
          >
            {o}×
          </MenuItem>
        ))}
      </Menu>
      {/* Portal: the toolbar pill clips (overflow hidden) and is a containing
          block for fixed children — the Snackbar must live on <body>. */}
      <Portal>
      <Snackbar
        open={desWarnOpen}
        onClose={(_e, reason) => { if (reason !== 'clickaway') closeDesWarn(); }}
        anchorOrigin={{ vertical: 'bottom', horizontal: 'center' }}
      >
        <Alert
          severity="warning"
          variant="filled"
          onClose={closeDesWarn}
          data-testid="sim-speed-des-warning"
          sx={{ fontSize: 12, alignItems: 'center', maxWidth: 760, '& .MuiAlert-action': { pt: 0 } }}
          action={(
            <Box sx={{ display: 'flex', gap: 0.5, flexWrap: 'nowrap', whiteSpace: 'nowrap' }}>
              <Button
                color="inherit"
                size="small"
                data-testid="sim-speed-des-warning-switch"
                onClick={() => { closeDesWarn(); switchToDesMode(viewer); }}
              >
                Switch to DES mode
              </Button>
              <Button color="inherit" size="small" data-testid="sim-speed-des-warning-stay" onClick={closeDesWarn}>
                Stay
              </Button>
              <Button
                color="inherit"
                size="small"
                data-testid="sim-speed-des-warning-dismiss"
                onClick={() => { dismissDesSpeedWarningForSession(); closeDesWarn(); }}
              >
                Don&apos;t ask again
              </Button>
            </Box>
          )}
        >
          {DES_SPEED_WARNING_TEXT}
        </Alert>
      </Snackbar>
      </Portal>
    </>
  );
}
