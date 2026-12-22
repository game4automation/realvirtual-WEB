// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { IconButton, Tooltip } from '@mui/material';
import { InfoOutlined } from '@mui/icons-material';
import { ICON_SIZE, INK_LOW } from './shared-sx';

// Its own module: only lazily loaded renderers (the struct list) use it, so it stays off the startup path.
/** Contextual help beside a label; MUI owns focus, hover and Escape behaviour. */
export function HintIcon({ text, label }: { text: string; label: string }) {
  return <Tooltip describeChild title={<>{text}</>}>
    <IconButton size="small" aria-label={label} sx={{ p: 0.25, ml: 0.25, color: INK_LOW }}>
      <InfoOutlined sx={{ fontSize: ICON_SIZE.sm }} />
    </IconButton>
  </Tooltip>;
}
