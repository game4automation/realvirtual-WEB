// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { readLocalStorage, writeLocalStorage } from '../rv-safe-storage';
import { contentCodeTrust } from '../engine/rv-script-trust';

export const TRUSTED_CODE_SOURCES_KEY = 'rv-trusted-code-sources';
export const DEFAULT_TRUSTED_CODE_SOURCES: readonly string[] = Object.freeze(['https://library.realvirtual.io']);
const listeners = new Set<() => void>();
let serialized: string | null | undefined;
let origins: readonly string[] = DEFAULT_TRUSTED_CODE_SOURCES;


/** A whole HTTP origin, never a URL path, credential, wildcard or pattern. */
export function validateTrustedCodeOrigin(value: string): string {
  const text = value.trim();
  let url: URL;
  try { url = new URL(text); } catch { throw new Error('Enter a valid origin (scheme, host and optional port).'); }
  const loopback = url.hostname === 'localhost' || url.hostname === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) throw new Error('Use HTTPS, or HTTP on loopback.');
  if (url.username || url.password || url.search || url.hash || url.hostname.includes('*') || /[\s\x00-\x1f]/.test(text)
    || !/^https?:\/\/[^/?#\\]+\/?$/i.test(text)) throw new Error('Enter an origin without a path, credentials, query or wildcard.');
  return url.origin;
}

function validated(values: readonly string[]): readonly string[] {
  const next = values.map(validateTrustedCodeOrigin);
  if (new Set(next).size !== next.length) throw new Error('This origin is already listed.');
  return Object.freeze(next);
}

/** Missing storage uses the default; an explicit empty or invalid entry stays closed. */
export function trustedCodeSources(): readonly string[] {
  const raw = readLocalStorage(TRUSTED_CODE_SOURCES_KEY);
  if (raw !== serialized) {
    const initialized = serialized !== undefined;
    serialized = raw;
    try {
      const value: unknown = raw === null ? DEFAULT_TRUSTED_CODE_SOURCES : JSON.parse(raw);
      origins = Array.isArray(value) && value.every(v => typeof v === 'string') ? validated(value) : Object.freeze([]);
    } catch { origins = Object.freeze([]); }
    if (initialized) contentCodeTrust.revision++;
    for (const listener of listeners) listener();
  }
  return origins;
}

/** User settings UI only. No model, project, URL or command adapter writes here. */
export function setTrustedCodeSources(values: readonly string[]): void {
  trustedCodeSources();
  const next = validated(values);
  if (!writeLocalStorage(TRUSTED_CODE_SOURCES_KEY, JSON.stringify(next))) throw new Error('Trusted code sources could not be saved.');
  trustedCodeSources();
}

export function trustedCodePolicyGeneration(): number { trustedCodeSources(); return contentCodeTrust.revision; }
export function subscribeTrustedCodeSources(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
if (typeof window !== 'undefined') window.addEventListener('storage', event => {
  if (event.key === TRUSTED_CODE_SOURCES_KEY || event.key === null) trustedCodeSources();
});
