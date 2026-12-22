// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { useState, type ComponentType, type ReactNode } from 'react';
import { Tooltip } from '@mui/material';
import type { FieldTooltipProps } from './rv-field-tooltip';

/** Keep the trigger mounted while its optional presentation loads. */
export function LazyFieldTooltip({ children, ...props }: FieldTooltipProps & { children: ReactNode }) {
  const [Body, setBody] = useState<ComponentType<FieldTooltipProps> | null>(null);
  const load = () => {
    if (!Body) void import('./rv-field-tooltip').then(m => setBody(() => m.FieldTooltipContent)).catch(() => undefined);
  };
  // The fallback is an element on purpose: a string title makes MUI copy it into a native
  // `title` on the trigger, which doubles the row label's own title.
  return <Tooltip describeChild title={Body ? <Body {...props} /> : <>{props.fieldName}</>}>
    <span tabIndex={0} onMouseOver={load} onFocus={load} style={{
      display: 'var(--rv-inspector-label-display, block)',
      WebkitLineClamp: 'inherit', WebkitBoxOrient: 'inherit',
      overflow: 'hidden', textOverflow: 'inherit', whiteSpace: 'inherit',
    }}>{children}</span>
  </Tooltip>;
}
