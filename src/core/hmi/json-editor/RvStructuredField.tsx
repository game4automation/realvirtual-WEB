// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Box, Button, IconButton, ToggleButton, ToggleButtonGroup, Tooltip } from '@mui/material';
import { Add, Close } from '@mui/icons-material';
import { BooleanEditor, EnumEditor, NumberEditor, StringEditor } from '../rv-field-editors';
import { InspectorRow } from '../rv-inspector-row';
import { FS, ICON_SIZE } from '../shared-sx';
import { INSPECTOR_DOT_GUTTER, INSPECTOR_ROW_GAP } from '../layout-constants';
import { isCompleteDecimal, parseDecimal } from '../rv-number-format';
import { canShowObjectTable, JsonObjectTable } from './RvJsonObjectTable';
import { RvJsonEditor, type JsonCommitResult, type RvJsonEditorHandle } from './RvJsonEditor';
import type { JsonFieldContext, JsonRuleIssue } from './rv-json-field-context';
import { getActiveEditTarget, subscribeEditTarget } from '../rv-edit-target';
import { isJsonEditorEnabled } from '../../engine/rv-dev-load-flags';
import { useTouchDevice } from '../../../hooks/use-mobile-layout';

interface Draft { text: string; baseline: string; stored: string; conflict: boolean; busy: boolean; refusal?: string }
interface DraftField { state: Draft; listeners: Set<() => void> }
const drafts = new WeakMap<object, Map<string, DraftField>>();
const lifetimes = new WeakMap<object, { released: boolean; listeners: Set<() => void> }>();
const releasedReason = 'Not applied — The original document was released.';
let watchedDocument: object | undefined;
let watchedOwner: object | undefined;
let watchedRevision: unknown;
let unwatchDocument: (() => void) | undefined;

function releaseDocument() {
  if (watchedDocument) {
    const lifetime = documentLifetime(watchedDocument);
    lifetime.released = true;
    const fields = drafts.get(watchedDocument);
    drafts.delete(watchedDocument);
    for (const listener of lifetime.listeners) listener();
    lifetime.listeners.clear();
    for (const field of fields?.values() ?? []) {
      if (field.state.busy) {
        field.state = { ...field.state, busy: false, refusal: releasedReason };
        for (const listener of field.listeners) listener();
      }
    }
  }
  watchedDocument = undefined;
  watchedOwner = undefined;
  watchedRevision = undefined;
  unwatchDocument?.();
  unwatchDocument = undefined;
}

function documentLifetime(documentKey: object) {
  let lifetime = lifetimes.get(documentKey);
  if (!lifetime) { lifetime = { released: false, listeners: new Set() }; lifetimes.set(documentKey, lifetime); }
  return lifetime;
}

/** Apply queues share the draft owner's explicit document cancellation boundary. */
export function subscribeStructuredDraftDocumentRelease(documentKey: object, listener: () => void): () => void {
  const lifetime = documentLifetime(documentKey);
  if (lifetime.released) listener();
  else lifetime.listeners.add(listener);
  return () => { lifetime.listeners.delete(listener); };
}

subscribeEditTarget(() => {
  const active = getActiveEditTarget();
  if ((active.documentKey ?? active) !== watchedDocument) releaseDocument();
});

/** The document lifetime outlasts individual inspector selections and editor mounts. */
export function watchStructuredDraftDocument(documentKey: object, owner: object, revision: unknown,
  subscribeRelease: (release: () => void) => () => void) {
  if (watchedDocument === documentKey && watchedOwner === owner && watchedRevision === revision) return;
  releaseDocument();
  watchedDocument = documentKey;
  watchedOwner = owner;
  watchedRevision = revision;
  if (documentLifetime(documentKey).released) lifetimes.delete(documentKey);
  documentLifetime(documentKey);
  unwatchDocument = subscribeRelease(releaseDocument);
}

/** Test seam: counts only unsaved texts belonging to this document. */
export function structuredDraftCount(documentKey: object): number {
  return [...drafts.get(documentKey)?.values() ?? []].filter(({ state }) => state.busy || state.text !== state.baseline).length;
}

/** Test seam: the actual retained entries, including clean fields. */
export function structuredDraftEntryCount(documentKey: object): number {
  return drafts.get(documentKey)?.size ?? 0;
}

export interface StructuredFieldOrigin {
  documentKey: object;
  fieldKey: string;
  /** A pending confirmation leaves the candidate dirty until the stored value changes or the user cancels. */
  commit(value: unknown): string | undefined | Promise<void | 'pending'>;
  /** Read the actual document projection after a write, including intervening undo. */
  read?(): string | undefined;
}

