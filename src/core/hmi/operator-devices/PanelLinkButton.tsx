// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * PanelLinkButton — an operator panel LINK: it opens a window of the viewer
 * (the PLC editor on a program, the axis forces, the statistics) and has
 * nothing to do with the machine.
 *
 * Drawn as a flat application button on purpose: an illuminated push button
 * is an automation device that writes a signal, and an operator must never
 * take one for the other. A link writes no signal and runs exactly one
 * command, `ui.panel.open`, with the window it names — the same command the
 * panel registry and an agent use.
 */

import { Button, Tooltip } from '@mui/material';
import OpenInNew from '@mui/icons-material/OpenInNew';
import type { RVViewer } from '../../rv-viewer';
import { useCommandView } from '../rv-command-view';
import { ensureUiPanelCommandsRegistered } from '../ui-panel-commands';

export interface PanelLinkButtonProps {
  /** Text on the button. */
  label: string;
  /** Window to open: a panel id of `ui.panel.list`, e.g. `plc-editor`. */
  panel: string;
  /** What the window opens on: the address of a node in the document (`#<NodeId>`). */
  target?: string;
  viewer?: RVViewer | null;
}

export function PanelLinkButton({ label, panel, target, viewer }: PanelLinkButtonProps) {
  // Idempotent. Before the hook, so the first snapshot already knows the command.
  ensureUiPanelCommandsRegistered();
  const view = useCommandView({
    id: 'ui.panel.open',
    args: () => ({ panelId: panel, ...(target !== undefined ? { target } : {}) }),
    ...(viewer ? { viewer } : {}),
  });
  return (
    <Tooltip title={view.reason ?? `Open ${label}`} arrow describeChild>
      <span data-panel-link={panel} {...view.dataAttrs}>
        <Button
          variant="outlined"
          size="small"
          color="primary"
          startIcon={<OpenInNew sx={{ fontSize: 14 }} />}
          disabled={view.disabled}
          onClick={view.onClick}
          sx={{ textTransform: 'none', whiteSpace: 'nowrap', fontSize: 12, py: 0.25, width: '100%' }}
        >
          {label}
        </Button>
      </span>
    </Tooltip>
  );
}
