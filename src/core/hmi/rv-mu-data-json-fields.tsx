// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { Box, GlobalStyles, Typography } from '@mui/material';
import { FS } from './shared-sx';
import type { FieldEditResult, FieldRendererProps } from './rv-field-renderer-registry';
import { getActiveEditTarget, getEditTargetVersion, subscribeEditTarget } from './rv-edit-target';
import { jsonDocumentId, jsonFieldUri } from './json-editor/rv-json-field-context';
import { StructuredJsonField, watchStructuredDraftDocument, type StructuredFieldOrigin } from './json-editor/RvStructuredField';
import { RvStringListField } from './json-editor/RvStringListField';
import { muDataJsonIssues, muDataPathError, muDataPathSuggestions } from './mu-data-json-context';
import { enqueueApply } from './json-editor/rv-structured-apply-queue';
import { parseConstant } from '../engine/rv-mu-data-writer';
import { canonicalMuDataText } from '../engine/rv-mu-data-doc-types';
import { parseMuDataPath } from '../engine/rv-mu-data-path';
import { muDataSummary } from '../engine/rv-mu-data-display';
import type { MUDataJson } from '../engine/rv-mu-data-doc-types';

export { structuredApplyQueueCount } from './json-editor/rv-structured-apply-queue';

/** Runtime value limits apply at the destination depth, before the row commits. */
export function jsonConstantAdmission(text: string, field: unknown): { ok: true } | { ok: false; reason: string } {
  const path = parseMuDataPath(typeof field === 'string' ? field : '');
  if (!path.ok) return { ok: false, reason: path.reason };
  if (!path.segments.length) return { ok: false, reason: 'Enter an MUData path.' };
  const value = parseConstant(text, 'Json');
  if (value === undefined) return { ok: false, reason: 'Json constants must contain valid JSON' };
  return canonicalMuDataText(value, path.segments.length);
}

// Stack the standard InspectorRow's label and value without bypassing its write/reset gates.
const editorRow = '[data-field]:has([data-mudata-json-field]) > .MuiBox-root';
const groupedDataRow = '[data-testid="rv-field-group-Data"] ~ [data-field="Data"]:has([data-mudata-json-field]) > .MuiBox-root';
const editorLayout = <GlobalStyles styles={{
  [editorRow]: {
    alignItems: 'start',
    '& > .MuiTypography-root': { gridColumn: '2 / -1' },
    '& > .MuiBox-root:last-child': { gridColumn: '2 / -1', gridRow: 2 },
  },
  [groupedDataRow]: {
    '& > .MuiTypography-root': { display: 'none' },
    '& > .MuiBox-root:last-child': { gridRow: 1 },
  },
}} />;

export default function MUDataJsonField(props: FieldRendererProps) {
  useSyncExternalStore(subscribeEditTarget, getEditTargetVersion);
  const target = getActiveEditTarget();
  const documentKey = target.documentKey ?? target;
  useEffect(() => { watchStructuredDraftDocument(documentKey, props.viewer ?? documentKey, props.viewer?.documentOpenId, release => {
    const offs = ['model-cleared', 'model-loaded'].map(event => props.viewer?.on(event, release));
    return () => { for (const off of offs) off?.(); };
  }); }, [documentKey, props.viewer, props.viewer?.documentOpenId]);
  if (!props.onEdit) return <span>{typeof props.value === 'string' ? props.value : JSON.stringify(props.value)}</span>;
  const node = props.viewer?.registry?.getNode(props.nodePath);
  const address = node && props.viewer?.registry?.getAddressForNode(node);
  if (!address) return <><span>{typeof props.value === 'string' ? props.value : JSON.stringify(props.value)}</span>
    <div role="alert">Not applied — the original node has no stable address.</div></>;
  const fieldKey = JSON.stringify([props.viewer?.documentOpenId, address, props.componentType, props.fieldName]);
  return <OriginField key={`${jsonDocumentId(documentKey)}:${fieldKey}`} {...props} documentKey={documentKey} fieldKey={fieldKey} address={address} />;
}

