// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// One initFragmentSecret() call per file: browser vitest cannot reset modules (plan-2353 Phase 3b).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { bytesToBase64Url, randomBytes } from '../src/core/persistence/rv-crypto-utils';
import { redactDiagnosticsText } from '../src/core/diagnostics/rv-diagnostics-redact';
import { initFragmentSecret, getFragmentSecret } from '../src/core/hmi/password-gate';
import { takeFragmentToken } from '../src/core/persistence/rv-fragment-tokens';

const original = location.href;
afterEach(() => { history.replaceState(null, '', original); vi.restoreAllMocks(); });
describe('opening token scrub before any other URL consumer (k first)', () => {
  it('captures once and scrubs both keys', () => {
    const key = bytesToBase64Url(randomBytes(32));
    const token = bytesToBase64Url(randomBytes(32));
    const secrets = `k=${key}&pw=hidden&tk=${token}`;
    history.replaceState(null, '', `${location.pathname}?mode=editor#${secrets}&panel=task`);
    initFragmentSecret();
    expect(location.hash).toBe('#panel=task');
    expect(bytesToBase64Url(getFragmentSecret()!)).toBe(key);
    expect(takeFragmentToken('tk')).toBe(token);
    expect(takeFragmentToken('tk')).toBeNull();
    expect(location.search).toBe('?mode=editor');
    const redacted = redactDiagnosticsText(`https://example.invalid/#${secrets}`);
    expect(redacted).not.toContain(token); expect(redacted).not.toContain(key); expect(redacted).not.toContain('hidden');
    expect(redacted).toContain('tk=[redacted]');
  });
});
