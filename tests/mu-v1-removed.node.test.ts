// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

// plan-2383 Phase 2 - 9.3d (negative: v1 is gone) and the transport interface smoke test.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { MultiuserPlugin } from '../src/plugins/multiuser-plugin';
import { createLoopbackPair } from '../src/core/multiuser/rv-mu-transport';
import { loadMultiuserSettings } from '../src/core/hmi/multiuser-settings-store';

const root = join(__dirname, '..');
const read = (f: string) => readFileSync(join(root, f), 'utf8');

describe('multiuser v1 removed (9.3d)', () => {
  it('plugin exposes no v1 send API and no operator role', () => {
    const p = new MultiuserPlugin() as unknown as Record<string, unknown>;
    for (const name of ['writeSignal', 'jogDrive', 'stopDrive', 'toggleSharedView', 'sendLookAt', 'sendCursorRay']) {
      expect(p[name], name).toBeUndefined();
    }
  });

  it('source has no v1 wire messages, name fallback or operator role', () => {
    const src = read('src/plugins/multiuser-plugin.ts');
    for (const needle of ['signal_write', 'drive_jog', 'drive_stop', 'shared_view_on', 'lastPathSegment', 'new WebSocket']) {
      expect(src, needle).not.toContain(needle);
    }
    expect(src).not.toMatch(/'operator'/);
    expect(read('src/core/hmi/multiuser-settings-store.ts')).not.toMatch(/'operator'/);
    expect(read('src/core/types/plugin-types.ts')).not.toMatch(/'observer' \| 'operator'/);
  });

  it('an unconfirmed join creates no transport and normalizes legacy roles', () => {
    const p = new MultiuserPlugin();
    let created = 0;
    p.transportFactory = () => { created++; throw new Error('must not be called'); };
    p.joinSession('ws://example/relay', 'Ada', '#fff', 'operator', 'ABC');
    expect(created).toBe(0);
    expect(p.isConnected).toBe(false);
    expect(p.localRole).toBe('observer'); // an operator request never survives
    expect(p.snapshot.status).toBe('idle');
    expect(p.snapshot.pendingConfirmation?.kind).toBe('foreign-relay');
  });

  it('a stored legacy operator role loads as observer', () => {
    const store = new Map<string, string>([['rv-multiuser-settings', JSON.stringify({ role: 'operator' })]]);
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); }, clear: () => store.clear(),
    });
    try { expect(loadMultiuserSettings().role).toBe('observer'); } finally { vi.unstubAllGlobals(); }
  });
});

describe('transport interface', () => {
  it('loopback pair delivers in order and reports state', async () => {
    const [a, b] = createLoopbackPair();
    const got: string[] = [];
    const states: string[] = [];
    b.onMessage(m => got.push(m));
    a.onStateChange(s => states.push(s));
    await Promise.all([a.open(), b.open()]);
    a.send('1');
    a.send('2');
    await Promise.resolve();
    expect(got).toEqual(['1', '2']);
    a.close();
    expect(a.state).toBe('closed');
    expect(states).toContain('open');
  });
});
