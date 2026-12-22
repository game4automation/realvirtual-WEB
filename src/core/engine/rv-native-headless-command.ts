// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { canSubmitNativeCommand } from '../project/rv-native-consent-check';
import { nativeGrants } from '../project/rv-native-grants';
import { nativeConsentKey } from './rv-native-consent-key';
import { reportNativeConsentRequired } from './rv-parametric-problems';
import { nativeConsentFailure } from '../project/rv-native-consent-protocol';

/** No target is guessed without a host. The request can name only definitions
 * actually supplied by the caller; the command ends here, with no continuation. */
export async function refuseHeadlessNativeCommand(command: string, args: unknown): Promise<void> {
  const a = args as Record<string, unknown> | null;
  if (!a) return;
  if (!canSubmitNativeCommand(command, args)) return;
  const definition = a.definition as { Runtime?: unknown; Code?: unknown } | undefined;
  if (definition?.Runtime === 'Sandbox') return;
  const code = typeof definition?.Code === 'string' ? definition.Code : typeof a.code === 'string' ? a.code : undefined;
  const keys = code !== undefined && definition?.Runtime === 'Three' ? [await nativeConsentKey('Three', code)] : [];
  const error = nativeGrants.consentRequired(undefined, keys);
  reportNativeConsentRequired(error);
  throw error;
}

/** Legacy tool JSON uses the same domain result as the command door. */
export async function headlessNativeCommandResult(command: string, args: unknown): Promise<Record<string, unknown>> {
  try { await refuseHeadlessNativeCommand(command, args); }
  catch (e) {
    const failure = nativeConsentFailure(e);
    if (failure) return { ...failure, error: failure.reason };
    throw e;
  }
  return { error: 'Viewer not ready' };
}
