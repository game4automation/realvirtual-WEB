// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { HintIcon } from './rv-inspector-hint-icon';
/**
 * rv-struct-list-field-renderer.tsx — inspector editor for a field that holds a
 * LIST OF STRUCTS (plan-673 Phase 2).
 *
 * Without it such a field is not authorable in the browser at all. The generic
 * array editor in `rv-field-editors.tsx` offers no add, no remove and no
 * reorder — on an empty list it prints `[ ]` and there is no way to put anything
 * in it — and inside an entry every sub-field falls through to a text box: an
 * enum renders as free text, a Vector3 as `[object Object]`, and no unit or
 * bound reaches the input. A property that can only be set as raw text is not
 * finished.
 *
 * It is SCHEMA-DRIVEN, not hard-coded to one field: `getStructItemFields` reads
 * the item shape out of the rv-ODT `items.properties` of the field, so the
 * entry editors are the same number / enum / boolean / Vector3 / string editors
 * the component's own rows use, with the same units, bounds and choices. Any
 * future struct list gets a real editor by registering this renderer for its
 * `(componentType, fieldName)` — nothing else.
 *
 * Every mutation goes through the row commit callback, the same field-write path the
 * property inspector uses, so an edit lands in the SceneStore op log outside the
 * editor and in the AssetDocument inside, undoably, and survives a save.
 */

import { descriptorRejection } from './component-commands';
import { canonicalFieldNameOf } from '../engine/rv-component-schema-info';
import { lazy, useState, useSyncExternalStore, type ReactNode } from 'react';
import { listOpenerKinds, subscribePanelOpeners, getPanelOpenerVersion } from './panel-registry';
import { Box, Button, IconButton, Tooltip, Typography } from '@mui/material';
import { AddActionButton } from './rv-add-action-button';
import RemoveIcon from '@mui/icons-material/Remove';
import ContentCopyIcon from '@mui/icons-material/ContentCopy';
import ArrowUpwardIcon from '@mui/icons-material/ArrowUpward';
import ArrowDownwardIcon from '@mui/icons-material/ArrowDownward';
import type { FieldRendererProps } from './rv-field-renderer-registry';
import './rv-struct-list-field-descriptors';
import { ReferencePickerRow } from './ReferencePickerRow';
import { LazyPanelBoundary } from './LazyPanelBoundary';
import type { ReferenceTarget } from './rv-reference-field';
import { addressedForStoringDocument } from '../engine/rv-reference-live-writer';
import { SAVE_IDENTITY_PROBLEM_CODES, reportProblem } from './problems-store';
import { getFieldDescriptor, getRawOdtDef, getStructItemFields, isFieldDisplayReadonly, type FieldDescriptor } from '../engine/rv-component-registry';
import {
  convertMUDataValue, defaultMUDataValue, isMUDataType, isMUDataValue,
  MU_DATA_MAX_FIELDS, MU_DATA_MAX_TEXT_LENGTH,
} from '../engine/rv-mu-data-types';
import { BooleanEditor, EnumEditor, NumberEditor, StringEditor, Vector3Editor } from './rv-field-editors';
import { HexColorEditor } from './rv-hex-color-editor';
import { InspectorRow } from './rv-inspector-row';
import { muDataJsonIssues } from './mu-data-json-context';
import { DIVIDER, FS, ICON_SIZE, INK_LOW } from './shared-sx';

const HIT = 22;

// Non-signal lists must not load the signal-slot UI and its dependency tree.
const NestedSignalSlotRow = lazy(() => import('./rv-nested-signal-slot-row').then(module => ({ default: module.NestedSignalSlotRow })));

type Row = Record<string, unknown>;

