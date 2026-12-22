// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { lazy, Suspense } from 'react';
import { fieldRendererRegistry, type FieldRendererProps } from './rv-field-renderer-registry';
import { InspectorRow } from './rv-inspector-row';

const Editor = lazy(() => import('./rv-blockage-budget-field-editor').then(module => ({ default: module.BlockageBudgetFieldRenderer })));
const fields = ['MaxWaitSec', 'MaxIdleSec', 'WarmupSec', 'ExpectedWaits', 'ExpectFlow', 'Exempt', 'Scope', 'Severity'];

export function BlockageBudgetFieldRenderer(props: FieldRendererProps) {
  return <Suspense fallback={<InspectorRow label={props.fieldName}><span role="status">Loading budget editor…</span></InspectorRow>}>
    <Editor {...props} />
  </Suspense>;
}
for (const fieldName of fields) fieldRendererRegistry.register({
  componentType: 'BlockageBudget', fieldName, component: BlockageBudgetFieldRenderer,
});
// Signal fields deliberately use ComponentSignalSlots in the containing section:
// the standard ComponentReference drag targets and binding persistence.
