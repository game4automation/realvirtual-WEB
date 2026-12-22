// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { useState, type ReactNode } from 'react';
import { Box, IconButton, Popover, Typography, useMediaQuery } from '@mui/material';
import { InfoOutlined, WarningAmber } from '@mui/icons-material';
import { FS, ICON_SIZE, NUMERIC_SX } from '../shared-sx';
import { statusDisplay } from './InterfaceCard';
import type { ConnectState } from '../connect-types';

export function ConnectStatusLine({ state, unreachable, setupNeeded, url, summary, children }: {
  state: ConnectState; unreachable: boolean; setupNeeded: boolean; url: string; summary: string;
  children: ReactNode;
}) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const reducedMotion = useMediaQuery('(prefers-reduced-motion: reduce)');
  const status = statusDisplay(state, unreachable, setupNeeded);
  return <Box sx={{ display: 'flex', alignItems: 'center', flex: 1, minWidth: 0, gap: 0.5 }}>
    {status.warn && <WarningAmber sx={{ fontSize: ICON_SIZE.sm, color: status.color, flexShrink: 0 }} />}
    <Typography noWrap title={url} sx={{ fontSize: FS.label, ...NUMERIC_SX, minWidth: 0, color: status.color, flex: 1 }}>
      {status.label} &middot; {url.replace(/^https?:\/\//, '')} &middot; {summary}
    </Typography>
    <IconButton size="small" aria-label="CONNECT information" aria-expanded={!!anchor}
      sx={{ flexShrink: 0 }}
      onClick={e => setAnchor(anchor ? null : e.currentTarget)}>
      <InfoOutlined sx={{ fontSize: ICON_SIZE.sm }} />
    </IconButton>
    <Popover anchorEl={anchor} open={!!anchor} onClose={() => setAnchor(null)}
      transitionDuration={reducedMotion ? 0 : undefined}>
      <Box sx={{ p: 1 }}><Typography sx={{ fontSize: FS.label }}>{url}</Typography>{children}</Box>
    </Popover>
  </Box>;
}
