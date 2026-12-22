// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { lazy, Suspense } from 'react';
import { Box, Typography } from '@mui/material';
import type { FieldRendererProps } from './rv-field-renderer-registry';
import { BooleanEditor, NumberEditor, StringEditor } from './rv-field-editors';
import { validateConstant } from '../engine/rv-mu-data-writer';
import { useDeclarations } from './rv-mu-data-declarations';
import { stationPathAdmission, stationTargetKind } from './rv-mu-data-station-target';
import { FS } from './shared-sx';

const JsonConstant = lazy(() => import('./rv-mu-data-json-fields'));

/** Reader/Writer paths need scene-derived suggestions and path validation around StringEditor. */
export function FieldNameEditor({ value, viewer, onEdit, data, fieldName, nodePath, componentType }: FieldRendererProps) {
  const declared = useDeclarations(viewer);
  const suggestions = declared.candidates;
  const admit = (next: string) => componentType.replace(/_\d+$/, '') === 'LoadStack' && fieldName === 'ItemsPath' && next === ''
    ? { ok: true } : stationPathAdmission(next);
  const target = stationTargetKind(declared, data?.Field);
  return <Box sx={{ width: '100%', minWidth: 0, display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)' }}><StringEditor key={`${viewer?.documentOpenId}:${nodePath}:${componentType}:${fieldName}`} value={typeof value === 'string' ? value : ''} validate={next => admit(next).reason ?? null}
    onChange={next => { const result = admit(next); return result.ok ? onEdit?.(next) : result; }}
    suggestions={suggestions.length > 0 ? suggestions : undefined} ariaLabel={fieldName} />
    {componentType.replace(/_\d+$/, '') === 'MUDataWriter' && (data?.Source ?? 'Constant') === 'Signal' && !target
      && <Typography role="note" sx={{ fontSize: FS.micro, color: 'text.secondary', overflowWrap: 'anywhere' }}>Bind exactly one value signal</Typography>}
  </Box>;
}

/** Constant needs target-path semantics to select shared scalar/JSON editors for its stored string. */
export function ConstantEditor({ value, viewer, onEdit, data, fieldName, nodePath, componentType }: FieldRendererProps) {
  const declared = useDeclarations(viewer);
  const target = stationTargetKind(declared, data?.Field) ?? (data?.TextAs === 'Json' ? 'Json' : 'Text');
  const text = typeof value === 'string' ? value : '';
  const origin = `${viewer?.documentOpenId}:${nodePath}:${componentType}:${fieldName}:${data?.Field}`;
  if (target === 'Json') return <Suspense fallback={<span role="status">Loading editor...</span>}><JsonConstant {...{ value, viewer, onEdit, data, fieldName, nodePath, componentType }} signalStore={null} /></Suspense>;
  const wrongType = value !== undefined && typeof value !== 'string';
  const invalidConstant = value !== undefined && validateConstant(text, target ?? 'Text') !== null;
  if (wrongType || invalidConstant) {
    const raw = typeof value === 'string' ? value : JSON.stringify(value) ?? String(value);
    return <>
      <StringEditor key={`${origin}:${target}:${raw}`} value={raw} ariaLabel={fieldName}
        validate={next => validateConstant(next, target ?? 'Text')}
        onChange={next => {
          if (validateConstant(next, target ?? 'Text') === null) onEdit?.(next);
        }} />
      {wrongType && <span role="alert">{`Stored value ${JSON.stringify(raw)} is not a valid ${target ?? 'Text'} string`}</span>}
    </>;
  }
  if (target === 'Bool') {
    return <BooleanEditor value={text.trim().toLowerCase() === 'true'} onChange={(next) => onEdit?.(next ? 'true' : 'false')}
      ariaLabel={fieldName} />;
  }
  if (target === 'Int' || target === 'Float') {
    return <NumberEditor key={origin} value={text} onChange={(next) => { if (validateConstant(String(next), target) === null) onEdit?.(String(next)); }} integer={target === 'Int'}
      step={target === 'Int' ? 1 : undefined} liveCommit={false} ariaLabel={fieldName} />;
  }
  return <StringEditor key={origin} value={text} onChange={(next) => onEdit?.(next)} maxLength={256} ariaLabel={fieldName} />;
}