/** Session-local drafts follow their document and field, including plain-text fallbacks. */
export function useStructuredDraft(origin: StructuredFieldOrigin, value: string) {
  const observed = origin.read?.() ?? value;
  const field = useMemo(() => {
    let fields = drafts.get(origin.documentKey);
    if (!fields) { fields = new Map(); drafts.set(origin.documentKey, fields); }
    let entry = fields.get(origin.fieldKey);
    if (!entry) {
      entry = { state: { text: observed, baseline: observed, stored: observed, conflict: false, busy: false }, listeners: new Set() };
      fields.set(origin.fieldKey, entry);
    }
    return entry;
  }, [origin.documentKey, origin.fieldKey]);
  const forget = () => {
    const fields = drafts.get(origin.documentKey);
    if (fields?.get(origin.fieldKey) !== field) return;
    fields.delete(origin.fieldKey);
    if (!fields.size) drafts.delete(origin.documentKey);
  };
  const publish = (next: Draft) => {
    field.state = next;
    if (!next.busy && next.text === next.baseline) forget();
    else if (watchedDocument === origin.documentKey && !documentLifetime(origin.documentKey).released) {
      let fields = drafts.get(origin.documentKey);
      if (!fields) { fields = new Map(); drafts.set(origin.documentKey, fields); }
      fields.set(origin.fieldKey, field);
    }
    for (const listener of field.listeners) listener();
  };
  const state = useSyncExternalStore(listener => {
    field.listeners.add(listener);
    return () => {
      field.listeners.delete(listener);
      if (!field.listeners.size && !field.state.busy && field.state.text === field.state.baseline) forget();
    };
  }, () => field.state);
  useLayoutEffect(() => {
    const previous = field.state;
    if (observed === previous.stored) return;
    const dirty = previous.text !== previous.baseline;
    publish(previous.busy ? { ...previous, stored: observed } : { ...previous, stored: observed, baseline: observed,
      text: dirty ? previous.text : observed, conflict: dirty && previous.text !== observed,
      refusal: previous.text === observed ? undefined : previous.refusal });
  }, [field, observed]);
  const change = (text: string) => {
    const previous = field.state;
    if (previous.busy) return;
    publish({ ...previous, text, refusal: undefined, conflict: previous.conflict && text !== previous.baseline });
  };
  const apply = (text: string, next: unknown): JsonCommitResult => {
    const previous = field.state;
    if (previous.busy || text === previous.baseline) return { applied: false, messages: [] };
    const lifetime = documentLifetime(origin.documentKey);
    if (lifetime.released) {
      publish({ ...previous, refusal: releasedReason });
      return { applied: false, messages: [releasedReason] };
    }
    publish({ ...previous, busy: true, refusal: undefined });
    const finish = (refusal?: string, pending = false) => {
      // Released documents stay released, even when an old callback settles later.
      if (lifetime.released || drafts.get(origin.documentKey)?.get(origin.fieldKey) !== field) return;
      const current = field.state;
      const actual = origin.read?.() ?? (refusal || pending ? current.stored : text);
      const keep = !!refusal || pending;
      publish({ ...current, busy: false, baseline: actual, refusal: actual === current.text ? undefined : refusal,
        text: keep ? current.text : actual, conflict: keep && actual !== previous.baseline && current.text !== actual });
    };
    const refused = (error: unknown) => `Not applied — ${error instanceof Error ? error.message : String(error)}`;
    try {
      const result = origin.commit(next);
      if (typeof result === 'string') { finish(result); return { applied: false, messages: [result] }; }
      const done = Promise.resolve(result).then(outcome => { finish(undefined, outcome === 'pending'); },
        error => { finish(refused(error)); throw error; });
      // Button and keyboard callers need no separate promise consumer.
      void done.catch(() => {});
      return { applied: true, messages: [], done };
    } catch (error) {
      const reason = refused(error);
      finish(reason);
      return { applied: false, messages: [reason] };
    }
  };
  return { ...state, change, reload: () => change(field.state.baseline), apply };
}

/** Standard StringEditor with every keystroke owned by the surrounding field draft. */
export function DraftTextEditor({ value, label, onChange, error, multiline = false, suggestions, disabled }: {
  value: string; label: string; onChange(text: string): void; error?: string;
  multiline?: boolean; suggestions?: readonly string[]; disabled?: boolean;
}) {
  return <Box sx={{ width: '100%', minWidth: 0 }} onChange={event => {
    // StringEditor commits on blur; bubbling input changes keep the complete draft
    // in the shared owner before a view switch, external update or unmount.
    const input = event.target as HTMLInputElement | HTMLTextAreaElement;
    if (!disabled && typeof input.value === 'string') onChange(input.value);
  }}>
    <StringEditor disabled={disabled} value={value} ariaLabel={label} onChange={() => {}} multiline={multiline}
      suggestions={suggestions} validate={error ? () => error : undefined} />
  </Box>;
}

