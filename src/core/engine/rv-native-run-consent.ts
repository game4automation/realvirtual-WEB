// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { nativeConsentKey } from './rv-native-consent-key';
import { computeCodeHash } from './rv-parametric-hash';
import { mintNativeConsent } from './rv-parametric-native';
import { nativeGrantDecision } from '../project/rv-native-grant-decision';
import { nativeGrants } from '../project/rv-native-grants';
import { reportNativeConsentRequired } from './rv-parametric-problems';
import { hasTrustedCodeKey } from './rv-content-code-trust';

export function requireNativeGrant(openId: number | undefined, key: string, requestedByCommand = false): void {
  if (nativeGrantDecision({ openId, key }) === 'granted'
    || nativeGrants.isOpen(openId) && hasTrustedCodeKey('Three', key)) return;
  const error = nativeGrants.consentRequired(openId, [key], requestedByCommand);
  const fromBytes = openId && nativeGrants.inspectOpening(openId).byteKeys.includes(key);
  reportNativeConsentRequired(error, !requestedByCommand && fromBytes ? 'load' : 'command');
  throw error;
}

/** No pending execution or host Promise. Exact content evidence is rechecked;
 * it mints a run token without creating a session or persisted user grant. */
export async function nativeRunConsent(openId: number | undefined, code: string) {
  const key = await nativeConsentKey('Three', code);
  const codeHash = await computeCodeHash(code);
  if (openId) nativeGrants.rememberCode(openId, key, 'Three', code);
  // One decision for token creation and every pre-run recheck, including fixed
  // origin and embedded evidence; a closed opening can never mint a token.
  requireNativeGrant(openId, key);
  return mintNativeConsent(codeHash, key, openId!);
}
