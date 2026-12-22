// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * ConnectPerformanceRow — the performance selector in CONNECT Settings.
 *
 * Operated only through the `connect.performance.set` command (a view of the command, like every
 * other CONNECT action): the lock reason on a disabled option is the command's own refusal text.
 */

import { Box, ToggleButton, ToggleButtonGroup, Tooltip, Typography } from '@mui/material';
import { useSyncExternalStore } from 'react';
import type { RVViewer } from '../rv-viewer';
import { InspectorRow } from './rv-inspector-row';
import { useCommandView } from './rv-command-view';
import { ensureConnectCommandsRegistered, CONNECT_PERFORMANCE_SET_COMMAND } from './connect-commands';
import { getConnectPerformance, subscribeConnectPerformance } from './connect-performance';
import { getConnectSnapshot, subscribeConnectStore } from './connect-store';
import { CONNECT_SELECTABLE_PERFORMANCE, type ConnectSelectablePerformance } from './connect-performance-command';
import { ACCENT, compactToggleGroupSx, FS, INK_MID } from './shared-sx';
import { connectModelValuesAllowed, subscribeConnectLease } from './connect-document-lease';

/** One sentence per level — what it does and what it costs. */
export const CONNECT_PERFORMANCE_DESCRIPTIONS: Readonly<Record<ConnectSelectablePerformance, string>> = {
  Low: 'Bundles signal updates. Lowest CPU load; fine for monitoring.',
  High: 'Fast signal exchange for commissioning. Uses a little more CPU.',
  Realtime: 'Simulation runs at 250 Hz, independent of the frame rate. Needs up to four times the simulation CPU. Edge/Chrome maintain 4 ms in the visible foreground. Gateway ticks keep the clock running when the tab is hidden or the window is minimized.',
};

function LevelButton({ level, viewer }: { level: ConnectSelectablePerformance; viewer?: RVViewer }) {
  const view = useCommandView({ id: CONNECT_PERFORMANCE_SET_COMMAND, args: () => ({ performance: level }), ...(viewer ? { viewer } : {}) });
  const button = (
    <ToggleButton
      value={level}
      disabled={view.disabled}
      onClick={view.onClick}
    >
      {level}
    </ToggleButton>
  );
  // A disabled button swallows hover: the span carries the visible reason.
  return view.reason ? <Tooltip title={view.reason}><span>{button}</span></Tooltip> : button;
}

export function ConnectPerformanceRow({ viewer }: { viewer?: RVViewer }) {
  ensureConnectCommandsRegistered();
  const perf = useSyncExternalStore(subscribeConnectPerformance, getConnectPerformance);
  useSyncExternalStore(subscribeConnectStore, getConnectSnapshot);
  const valuesAllowed = useSyncExternalStore(subscribeConnectLease, connectModelValuesAllowed);
  const shown: ConnectSelectablePerformance | null = perf.supported
    ? (CONNECT_SELECTABLE_PERFORMANCE.find(level => level === perf.level) ?? null)
    : null;
  const lockReason = useCommandView({ id: CONNECT_PERFORMANCE_SET_COMMAND, args: () => ({ performance: shown ?? CONNECT_SELECTABLE_PERFORMANCE[0] }), ...(viewer ? { viewer } : {}) }).reason;
  return (
    <>
      <InspectorRow label="Performance" labelTitle="Gateway performance level">
        <ToggleButtonGroup exclusive size="small" value={shown} aria-label="Gateway performance level" sx={compactToggleGroupSx(ACCENT, '79,195,247')}>
          {CONNECT_SELECTABLE_PERFORMANCE.map(level => <LevelButton key={level} level={level} viewer={viewer} />)}
        </ToggleButtonGroup>
      </InspectorRow>
      <InspectorRow label="">
        <Box>
          <Typography sx={{ fontSize: FS.body, color: INK_MID, overflowWrap: 'anywhere' }}>
            {shown ? CONNECT_PERFORMANCE_DESCRIPTIONS[shown] : perf.supported
              ? `The gateway reports ${perf.level}. Select ${CONNECT_SELECTABLE_PERFORMANCE.join(' or ')} to change the performance level.`
              : (lockReason ?? 'Performance is not available.')}
          </Typography>
          {shown === 'Realtime' && !valuesAllowed && (
            <Typography sx={{ fontSize: FS.body, color: INK_MID }}>
              Realtime applies in the tab that controls CONNECT.
            </Typography>
          )}
        </Box>
      </InspectorRow>
    </>
  );
}
