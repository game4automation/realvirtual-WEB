// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Tool-strip toggle for the MU data labels. It renders only while the loaded
 * model (main model or a placement) has labels, i.e. while the overlay category
 * has a live producer; the 'view.overlay' command stays the one way to change it.
 */
import { useEffect } from 'react';
import { IconButton, Tooltip } from '@mui/material';
import { LabelOutlined } from '@mui/icons-material';
import type { UISlotProps } from '../core/rv-ui-plugin';
import { ACCENT } from '../core/hmi/shared-sx';
import { useOverlayVisibilityState } from '../hooks/use-overlay-visible';
import { commandRegistry } from '../core/hmi/rv-command-registry';

export function MUDataLabelsButton({ viewer }: UISlotProps) {
  const state = useOverlayVisibilityState();
  const present = state.present.some((c) => c.id === 'mu-data-labels');
  useEffect(() => { if (present) void commandRegistry.preload(['view.overlay']); }, [present]);
  if (!present) return null;
  const visible = !state.hidden.has('mu-data-labels');
  const toggle = (): void => {
    void commandRegistry.execute('view.overlay', { category: 'mu-data-labels', visible: !visible },
      { origin: 'ui', viewer });
  };
  return <Tooltip title="MU data labels" placement="right">
    <IconButton size="small" aria-label="MU data labels" aria-pressed={visible} onClick={toggle}
      sx={{ color: visible ? ACCENT : 'inherit', p: 0.75 }}>
      <LabelOutlined fontSize="small" />
    </IconButton>
  </Tooltip>;
}
