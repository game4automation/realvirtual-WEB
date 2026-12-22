// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { useLayoutEffect, useRef } from 'react';
import { Box, Button, IconButton } from '@mui/material';
import { ArrowDownward, ArrowUpward, DeleteOutline } from '@mui/icons-material';
import { DraftTextEditor, useStructuredDraft, type StructuredFieldOrigin } from './RvStructuredField';
import { FS, ICON_SIZE } from '../shared-sx';
import { AddActionButton } from '../rv-add-action-button';

/** Shared keyboard-operable string list with local validation and explicit apply. */
export function RvStringListField({ origin, value, label, maxItems, suggestions, validate }: {
  origin: StructuredFieldOrigin; value: unknown; label: string; maxItems: number;
  suggestions: readonly string[]; validate(text: string): string | undefined;
}) {
  const stored = JSON.stringify(value ?? []);
  const draft = useStructuredDraft(origin, stored);
  const root = useRef<HTMLDivElement>(null);
  const add = useRef<HTMLButtonElement>(null);
  const focusAt = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (focusAt.current === null) return;
    const input = root.current?.querySelectorAll('input')[focusAt.current];
    (input ?? add.current)?.focus();
    focusAt.current = null;
  });
  const raw: unknown = JSON.parse(draft.text);
  const validList = Array.isArray(raw) && raw.every(item => typeof item === 'string');
  const rows: string[] = Array.isArray(raw) ? raw.map(item => typeof item === 'string' ? item : JSON.stringify(item)) : [];
  const errors = rows.map(validate);
  const limit = rows.length > maxItems ? `At most ${maxItems} paths are allowed.` : undefined;
  const change = (next: string[]) => draft.change(JSON.stringify(next));
  const move = (index: number, step: number) => {
    focusAt.current = index + step;
    const next = [...rows]; [next[index], next[index + step]] = [next[index + step], next[index]]; change(next);
  };
  return <Box aria-busy={draft.busy} aria-label={`${label} field`} ref={root} sx={{
    width: '100%', minWidth: 0, display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 0.5, px: 1,
    boxSizing: 'border-box', fontSize: FS.label, overflowWrap: 'anywhere',
    '& .MuiButton-root': { fontSize: FS.label, textTransform: 'none', minWidth: 0, minHeight: 24, px: 0.5, whiteSpace: 'nowrap' },
    '& .MuiIconButton-root': { width: 22, height: 22, p: 0, flexShrink: 0, fontSize: ICON_SIZE.sm },
  }}>
    {draft.busy && <div role="status">Applying...</div>}
    {!validList && <div role="alert">Stored value is not a string list: {stored}</div>}
    {rows.map((path, index) => <Box key={index} sx={{ display: 'flex', gap: 0.5, alignItems: 'start' }}>
      <DraftTextEditor disabled={draft.busy} label={`${label} ${index + 1}`} value={path} onChange={next => change(rows.map((item, i) => i === index ? next : item))}
        error={errors[index]} suggestions={suggestions} />
      <IconButton size="small" aria-label={`Move path ${index + 1} up`} disabled={draft.busy || index === 0} onClick={() => move(index, -1)}><ArrowUpward fontSize="inherit" /></IconButton>
      <IconButton size="small" aria-label={`Move path ${index + 1} down`} disabled={draft.busy || index === rows.length - 1} onClick={() => move(index, 1)}><ArrowDownward fontSize="inherit" /></IconButton>
      <IconButton size="small" aria-label={`Remove path ${index + 1}`} disabled={draft.busy} onClick={() => { focusAt.current = Math.max(0, index - 1); change(rows.filter((_, i) => i !== index)); }}><DeleteOutline fontSize="inherit" /></IconButton>
    </Box>)}
    <AddActionButton ref={add} label="Add path" disabled={draft.busy || rows.length >= maxItems} onClick={() => { focusAt.current = rows.length; change([...rows, '']); }} />
    {limit && <div role="alert">{limit}</div>}
    {draft.conflict && <div role="alert">The stored value changed while you were editing.
      <Button disabled={draft.busy} onClick={draft.reload}>Reload</Button>
    </div>}
    {draft.refusal && <div role="alert">{draft.refusal}</div>}
    <Button size="small" sx={{ justifySelf: 'end' }} disabled={draft.busy || !!limit || errors.some(Boolean) || !validList} onClick={() => {
      draft.apply(draft.text, rows);
    }}>Apply {label}</Button>
  </Box>;
}