function isStructRow(value: unknown): value is Row {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Contextual choices can be supplied by any struct-list registration. */
export interface StructCandidateContext {
  viewer: FieldRendererProps['viewer'];
  componentType: string;
  fieldName: string;
}
export type StructCandidates = (field: string, ctx: StructCandidateContext) => readonly string[] | undefined;
export interface StructListRendererProps extends FieldRendererProps {
  /** Registered presentation only; field semantics still come from the schema. */
  compact?: { summary: readonly string[]; columns: number };
  candidates?: StructCandidates;
  maxEntries?: number;
  uniqueNameField?: string;
  validateField?: (name: string, value: unknown, index: number, rows: readonly Row[]) => string | null;
  onValidationRefused?: (reason: string) => void;
  editNotice?: string;
  referenceTarget?: (name: string, index: number) => ReferenceTarget | undefined;
  fieldVisible?: (name: string, index: number) => boolean;
  /** Feature-owned command views; the shared list owns entry layout only. */
  rowActions?: (index: number) => ReactNode;
}

export const startLayoutCandidates: StructCandidates = (field, ctx) =>
  field === 'Group' ? (ctx.viewer?.groups?.getAll().map(group => group.name) ?? [])
    : field === 'Kind' ? listOpenerKinds() : undefined;

/** The value a fresh entry starts with, from the item schema's own defaults. */
export function defaultStructEntry(
  itemFields: Readonly<Record<string, FieldDescriptor>>, rows: readonly Row[] = [], uniqueNameField?: string,
): Row {
  const out: Row = {};
  for (const [name, desc] of Object.entries(itemFields)) {
    if (desc.default !== undefined) {
      out[name] = desc.default !== null && typeof desc.default === 'object'
        ? structuredClone(desc.default) : desc.default;
      continue;
    }
    // A sub-field without a declared default still needs a value, or the entry
    // would open with a row the editor cannot render.
    out[name] = desc.type === 'vector3' ? { x: 0, y: 0, z: 0 }
      : desc.type === 'componentRef' ? null
      : desc.type === 'number' ? 0
        : desc.type === 'boolean' ? false
          : '';
  }
  if (uniqueNameField) {
    const initial = String(out[uniqueNameField] ?? 'Field1');
    const prefix = initial.replace(/\d+$/, '');
    let n = 1;
    while (rows.some(row => isStructRow(row) && row[uniqueNameField] === `${prefix}${n}`)) n++;
    out[uniqueNameField] = `${prefix}${n}`;
  }
  for (const [name, desc] of Object.entries(itemFields)) {
    const type = desc.typeFrom ? out[desc.typeFrom] : undefined;
    if (isMUDataType(type) && desc.default !== null) out[name] = defaultMUDataValue(type);
  }
  return out;
}

/** Move `from` to `to` in a copy of `list`; out-of-range indices return the input. */
export function moveEntry<T>(list: readonly T[], from: number, to: number): T[] {
  if (from === to || from < 0 || to < 0 || from >= list.length || to >= list.length) return [...list];
  const next = [...list];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved);
  return next;
}

