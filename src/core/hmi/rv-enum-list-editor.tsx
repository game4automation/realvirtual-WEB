// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Box, Button, IconButton } from '@mui/material';
import { DeleteOutline } from '@mui/icons-material';
import type { FieldDescriptor } from '../engine/rv-component-registry';
import type { RVViewer } from '../rv-viewer';
import { jsonDocumentId } from './json-editor/rv-json-field-context';
import { useStructuredDraft, watchStructuredDraftDocument, type StructuredFieldOrigin } from './json-editor/RvStructuredField';
import { AddActionButton } from './rv-add-action-button';
import { EnumEditor } from './rv-field-editors';
import type { FieldEditResult } from './rv-field-renderer-types';
import { InspectorRow } from './rv-inspector-row';
import { FS, ICON_SIZE } from './shared-sx';

export type EnumListEditorProps = NonNullable<FieldDescriptor['enumItems']> & {
  label: string;
  value: unknown;
  describedBy?: string;
  documentKey: object;
  fieldKey: string;
  viewer: RVViewer | null;
  confirmation?: (discard: () => void, candidate: string) => ReactNode;
  onChange(next: string[]): unknown;
};

/** Keep drafts across inspector selections, and retire them with their document. */
export function EnumListEditor(props: EnumListEditorProps) {
  const { documentKey, fieldKey, viewer } = props;
  useEffect(() => {
    watchStructuredDraftDocument(documentKey, viewer ?? documentKey, viewer?.documentOpenId, release => {
      const offs = ['model-cleared', 'model-loaded'].map(event => viewer?.on(event, release));
      return () => { for (const off of offs) off?.(); };
    });
  }, [documentKey, viewer, viewer?.documentOpenId]);
  return <ListDraft key={`${jsonDocumentId(documentKey)}:${fieldKey}`} {...props} />;
}

function ListDraft({ value, options, minItems, maxItems = Infinity, uniqueItems, label, describedBy,
  documentKey, fieldKey, onChange, confirmation }: EnumListEditorProps) {
  const origin: StructuredFieldOrigin = {
    documentKey, fieldKey,
    async commit(next) {
      const result = await onChange(next as string[]) as FieldEditResult;
      if (result === false) throw new Error('The field edit was refused.');
      if (result && typeof result === 'object') {
        if (result.confirmRequired) return 'pending' as const;
        if (!result.ok) throw new Error(result.reason ?? 'The field edit was refused.');
        await result.done;
      }
    },
  };
  const draft = useStructuredDraft(origin, JSON.stringify(value ?? null));
  const [kept, setKept] = useState<string>();
  const conflict = draft.conflict && kept !== draft.baseline;
  const disabled = draft.busy || conflict || !!confirmation;
  const raw: unknown = JSON.parse(draft.text);
  const rows: unknown[] = Array.isArray(raw) ? raw : [];
  const allowed = (item: unknown): item is string => typeof item === 'string' && options.includes(item);
  const valid = (list: unknown[]): list is string[] => list.length >= minItems && list.length <= maxItems
    && list.every(allowed) && (!uniqueItems || new Set(list).size === list.length);
  const nextChoice = options.find(option => !uniqueItems || !rows.includes(option));
  const root = useRef<HTMLDivElement>(null);
  const add = useRef<HTMLButtonElement>(null);
  const focusAt = useRef<number | null>(null);
  const errorId = useId();
  useLayoutEffect(() => {
    if (disabled || focusAt.current === null) return;
    const next = root.current?.querySelectorAll<HTMLElement>('[role="combobox"]')[focusAt.current];
    (next ?? add.current)?.focus();
    focusAt.current = null;
  });
  const edit = (next: unknown[], focus: number) => {
    if (disabled) return;
    focusAt.current = focus;
    const text = JSON.stringify(next);
    draft.change(text);
    if (valid(next)) draft.apply(text, next);
  };
  const discard = () => {
    focusAt.current = 0;
    setKept(undefined);
    draft.reload();
  };

  return <Box ref={root} role="group" aria-label={label} aria-busy={draft.busy}
    sx={{ width: '100%', minWidth: 0, fontSize: FS.label, overflowWrap: 'anywhere' }}>
    {draft.busy && <div role="status">Applying...</div>}
    {raw !== null && !Array.isArray(raw) && <div role="alert">Expected a list. Stored value is {draft.text}.</div>}
    {rows.length < minItems && <div role="alert">Choose at least {minItems} values.</div>}
    {rows.length > maxItems && <div role="alert">Choose at most {maxItems} values.</div>}
    {rows.map((entry, index) => {
      const name = `${label} ${index + 1}`;
      const duplicate = (choice: string) => uniqueItems && rows.some((item, i) => i !== index && item === choice);
      const error = !allowed(entry) ? 'Choose an allowed value.' : duplicate(entry) ? 'Choose a distinct value.' : undefined;
      // Invalid JSON scalars must be replaceable even if their text is an allowed string.
      let current = typeof entry === 'string' ? entry : JSON.stringify(entry);
      if (typeof entry !== 'string') while (options.includes(current)) current = `Invalid (${current})`;
      const choices = options.includes(current) ? [...options] : [current, ...options];
      const message = `${errorId}-${index}`;
      return <InspectorRow key={index} label={name} fullWidthField trailing={
        <IconButton aria-label={`Remove ${name}`} size="small" disabled={disabled || rows.length <= minItems}
          onClick={() => edit(rows.filter((_, i) => i !== index), Math.max(0, index - 1))}>
          <DeleteOutline sx={{ fontSize: ICON_SIZE.sm }} />
        </IconButton>
      }>
        <Box sx={{ width: '100%' }}>
          <EnumEditor value={current} options={choices} ariaLabel={name} disabled={disabled} displayEmpty
            describedBy={[describedBy, error && message].filter(Boolean).join(' ') || undefined}
            disabledOptions={choices.filter(choice => !options.includes(choice) || duplicate(choice))}
            onChange={choice => edit(rows.map((item, i) => i === index ? choice : item), index)} />
          {error && <div role="alert" id={message}>{error}</div>}
        </Box>
      </InspectorRow>;
    })}
    <AddActionButton ref={add} label={`Add ${label}`} disabled={disabled || rows.length >= maxItems || nextChoice === undefined}
      onClick={() => { if (nextChoice !== undefined) edit([...rows, nextChoice], rows.length); }} />
    {draft.refusal && <div role="alert">{draft.refusal}</div>}
    {confirmation ? confirmation(discard, draft.text) : conflict ? <div role="alert">Value changed elsewhere.
      <Button size="small" onClick={() => {
        focusAt.current = 0;
        setKept(draft.baseline);
        if (valid(rows)) draft.apply(draft.text, rows);
      }}>Keep draft</Button>
      <Button size="small" onClick={discard}>Take new value</Button>
    </div> : draft.text !== draft.baseline && !draft.busy && <>
      {draft.refusal && valid(rows) && <Button size="small" onClick={() => draft.apply(draft.text, rows)}>Retry</Button>}
      <Button size="small" onClick={discard}>Discard</Button>
    </>}
  </Box>;
}
