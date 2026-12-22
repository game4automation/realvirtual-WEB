// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { ReactNode } from 'react';
import { Box } from '@mui/material';
import { useViewportInsets } from '../../hooks/use-viewport-insets';
import { BOTTOM_BAR_HEIGHT } from './layout-constants';
/** Generic hint position, loaded only when the slot has contributions. */
export function HintSlotHost({ children }: { children: ReactNode }) {
  const insets = useViewportInsets();
  return <Box sx={{ position: 'absolute', left: insets.left, bottom: BOTTOM_BAR_HEIGHT,
    m: 2, maxWidth: '80vw', width: theme => theme.spacing(40), display: 'flex', flexDirection: 'column', gap: 1 }}>{children}</Box>;
}
