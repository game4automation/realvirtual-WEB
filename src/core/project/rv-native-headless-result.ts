// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { refuseHeadlessNativeCommand } from '../engine/rv-native-headless-command';
import { ERR_NO_VIEWER } from '../editor/rv-editor-guard-core';
import { nativeConsentFailure } from './rv-native-consent-protocol';

/** The caller had no viewer before import(). An attachment during the join
 * cannot turn this refusal into an execution against a different document. */
export async function headlessNativeResult(command: string, args: unknown) {
  try { await refuseHeadlessNativeCommand(command, args); }
  catch (error) {
    const failure = nativeConsentFailure(error);
    if (failure) return failure;
    throw error;
  }
  return { ok: false as const, kind: 'invisible' as const, reason: ERR_NO_VIEWER };
}
