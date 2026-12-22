// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Type and direction of a PLC signal as two selects (6.11.4 quick fix). They are views of
 * `editor.convertSignal` and `editor.toggleSignalDirection`, the same commands as Quick Edit.
 * The plan-2837 toggles with preview replace them once `signals.typeSwitch` is released.
 */
import { useId, useState } from 'react';
import { Box, Typography } from '@mui/material';
import type { RVViewer } from '../rv-viewer';
import { EnumEditor } from './rv-field-editors';
import { InspectorRow } from './rv-inspector-row';
import { useCommandView } from './rv-command-view';
import { commandRegistry } from './rv-command-registry';
import { FS } from './shared-sx';

/** Probe each target independently, just as the three Quick Edit actions do. */
function SignalTypeEditors({ viewer, path, type, direction }: {
  viewer: RVViewer; path: string; type: string; direction: string;
}) {
  const [error, setError] = useState<string | null>(null);
  const reasonId = useId();

  // Keep the command result so a refusal at dispatch time stays visible beside the field.
  async function commit(id: string, args: { path: string; target?: string }) {
    setError(null);
    const result = await commandRegistry.execute(id, args, { viewer, origin: 'ui' });
    if (!result.ok) setError(result.reason);
  }
  const action = (id: string, args: { path: string; target?: string }) =>
    ({ id, viewer, args: () => args, invoke: () => void commit(id, args) });
  const convert = (target: string) => action('editor.convertSignal', { path, target });
  const conversions = new Map([
    ['Bool', useCommandView(convert('Bool'))],
    ['Int', useCommandView(convert('Int'))],
    ['Float', useCommandView(convert('Float'))],
  ]);
  const flip = useCommandView(action('editor.toggleSignalDirection', { path }));
  const options = [...conversions.keys()];
  const disabled: string[] = [];
  const labels: Record<string, string> = {};
  const reasons = new Set<string>();
  for (const [target, view] of conversions) {
    if (view.disabled) disabled.push(target);
    // The selected label must stay short even when the command reports "Already this datatype".
    if (target !== type && view.reason) {
      labels[target] = `${target} — ${view.reason}`;
      reasons.add(view.reason);
    }
  }
  const reason = [...reasons].join(' · ');

  return (
    <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.5, width: '100%', minWidth: 0 }}>
      <Box title={reason || undefined} sx={{ flex: '1 1 5rem', minWidth: 0 }}>
        <EnumEditor ariaLabel="Signal data type" value={type} options={options} labels={labels}
          valueUnavailable={!conversions.has(type)} describedBy={reason ? reasonId : undefined}
          disabled={disabled.length === options.length} disabledOptions={disabled}
          onChange={target => { if (target !== type) conversions.get(target)?.onClick(); }} />
        {reason && <span hidden id={reasonId}>{reason}</span>}
      </Box>
      <Box title={flip.reason ?? undefined} sx={{ flex: '1 1 5rem', minWidth: 0 }}>
        <EnumEditor ariaLabel="Signal direction" value={direction} options={['Input', 'Output']}
          disabled={flip.disabled} describedBy={flip.reason ? `${reasonId}-direction` : undefined}
          onChange={next => { if (next !== direction) flip.onClick(); }} />
        {flip.reason && <span hidden id={`${reasonId}-direction`}>{flip.reason}</span>}
      </Box>
      {error && <Typography role="alert" sx={{ width: '100%', fontSize: FS.label, color: 'error.main' }}>{error}</Typography>}
    </Box>
  );
}

export function SignalTypeSelectRow({ viewer, nodePath, direction, type }: {
  viewer: RVViewer; nodePath: string; direction: string; type: string;
}) {
  return (
    <InspectorRow label="Type">
      <SignalTypeEditors key={`${viewer.documentOpenId}:${nodePath}:${direction}${type}`}
        viewer={viewer} path={nodePath} direction={direction} type={type} />
    </InspectorRow>
  );
}
