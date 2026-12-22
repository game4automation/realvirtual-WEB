// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { useEffect, useSyncExternalStore } from 'react';
import { Box, Button } from '@mui/material';
import type { RVViewer } from '../rv-viewer';
import type { ConnectOptionsSection } from './ConnectOptionsWindow';
import { ensureConnectCommandsRegistered } from './connect-commands';
import { getConnectPerformance, subscribeConnectPerformance } from './connect-performance';
import { getLoopProbeSnapshot, observeLoopProbe, subscribeLoopProbe } from './connect-loop-probe';
import { formatDecimal } from './rv-number-format';
import { ACCENT, FS, INK_MID, NUMERIC_SX } from './shared-sx';

const buttonSx = {
  fontSize: FS.label, color: INK_MID, ...NUMERIC_SX, textTransform: 'none',
  minWidth: 0, maxWidth: '100%', px: 0, py: 0, justifyContent: 'flex-start',
  '&:hover': { textDecoration: 'underline' },
  '&.Mui-focusVisible': { outline: `2px solid ${ACCENT}` },
  '& > span': { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 },
} as const;

/** Lazy, compact operational summary; the two adjacent buttons have distinct navigation targets. */
export function ConnectPerformanceSummary({ viewer, onOpen }: {
  viewer?: RVViewer;
  onOpen: (section: ConnectOptionsSection, trigger: HTMLElement) => void;
}) {
  ensureConnectCommandsRegistered();
  const performance = useSyncExternalStore(subscribeConnectPerformance, getConnectPerformance);
  const probe = useSyncExternalStore(subscribeLoopProbe, getLoopProbeSnapshot);
  useEffect(() => observeLoopProbe(viewer), [viewer]);
  const status = probe.status;
  const measurement = status?.state === 'running'
    ? `Measuring ${formatDecimal(status.completed)} / ${formatDecimal(status.requested)}`
    : status && status.state !== 'idle' && status.meanMs != null
      ? `Response time ${formatDecimal(status.meanMs, 1)} ms` : null;
  const label = `Performance: ${performance.supported ? performance.level : 'unavailable'}`;
  // Share the status row with the update notice; still constrain long diagnostic values.
  return <Box data-testid="connect-performance-summary" sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.5, boxSizing: 'border-box', minWidth: 0, maxWidth: '100%' }}>
    <Button title={label} onClick={event => onOpen('performance', event.currentTarget)} sx={buttonSx}><span>{label}</span></Button>
    {measurement && <Button title={measurement} onClick={event => onOpen('response-time', event.currentTarget)} sx={buttonSx}>
      <span>· {measurement}</span>
    </Button>}
  </Box>;
}
