// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * PanelChip — the small readouts in an operator panel's header: the connection-mode
 * chip (SIM / PLC) and the chips of the panel config.
 *
 * The connection-mode chip is also a SWITCH: a click toggles Simulation / PLC exactly
 * like the toggle in the top bar - both are views of the command `sim.setConnectionMode`
 * through {@link useConnectionModeSwitch}. While the switch has nowhere to switch to (no
 * interface connected and the model in Simulation, or the simulation paused) or the
 * command refuses, the chip stays a plain readout and its tooltip says why.
 */

import type { ReactNode } from 'react';
import { Box, ButtonBase } from '@mui/material';
import { LockOutlined } from '@mui/icons-material';
import type { RVViewer } from '../../rv-viewer';
import { CHIP_RADIUS, FS, ICON_SIZE, INK_HIGH } from '../shared-sx';
import { useConnectionModeSwitch } from '../connection-mode-switch';

function chipSx(color?: string) {
  return {
    display: 'inline-flex', alignItems: 'center', gap: 0.25, height: 20, px: 0.75, boxSizing: 'border-box',
    borderRadius: CHIP_RADIUS, fontSize: FS.label, fontWeight: 600, letterSpacing: '0.03em', whiteSpace: 'nowrap',
    color: color ?? INK_HIGH,
    border: `1px solid ${color ? `${color}80` : 'rgba(255,255,255,0.25)'}`,
    bgcolor: color ? `${color}1f` : 'transparent',
  } as const;
}

/** A read-only chip. */
export function Chip({ children, color, label, title }: { children: ReactNode; color?: string; label: string; title?: string }) {
  return (
    <Box component="span" role="status" aria-label={label} title={title} sx={chipSx(color)}>
      {children}
    </Box>
  );
}

const MODE_CHIP_LABEL = 'Connection mode';

function ModeReadout({ plc }: { plc: boolean }) {
  return (
    <>
      {plc && <LockOutlined sx={{ fontSize: ICON_SIZE.xs }} />}
      {plc ? 'PLC' : 'SIM'}
    </>
  );
}

/** The connection-mode chip of a panel without a viewer (a panel fed by a bare source): a readout only. */
export function ConnectionModeReadout({ modeLabel }: { modeLabel: string }) {
  const plc = modeLabel !== '' && !modeLabel.startsWith('Simulation');
  return (
    <Chip label={MODE_CHIP_LABEL} title={modeLabel || 'No connection mode'}>
      {modeLabel ? <ModeReadout plc={plc} /> : '—'}
    </Chip>
  );
}

/** The connection-mode chip of a panel on a viewer: readout and, while offered, the Simulation / PLC switch. */
export function ConnectionModeChip({ viewer }: { viewer: RVViewer }) {
  const sw = useConnectionModeSwitch(viewer);
  if (sw.reason !== null) {
    return (
      <Chip label={MODE_CHIP_LABEL} title={sw.title}>
        <ModeReadout plc={sw.plc} />
      </Chip>
    );
  }
  return (
    <ButtonBase
      onClick={sw.onClick}
      title={sw.title}
      aria-label={`Simulation / PLC mode: ${sw.label}. Click to switch.`}
      data-testid="panel-connection-mode-switch"
      {...sw.dataAttrs}
      sx={{
        ...chipSx(),
        cursor: 'pointer',
        transition: 'background-color 120ms, border-color 120ms',
        '&:hover': { bgcolor: 'rgba(255,255,255,0.10)', borderColor: 'rgba(255,255,255,0.55)' },
        '&.Mui-focusVisible': { outline: `2px solid ${INK_HIGH}`, outlineOffset: 1 },
      }}
    >
      <ModeReadout plc={sw.plc} />
    </ButtonBase>
  );
}
