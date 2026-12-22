// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { useDeferredValue, useEffect, useId, useRef, useState } from 'react';
import { Box, Button, Popover, TextField, Typography } from '@mui/material';
import { SlotMenuRow } from './slot-menu-row';
import { ambiguousReason, type ReferenceCandidate } from './rv-reference-field';
import { FS, INK_LOW } from './shared-sx';

/** APG combobox: focus remains in the input; options have instance-local ids. */
export function ReferenceSearchPopover({ anchor, candidates, title, nodeTarget, onPick, onClose }: {
  anchor: HTMLElement; candidates: readonly ReferenceCandidate[]; title: string; nodeTarget: boolean;
  onPick: (candidate: ReferenceCandidate) => void; onClose: () => void;
}) {
  const [query, setQuery] = useState('');
  const deferred = useDeferredValue(query).trim().toLowerCase();
  const [active, setActive] = useState(0);
  const [allNodes, setAllNodes] = useState(false);
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const rows = candidates.filter(c => !deferred || `${c.label} ${c.path} ${c.componentType}`.toLowerCase().includes(deferred));
  const index = Math.min(active, Math.max(0, rows.length - 1));
  const selectable = candidates.filter(c => !c.ambiguous && !c.disabledReason);
  const single = selectable.length === 1 ? selectable[0] : null;
  useEffect(() => { input.current?.focus(); }, []);
  useEffect(() => { document.getElementById(`${id}-${index}`)?.scrollIntoView?.({ block: 'nearest' }); }, [id, index]);
  const close = () => {
    onClose();
    // Let React remove the modal focus trap before returning to the opener.
    queueMicrotask(() => { if (anchor.isConnected) anchor.focus(); });
  };
  const pick = (candidate: ReferenceCandidate | undefined) => {
    if (!candidate || candidate.ambiguous || candidate.disabledReason) return;
    onPick(candidate); close();
  };
  return <Popover open anchorEl={anchor} onClose={close} disableRestoreFocus
    anchorOrigin={{ vertical: 'bottom', horizontal: 'left' }} transformOrigin={{ vertical: 'top', horizontal: 'left' }}>
    <Box sx={{ width: 320, maxWidth: '90vw', p: 1 }}>
      <TextField autoFocus inputRef={input} fullWidth size="small" value={query} placeholder={title}
        onChange={event => { setQuery(event.target.value); setActive(0); }}
        onKeyDown={event => {
          if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); }
          else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
            event.preventDefault();
            setActive(event.key === 'Home' ? 0 : event.key === 'End' ? Math.max(0, rows.length - 1)
              : Math.max(0, Math.min(rows.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1))));
          } else if (event.key === 'Enter') { event.preventDefault(); pick(rows[index]); }
        }}
        slotProps={{ htmlInput: { role: 'combobox', 'aria-label': title, 'aria-expanded': true,
          'aria-controls': `${id}-list`, 'aria-autocomplete': 'list',
          'aria-activedescendant': rows.length ? `${id}-${index}` : undefined } }}
        sx={{ '& input': { fontSize: FS.body } }} />
      <Box id={`${id}-list`} role="listbox" aria-label={title} sx={{ maxHeight: 280, overflow: 'auto', mt: 0.5 }}>
        {rows.map((candidate, i) => <SlotMenuRow key={`${candidate.path}:${candidate.componentType}`}
          label={single === candidate ? `Use ${candidate.label}` : candidate.label}
          secondary={candidate.disabledReason ?? (candidate.ambiguous ? ambiguousReason(candidate) : candidate.path)}
          disabled={!!candidate.ambiguous || !!candidate.disabledReason} active={i === index} onClick={() => pick(candidate)}
          attrs={{ id: `${id}-${i}`, 'data-value': candidate.path, role: 'option', tabIndex: -1, 'aria-selected': i === index,
            title: candidate.disabledReason ?? (candidate.ambiguous ? ambiguousReason(candidate) : candidate.path) }} />)}
      </Box>
      {rows.length === 0 && <Typography role="status" sx={{ fontSize: FS.label, color: INK_LOW }}>No matching targets</Typography>}
      {nodeTarget && !allNodes && <Button size="small" onClick={() => { setAllNodes(true); setQuery(''); setActive(0); input.current?.focus(); }}>All nodes…</Button>}
    </Box>
  </Popover>;
}
