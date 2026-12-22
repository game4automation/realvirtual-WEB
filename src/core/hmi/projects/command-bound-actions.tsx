// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { Box, Button, MenuItem, Tooltip, Typography } from '@mui/material';
import { useCommandView, type CommandRef } from '../rv-command-view';
import { ACCENT_BORDER, FS } from '../shared-sx';
import type { ProjectCardMenuAction } from './ProjectCard';
import type { DetailAction } from './ProjectsDetailPane';

/** A view of its command. */
export function CommandBoundMenuAction({ action, command, close }: {
  action: ProjectCardMenuAction; command: CommandRef; close: () => void;
}) {
  const view = useCommandView(command);
  return (
    <Tooltip title={view.reason ?? ''} placement="left" disableInteractive>
      <span>
        <MenuItem
          {...view.dataAttrs}
          disabled={view.disabled}
          onClick={() => { if (!view.disabled) { close(); view.onClick(); } }}
          sx={{ fontSize: 13, ...(action.destructive ? { color: 'error.main' } : {}) }}
        >
          {view.label}
        </MenuItem>
      </span>
    </Tooltip>
  );
}

export function CommandBoundDetailAction({ action, command }: { action: DetailAction; command: CommandRef }) {
  const view = useCommandView(command);
  return (
    <Box>
      <Button
        {...view.dataAttrs}
        fullWidth
        size="small"
        variant={action.primary ? 'contained' : 'outlined'}
        color={action.destructive ? 'error' : 'primary'}
        disabled={view.disabled}
        onClick={view.onClick}
        sx={{
          fontSize: FS.label, textTransform: 'none', justifyContent: 'flex-start',
          minHeight: 0, height: 26, py: 0, px: 1, lineHeight: 1,
          ...(!action.primary && !action.destructive ? { borderColor: ACCENT_BORDER } : {}),
        }}
      >
        {view.label}
      </Button>
      {view.disabled && view.reason && (
        <Typography sx={{ fontSize: 10, color: 'text.disabled', mt: 0.25 }}>{view.reason}</Typography>
      )}
    </Box>
  );
}
