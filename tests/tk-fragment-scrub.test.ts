// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// Browser vitest cannot reset modules: one initFragmentSecret() call per file (plan-2353 Phase 3b).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { bytesToBase64Url, randomBytes } from '../src/core/persistence/rv-crypto-utils';
import { redactDiagnosticsText } from '../src/core/diagnostics/rv-diagnostics-redact';
import { initFragmentSecret, getFragmentSecret } from '../src/core/hmi/password-gate';
import { takeFragmentToken } from '../src/core/persistence/rv-fragment-tokens';
import bootViewerSource from '../src/boot/boot-viewer.ts?raw';

const original = location.href;
afterEach(() => { history.replaceState(null, '', original); vi.restoreAllMocks(); });
describe('opening token scrub before any other URL consumer (tk first)', () => {
  it('captures once and scrubs both keys', () => {
    const key = bytesToBase64Url(randomBytes(32));
    const token = bytesToBase64Url(randomBytes(32));
    const secrets = `tk=${token}&k=${key}&pw=hidden`;
    history.replaceState(null, '', `${location.pathname}?mode=editor#${secrets}&panel=task`);
    initFragmentSecret();
    const nextUrlConsumer = vi.fn(() => location.hash);
    expect(nextUrlConsumer()).toBe('#panel=task');
    expect(bytesToBase64Url(getFragmentSecret()!)).toBe(key);
    expect(takeFragmentToken('tk')).toBe(token);
    expect(takeFragmentToken('tk')).toBeNull();
    initFragmentSecret();
    expect(takeFragmentToken('tk')).toBeNull();
    expect(location.search).toBe('?mode=editor');
    const redacted = redactDiagnosticsText(`https://example.invalid/#${secrets}`);
    expect(redacted).not.toContain(token); expect(redacted).not.toContain(key); expect(redacted).not.toContain('hidden');
    expect(redacted).toContain('tk=[redacted]');
  });
  it('boot calls the scrubber before any other URL consumer', () => {
    const body = bootViewerSource.slice(bootViewerSource.indexOf('export async function bootViewer'));
    expect(body.indexOf('initFragmentSecret();')).toBeLessThan(body.indexOf("import('../plugins/layout-planner')"));
    expect(body.slice(0, body.indexOf('initFragmentSecret();'))).not.toMatch(/(?:window\.)?location\.(?:hash|search|href)\s*[);]/);
  });
});