function SubEditor({ name, canonicalPath, desc, row, value, onChange, options: candidates, disabled, validate }: {
  options?: readonly string[];
  name: string;
  canonicalPath: string;
  desc: FieldDescriptor;
  row: Row;
  value: unknown;
  onChange: (v: unknown) => void;
  disabled: boolean;
  validate?: (value: unknown) => string | null;
}) {
  if (desc.typeFrom) {
    const type = row[desc.typeFrom];
    // Missing/unknown selectors never expose the descriptor's JSON as raw text.
    if (!isMUDataType(type)) return <Typography role="alert">Choose a valid {desc.typeFrom} first.</Typography>;
    const validateDefault = (next: unknown): string | null => isMUDataValue(type, next) ? validate?.(next) ?? null
      : type === 'Text' ? `Text must have at most ${MU_DATA_MAX_TEXT_LENGTH} characters.`
        : type === 'Int' ? 'Enter a whole number.'
          : type === 'Float' ? 'Enter a finite number.' : 'Choose a boolean value.';
    const unset = value == null;
    const error = unset ? null : validateDefault(value);
    return <Box sx={{ width: '100%', display: 'flex', alignItems: 'center', gap: 0.5, minWidth: 0 }}>
      <EnumEditor value={unset ? 'Unset' : 'Value'} options={['Unset', 'Value']}
        ariaLabel={`${name} state`} disabled={disabled}
        onChange={state => onChange(state === 'Unset' ? null : defaultMUDataValue(type))} />
      {error && <Typography role="alert" sx={{ fontSize: FS.micro, color: 'error.main' }}>
        {`Stored value ${typeof value === 'number' ? String(value) : JSON.stringify(value) ?? String(value)}: ${error}`}
      </Typography>}
      {!unset && (type === 'Text' ? <StringEditor value={String(value ?? '')} onChange={onChange}
        disabled={disabled} ariaLabel={name} maxLength={MU_DATA_MAX_TEXT_LENGTH} validate={validateDefault} />
        : type === 'Bool' ? <BooleanEditor value={value === true} onChange={onChange} disabled={disabled} ariaLabel={name} />
          : <NumberEditor value={typeof value === 'number' ? value : String(value)} onChange={onChange}
            disabled={disabled} ariaLabel={name} step={type === 'Int' ? 1 : undefined}
            liveCommit={false} validate={validateDefault} />)}
    </Box>;
  }
  if (candidates) {
    const current = String(value ?? '');
    const options = candidates.includes(current) ? [...candidates] : [current, ...candidates];
    return <EnumEditor value={current} onChange={onChange} options={options} disabled={disabled} ariaLabel={name} />;
  }
  if (desc.type === 'string' && desc.format === 'hex-color') {
    return <HexColorEditor value={String(value ?? desc.default ?? '')}
      onChange={onChange} disabled={disabled} ariaLabel={name} />;
  }
  switch (desc.type) {
    case 'number':
      return (
        <NumberEditor
          value={typeof value === 'number' ? value : 0}
          onChange={(v) => onChange(v)}
          unit={desc.unit}
          min={desc.min}
          max={desc.max}
          step={desc.step}
          integer={desc.integer}
          ariaLabel={name}
          disabled={disabled}
          validate={candidate => {
            const reason = descriptorRejection(desc, candidate);
            return reason ? `${name}: ${reason}` : validate?.(candidate) ?? null;
          }}
        />
      );
    case 'boolean':
      return <BooleanEditor value={value === true} onChange={(v) => onChange(v)} disabled={disabled} ariaLabel={name} />;
    case 'enum': {
      const options = desc.enumMap ? Object.keys(desc.enumMap) : [];
      const current = String(value ?? options[0] ?? '');
      const withCurrent = options.includes(current) ? options : [current, ...options];
      return <EnumEditor value={current} onChange={(v) => {
        if (!desc.enumValueType) { onChange(v); return; }
        const next = Number(v);
        if (options.includes(v) && Number.isFinite(next)
          && (desc.enumValueType !== 'integer' || Number.isInteger(next))) onChange(next);
      }} options={withCurrent} disabled={disabled} ariaLabel={name} />;
    }
    case 'vector3': {
      const v = (value ?? {}) as { x?: number; y?: number; z?: number };
      return (
        <Vector3Editor
          value={{ x: v.x ?? 0, y: v.y ?? 0, z: v.z ?? 0 }}
          onChange={(nv) => onChange(nv)}
        />
      );
    }
    default:
      return <StringEditor value={String(value ?? '')} onChange={(v) => onChange(v)}
        disabled={disabled} ariaLabel={name} validate={candidate => {
          const reason = descriptorRejection(desc, candidate);
          return reason ? `${canonicalPath}: ${reason}` : validate?.(candidate) ?? null;
        }} />;
  }
}