function OriginField(props: FieldRendererProps & { documentKey: object; fieldKey: string; address: string }) {
  const { documentKey, fieldKey, address, fieldName, componentType, nodePath, value, viewer, onEdit, data } = props;
  const openId = useRef(viewer?.documentOpenId);
  const origin: StructuredFieldOrigin = { documentKey, fieldKey, read: () => {
    const node = viewer?.registry?.getNode(nodePath);
    if (!node || viewer?.registry?.getAddressForNode(node) !== address) return undefined;
    const component = node.userData.realvirtual?.[componentType];
    if (!component || !Object.hasOwn(component, fieldName)) return undefined;
    const current = component[fieldName];
    return fieldName === 'LabelPaths' ? JSON.stringify(current ?? []) : typeof current === 'string' ? current : JSON.stringify(current) ?? '';
  }, commit: next => {
    const check = () => {
      const active = getActiveEditTarget();
      if (!active.available || (active.documentKey ?? active) !== documentKey
        || viewer?.documentOpenId !== openId.current || !onEdit) throw new Error('The original document is unavailable.');
      const node = viewer?.registry?.getNode(nodePath);
      if (!node || viewer?.registry?.getAddressForNode(node) !== address) {
        throw new Error('The original node is unavailable.');
      }
      const component = node.userData.realvirtual?.[componentType];
      if (!component) throw new Error('The original component is unavailable.');
      if (fieldName === 'Constant') {
        const admission = jsonConstantAdmission(String(next), component.Field);
        if (!admission.ok) throw new Error(admission.reason);
      }
      const admission = active.trySetField?.(nodePath, componentType, fieldName, next);
      if (admission && !admission.ok) throw new Error(admission.reason);
      return active;
    };
    try {
      const active = check();
      // Each explicit Apply is a separate history step, including rapid edits of the same field.
      return enqueueApply(documentKey, checkLifetime => active.withTransaction(`Edit ${fieldName}`, async () => {
        checkLifetime();
        check();
        const result = await onEdit!(next, true) as FieldEditResult;
        if (result === false) throw new Error('The field edit was refused.');
        if (result && typeof result === 'object' && !result.ok) throw new Error(result.reason ?? 'The field edit was refused.');
        // An already-started write belongs to the old document and may finish after release.
        // Observe its completion, but the cancelled queue and draft lifetime prevent any
        // continuation from changing field state or starting another write.
        if (result && typeof result === 'object') await result.done;
        checkLifetime();
      }));
    }
    catch (error) { return `Not applied — ${error instanceof Error ? error.message : String(error)}`; }
  } };
  const uri = jsonFieldUri(componentType, fieldName, jsonDocumentId(documentKey), fieldKey);
  const context = useMemo(() => ({ uri }), [uri]);
  const issues = useMemo(() => (text: string) => {
    if (fieldName !== 'Constant') return muDataJsonIssues(text, data?.Fields);
    const admission = jsonConstantAdmission(text, data?.Field);
    return admission.ok ? [] : [{ path: [], severity: 'error' as const, message: admission.reason }];
  }, [fieldName, data?.Fields, data?.Field]);
  const suggestions = useMemo(() => muDataPathSuggestions(data?.Data), [data?.Data]);
  const field = fieldName === 'LabelPaths' ? <RvStringListField origin={origin} label="LabelPaths" value={value}
    maxItems={6} suggestions={suggestions} validate={muDataPathError} />
    : <StructuredJsonField origin={origin} value={typeof value === 'string' ? value : JSON.stringify(value) ?? ''}
    context={context} label={fieldName} objectFields={fieldName === 'Data'}
    issues={issues} summary={item => muDataSummary(item as MUDataJson)} />;
  return <Box data-mudata-json-field={fieldName} sx={{ width: '100%', minWidth: 0, mb: 0.5 }}>
    {editorLayout}
    {fieldName === 'Data' && <Typography role="note" sx={{ px: 1, fontSize: FS.micro, color: 'text.secondary' }}>
      Changes apply to the next logical spawn or simulation reset.
    </Typography>}
    {field}
  </Box>;
}
