// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { NativeConsentData } from './rv-native-consent-protocol';

type ConsentFailure = NativeConsentData & { code?: unknown; kind?: unknown; message?: string; reason?: string };

/** Synchronous recognition, including parametric timeout/abort results crossing
 * command JSON. All outcomes must carry the same request identity and keys. */
export function isNativeConsentFailure(error: unknown): error is ConsentFailure {
  const e = error as Partial<ConsentFailure> | null;
  return (e?.code === 'consent-required' || e?.kind === 'consent-required'
    || e?.kind === 'timeout' || e?.kind === 'aborted')
    && typeof e.requestId === 'string' && Array.isArray(e.keys);
}

/** Only these headless commands can submit or request native rule code. */
export function canSubmitNativeCommand(command: string, args: unknown): boolean {
  const a = args as Record<string, unknown> | null;
  if (!a || typeof a !== 'object') return false;
  const definition = a.definition as { Runtime?: unknown } | undefined;
  if (definition?.Runtime === 'Sandbox') return false;
  return /^(editor\.parametric(Draft|Accept|Use)|editor\.setParametricParams|layout\.setParams|web_editor_parametric_(define|set))$/.test(command)
    || command === 'editor.setField' && a.componentType === 'ParametricComponent'
    || ['editor.addComponent', 'component.setFields'].includes(command) && a.type === 'ParametricComponent';
}
