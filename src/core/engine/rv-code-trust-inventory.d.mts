// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
export const TRUSTED_LIBRARY_CODE_ORIGIN: 'https://library.realvirtual.io';
export const NATIVE_RULE_API_VERSION: 1;
export const NATIVE_CONSENT_FORMAT_VERSION: 1;
export const CONTENT_TRUST_LIMITS: Readonly<{ keys: number; depth: number; hashes: number;
  sourceChars: number; documents: number; childBytes: number; links: number; intakes: number; intakeBytes: number }>;
export function nativeConsentPayload(runtime: string, code: string, apiVersion?: number, formatVersion?: number): string;
export function inventoryGlbCode(bytes: Uint8Array, readers: {
  readJson(bytes: Uint8Array): Record<string, unknown> | null;
  unpack(bytes: Uint8Array, budget: { count: number; bytes: number }): Uint8Array[];
}, current?: () => boolean): Generator<{ kind: 'WebComponent' | 'Sandbox' | 'Three'; code: string }>;
