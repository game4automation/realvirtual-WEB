// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

// Architecture notes: doc-ui-visibility.md (Eager module reference).

import type { SignalValue } from '../../interfaces/base-industrial-interface';
import { Box, Typography } from '@mui/material';
import type { SxProps, Theme } from '@mui/material';
import type { RVViewer } from '../rv-viewer';
import { SignalBadge, type SignalDirection } from './rv-signal-badge';
import { useSyncExternalStore } from 'react';
import { getViewLockPolicy, subscribeViewLockPolicy } from '../rv-view-lock-policy';

export function SignalListItem({
  viewer, name, label = name, direction, plcType, address, dataType, comment, raw, onClick, sx, role, ariaLabel,
  interfaceId, topic, origin, unit, plantInternalWriter,
  optionId, ariaSelected, ariaDisabled, ariaSetSize, ariaPosInSet, ariaDescribedBy,
}: {
  viewer?: RVViewer;
  name: string;
  label?: string;
  direction: SignalDirection;
  plcType?: string;
  address?: string;
  dataType?: string;
  comment?: string;
  raw?: SignalValue | undefined;
  onClick?: (e: React.MouseEvent<HTMLElement>) => void;
  sx?: SxProps<Theme>;
  role?: string;
  ariaLabel?: string;
  /**
   * Provider identity of the listed signal. Forwarded to the badge so a drag
   * STARTED IN A PICKER carries the same provenance a drag from the CONNECT
   * list carries — this row used to drop it, and every picker drag arrived
   * without an interface (plan-341 F5).
   */
  interfaceId?: string;
  topic?: string;
  origin?: 'connect' | 'internal';
  plantInternalWriter?: string;
  /** Unit of the signal's raw value (plan-512 F9) — a small chip after the name. */
  unit?: string;
  /** ARIA for combobox options; positions count items, excluding group headers. */
  optionId?: string;
  ariaSelected?: boolean;
  ariaDisabled?: boolean;
  ariaSetSize?: number;
  ariaPosInSet?: number;
  /**
   * Id of the element holding the reason this option is refused. A DESCRIPTION,
   * not part of the name: the name stays the bare signal name so "click the
   * option called X" keeps working for users and tests alike, while the reason
   * is still spoken right after it.
   */
  ariaDescribedBy?: string;
}) {
  const forceDisabled = useSyncExternalStore(subscribeViewLockPolicy, () => getViewLockPolicy().disableForce === true);
  const subtitle = [address, dataType, label !== name ? name : undefined, comment !== label ? comment : undefined]
    .filter(Boolean).join('  ·  ');
  return (
    <Box
      onClick={forceDisabled ? undefined : onClick}
      role={role}
      id={optionId}
      aria-label={ariaLabel}
      aria-selected={ariaSelected}
      aria-disabled={ariaDisabled ? true : undefined}
      aria-describedby={ariaDescribedBy}
      aria-setsize={ariaSetSize}
      aria-posinset={ariaPosInSet}
      sx={{ display: 'flex', alignItems: 'center', gap: 0.5, minWidth: 0, ...sx }}
    >
      <Box sx={{ flex: 1, minWidth: 0 }}>
        <Typography sx={{ fontSize: 11, color: 'rgba(255,255,255,0.85)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {label}
          {unit && (
            <Box
              component="span"
              data-testid="signal-unit-chip"
              title={`Unit of the signal: ${unit}`}
              sx={{
                ml: 0.5, px: 0.5, borderRadius: 0.5, fontSize: 9, fontFamily: 'monospace',
                color: 'rgba(255,255,255,0.6)', border: '1px solid rgba(255,255,255,0.18)',
              }}
            >
              {unit}
            </Box>
          )}
        </Typography>
        {subtitle && (
          <Typography noWrap sx={{ fontSize: 9, color: 'rgba(255,255,255,0.4)', fontFamily: 'monospace', overflow: 'hidden', textOverflow: 'ellipsis' }}>
            {subtitle}
          </Typography>
        )}
      </Box>
      <SignalBadge
        viewer={viewer}
        signalName={name}
        direction={direction}
        plcType={plcType}
        raw={raw}
        dragSource={interfaceId ? { interfaceId, topic } : undefined}
        plantInternalWriter={plantInternalWriter}
        origin={origin}
      />
    </Box>
  );
}
