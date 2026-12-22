// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Synchronous secret capture stays available before any lazy UI or URL consumer. */
import { parseFragmentSecret } from '../persistence/rv-crypto-format';
import { captureFragmentToken, takeFragmentToken } from '../persistence/rv-fragment-tokens';

let _fragment: Uint8Array | null = null;
let _fragmentInit = false;
let _hashPassword: string | null = null;
let _hadFragmentParam = false;
/** Multiuser room key (`#rk=`, plan-2620): captured and scrubbed with `k`, read by the session and the RVMU guest boot. */
let _roomKey: string | null = null;

const SECRET_HASH_NAMES = new Set(['k', 'pw', 'tk', 'rk']);

/** Decode names and values once; retain public params verbatim when scrubbing. */
function parseHashParams(hash: string) {
  return hash.replace(/^#/, '').split('&').map(raw => {
    const [name = '', value = ''] = new URLSearchParams(raw).entries().next().value ?? [];
    return { raw, name, value };
  });
}

/**
 * Read the `#k=` fragment secret and optional `pw`, then scrub both from the address bar
 * (plan-267 F6). Call ONCE at the very top of boot, before any network request.
 * Idempotent. Note: the secret can still linger in the Performance navigation
 * timeline — only a strict no-third-party-script CSP fully contains it (§5.3).
 */
export function initFragmentSecret(): void {
  if (_fragmentInit || typeof window === 'undefined') return;
  _fragmentInit = true;
  const hash = window.location.hash;
  const params = parseHashParams(hash);
  _hadFragmentParam = params.some(p => p.name === 'k');
  const openingToken = params.find(p => p.name === 'tk');
  if (openingToken) captureFragmentToken('tk', openingToken.value);
  _hashPassword = params.find(p => p.name === 'pw')?.value ?? null;
  _roomKey = params.find(p => p.name === 'rk')?.value || null;
  try {
    const key = params.find(p => p.name === 'k')?.value;
    _fragment = key === undefined ? null : parseFragmentSecret(`k=${key}`);
  } catch {
    _fragment = null;
  }
  if (params.some(p => SECRET_HASH_NAMES.has(p.name))) {
    const rest = params.filter(p => !SECRET_HASH_NAMES.has(p.name)).map(p => p.raw).join('&');
    const url = window.location.pathname + window.location.search + (rest ? `#${rest}` : '');
    try {
      history.replaceState(null, '', url);
    } catch {
      // Same-document replacement also removes the secret from this history
      // entry when the History API is unavailable. Never report the caught error.
      // An explicit empty fragment keeps this a same-document navigation when
      // there are no public hash params; a reload would lose the captured key.
      try { window.location.replace(rest ? url : `${url}#`); } catch { /* checked below */ }
    }
    if (parseHashParams(window.location.hash).some(p => SECRET_HASH_NAMES.has(p.name))) {
      // Abort boot synchronously before another URL consumer can run.
      _fragment = null;
      _hashPassword = null;
      _roomKey = null;
      takeFragmentToken('tk');
      throw new Error('Could not secure this link. Please reopen it in a supported browser.');
    }
  }
}

/** Consume the optional link password once, then release the stored reference. */
export function takeHashPassword(): string | null {
  const password = _hashPassword;
  _hashPassword = null;
  return password;
}

/** Whether the address of this load carried its own `k` (it is never overruled by a kept one). */
export function hadFragmentParam(): boolean {
  return _hadFragmentParam;
}

/** Tests only: a reload. */
export function resetFragmentSecretForTests(): void {
  _fragment = _hashPassword = _roomKey = null;
  _fragmentInit = _hadFragmentParam = false;
}

/** The captured multiuser room key (`#rk=`), or null. */
export function getFragmentRoomKey(): string | null {
  return _roomKey;
}

/** The parsed fragment secret, or null when the link is incomplete/invalid. */
export function getFragmentSecret(): Uint8Array | null {
  return _fragment;
}

/** Headline of the hosted-link gate and the tab title while it is open. */
export const GATE_TITLE = 'realvirtual Digital Twin';
/** Neutral one-liner of the hosted-link gate: the project is encrypted and protected. */
export const GATE_SUBTITLE = 'This project is encrypted and password protected. Enter the password to open it.';

