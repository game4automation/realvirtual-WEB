// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * WindowHeader — the one title row of every window shell (plan-2578, ui-surfaces
 * W1/W12): `FloatingPanel` and `LeftPanel` render it; a docked panel that keeps
 * its own body (Annotations, Measurement) gets it through `LeftPanel`.
 *
 * Title = DESIGN.md token **Title** (600, 14px, 1.4) in `text.primary`; a caller
 * that colours its title today passes `titleColor`. `toolbar` sits after the
 * title, `actions` (collapse, maximize …) right before the X. The X is labelled
 * and tooltipped "Close" (W12) and only rendered with `onClose`.
 *
 * The row forwards `ref` and any extra Box props, so `FloatingPanel` can make it
 * its drag handle without a wrapper.
 */

import type { MouseEvent, ReactNode, Ref } from 'react';
import { Box, IconButton, Tooltip, Typography, type BoxProps } from '@mui/material';
import { Close } from '@mui/icons-material';
import { FS, ICON_SIZE } from './shared-sx';

export interface WindowHeaderProps extends Omit<BoxProps, 'title' | 'ref'> {
  title: ReactNode;
  /** Explicit title colour for callers that set one; default `text.primary`. */
  titleColor?: string;
  subtitle?: ReactNode;
  /** Before the title (e.g. the drag grip of a floating window). */
  leading?: ReactNode;
  /** After the title (filters, buttons of the window's own toolbar). */
  toolbar?: ReactNode;
  /**
   * `start` (floating windows): the toolbar follows the title. `end` (docked
   * windows): the title takes the free width and the toolbar sits by the X.
   */
  toolbarAlign?: 'start' | 'end';
  /** Right-aligned buttons before the X (collapse, maximize). */
  actions?: ReactNode;
  /** Optional operational status below the title and its controls. */
  statusLine?: ReactNode;
  /** The X. Without it, no X (a window that cannot close, W5). */
  onClose?: () => void;
  ref?: Ref<HTMLDivElement>;
}

/** The X of a window: label and tooltip "Close" (W12). `RvDialog` reads the click event. */
export function WindowCloseButton({ onClose }: { onClose: (e: MouseEvent<HTMLButtonElement>) => void }) {
  return (
    <Tooltip title="Close">
      <IconButton size="small" aria-label="Close" onClick={onClose}
        sx={{ color: 'text.secondary', p: 0.25, flexShrink: 0, '&:hover': { color: 'text.primary' } }}>
        <Close sx={{ fontSize: ICON_SIZE.md }} />
      </IconButton>
    </Tooltip>
  );
}

/**
 * @handbook window-header Panel head
 * @purpose The title row of every window: docked panel, floating window and dialog.
 * @use Through `FloatingPanel`, `LeftPanel` and `RvDialog`; toolbar and actions in their slots, the X via `onClose` (W12).
 * @avoid A hand-built title row with its own font size, or a second close button.
 */
export function WindowHeader({
  title, titleColor, subtitle, leading, toolbar, toolbarAlign = 'start', actions, statusLine, onClose, ref, sx, ...rest
}: WindowHeaderProps) {
  const end = toolbarAlign === 'end';
  return (
    <Box
      ref={ref}
      data-window-header
      {...rest}
      sx={[
        {
          display: 'flex', alignItems: 'center', gap: 0.5, flexShrink: 0,
          ...(statusLine ? { flexWrap: 'wrap', rowGap: 0 } : {}),
          borderBottom: '1px solid rgba(255,255,255,0.08)',
        },
        ...(Array.isArray(sx) ? sx : [sx]),
      ]}
    >
      {leading}
      <Box data-window-title sx={{ flex: end ? 1 : '0 1 auto', minWidth: 0, overflow: 'hidden' }}>
        {typeof title === 'string' ? (
          <Typography
            title={title}
            sx={{
              m: 0, fontSize: FS.title, fontWeight: 600, lineHeight: 1.4,
              color: titleColor ?? 'text.primary',
              overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
            }}
          >
            {title}
          </Typography>
        ) : title}
      </Box>
      {subtitle && (
        <Typography sx={{ fontSize: FS.micro, color: 'text.secondary', whiteSpace: 'nowrap' }}>{subtitle}</Typography>
      )}
      {toolbar}
      {!end && <Box sx={{ ml: 'auto' }} />}
      {actions}
      {onClose && <WindowCloseButton onClose={onClose} />}
      {statusLine && <Box data-window-status-line sx={{
        display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 0.5,
        flex: '0 0 100%', minWidth: 0, py: 0.25,
        '&:empty': { display: 'none' },
      }}>{statusLine}</Box>}
    </Box>
  );
}