export function StructListRenderer({ value, fieldName, componentType, nodePath, viewer, onEdit, candidates,
  maxEntries, uniqueNameField, validateField, onValidationRefused, editNotice, referenceTarget, fieldVisible, compact, rowActions }: StructListRendererProps) {
  const [structureVersion, setStructureVersion] = useState(0);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const itemFields = getStructItemFields(componentType, fieldName);
  const rows = Array.isArray(value) ? value as Row[] : [];
  const identityOf = (entries: readonly Row[]) => JSON.stringify(entries.map(row => isStructRow(row) && uniqueNameField ? row[uniqueNameField] : null));
  const identity = identityOf(rows);
  const ownerKey = `${viewer?.currentModelRoot?.uuid ?? ''}:${nodePath}:${componentType}:${fieldName}`;
  const [identityState, setIdentityState] = useState({ ownerKey, identity, changed: false });
  if (identityState.ownerKey !== ownerKey || identityState.identity !== identity) {
    setIdentityState({ ownerKey, identity, changed: identityState.ownerKey === ownerKey });
    setStructureVersion(version => version + 1);
  }
  const disabled = !onEdit || isFieldDisplayReadonly(getFieldDescriptor(componentType.replace(/_\d+$/, ''), fieldName));
  const definition = getRawOdtDef(componentType.replace(/_\d+$/, ''));
  const maxItems = definition?.properties?.[canonicalFieldNameOf(componentType, fieldName)]?.maxItems;
  const schemaLimit = Number.isInteger(maxItems) && maxItems! >= 0 ? maxItems! : Infinity;
  const limit = Math.min(maxEntries ?? Infinity, schemaLimit);
  const atLimit = rows.length >= limit;

  // Phase 1: keep Add available for the first field. Hide empty legacy Fields only
  // in Phase 2, once the Data editor provides the replacement authoring path.

  if (!itemFields) {
    return (
      <Typography sx={{ fontSize: FS.micro, fontFamily: 'monospace', color: INK_LOW }}>
        {`${fieldName}: no item shape in the schema`}
      </Typography>
    );
  }

  // plan-2484: rows are addressed ONCE, in the document that stores the edit — the
  // outermost placement's document inside placed content (`storingContextFor`, the same
  // derivation the field executors read in; contract-node-identity rules 1, 4, 9). Rows
  // the list already holds are re-addressed there from the document they are stored in
  // now, by address arithmetic; one that cannot be is never written (null + Problems).
  const addressRows = (next: Row[]): Row[] | null => {
    const registry = viewer?.registry;
    const owner = registry?.getNode(nodePath);
    if (!registry || !owner) return next;
    const { value, notRehomed } = addressedForStoringDocument(registry, owner, componentType, fieldName, next, viewer?.currentModelRoot);
    for (const { address, trail } of notRehomed) {
      reportProblem({
        id: `${SAVE_IDENTITY_PROBLEM_CODES.notRehomed}:${nodePath}:${componentType}.${fieldName}${trail.map(t => `[${String(t)}]`).join('')}`,
        severity: 'error', code: SAVE_IDENTITY_PROBLEM_CODES.notRehomed, nodePath,
        title: `Reference not re-addressed: ${address}`,
        detail: `${componentType}.${fieldName} on "${nodePath}" holds "${address}", which cannot be expressed in the document `
          + 'that stores this override. The edit was not written; the list keeps its value.',
      });
    }
    return notRehomed.length > 0 ? null : value as Row[];
  };

  const commitAddressed = (addressed: Row[]): unknown => {
    if (disabled || !onEdit) return;
    return onEdit(addressed);
  };

  const commit = (next: Row[]): void => {
    if (disabled || !onEdit) return;
    const addressed = addressRows(next);
    if (addressed) commitAddressed(addressed);
  };

  const storedReasons = rows.map(row => Object.fromEntries(Object.entries(itemFields).flatMap(([name, desc]) => {
    const reason = isStructRow(row) && Object.hasOwn(row, name) ? descriptorRejection(desc, row[name]) : null;
    return reason ? [[name, reason]] : [];
  })));
  const invalidCount = storedReasons.filter(reasons => Object.keys(reasons).length > 0).length;
  const storedAlert = (name: string, i: number) => storedReasons[i][name] ?
    <Typography role="alert" sx={{ fontSize: FS.micro, color: 'error.main' }}>
      {`${canonicalFieldNameOf(componentType, fieldName)}[${i}].${name}: ${storedReasons[i][name]}`}
    </Typography> : null;

  const changeStructure = (next: Row[], append = false): void => {
    if (disabled) return;
    // Index-based entry editors must discard drafts before a reorder/remove.
    // Appending leaves every existing index and its pending draft intact.
    if (!append) setStructureVersion(version => version + 1);
    setIdentityState({ ownerKey, identity: identityOf(next), changed: !append });
    commit(next);
  };

  const entryLabel = (row: Row, i: number): string => {
    if (compact) return compact.summary.map(name => {
      const value = row[name];
      if (value == null) return 'unset';
      return itemFields[name]?.typeFrom ? JSON.stringify(value) ?? String(value) : String(value);
    }).join(' · ');
    // The first enum sub-field is what the entry IS (a shape's `Kind`), so it
    // belongs in the header next to the index rather than only in a row below.
    const kindKey = Object.keys(itemFields).find((k) => itemFields[k].type === 'enum');
    const kind = kindKey ? String(row[kindKey] ?? '') : '';
    // plan-2396: a list with named entries (MUData Fields) shows the name, so the list scans compactly.
    const name = uniqueNameField ? row[uniqueNameField] : undefined;
    if (typeof name === 'string' && name) return kind ? `${i + 1}. ${name} · ${kind}` : `${i + 1}. ${name}`;
    return kind ? `${i + 1}. ${kind}` : `${i + 1}`;
  };

  return (
    <Box key={`${ownerKey}:${structureVersion}`} sx={{ width: '100%' }}>
      <InspectorRow label={<>{fieldName}{editNotice && <HintIcon label={`About ${fieldName}`} text={editNotice} />}</>} labelTitle={fieldName} dense minHeight={22}>
        <Typography sx={{ fontSize: FS.micro, color: INK_LOW }}>
          {rows.length === 0 ? 'empty' : `${rows.length} ${rows.length === 1 ? 'entry' : 'entries'}`}
        </Typography>
      </InspectorRow>
      {invalidCount > 0 && <Typography role="alert" sx={{ fontSize: FS.micro, color: 'error.main' }}>
        {`${invalidCount} ${invalidCount === 1 ? 'entry is' : 'entries are'} invalid. Fix every invalid entry in one write: set the whole list with component.setFields (also via AI).`}
      </Typography>}
      {identityState.changed && <Typography role="status" sx={{ fontSize: FS.micro, color: INK_LOW }}>
        Field order or identity changed. Pending drafts were discarded.
      </Typography>}

      {/* A named field owns its draft, including across external reorder/undo (rule 12). */}
      {rows.map((row, i) => {
        const disclosureKey = `${ownerKey}:${structureVersion}:${identity}:${i}`;
        const expanded = !collapsed[disclosureKey] || Object.keys(storedReasons[i]).length > 0;
        return (
        <Box
          key={`${i}:${JSON.stringify(isStructRow(row) && uniqueNameField ? row[uniqueNameField] : null)}`}
          data-testid={`struct-entry-${i}`}
          sx={{ mt: 0.25, pl: 0.5, borderLeft: `2px solid ${DIVIDER}` }}
        >
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.25 }}>
            {compact && isStructRow(row) ? <Button
              aria-expanded={expanded}
              onClick={() => setCollapsed(previous => ({ ...previous, [disclosureKey]: expanded }))}
              onKeyDown={event => {
                if (event.key !== 'Enter' && event.key !== ' ') return;
                event.preventDefault();
                if (!event.repeat) setCollapsed(previous => ({ ...previous, [disclosureKey]: expanded }));
              }}
              sx={{ fontSize: FS.micro, textTransform: 'none', justifyContent: 'flex-start', flexGrow: 1, minWidth: 0 }}
            >{entryLabel(row, i)}</Button> : <Typography sx={{ fontSize: FS.micro, color: 'text.secondary', flexGrow: 1 }}>
              {isStructRow(row) ? entryLabel(row, i) : `${i + 1}. Invalid entry`}
            </Typography>}
            <Tooltip title="Move up">
              <span>
                <IconButton
                  size="small" disabled={disabled || i === 0}
                  data-testid={`struct-up-${i}`}
                  aria-label={`move ${fieldName} entry ${i + 1} up`}
                  onClick={() => changeStructure(moveEntry(rows, i, i - 1))}
                  sx={{ width: HIT, height: HIT, p: 0 }}
                >
                  <ArrowUpwardIcon sx={{ fontSize: ICON_SIZE.sm }} />
                </IconButton>
              </span>
            </Tooltip>
            <Tooltip title="Move down">
              <span>
                <IconButton
                  size="small" disabled={disabled || i === rows.length - 1}
                  data-testid={`struct-down-${i}`}
                  aria-label={`move ${fieldName} entry ${i + 1} down`}
                  onClick={() => changeStructure(moveEntry(rows, i, i + 1))}
                  sx={{ width: HIT, height: HIT, p: 0 }}
                >
                  <ArrowDownwardIcon sx={{ fontSize: ICON_SIZE.sm }} />
                </IconButton>
              </span>
            </Tooltip>
            <Tooltip title="Duplicate">
              <IconButton
                size="small"
                disabled={disabled || atLimit || !isStructRow(row)}
                data-testid={`struct-duplicate-${i}`}
                aria-label={`duplicate ${fieldName} entry ${i + 1}`}
                onClick={() => {
                  if (disabled || atLimit || !isStructRow(row)) return;
                  const next = [...rows];
                  const copy = structuredClone(row);
                  if (uniqueNameField) copy[uniqueNameField] = defaultStructEntry(itemFields, rows, uniqueNameField)[uniqueNameField];
                  next.splice(i + 1, 0, copy);
                  changeStructure(next);
                }}
                sx={{ width: HIT, height: HIT, p: 0 }}
              >
                <ContentCopyIcon sx={{ fontSize: ICON_SIZE.sm }} />
              </IconButton>
            </Tooltip>
            <Tooltip title="Remove">
              <IconButton
                size="small"
                disabled={disabled}
                data-testid={`struct-remove-${i}`}
                aria-label={`remove ${fieldName} entry ${i + 1}`}
                onClick={() => changeStructure(rows.filter((_, j) => j !== i))}
                sx={{ width: HIT, height: HIT, p: 0 }}
              >
                <RemoveIcon sx={{ fontSize: ICON_SIZE.sm }} />
              </IconButton>
            </Tooltip>
          </Box>

          {/* Keep editors mounted while folded so local drafts retain their owner (rule 12). */}
          <Box hidden={!!compact && !expanded} data-testid={`struct-body-${i}`}
            sx={compact ? { display: expanded ? 'grid' : 'none', gridTemplateColumns: `repeat(${compact.columns}, minmax(0, 1fr))`, gap: 0.25 } : undefined}>
          {!isStructRow(row) ? <Box>
            <Typography role="alert" sx={{ fontSize: FS.micro, color: 'error.main' }}>
              {`Stored entry ${JSON.stringify(row) ?? String(row)} is invalid: expected an object. Remove or replace this entry.`}
            </Typography>
            <Button size="small" disabled={disabled}
              aria-label={`replace ${fieldName} entry ${i + 1}`}
              onClick={() => {
                const next = [...rows];
                next[i] = defaultStructEntry(itemFields, rows, uniqueNameField);
                changeStructure(next);
              }}>Replace entry</Button>
          </Box> : Object.entries(itemFields).filter(([name, desc]) => storedReasons[i][name] || (desc.scope !== 'none' && fieldVisible?.(name, i) !== false)).map(([name, desc]) => desc.signal && !desc.refSignalTypes ? (
            <Box key={name}>
              {storedAlert(name, i)}
              <LazyPanelBoundary label={`${fieldName}[${i}].${name}`}>
                <NestedSignalSlotRow value={row[name]} signalType={desc.signal}
                  slot={`${fieldName}.${i}.${name}`} label={`${fieldName}[${i}].${name}`}
                  listFieldName={fieldName} componentType={componentType} nodePath={nodePath} viewer={viewer}
                  readOnly={disabled || isFieldDisplayReadonly(desc)}
                  onEdit={nv => {
                    if (disabled || isFieldDisplayReadonly(desc)) return 'This field is read-only.';
                    const owner = viewer?.registry?.getNode(nodePath);
                    if (nv !== null && (!owner || !viewer?.registry)) return 'The reference owner is unavailable.';
                    const next = rows.map((entry, index) => index === i ? { ...entry, [name]: nv } : entry);
                    const addressed = addressRows(next);
                    if (!addressed) return 'The references cannot be addressed in the storing document.';
                    const ref = addressed[i][name] as { address?: unknown } | null;
                    if (ref !== null && typeof ref?.address !== 'string') return 'The signal cannot be addressed in the storing document.';
                    const refusal = validateField?.(name, addressed[i][name], i, addressed);
                    if (refusal) { onValidationRefused?.(refusal); return refusal; }
                    commitAddressed(addressed);
                    return null;
                  }} />
              </LazyPanelBoundary>
            </Box>
          ) : disabled || isFieldDisplayReadonly(desc) ? (
            <InspectorRow key={name} label={name} dense minHeight={22}>
              <Typography sx={{ fontSize: FS.micro }}>{JSON.stringify(row[name]) ?? 'unset'}</Typography>
              {storedAlert(name, i)}
            </InspectorRow>
          ) : desc.type === 'componentRef' ? (
            <Box key={name}>
            {storedAlert(name, i)}
            <ReferencePickerRow componentType={componentType} fieldName={`${fieldName}[${i}].${name}`}
              value={row[name]} target={referenceTarget?.(name, i) ?? (desc.refSignalTypes
                ? { kind: 'signal', signalTypes: desc.refSignalTypes }
                : desc.refType ? { kind: 'component', componentType: desc.refType } : { kind: 'node' })} viewer={viewer} nodePath={nodePath}
              onEdit={(nv) => {
                const owner = viewer?.registry?.getNode(nodePath);
                if (nv !== null && (!owner || !viewer?.registry)) return { ok: false, reason: 'The reference owner is unavailable.' };
                const next = rows.map((entry, index) => index === i ? { ...entry, [name]: nv } : entry);
                const addressed = addressRows(next);
                if (!addressed) return { ok: false, reason: 'The references cannot be addressed in the storing document.' };
                const ref = addressed[i][name] as { address?: unknown } | null;
                // A selection that cannot be addressed must never commit a path.
                if (ref !== null && typeof ref?.address !== 'string') return { ok: false, reason: 'The target cannot be addressed in the storing document.' };
                const reason = validateField?.(name, addressed[i][name], i, addressed);
                if (reason) return { ok: false, reason };
                return commitAddressed(addressed);
              }} />
            {validateField?.(name, row[name], i, rows) && <Typography role="alert" sx={{ fontSize: FS.micro, color: 'error.main' }}>
              {validateField(name, row[name], i, rows)}
            </Typography>}
            </Box>
          ) : (
            <InspectorRow
              key={name}
              label={name}
              labelTitle={desc.unit ? `${name} (${desc.unit})` : name}
              labelColor="text.disabled"
              dense
              minHeight={22}
              py={0.125}
              alignField="stretch"
            >
              {storedAlert(name, i)}
              <SubEditor
                key={desc.typeFrom ? String(row[desc.typeFrom]) : name}
                name={`${fieldName}[${i}].${name}`}
                canonicalPath={`${canonicalFieldNameOf(componentType, fieldName)}[${i}].${name}`}
                desc={desc}
                row={row}
                disabled={disabled || isFieldDisplayReadonly(desc)}
                validate={validateField ? nv => validateField(name, nv, i, rows) : undefined}
                options={candidates?.(name, { viewer, componentType, fieldName })}
                value={row[name]}
                onChange={(nv) => {
                  if (disabled || isFieldDisplayReadonly(desc)) return;
                  const refusal = validateField?.(name, nv, i, rows);
                  if (refusal) { onValidationRefused?.(refusal); return; }
                  const type = desc.typeFrom ? row[desc.typeFrom] : undefined;
                  if (desc.typeFrom && (!isMUDataType(type) || (nv !== null && !isMUDataValue(type, nv)))) return;
                  const next = [...rows];
                  next[i] = { ...next[i], [name]: nv };
                  for (const [dependent, field] of Object.entries(itemFields)) {
                    if (field.typeFrom !== name || !isMUDataType(nv)) continue;
                    const previous = row[name];
                    next[i][dependent] = isMUDataType(previous)
                      ? convertMUDataValue(row[dependent], previous, nv) : defaultMUDataValue(nv);
                  }
                  commit(next);
                }}
              />
            </InspectorRow>
          ))}
          {isStructRow(row) && rowActions?.(i)}
          </Box>
        </Box>
      ); })}

      <Box sx={{ mt: 0.5 }}>
        <AddActionButton
          label="Add entry"
          variant={rows.length === 0 ? 'primary' : 'outline'}
          data-testid="struct-add"
          disabled={disabled || atLimit}
          onClick={() => { if (!atLimit) changeStructure([...rows, defaultStructEntry(itemFields, rows, uniqueNameField)], true); }}
        />
      </Box>
    </Box>
  );
}

