// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { Box, Typography } from '@mui/material';
import { AddActionButton } from './rv-add-action-button';
import { FS, INK_LOW } from './shared-sx';

export interface InspectorEmptyStateProps {
  noun: string;
  actionLabel?: string;
  onAction?: () => void;
  disabled?: boolean;
}

/**
 * An empty section and its optional add action. The action is the add button
 * of the collection, filled (R-ADD (c), plan-2701): the same control the list
 * shows at its end once it has entries, never a second kind of button.
 */
export function InspectorEmptyState({ noun, actionLabel, onAction, disabled }: InspectorEmptyStateProps) {
  return <Box sx={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 0.25, py: 0.5 }}>
    <Typography sx={{ fontSize: FS.label, color: INK_LOW }}>No {noun} yet</Typography>
    {onAction && <AddActionButton variant="primary" label={actionLabel ?? `Add ${noun}`}
      disabled={disabled} onClick={() => onAction()} />}
  </Box>;
}
