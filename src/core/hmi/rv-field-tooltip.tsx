// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { useEffect, useState } from 'react';
import { ensureDescriptions, getFieldDescription, subscribeDescriptions } from '../engine/rv-component-schema-info';

export interface FieldTooltipProps {
  fieldName: string;
  componentType?: string;
  status?: string;
  isOverridden?: boolean;
  isReference?: boolean;
  isDeprecated?: boolean;
  isDes?: boolean;
  reason?: string;
  unit?: string;
}

/** Only mounted after hover/focus; neither descriptions nor text builders run at startup. */
export function FieldTooltipContent({ fieldName, componentType, status, isOverridden, isReference, isDeprecated, isDes, reason, unit }: FieldTooltipProps) {
  const [, refresh] = useState(0);
  useEffect(() => {
    if (!componentType) return;
    const off = subscribeDescriptions(() => refresh(n => n + 1));
    void ensureDescriptions().catch(() => undefined);
    return off;
  }, [componentType]);
  const description = componentType ? getFieldDescription(componentType, fieldName) : '';
  const hint = reason || (status === 'ignored' ? 'Not used by WebViewer'
    : status === 'unknown' ? 'Unknown field \u2014 not mapped in WebViewer'
    : isReference ? '' : isOverridden ? 'Overridden \u2014 click dot to reset' : '');
  const scope = isDeprecated ? 'deprecated: the value is kept in the document but nothing reads it'
    : isDes ? 'DES-only config (read-only in live view)' : '';
  return <>{[fieldName, description, unit, hint, scope].filter(Boolean).join(' \u2014 ')}</>;
}
