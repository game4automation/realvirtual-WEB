// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DEFAULT_TRUSTED_CODE_SOURCES, TRUSTED_CODE_SOURCES_KEY, setTrustedCodeSources,
  trustedCodeSources, trustedCodePolicyGeneration, validateTrustedCodeOrigin } from '../src/core/project/rv-trusted-code-sources';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { createQueryCommandDescriptors } from '../src/core/hmi/query-commands';
let data: Map<string, string>;
beforeEach(() => {
  data = new Map();
  vi.stubGlobal('localStorage', { getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => { data.set(k, v); } });
});
afterEach(() => vi.unstubAllGlobals());
it('defaults a fresh profile, preserves explicit [], and never persists defaults on a read', () => {
  expect(trustedCodeSources()).toEqual(DEFAULT_TRUSTED_CODE_SOURCES); expect(data.size).toBe(0);
  setTrustedCodeSources([]); expect(trustedCodeSources()).toEqual([]);
  expect(data.get(TRUSTED_CODE_SOURCES_KEY)).toBe('[]');
});
it.each(['http://example.com', 'https://example.com/path', 'https://example.com/?a=1', 'https://example.com/#x',
  'https://*.example.com', 'https://user:pass@example.com', 'file:///x', 'data:text/plain,x', 'https://example.com/..',
  'https://example.com\\path', 'https://example.com?', 'https://example.com#', 'not an origin'])('rejects unsafe origin %s', value => {
  expect(() => validateTrustedCodeOrigin(value)).toThrow();
});
it.each(['https://example.com', 'https://example.com:8443', 'http://localhost:5173', 'http://127.0.0.1:5100', 'http://[::1]:5100'])('accepts %s', value => {
  expect(validateTrustedCodeOrigin(value)).toBe(new URL(value).origin);
});
it('normalizes origin spelling and rejects normalized duplicates', () => {
  expect(validateTrustedCodeOrigin(' HTTPS://EXAMPLE.COM:443/ ')).toBe('https://example.com');
  expect(() => setTrustedCodeSources(['https://example.com', 'https://EXAMPLE.com:443/'])).toThrow(/already/);
});
it('uses exact origins, including ports and subdomains', () => {
  setTrustedCodeSources(['https://example.com:8443']);
  expect(trustedCodeSources().includes('https://example.com')).toBe(false);
  expect(trustedCodeSources().includes('https://sub.example.com:8443')).toBe(false);
});
it.each(['oops', '{}', '[42]', '["http://insecure.test"]'])('fails closed for invalid storage %s', raw => {
  data.set(TRUSTED_CODE_SOURCES_KEY, raw); expect(trustedCodeSources()).toEqual([]);
});
it('surfaces write failures and retains the actual policy and generation', () => {
  setTrustedCodeSources(['https://example.com']); const generation = trustedCodePolicyGeneration();
  vi.stubGlobal('localStorage', { getItem: (k: string) => data.get(k) ?? null, setItem: () => { throw new Error('quota'); } });
  expect(() => setTrustedCodeSources([])).toThrow(/could not be saved/);
  expect(trustedCodeSources()).toEqual(['https://example.com']); expect(trustedCodePolicyGeneration()).toBe(generation);
});
it('has one read-only query with no setting write command', async () => {
  const registry = new CommandRegistry();
  for (const descriptor of createQueryCommandDescriptors({ privateAvailable: false })) registry.register(descriptor);
  const descriptor = registry.get('codeConsent.trustedSources')!;
  expect(descriptor).toMatchObject({ readOnly: true, macro: false, argsSchema: {} });
  const impl = await descriptor.impl();
  const value = await impl!.run({} as never, {} as never);
  expect(value).toMatchObject({ origins: ['https://library.realvirtual.io'] });
  expect(registry.list().filter(d => d.id.startsWith('codeConsent.')).map(d => d.id)).toEqual(['codeConsent.trustedSources']);
});
