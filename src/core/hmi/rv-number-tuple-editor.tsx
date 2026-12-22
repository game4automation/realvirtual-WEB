// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { NumberEditor } from './rv-field-editors';
import { InspectorRow } from './rv-inspector-row';

/** Shared ordered numeric tuple editor, loaded with its robot field consumers.
 * Units and labels belong to the caller; numeric validation stays in NumberEditor. */
export function NumberTupleEditor({ value, labels, units, onChange, disabled, onError }: {
  value: readonly unknown[]; labels: readonly string[]; units?: readonly (string | undefined)[];
  onChange: (value: number[]) => void; disabled?: boolean; onError?: (reason: string | null) => void;
}) {
  return <>{labels.map((label, index) => <InspectorRow key={label} label={label} dataAttrs={{ 'data-field': label }}>
    <NumberEditor value={typeof value[index] === 'number' ? value[index] as number : String(value[index] ?? '')}
      ariaLabel={label} unit={units?.[index]} disabled={disabled} liveCommit={false} onError={onError}
      onChange={next => {
        const candidate = Array.from({ length: labels.length }, (_, i) => i === index ? next : value[i]);
        if (!candidate.every((v): v is number => typeof v === 'number' && Number.isFinite(v))) {
          onError?.('Every coordinate must be a finite number'); return;
        }
        onError?.(null); onChange(candidate);
      }} />
  </InspectorRow>)}</>;
}
