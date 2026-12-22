// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { Box, Link } from '@mui/material';
import { InfoOutlined, WarningAmber } from '@mui/icons-material';
import { visuallyHidden } from '@mui/utils';
import { inspectorGridColumns, INSPECTOR_ROW_PX } from './rv-inspector-row';
import { INSPECTOR_ROW_GAP } from './layout-constants';
import { ACCENT, FS, ICON_SIZE, INK_LOW, WARN } from './shared-sx';

/** Non-blocking field feedback aligned with the inspector value column. */
export function FieldMessage({ id, severity, text, action }: {
  id: string;
  severity: 'warning' | 'info';
  text: string;
  action?: { label: string; onClick: () => void };
}) {
  const Icon = severity === 'warning' ? WarningAmber : InfoOutlined;
  return <Box sx={{ display: 'grid', gridTemplateColumns: inspectorGridColumns(false), columnGap: `${INSPECTOR_ROW_GAP}px`, px: INSPECTOR_ROW_PX, py: 0.25 }}>
    <Box id={id} role="status" sx={{ gridColumn: 'var(--rv-inspector-value-column, 4)', minWidth: 0, display: 'flex', alignItems: 'center', gap: 0.5, fontSize: FS.micro, color: severity === 'warning' ? WARN : INK_LOW }}>
      <Icon aria-hidden sx={{ fontSize: ICON_SIZE.sm, flexShrink: 0 }} />
      {/* The icon is decorative: the severity reaches a screen reader as text (inspector-editors 13). */}
      <Box component="span" sx={{ minWidth: 0, overflowWrap: 'anywhere' }}>
        <Box component="span" sx={visuallyHidden}>{severity === 'warning' ? 'Warning: ' : 'Note: '}</Box>
        {text}
        {action && <> <Link component="button" type="button" variant="inherit" onClick={action.onClick}
          sx={{ color: ACCENT, verticalAlign: 'baseline' }}>{action.label}</Link></>}
      </Box>
    </Box>
  </Box>;
}
