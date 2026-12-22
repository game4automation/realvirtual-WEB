// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { lazy, Suspense, useLayoutEffect, useRef, useState } from 'react';
import { Box, Button, Typography } from '@mui/material';
import type { RVViewer } from '../rv-viewer';
import type { ConnectOptionsSection } from './ConnectOptionsWindow';
import { ConnectPerformanceRow } from './connect-performance-row';
import { ACCENT, FS, INK_LOW, INK_MID } from './shared-sx';

const ResponseTimePanel = lazy(() => import('./connect-response-time-panel').then(m => ({ default: m.ConnectResponseTimePanel })));
const headingSx = { fontSize: FS.micro, color: INK_LOW, textTransform: 'uppercase', letterSpacing: 0.4, mb: 0.5 } as const;
const focusSx = { minWidth: 0, '&:focus-visible': { outline: `2px solid ${ACCENT}`, outlineOffset: 2 } } as const;

interface SectionProps {
  section: ConnectOptionsSection;
  openRequest: number;
  viewer?: RVViewer;
}

function navigateTo(element: HTMLElement | null): void {
  element?.scrollIntoView({ block: 'nearest' });
  element?.focus({ preventScroll: true });
}

export function ConnectPerformanceSection({ section, openRequest, viewer }: SectionProps) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (section === 'performance') navigateTo(ref.current);
  }, [section, openRequest]);
  return <Box ref={ref} role="region" aria-label="Performance level" tabIndex={-1} sx={focusSx}>
    <Typography sx={headingSx}>Performance level</Typography>
    <ConnectPerformanceRow viewer={viewer} />
  </Box>;
}

export function ConnectDiagnosticsSection({ section, openRequest, viewer }: SectionProps) {
  const [expanded, setExpanded] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (section === 'response-time') setExpanded(true);
  }, [section, openRequest]);
  useLayoutEffect(() => {
    if (section === 'response-time' && expanded) navigateTo(ref.current);
  }, [section, openRequest, expanded]);
  return <Box role="region" aria-label="Diagnostics" sx={{ minWidth: 0 }}>
    <Typography sx={headingSx}>Diagnostics</Typography>
    <Button ref={ref} aria-expanded={expanded} aria-controls="connect-response-time" onClick={() => setExpanded(value => !value)}
      sx={{ ...focusSx, fontSize: FS.label, color: INK_MID, textTransform: 'none', px: 0, py: 0.25 }}>
      {expanded ? '▾' : '▸'} Response time
    </Button>
    {expanded && <Box id="connect-response-time" sx={{ minWidth: 0 }}>
      <Suspense fallback={<Typography role="status" sx={{ fontSize: FS.label, color: INK_MID }}>Loading response time…</Typography>}>
        <ResponseTimePanel viewer={viewer} showHeading={false} />
      </Suspense>
    </Box>}
  </Box>;
}
