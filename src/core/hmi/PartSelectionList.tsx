// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { useRef, type KeyboardEvent } from 'react';
import { Box, List, ListItemButton, Typography } from '@mui/material';
import { THUMBNAIL_BACKDROP } from '../thumbnails/thumbnail-backdrop';

export interface PartSelectionItem { id: string; name: string; thumbnailUrl?: string; selected: boolean }
export interface PartSelectionListProps {
  items: readonly PartSelectionItem[];
  onChoose: (id: string) => void;
  disabled?: boolean;
  busy?: boolean;
  ariaLabel: string;
}

/** Shared, field-neutral list. Focus is local; the owning relation supplies selection. */
export function PartSelectionList({ items, onChoose, disabled, busy, ariaLabel }: PartSelectionListProps) {
  const buttons = useRef<Array<HTMLElement | null>>([]);
  const navigate = (event: KeyboardEvent, index: number) => {
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
      : event.key === 'ArrowDown' ? Math.min(index + 1, items.length - 1)
        : event.key === 'ArrowUp' ? Math.max(0, index - 1) : null;
    if (next === null || disabled) return;
    event.preventDefault(); buttons.current[next]?.focus();
  };
  return <List role="listbox" aria-label={ariaLabel} aria-disabled={disabled || busy || undefined} sx={{ maxHeight: 260, overflow: 'auto', p: 0 }}>
    {items.map((item, index) => <ListItemButton key={item.id} component="button" type="button"
      ref={element => { buttons.current[index] = element; }} role="option" aria-selected={item.selected}
      aria-disabled={disabled || busy || undefined} aria-label={item.name} disabled={disabled} selected={item.selected}
      onKeyDown={event => navigate(event, index)} onClick={() => { if (!disabled && !busy) onChoose(item.id); }}
      sx={{ width: '100%', gap: 1, '&.Mui-focusVisible': { outline: '2px solid', outlineColor: 'primary.main', outlineOffset: -2 } }}>
      {item.thumbnailUrl ? <Box component="img" src={item.thumbnailUrl} alt="" sx={{ width: 40, height: 40, objectFit: 'contain', bgcolor: THUMBNAIL_BACKDROP }} />
        : <Box aria-hidden sx={{ width: 40, height: 40, flexShrink: 0, bgcolor: 'action.hover' }} />}
      <Typography variant="body2">{item.name}</Typography>
      {item.selected && <Typography variant="caption">Current</Typography>}
    </ListItemButton>)}
  </List>;
}
