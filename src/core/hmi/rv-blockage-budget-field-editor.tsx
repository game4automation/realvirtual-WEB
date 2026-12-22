// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { useEffect, useState } from 'react';
import { MenuItem, Select } from '@mui/material';
import type { FieldRendererProps } from './rv-field-renderer-registry';
import { InspectorRow } from './rv-inspector-row';
import { InspectorSubheader } from './rv-inspector-blocks';
import { DragNumberField } from './DragNumberField';
import { BooleanEditor, EnumEditor } from './rv-field-editors';
import { parseDecimal } from './rv-number-format';
import { BudgetResolver, type BlockageBudget } from '../diagnostics/rv-blockage-budget';
import { WaitRegistry } from '../diagnostics/rv-wait-registry';
import { inspectorInputSx } from './shared-sx';
import { registerEffectiveData } from '../engine/rv-field-meta';
import { ruleCheckFor } from './rv-inspector-rules';
import type { RVViewer } from '../rv-viewer';

import { FieldMessage } from './rv-inspector-hint';
const fallbackBudgets = new BudgetResolver(), fallbackWaits = new WaitRegistry();
registerEffectiveData('BlockageBudget', (candidate, at) => {
  const { nodePath, viewer } = (at ?? {}) as { nodePath?: string; viewer?: RVViewer | null };
  const resolver = viewer?.blockageBudgets ?? fallbackBudgets;
  const node = nodePath ? viewer?.registry?.getNode(nodePath) : undefined;
  return { ...resolver.resolve(node ?? nodePath ?? '', false, candidate) };
});

const labels: Record<string, string> = { MaxWaitSec: 'Max Wait', MaxIdleSec: 'Max Idle', WarmupSec: 'Warmup',
  ExpectedWaits: 'Expected Waits', ExpectFlow: 'Expect Flow', Exempt: 'Exempt', Scope: 'Scope', Severity: 'Severity' };
export function BlockageBudgetFieldRenderer({ value, fieldName, nodePath, viewer, onEdit, data, ruleCheck }: FieldRendererProps) {
  const resolver = viewer?.blockageBudgets ?? fallbackBudgets;
  const node = viewer?.registry?.getNode(nodePath);
  const effective = resolver.resolve(node ?? nodePath);
  const inherited = resolver.resolve(node ?? nodePath, true);
  const [draft, setDraft] = useState(value == null ? '' : String(value));
  const [ruleMessage, setRuleMessage] = useState<string | null>(null);
  useEffect(() => setDraft(value == null ? '' : String(value)), [value]);
  const label = labels[fieldName] ?? fieldName;
  const rules = ruleCheck ?? ruleCheckFor('BlockageBudget', fieldName, data ?? node?.userData.realvirtual?.BlockageBudget ?? {}, { nodePath, viewer });
  const commit = (next: unknown) => {
    const message = rules.refusal(next);
    setRuleMessage(message);
    if (!message) onEdit?.(next);
  };
  const notice = ruleMessage && <InspectorRow label=""><span role="alert">{ruleMessage}</span></InspectorRow>;
  if (['MaxWaitSec', 'MaxIdleSec', 'WarmupSec'].includes(fieldName)) {
    const key = fieldName as 'MaxWaitSec' | 'MaxIdleSec' | 'WarmupSec';
    const parsed = draft.trim() === '' ? inherited[key] : parseDecimal(draft);
    const error = parsed === null ? 'Enter a finite number.'
      : key === 'WarmupSec' && parsed < 0 ? 'Warmup must be at least 0 s.'
      : key !== 'WarmupSec' && parsed <= 0 ? 'The budget must be greater than 0 s.'
      : '';
    const warnings = rules.warnings(draft.trim() === '' ? null : parsed);
    const warningIds = warnings.map((_, index) => `rv-warning-${encodeURIComponent(JSON.stringify([nodePath, 'BlockageBudget', fieldName, index]))}`);
    const refusal = rules.refusal(draft.trim() === '' ? null : parsed);
    const message = rules.pending ?? (error || refusal);
    return <>
      {key === 'MaxWaitSec' && <InspectorSubheader>Budget</InspectorSubheader>}
      <InspectorRow label={label}>
        <DragNumberField describedBy={warningIds.join(' ') || undefined} compact value={draft} onValueChange={setDraft}
          onCommit={() => { if (!message) commit(draft.trim() === '' ? null : parsed); }}
          unit="s" min={0} max={Number.MAX_SAFE_INTEGER} step={0.1} ariaLabel={label}
          placeholder={`${inherited[key]} s (${inherited.sources[key]})`} error={!!message} />
      </InspectorRow>
      {message && <InspectorRow label=""><span role="alert">{message}</span></InspectorRow>}
      {warnings.map((warning, index) => <FieldMessage key={warningIds[index]} id={warningIds[index]} severity="warning" text={warning} />)}
    </>;
  }
  if (fieldName === 'ExpectedWaits') {
    const kinds = viewer?.waitRegistry?.knownWaitKinds() ?? fallbackWaits.knownWaitKinds();
    const selected = Array.isArray(value) ? value as string[] : effective.ExpectedWaits;
    return <><InspectorSubheader>Expected waits</InspectorSubheader><InspectorRow label={label}>
      <Select multiple size="small" value={[...selected]} sx={inspectorInputSx}
        inputProps={{ 'aria-label': label }} onChange={e => commit(e.target.value)}>
        {kinds.map(kind => <MenuItem key={kind} value={kind}>{kind}</MenuItem>)}
      </Select>
    </InspectorRow>{notice}</>;
  }
  if (fieldName === 'Exempt' || fieldName === 'ExpectFlow') return <>
    <InspectorRow label={label}><BooleanEditor value={value == null ? effective[fieldName] : value === true}
      onChange={commit} ariaLabel={label} /></InspectorRow>
    <InspectorRow label="">{fieldName === 'Exempt' ? 'Exclude this subtree from blockage checks.' : 'Sinks in this scope must keep delivering while the run is active.'}</InspectorRow>
    {notice}
  </>;
  const options = fieldName === 'Scope' ? ['node', 'subtree'] : ['error', 'warning', 'info'];
  return <><InspectorRow label={label}><EnumEditor value={String(value ?? effective[fieldName as keyof BlockageBudget])}
    options={options} onChange={commit} ariaLabel={label} /></InspectorRow>{notice}</>;
}
