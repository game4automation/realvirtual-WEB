// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * ui-preview-command-descriptors — the open DESCRIPTORS of the design-lab
 * preview commands (plan-2700 P1, decision D3).
 *
 *  - `ui.preview.apply {variant}` — apply a design variant (CSS variables + patches)
 *  - `ui.preview.toggle {}`       — hold before / after
 *  - `ui.preview.clear {}`        — back to the shipped design
 *  - `ui.preview.list {}`         — read-only: the variants and the active one (web_query)
 *
 * They are registered in every build (contract-tier-boundary 6): the
 * implementation is internal and exists only on the dev server, so anywhere
 * else every one answers "unavailable" with {@link UI_PREVIEW_UNAVAILABLE_REASON},
 * never "unknown" — and nothing private is loaded to say so. The rule lives
 * here, on the command (commands-mcp 1). apply/toggle/clear are runtime
 * commands: no undo step, no macro line (commands-mcp 3, 6), CONNECT class
 * `edit` (commands-mcp 7); list is a read-only query (commands-mcp 5).
 *
 * The implementation is the internal design lab, reached through an
 * `__RV_INTERNAL__`-gated dynamic import and only on the dev server (plan-2700
 * D13, pattern of solidcraft-command-descriptors.ts); no registration point in core.
 */

import { RV_SERVE_INFO } from '../rv-serve-info';
import { commandRegistry, type CommandDescriptor, type CommandImpl, type CommandRegistry } from './rv-command-registry';

/** The one reason every preview command gives outside the dev server or without the internal tool. */
export const UI_PREVIEW_UNAVAILABLE_REASON = 'Design preview is available on the dev server only.';

/** The four command ids, in registration order. */
export const UI_PREVIEW_COMMAND_IDS = ['ui.preview.apply', 'ui.preview.toggle', 'ui.preview.clear', 'ui.preview.list'] as const;
export type UiPreviewCommandId = typeof UI_PREVIEW_COMMAND_IDS[number];

/** Implementation loader (P2 attaches the internal one); `null` = unavailable. */
export type UiPreviewImplLoader = (id: UiPreviewCommandId) => Promise<CommandImpl<never, unknown> | null>;

/** Shape of the internal entry module (Private `plugins/design-lab/command-entry.ts`; community stub). */
interface UiPreviewEntryModule {
  loadUiPreviewImpl(id: UiPreviewCommandId): Promise<CommandImpl<never, unknown> | null>;
}

/**
 * Production loader: the internal implementation through the `__RV_INTERNAL__`-gated
 * dynamic import (tier-boundary 3), and only on the dev server. In every build
 * `RV_SERVE_INFO` is the literal `null`, so the bundler drops the import; without
 * the private tree the `@rv-private` alias resolves to the stub, which has none.
 */
const loadInternalImpl: UiPreviewImplLoader = (id) => (RV_SERVE_INFO !== null && typeof __RV_INTERNAL__ !== 'undefined' && __RV_INTERNAL__
  ? (import('@rv-private/plugins/design-lab/command-entry') as Promise<UiPreviewEntryModule>).then((m) => m.loadUiPreviewImpl(id))
  : Promise.resolve(null));

/** The descriptors (testable seam: no registry side effect). */
export function createUiPreviewCommandDescriptors(
  devServer: boolean = RV_SERVE_INFO !== null,
  loadImpl: UiPreviewImplLoader = loadInternalImpl,
): CommandDescriptor<never, unknown>[] {
  const base = (id: UiPreviewCommandId, label: string, readOnly: boolean, argsSchema: CommandDescriptor['argsSchema']): CommandDescriptor<never, unknown> => ({
    id,
    label,
    readOnly,
    scope: 'none',
    ...(readOnly ? {} : { toolClass: 'edit' as const }),
    macro: false,
    available: devServer,
    unavailableReason: UI_PREVIEW_UNAVAILABLE_REASON,
    argsSchema,
    impl: () => (devServer ? loadImpl(id) : Promise.resolve(null)),
  });
  return [
    base('ui.preview.apply', 'Apply design variant', false, { variant: 'string' }),
    base('ui.preview.toggle', 'Toggle design preview (before / after)', false, {}),
    base('ui.preview.clear', 'Clear design preview', false, {}),
    base('ui.preview.list', 'List design variants', true, {}),
  ];
}

const registered = new WeakSet<CommandRegistry>();

/** Idempotent registration (MCP discovery and call dispatch, rv-mcp-command-bootstrap.ts). */
export function ensureUiPreviewCommandsRegistered(registry: CommandRegistry = commandRegistry): void {
  if (registered.has(registry)) return;
  registered.add(registry);
  for (const d of createUiPreviewCommandDescriptors()) registry.register(d);
}
