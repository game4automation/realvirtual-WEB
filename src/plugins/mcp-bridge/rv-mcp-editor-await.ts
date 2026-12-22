// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-mcp-editor-await — how `web_editor_open` waits for the editor to come up
 * (LOP #450, half 2).
 *
 * It used to poll for an active document until a 110 s timeout and then say
 * "model load failed or timed out" - whatever had happened. An activation that
 * failed, was handed back (`_abandonActivation` leaves the mode) or sits on a
 * dialog nobody can answer will never produce a context, so waiting out the
 * clock only costs the agent minutes. This waits only while the activation is
 * still genuinely going and returns the REAL reason as soon as it cannot
 * succeed. A big model that is still loading is none of those cases and keeps
 * its full budget.
 */

import type { ActiveAssetContext } from '../../core/editor/active-asset-store';

/** What the wait can observe. Injectable so the failure paths are tested by signal, not by clock. */
export interface EditorAwaitProbe {
  context(): ActiveAssetContext | null;
  activeMode(): string | null;
  /** Kind of an editor dialog that is waiting for a human, or null. */
  pendingDialog(): string | null;
  now(): number;
  sleep(ms: number): Promise<void>;
}

export type EditorAwaitResult =
  | { readonly ctx: ActiveAssetContext }
  | { readonly error: string };

export const EDITOR_AWAIT_TIMEOUT_MS = 110_000;

export async function awaitEditorContext(
  probe: EditorAwaitProbe,
  notDocId?: string,
  timeoutMs = EDITOR_AWAIT_TIMEOUT_MS,
): Promise<EditorAwaitResult> {
  const t0 = probe.now();
  for (;;) {
    const ctx = probe.context();
    if (ctx && ctx.doc.id !== notDocId) return { ctx };
    // The editor mode was handed back during activation: the open failed for good.
    if (probe.activeMode() !== 'editor') {
      return {
        error: `Editor did not activate: the editor mode was left while the document was opening (active mode: ${probe.activeMode() ?? 'none'}). `
          + 'The model failed to load - see web_errors / the Problems panel for the reason.',
      };
    }
    // A dialog that is still on screen was declined by the MCP policy, i.e. it needs a human.
    const dialog = probe.pendingDialog();
    if (dialog) {
      return {
        error: `Editor did not activate: it is waiting for the dialog "${dialog}", which only a person can answer. `
          + 'Answer it in the browser tab, or close the editor and retry.',
      };
    }
    if (probe.now() - t0 > timeoutMs) {
      return { error: `Editor did not activate within ${Math.round(timeoutMs / 1000)} s (the model is still loading or the load stalled) - check web_editor_status and web_errors.` };
    }
    await probe.sleep(150);
  }
}
