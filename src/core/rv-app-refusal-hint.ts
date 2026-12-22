// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * The note an application profile shows when a person tries something the app does not have
 * (plan-2852 D19). A transient toast, the surface of feedback on a refused user action in this product
 * (the refused-window toast of register-window uses it, ui-surfaces W11): it is no finding about the model
 * (N1, Problems window) and no work at risk (N2, banner). It is dismissible and clears itself; a second
 * refusal replaces it (one stable id). No lock, no disabled look: the text names the action and says where
 * it works.
 */

import { appRefusalHint } from './rv-app-profile';
import { showInstruction } from './hmi/instruction-store';

export const APP_REFUSAL_HINT_ID = 'app-refusal-hint';
const HINT_DURATION_MS = 8000;

/** Opens the page of a hint link in a new tab; replaceable in tests. */
export const refusalHintLink = { open: (url: string): void => { window.open(url, '_blank', 'noopener,noreferrer'); } };

/** `property-inspector` → `Property inspector`: the name of a panel from its id (no HMI import for its title). */
export const panelName = (panelId: string): string => {
  const words = panelId.replace(/-/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
};

/** The name of the refused action: the profile's own name, the panel's name for `ui.panel.*`, else the label. */
export function refusedActionName(id: string, args: unknown, label: string): string {
  const own = appRefusalHint()?.actions?.[id];
  if (own) return own;
  if (id.startsWith('ui.panel.')) {
    const panelId = (args as { panelId?: unknown } | undefined)?.panelId;
    if (typeof panelId === 'string' && panelId !== '') return panelName(panelId);
  }
  return label;
}

/** Show the hint of the installed profile for a refused command; nothing without one. */
export function showAppRefusalHint(id: string, args: unknown, label: string): void {
  const hint = appRefusalHint();
  if (!hint) return;
  showInstruction({
    id: APP_REFUSAL_HINT_ID,
    text: hint.text.replace('{action}', refusedActionName(id, args, label)),
    anchor: { kind: 'edge', edge: 'bottom' },
    style: 'toast',
    autoClearAfterMs: HINT_DURATION_MS,
    dismissible: true,
    source: 'app-profile',
    actions: [{ label: hint.linkLabel, variant: 'text', onClick: () => refusalHintLink.open(hint.url) }],
  });
}
