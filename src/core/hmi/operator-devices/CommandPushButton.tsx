// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * CommandPushButton (plan-2319) — an operator panel button that runs a
 * registered command once on press instead of writing a signal.
 *
 * A component of its own because `useCommandView` is a hook and cannot run
 * inside the panel's button loop. One-shot: no `onRelease`. Independent of the
 * panel's signal `ready` state — it writes no signal; only the command's own
 * enablement (with its reason as tooltip) can lock it.
 */

import { Box, Tooltip } from '@mui/material';
import type { RVViewer } from '../../rv-viewer';
import { ensureSimCommandsRegistered } from '../../../plugins/sim-controller/sim-commands';
import { useCommandView } from '../rv-command-view';
import { IlluminatedPushButton, type IlluminatedPushButtonProps } from './IlluminatedPushButton';

export interface CommandPushButtonProps {
  /** Registered command id, e.g. `sim.reset`. */
  command: string;
  viewer?: RVViewer | null;
  label: string;
  legend?: string;
  cap: IlluminatedPushButtonProps['cap'];
  lamp?: IlluminatedPushButtonProps['lamp'];
}

const NO_ARGS = (): unknown => ({});

export function CommandPushButton({ command, viewer, label, legend, cap, lamp }: CommandPushButtonProps) {
  // Idempotent. Before the hook, so the first snapshot already knows the command.
  if (command.startsWith('sim.')) ensureSimCommandsRegistered();
  const view = useCommandView({ id: command, args: NO_ARGS, ...(viewer ? { viewer } : {}) });
  const tip = view.reason ?? view.label;
  return (
    <Tooltip title={tip} arrow describeChild>
      <Box component="span" sx={{ display: 'inline-flex' }} {...view.dataAttrs}>
        <IlluminatedPushButton
          label={label}
          legend={legend}
          cap={cap}
          lamp={lamp}
          disabled={view.disabled}
          onPress={view.onClick}
        />
      </Box>
    </Tooltip>
  );
}
