// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { useState } from 'react';
import { Box, Button } from '@mui/material';
import { AddActionButton } from './rv-add-action-button';
import { StringEditor } from './rv-field-editors';
import { getRawOdtDef } from '../engine/rv-component-registry';
import type { FieldRendererProps } from './rv-field-renderer-registry';

/** Field-neutral list editor; list and text limits come from the schema. */
export function TextListField(props: FieldRendererProps) {
  const rule = getRawOdtDef(props.componentType)?.properties?.[props.fieldName] as
    { maxItems?: number; items?: { minLength?: number; maxLength?: number } } | undefined;
  const rows = Array.isArray(props.value) ? props.value as string[] : [];
  const [draft, setDraft] = useState('');
  const valid = (text: string) => text.trim().length >= (rule?.items?.minLength ?? 0)
    && text.trim().length <= (rule?.items?.maxLength ?? Infinity);
  const move = (index: number, offset: number) => {
    const next = [...rows];
    [next[index], next[index + offset]] = [next[index + offset]!, next[index]!];
    props.onEdit?.(next);
  };
  return <Box>
    {rows.map((text, index) => <Box key={index}>
      <StringEditor ariaLabel={`Text ${index + 1}`} value={text} disabled={!props.onEdit}
        maxLength={rule?.items?.maxLength} validate={v => valid(v) ? null : 'Text length is outside the allowed range.'}
        onChange={v => { if (valid(v)) props.onEdit?.(rows.map((old, i) => i === index ? v.trim() : old)); }} />
      <Button disabled={!props.onEdit || index === 0} onClick={() => move(index, -1)} aria-label={`Move text ${index + 1} up`}>Up</Button>
      <Button disabled={!props.onEdit || index === rows.length - 1} onClick={() => move(index, 1)} aria-label={`Move text ${index + 1} down`}>Down</Button>
      <Button disabled={!props.onEdit} onClick={() => props.onEdit?.(rows.filter((_, i) => i !== index))} aria-label={`Remove text ${index + 1}`}>Remove</Button>
    </Box>)}
    <StringEditor ariaLabel="New text" value={draft} onChange={setDraft} commitOn="change" disabled={!props.onEdit}
      maxLength={rule?.items?.maxLength} />
    <AddActionButton label="Add text" disabled={!props.onEdit || !valid(draft) || rows.length >= (rule?.maxItems ?? Infinity)}
      onClick={() => { props.onEdit?.([...rows, draft.trim()]); setDraft(''); }} />
  </Box>;
}