export interface StructuredJsonFieldProps {
  origin: StructuredFieldOrigin;
  value: string;
  context: JsonFieldContext;
  label: string;
  objectFields?: boolean;
  issues(text: string): JsonRuleIssue[];
  summary(value: unknown): string;
}

/** One text draft backs both the scalar projection and the shared JSON editor. */
export function StructuredJsonField(props: StructuredJsonFieldProps) {
  const { origin, value, context, label, objectFields, issues, summary } = props;
  const draft = useStructuredDraft(origin, value);
  const [view, setView] = useState(objectFields ? 'fields' : 'json');
  const touch = useTouchDevice();
  const [enabled] = useState(isJsonEditorEnabled);
  const [failed, setFailed] = useState(false);
  const [name, setName] = useState('');
  const [kind, setKind] = useState('string');
  const fieldsRoot = useRef<HTMLDivElement>(null);
  const focusName = useRef(false);
  useLayoutEffect(() => {
    if (!focusName.current) return;
    fieldsRoot.current?.querySelector<HTMLInputElement>('input[aria-label="New value name"]')?.focus();
    focusName.current = false;
  });
  const tokens = useRef(new Map<string, string>());
  if (draft.text === draft.baseline) tokens.current.clear();
  const mounted = useRef(true);
  const editor = useRef<RvJsonEditorHandle | null>(null);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    const model = editor.current?.model;
    if (!model || model.isDisposed() || model.getValue() === draft.text) return;
    model.pushStackElement();
    model.pushEditOperations([], [{ range: model.getFullModelRange(), text: draft.text }], () => null);
    model.pushStackElement();
  }, [draft.text]);
  // Monaco may finish a deferred blur after the view has changed.
  const viewRef = useRef(view); viewRef.current = view;
  const lastObject = useRef<Record<string, unknown>>({});
  let parsed: unknown;
  try { parsed = JSON.parse(draft.text); } catch { /* Keep the last field projection beside syntax errors. */ }
  if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) lastObject.current = parsed as Record<string, unknown>;
  else if (tokens.current.size === 0) lastObject.current = {};
  const findings = issues(draft.text);
  const error = findings.find(issue => issue.severity === 'error')?.message;
  const change = (text: string) => {
    if (draft.busy || text === draft.text) return;
    draft.change(text);
  };
  const changeJson = (text: string) => {
    if (draft.busy) return;
    if (text !== draft.text) tokens.current.clear();
    change(text);
  };
  const apply = (text: string): JsonCommitResult => {
    const found = issues(text);
    const blocking = found.filter(issue => issue.severity === 'error');
    if (blocking.length) return { applied: false, messages: blocking.map(issue => issue.message) };
    if (!mounted.current) return { applied: false, messages: [] };
    const result = draft.apply(text, text);
    return result.applied ? { ...result, messages: found.map(issue => issue.message) } : result;
  };
  const update = (key: string, raw: string) => {
    if (draft.busy) return;
    tokens.current.set(key, raw);
    const entries = Object.entries(lastObject.current);
    if (!entries.some(([name]) => name === key)) entries.push([key, null]);
    change(`{${entries.map(([name, item]) => `${JSON.stringify(name)}:${tokens.current.get(name) ?? JSON.stringify(item)}`).join(',')}}`);
  };
  const remove = (key: string) => {
    if (draft.busy) return;
    focusName.current = true;
    tokens.current.delete(key);
    const entries = Object.entries(lastObject.current).filter(([name]) => name !== key);
    change(`{${entries.map(([name, item]) => `${JSON.stringify(name)}:${tokens.current.get(name) ?? JSON.stringify(item)}`).join(',')}}`);
  };
  // The field's findings list owns validation messages in both views, including the fallback.
  const fallback = <DraftTextEditor disabled={draft.busy} value={draft.text} label={`${label} (JSON)`} multiline onChange={changeJson} />;
  const jsonContext = useMemo(() => ({ ...context, validate: issues }), [context, issues]);
  // RvJsonEditor owns Monaco's model lifecycle; the parent owns the fallback and scalar draft.
  // Keep the JSON view mounted while showing fields so its undo stack survives view switches.
  const [opened, setOpened] = useState(!objectFields);
  // This owner retains dirty texts for both views; Monaco needs no second draft copy.
  return <Box aria-busy={draft.busy} aria-label={`${label} field`} sx={{
    width: '100%', minWidth: 0, display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 0.5,
    fontSize: FS.label, overflowWrap: 'anywhere',
    '& .MuiButton-root': { fontSize: FS.label, textTransform: 'none', minWidth: 0, minHeight: 24, px: 0.5, whiteSpace: 'nowrap' },
  }}
    onKeyDown={event => {
      if (draft.busy) return;
      if (event.key === 'Escape' && draft.conflict) { event.preventDefault(); changeJson(draft.baseline); }
      if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') { event.preventDefault(); apply(draft.text); }
    }}>
    {draft.busy && <div role="status">Applying...</div>}
    {objectFields && <ToggleButtonGroup role="group" aria-label={`${label} view`} exclusive value={view} size="small" sx={{
      justifySelf: 'end', mr: 1, height: 22,
      '& .MuiToggleButton-root': { fontSize: FS.label, lineHeight: 1, px: 0.6, py: 0, minWidth: 0, textTransform: 'none' },
    }}>
      <ToggleButton value="fields" disabled={draft.busy} aria-pressed={view === 'fields'} onClick={event => { event.currentTarget.focus(); setView('fields'); }}>Fields</ToggleButton>
      <ToggleButton value="json" disabled={draft.busy} aria-pressed={view === 'json'} onClick={event => { event.currentTarget.focus(); setOpened(true); setView('json'); }}>JSON</ToggleButton>
    </ToggleButtonGroup>}
    {/* The nested rows live inside the value column of the Data row, so the inspector's absolute
        label width (sized for the whole panel) would leave their values a sliver; a share of
        this narrower block keeps keys readable and gives the values the larger part. */}
    {objectFields && <Box ref={fieldsRoot} hidden={view !== 'fields'} sx={{
      '--rv-inspector-label-col': 'minmax(0, 30%)',
      // Text and number values start at the same x: the text editor keeps MUI's wider default padding,
      // the number editor the inspector's compact one.
      '& input.MuiOutlinedInput-input': { paddingLeft: '6px', paddingRight: '6px' },
    }}>
      {Object.keys(lastObject.current).map(key => {
        const value = lastObject.current[key];
        const removeButton = <Tooltip title="Remove"><span><IconButton size="small" disabled={draft.busy}
          aria-label={`Remove ${key}`} onClick={() => remove(key)}><Close sx={{ fontSize: ICON_SIZE.sm }} /></IconButton></span></Tooltip>;
        // A table needs the whole width: the key and its remove icon sit on a line above it.
        if (Array.isArray(value) && canShowObjectTable(value)) return <Box key={key} data-json-table-block={key}
          sx={{ px: 1, pl: `${INSPECTOR_DOT_GUTTER + INSPECTOR_ROW_GAP + 8}px`, minWidth: 0 }}>
          <Box sx={{ display: 'flex', alignItems: 'center', minHeight: 22 }}>
            <Box component="span" title={key} sx={{ flex: 1, minWidth: 0, fontSize: FS.micro, overflow: 'hidden', textOverflow: 'ellipsis' }}>{key}</Box>
            {removeButton}
          </Box>
          <JsonProjectedValue fieldKey={key} label={`${label}.${key}`} value={value}
            summary={summary} disabled={draft.busy} onChange={raw => update(key, raw)} />
        </Box>;
        return <InspectorRow key={key} label={key} labelTitle={key} dense minHeight={22} fullWidthField
          trailing={removeButton}>
          <Box sx={{ minWidth: 0, width: '100%' }}>
            <JsonProjectedValue fieldKey={key} label={`${label}.${key}`} value={lastObject.current[key]}
              summary={summary} disabled={draft.busy} onChange={raw => update(key, raw)} />
          </Box>
        </InspectorRow>;
      })}
      <InspectorRow label="Name" dense minHeight={22} fullWidthField>
        <DraftTextEditor disabled={draft.busy} value={name} label="New value name" onChange={setName} />
      </InspectorRow>
      <InspectorRow label="Type" dense minHeight={22} fullWidthField>
        <EnumEditor disabled={draft.busy} value={kind} ariaLabel="New value type" onChange={setKind} options={['string', 'number', 'boolean', 'null']} />
      </InspectorRow>
      <Box sx={{ display: 'flex', justifyContent: 'flex-end', mt: 0.5, px: 1 }}>
        <Button size="small" startIcon={<Add fontSize="small" />} disabled={draft.busy || !name || Object.hasOwn(lastObject.current, name)} onClick={() => {
          update(name, kind === 'string' ? '""' : kind === 'number' ? '0' : kind === 'boolean' ? 'false' : 'null');
          setName('');
        }}>Add value</Button>
      </Box>
    </Box>}
    {opened && <div hidden={view !== 'json'}>
      {touch || !enabled || failed ? fallback : <RvJsonEditor readOnly={draft.busy} context={jsonContext} value={draft.baseline} initialText={draft.text} handleRef={editor} ownsDraft={false}
        onTextChange={changeJson} onLoadError={() => setFailed(true)} fallback={fallback}
        onCommit={text => viewRef.current === 'json' && mounted.current ? apply(text) : { applied: false, messages: [] }}
        testId={`rv-${label.toLowerCase()}-json-editor`} ariaLabel={`${label} (JSON)`} alertLabel={`${label} validation`} expandTitle={`${label} (JSON)`} />}
    </div>}
    {draft.conflict && <div role="alert">The stored value changed while you were editing. Apply overwrites it; Reload discards the draft.
      <Button disabled={draft.busy} onClick={() => changeJson(draft.baseline)}>Reload</Button>
    </div>}
    {findings.length > 0 && <ul role="alert" aria-label={`${label} validation`}>{findings.map((issue, i) => <li key={i}>{issue.message}</li>)}</ul>}
    {draft.refusal && <div role="alert">{draft.refusal}</div>}
    <Button size="small" sx={{ justifySelf: 'end', mr: 1 }} disabled={draft.busy || !!error} onClick={() => apply(draft.text)}>Apply {label}</Button>
  </Box>;
}

