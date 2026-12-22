// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { isNativeConsentFailure } from './rv-native-consent-check';

/** Small wire seam: importing a refusal never loads the grant store or runner. */
export interface NativeConsentData { requestId: string; keys: string[]; openId: number | null }
export function nativeConsentFailure(error: unknown) {
  if (!isNativeConsentFailure(error)) return null;
  const e = error;
  return { ok: false as const, kind: e.kind === 'timeout' ? 'timeout' as const
    : e.kind === 'aborted' ? 'aborted' as const : 'consent-required' as const,
    reason: e.message ?? e.reason ?? NATIVE_EDIT_CONSENT_MESSAGE,
    requestId: e.requestId, keys: [...e.keys], openId: e.openId ?? null };
}
export const NATIVE_EDIT_CONSENT_MESSAGE = "This model's component code has not been allowed in this browser. Allow it in the viewer tab, then run the command again.";
export const NATIVE_LOAD_CONSENT_MESSAGE = 'This model contains component code that has not been allowed in this browser. Saved geometry is shown. Use Settings → Security → Review native code… to decide.';
/** Preserve the domain refusal through legacy command/tool wrappers. */
export function rethrowNativeConsent(error: unknown): void { if (isNativeConsentFailure(error)) throw error; }

export type { NativeEditOptions } from './rv-native-edit-options';
