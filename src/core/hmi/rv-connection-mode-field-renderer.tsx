// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-connection-mode-field-renderer.tsx — the Inspector row of `ConnectionMode.Takeover` (plan-2406 Phase 3C).
 *
 * One value presentation, registered for (`ConnectionMode`, `Takeover`): the standard enum editor plus the
 * disclosure that a change takes effect immediately (inspector-editors 3: a component-specific presentation is
 * registered, never a component-type branch in the shared row). The surrounding FieldRow owns commit, reset,
 * errors and the read-only gates; the hint is part of this value presentation, so it is shown before the
 * commit and the row keeps the schema's enum choices. Registered from the lazily loaded ConnectionMode HMI
 * module (`ConnectionModeToggle`), so it is not part of the eager startup graph.
 */

import { EnumEditor } from './rv-field-editors';
import { FieldMessage } from './rv-inspector-hint';
import { fieldRendererRegistry, type FieldRendererProps } from './rv-field-renderer-registry';
import { getRegisteredSchema } from '../engine/rv-component-registry';

/** Id of the info message shown next to the Takeover editor. */
export const TAKEOVER_TRANSITION_HINT_ID = 'rv-takeover-transition-hint';
/** The disclosure shown before the commit. */
export const TAKEOVER_TRANSITION_HINT = 'Changing Takeover immediately switches the running takeover, including connected sources and reconnect holds. Axes driven by newly claimed signals stop; positioning commands need a new start (a component that only follows a destination value needs a changed destination). Undo restores the previous scope.';

/** Value editor of `ConnectionMode.Takeover`: the schema enum plus the transition hint. */
export function ConnectionModeTakeoverEditor({ value, onEdit }: FieldRendererProps) {
  const descriptor = getRegisteredSchema('ConnectionMode')?.Takeover;
  const options = Object.keys(descriptor?.enumMap ?? {});
  const current = String(value ?? descriptor?.default ?? options[0] ?? '');
  return (
    <>
      <EnumEditor value={current} options={options.includes(current) ? options : [current, ...options]}
        onChange={next => onEdit?.(next)} ariaLabel="Takeover" describedBy={TAKEOVER_TRANSITION_HINT_ID} />
      <FieldMessage id={TAKEOVER_TRANSITION_HINT_ID} severity="info" text={TAKEOVER_TRANSITION_HINT} />
    </>
  );
}

/** Registers the ConnectionMode row. Idempotent. */
export function registerConnectionModeFieldRenderers(): void {
  fieldRendererRegistry.register({
    componentType: 'ConnectionMode', fieldName: 'Takeover', component: ConnectionModeTakeoverEditor, layout: 'value',
  });
}