function JsonProjectedValue({ fieldKey, label, value, summary, onChange, disabled, tableCell = false }: {
  fieldKey?: string; label: string; value: unknown; summary(value: unknown): string;
  onChange(raw: string): void; disabled?: boolean; tableCell?: boolean;
}) {
  const kind = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
  const raw = JSON.stringify(value) ?? 'undefined';
  if (tableCell && value !== null && typeof value === 'object') return <span>{summary(value)} — Edit in JSON view</span>;
  if (tableCell && value === undefined && !['string', 'number', 'boolean'].includes(kind)) return null;
  if (fieldKey !== undefined && kind === 'array' && Array.isArray(value) && canShowObjectTable(value)) {
    return <JsonObjectTable fieldKey={fieldKey} label={label} value={value} disabled={disabled} onChange={onChange}
      renderCell={(cellLabel, cellValue, change) => <JsonProjectedValue tableCell label={cellLabel}
        value={cellValue} summary={summary} disabled={disabled} onChange={change} />} />;
  }
  return <Box sx={{ minWidth: 0, width: '100%' }}>
    {kind === 'boolean' ? <BooleanEditor disabled={disabled} value={value === true} ariaLabel={label} onChange={next => onChange(String(next))} />
      : kind === 'string' ? <JsonScalarDraft disabled={disabled} key="string" label={label} value={typeof value === 'string' ? value : ''} onChange={onChange} />
        : kind === 'number' ? <Box onChange={event => {
          const input = event.target as HTMLInputElement;
          if (disabled || typeof input.value !== 'string') return;
          if (!tableCell) { onChange(input.value); return; }
          const next = parseDecimal(input.value);
          if (isCompleteDecimal(input.value) && next !== null) onChange(String(next));
        }} sx={{ minWidth: 0, width: '100%' }}><NumberEditor disabled={disabled}
          value={typeof value === 'number' ? value : tableCell && value === undefined ? '' : raw} ariaLabel={label} liveCommit={false}
          validate={() => null} onChange={next => onChange(String(next))} /></Box>
          : <span>{summary(value)}{(kind === 'object' || kind === 'array') && ' — Edit in JSON view'}</span>}
  </Box>;
}

function JsonScalarDraft({ label, value, onChange, disabled }: { label: string; value: string | number; onChange(raw: string): void; disabled?: boolean }) {
  const [text, setText] = useState(String(value));
  const [previous, setPrevious] = useState(value);
  if (previous !== value) { setPrevious(value); setText(String(value)); }
  const numeric = typeof value === 'number';
  if (numeric) return <Box onChange={event => {
    const input = event.target as HTMLInputElement;
    if (typeof input.value === 'string') onChange(input.value);
  }}>
    <NumberEditor disabled={disabled} value={value} ariaLabel={label} liveCommit={false} validate={() => null}
      onChange={next => onChange(String(next))} />
  </Box>;
  return <DraftTextEditor disabled={disabled} value={text} label={label}
    onChange={next => { setText(next); onChange(JSON.stringify(next)); }} />;
}