/** Registered presentation composes the shared editors; no inspector type branch. */
export function MUDataStructListRenderer(props: FieldRendererProps) {
  const [refusal, setRefusal] = useState<string>();
  const documentError = (fields: unknown) => muDataJsonIssues(typeof props.data?.Data === 'string' ? props.data.Data : '{}', fields).find(issue => issue.severity === 'error')?.message;
  return <><StructListRenderer {...props} onEdit={props.onEdit ? next => {
    const error = documentError(next);
    setRefusal(error);
    if (!error) props.onEdit?.(next);
  } : undefined} maxEntries={MU_DATA_MAX_FIELDS} uniqueNameField="Name"
    onValidationRefused={setRefusal}
    compact={{ summary: ['Name', 'Type', 'Default'], columns: 1 }}
    editNotice={props.data && Object.hasOwn(props.data, 'Data') ? undefined : 'Changes apply to the next logical spawn or simulation reset.'}
    validateField={(name, value, index, rows) => {
      const desc = getStructItemFields(props.componentType, props.fieldName)?.[name];
      const reason = desc ? descriptorRejection(desc, value) : null;
      if (reason) return `${canonicalFieldNameOf(props.componentType, props.fieldName)}[${index}].${name}: ${reason}`;
      if (name === 'Name') {
        if (rows.some((row, i) => i !== index && isStructRow(row) && row.Name === value)) return 'Field names must be unique.';
      }
      return documentError(rows.map((row, i) => i === index ? { ...row, [name]: value } : row)) ?? null;
    }} />{refusal && <div role="alert">{refusal}</div>}</>;
}

export function StartLayoutStructListRenderer(props: FieldRendererProps) {
  useSyncExternalStore(subscribePanelOpeners, getPanelOpenerVersion);
  return <StructListRenderer {...props} candidates={startLayoutCandidates} />;
}
