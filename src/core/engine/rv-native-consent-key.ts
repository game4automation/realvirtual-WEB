// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { sha256Hex } from './rv-parametric-hash';
import { nativeConsentPayload, NATIVE_RULE_API_VERSION, NATIVE_CONSENT_FORMAT_VERSION } from './rv-code-trust-inventory.mjs';

/** Version of generate(v, parts, THREE, RV), shared by consent and result hashing. */
export { NATIVE_RULE_API_VERSION, NATIVE_CONSENT_FORMAT_VERSION };

/** Separate from CodeHash/InputHash. JSON's ordered, typed tuple is unambiguous,
 * including delimiters, escaped characters and lone UTF-16 surrogates in source.
 * Call with effective source text, never a hash field read from a document. */
export function nativeConsentKey(runtime: string, code: string,
  apiVersion: number = NATIVE_RULE_API_VERSION, formatVersion: number = NATIVE_CONSENT_FORMAT_VERSION): Promise<string> {
  return sha256Hex(nativeConsentPayload(runtime, code, apiVersion, formatVersion));
}
