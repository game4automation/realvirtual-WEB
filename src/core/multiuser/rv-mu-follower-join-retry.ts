// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { MuTransport, MuTransportFactory, MuTransportState } from './rv-mu-transport';

/** A stream observer may still occupy the last relay slot after its close deadline.
 * Retry the regular join once, on a fresh socket; its applier still expects a fresh snapshot.
 */
export function withFollowerJoinRetry(factory: MuTransportFactory, onError: (message: string) => void,
  clock = { setTimeout: (cb: () => void, ms: number): unknown => setTimeout(cb, ms),
    clearTimeout: (h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>) }): MuTransportFactory {
  return url => {
    const messages = new Set<(raw: string) => void>(), states = new Set<(state: MuTransportState) => void>();
    let transport: MuTransport, offs: Array<() => void> = [], timer: unknown;
    let disposed = false, retried = false, joined = false, join = '', retrying = false;
    const detach = () => { for (const off of offs.splice(0)) off(); transport?.close(); };
    const fail = (message: string) => { if (!disposed) { wrapper.close(); onError(message); } };
    const bind = () => {
      transport = factory(url);
      offs.push(transport.onMessage(raw => {
        if (disposed) return;
        let frame: { type?: string; code?: string; message?: string };
        try { frame = JSON.parse(raw); } catch { return; }
        if (!frame || typeof frame !== 'object') return;
        if (!joined && frame.type === 'error') {
          if (!/room_full|session_full|room full|session is full/i.test(`${frame.code} ${frame.message}`)) {
            fail(frame.message || 'Unable to join session.'); return;
          }
          if (retried) { fail('Session is full'); return; }
          retried = retrying = true; detach();
          timer = clock.setTimeout(() => {
            timer = undefined;
            if (disposed) return;
            try {
              bind();
              void transport.open().then(() => {
                if (!disposed) { retrying = false; transport.send(join); }
              }).catch(() => fail('Unable to join session.'));
            } catch { fail('Unable to join session.'); }
          }, 1000);
          return;
        }
        if (frame.type === 'room_state') { joined = true; join = ''; }
        for (const cb of messages) cb(raw);
      }), transport.onStateChange(state => {
        if (!disposed && !retrying) for (const cb of states) cb(state);
      }));
    };
    const wrapper: MuTransport = {
      get state() { return disposed ? 'closed' : retrying ? 'connecting' : transport.state; },
      open: async () => { if (!disposed) await transport.open(); },
      close() {
        if (disposed) return;
        disposed = true; if (timer !== undefined) clock.clearTimeout(timer); timer = undefined;
        detach(); messages.clear(); states.clear(); join = '';
      },
      send(raw) {
        if (disposed) return;
        try { if (JSON.parse(raw).type === 'room_join') join = raw; } catch { /* Transport strings remain opaque. */ }
        if (!retrying) transport.send(raw);
      },
      onMessage(cb) { messages.add(cb); return () => { messages.delete(cb); }; },
      onStateChange(cb) { states.add(cb); return () => { states.delete(cb); }; },
    };
    bind(); return wrapper;
  };
}
