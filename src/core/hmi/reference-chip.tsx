// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import type { KeyboardEventHandler, ReactNode, Ref } from 'react';
import { Box, ButtonBase, IconButton } from '@mui/material';
import { HourglassEmpty, LinkOff, PauseCircleOutline, MyLocation } from '@mui/icons-material';
import { badgeLabel } from './hierarchy-utils';
import { componentColor, componentTypeIcon } from './rv-inspector-helpers';
import { ACCENT, CHIP_BORDER, CHIP_HOVER, CHIP_RADIUS, ERROR, FS, ICON_SIZE, INK_HIGH, INK_LOW } from './shared-sx';

export type ReferenceChipState = 'resolved' | 'pending' | 'disabled' | 'missing';

/** Presentation only. No picker, command, drag or scene dependencies. */
export function ReferenceChip({ name, type, state, title, breadcrumb, ordinal, onActivate, onRemove,
  removeDisabled = false, onHover, onLeave, onKeyDown, buttonRef, describedBy, description }: {
  name: string; type: string; state: ReferenceChipState; title: string; breadcrumb?: string;
  ordinal?: ReactNode; onActivate?: () => void; onRemove?: () => void;
  removeDisabled?: boolean;
  onHover?: () => void; onLeave?: () => void; onKeyDown?: KeyboardEventHandler;
  buttonRef?: Ref<HTMLButtonElement>; describedBy?: string; description?: string;
}) {
  const StateIcon = state === 'pending' ? HourglassEmpty : state === 'disabled' ? PauseCircleOutline : LinkOff;
  const TypeIcon = type ? componentTypeIcon(type) : MyLocation;
  return <Box component="span" role="group" aria-label={`${name} reference`} data-reference-state={state}
    onMouseEnter={onHover} onMouseLeave={onLeave} onKeyDown={event => {
      // The editor's window shortcut must never delete scene selection from a chip,
      // including readonly chips and the unlink button itself.
      if (event.key === 'Delete' || event.key === 'Backspace') {
        event.preventDefault(); event.stopPropagation();
        if (!removeDisabled) onRemove?.();
        return;
      }
      onKeyDown?.(event);
    }}
    sx={{ display: 'inline-flex', alignItems: 'center', minWidth: 0, maxWidth: '100%',
      border: `1px solid ${CHIP_BORDER}`, borderRadius: CHIP_RADIUS, color: state === 'missing' ? ERROR : INK_HIGH }}>
    <ButtonBase ref={buttonRef} onClick={onActivate} aria-label={name} aria-describedby={describedBy}
      aria-disabled={!onActivate} aria-description={[description, state === 'resolved' ? '' : state].filter(Boolean).join('. ') || undefined} title={title}
      sx={{ minWidth: 0, px: 0.5, py: 0.25, gap: 0.5, justifyContent: 'flex-start', fontSize: FS.label,
        borderRadius: CHIP_RADIUS, '&:hover': { bgcolor: CHIP_HOVER },
        '&:focus-visible': { outline: `1px solid ${ACCENT}`, outlineOffset: 1 },
        '@media (pointer: coarse)': { minHeight: 44, minWidth: 44 } }}>
      {ordinal != null && <Box component="span" aria-hidden="true">{ordinal}</Box>}
      <TypeIcon sx={{ fontSize: ICON_SIZE.sm, color: state === 'resolved' ? ACCENT : type ? componentColor(type) : INK_LOW }} />
      <Box component="span" sx={{ color: state === 'resolved' ? ACCENT : type ? componentColor(type) : INK_LOW }}>{type ? badgeLabel(type) : 'node'}</Box>
      {/* The target name stays readable; the placement breadcrumb gives way first (full path in the tooltip). */}
      <Box component="span" sx={{ display: 'inline-flex', minWidth: 0, whiteSpace: 'nowrap', textAlign: 'left' }}>
        {breadcrumb && <Box component="span" sx={{ color: INK_LOW, minWidth: 0, flexShrink: 1, overflow: 'hidden', textOverflow: 'ellipsis' }}>{breadcrumb}</Box>}
        {breadcrumb && <Box component="span" sx={{ color: INK_LOW, flexShrink: 0, px: 0.25 }}>›</Box>}
        <Box component="span" sx={{ color: state === 'resolved' ? ACCENT : state === 'missing' ? ERROR : INK_HIGH,
          flexShrink: breadcrumb ? 0 : 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }}>{name}</Box>
      </Box>
      {state !== 'resolved' && <><StateIcon sx={{ fontSize: ICON_SIZE.sm }} /><span>{state}</span></>}
    </ButtonBase>
    {onRemove && <IconButton size="small" aria-label={`Unlink ${name}`} title="Unlink" onClick={onRemove} disabled={removeDisabled}
      sx={{ color: INK_LOW, '@media (pointer: coarse)': { minHeight: 44, minWidth: 44 } }}>
      {/* Unlink, not a window close: the link-off icon as on signal links (ui-surfaces W12). */}
      <LinkOff sx={{ fontSize: ICON_SIZE.sm }} />
    </IconButton>}
  </Box>;
}
