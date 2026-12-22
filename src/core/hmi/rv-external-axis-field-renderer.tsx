// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { Typography } from '@mui/material';
import type { FieldRendererProps } from './rv-field-renderer-registry';
import { NumberEditor, EnumEditor } from './rv-field-editors';
import { FieldRow } from './rv-field-row';
import { InspectorRow } from './rv-inspector-row';
import { getFieldDescriptor } from '../engine/rv-component-registry';
import { externalAxisOf } from '../engine/rv-external-axis-link';
import { externalAxisLimits, externalSolveAvailable } from '../engine/rv-external-axis-registry';
import { robotsForIKSelection } from '../engine/rv-ik-path';
import { fieldDisplayLabel } from './rv-field-label';
import { FS, INK_LOW } from './shared-sx';
import { LazyReferencePickerRow } from './LazyReferencePickerRow';
import { referenceTargetOf } from './rv-reference-field';

/** Only the row's callback writes authored values; changing mode never invokes a solve. */
export default function ExternalAxisField(props: FieldRendererProps) {
  const { fieldName, componentType, value, data, viewer, nodePath, onEdit, ruleCheck } = props;
  const type = componentType.replace(/_\d+$/, '');
  const descriptor = getFieldDescriptor(type, fieldName);
  if (type === 'ExternalAxis' && fieldName === 'Robot') {
    const target = referenceTargetOf(type, fieldName);
    return target ? <LazyReferencePickerRow fieldName={fieldName} componentType={componentType} value={value} target={target}
      viewer={viewer} nodePath={nodePath} disabled={!onEdit} onEdit={next => onEdit?.(next)} /> : null;
  }
  if (fieldName === 'ExternalAxisMode') {
    const current = String(value ?? descriptor?.default);
    const choices = Object.keys(descriptor?.enumMap ?? {});
    return <>
      <EnumEditor value={current} options={choices.includes(current) ? choices : [current, ...choices]}
        ariaLabel={fieldName} onChange={next => onEdit?.(next)} />
      {!externalSolveAvailable() && <Typography role="status" sx={{ fontSize: FS.micro, color: INK_LOW }}>
        Solver unavailable — stored value is played back
      </Typography>}
    </>;
  }
  if (fieldName === 'ExternalAxisPos') {
    if (data?.ExternalAxisMode === 'Auto') return <InspectorRow label={fieldDisplayLabel(fieldName)}>
      <Typography component="span" sx={{ fontSize: FS.label }}>
        {String(value ?? descriptor?.default)} {descriptor?.unit} (solved)
      </Typography>
    </InspectorRow>;
    const registry = viewer?.registry;
    const node = registry?.getNode(nodePath);
    const links = registry && node ? robotsForIKSelection(registry, node).map(robot => externalAxisOf(robot)) : [];
    const ranges = links.flatMap(link => link ? externalAxisLimits(link) ?? [] : []);
    // A target may belong to several paths: accept only the intersection of their drive ranges.
    const min = ranges.length ? Math.max(...ranges.map(range => range.lowerMm)) : undefined;
    const max = ranges.length ? Math.min(...ranges.map(range => range.upperMm)) : undefined;
    return <FieldRow fieldName={fieldName} value={value} status="consumed" isOverridden={false}
      onEdit={next => onEdit?.(next)} onReset={() => {}} viewer={viewer} signalStore={props.signalStore}
      descriptor={descriptor} componentType={componentType} nodePath={nodePath} ruleCheck={ruleCheck}
      valueEditor={commit => <NumberEditor key={`${nodePath}:${componentType}:${fieldName}`}
        value={(value ?? descriptor?.default) as number} unit={descriptor?.unit} min={min} max={max}
        ariaLabel={fieldName} liveCommit={false} rangeBehavior="reject"
        validate={candidate => ruleCheck?.refusal(candidate) ?? null} onChange={commit} />} />;
  }
  return <NumberEditor value={(value ?? descriptor?.default) as number} unit={descriptor?.unit}
    min={descriptor?.min} max={descriptor?.max} step={descriptor?.step}
    ariaLabel={fieldName} liveCommit={false} rangeBehavior="reject"
    validate={candidate => ruleCheck?.refusal(candidate) ?? null} onChange={next => onEdit?.(next)} />;
}
