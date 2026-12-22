// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { MuLeaderLock } from '../src/core/multiuser/rv-mu-leader-lock';

/** ifAvailable is modelled against a healthy lock manager, including async release. */
function lockManager() {
  const names = new Set<string>(), requested: string[] = [];
  const manager = { request: async (name: string, _options: LockOptions, cb: (lock: Lock | null) => Promise<void>) => {
    requested.push(name);
    if (names.has(name)) { await cb(null); return; }
    names.add(name);
    try { await cb({ name, mode: 'exclusive' } as Lock); }
    finally { names.delete(name); }
  } } as Pick<LockManager, 'request'>;
  return { manager, requested, names };
}

describe('document leader Web Lock', () => {
  it('lets one host in, rejects another without queuing takeover, and releases on leave', async () => {
    const f = lockManager(), page = new EventTarget();
    const a = new MuLeaderLock(f.manager, page), b = new MuLeaderLock(f.manager, page);
    try {
      expect(await a.acquire('p/d')).toBe(true);
      expect(await b.acquire('p/d')).toBe(false);
      expect(f.requested).toEqual(['rv-sim-leader/p/d', 'rv-sim-leader/p/d']);
      a.dispose(); await Promise.resolve(); await Promise.resolve();
      expect(b.held).toBe(false);
      expect(await b.acquire('p/d')).toBe(true);
    } finally { a.dispose(); b.dispose(); }
  });

  it('isolates documents and releases both held and in-flight requests on pagehide/dispose', async () => {
    const f = lockManager(), page = new EventTarget();
    const a = new MuLeaderLock(f.manager, page), b = new MuLeaderLock(f.manager, page);
    expect(await a.acquire('p/a')).toBe(true); expect(await b.acquire('p/b')).toBe(true);
    page.dispatchEvent(new Event('pagehide'));
    await Promise.resolve(); await Promise.resolve();
    expect(a.held).toBe(false); expect(b.held).toBe(false); expect(f.names.size).toBe(0);
    expect(await a.acquire('p/a')).toBe(false);
    let run: (() => Promise<void>) | undefined;
    const delayed = { request: (_name: string, _options: LockOptions, cb: (lock: Lock | null) => Promise<void>) => new Promise<void>(resolve => {
      run = async () => { await cb({ name: 'delayed', mode: 'exclusive' } as Lock); resolve(); };
    }) } as Pick<LockManager, 'request'>;
    const c = new MuLeaderLock(delayed, page), pending = c.acquire('p/a'); c.dispose();
    await run!(); expect(await pending).toBe(false); expect(c.held).toBe(false);
  });

  it('fails closed without Web Locks and has a healthy supported counterpart', async () => {
    // Explicit null represents a browser without navigator.locks.
    const unavailable = new MuLeaderLock(null, new EventTarget());
    const healthy = new MuLeaderLock(lockManager().manager, new EventTarget());
    try {
      expect(unavailable.supported).toBe(false); expect(await unavailable.acquire('p/d')).toBe(false);
      expect(healthy.supported).toBe(true); expect(await healthy.acquire('p/d')).toBe(true);
    } finally { unavailable.dispose(); healthy.dispose(); }
  });
});
