// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { Chip } from '@mui/material';

/** Small inline "Beta" badge for experimental settings rows and Beta interface types. */
export function BetaChip({ testId }: { testId?: string } = {}) {
  return (
    <Chip
      label="Beta"
      size="small"
      data-testid={testId}
      sx={{
        ml: 0.5,
        height: 14,
        fontSize: 8,
        fontWeight: 700,
        letterSpacing: 0.5,
        textTransform: 'uppercase',
        bgcolor: 'rgba(255,167,38,0.15)',
        color: '#ffa726',
        '& .MuiChip-label': { px: 0.5 },
      }}
    />
  );
}
