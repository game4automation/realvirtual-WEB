// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { LiveAttachAnswer } from './rv-code-consent';

/** Only signalled consumers load this adapter; ordinary dialog promises stay shared. */
export function waitForCodeConsent(promise: Promise<LiveAttachAnswer>, signal: AbortSignal,
  detach: () => void): Promise<LiveAttachAnswer> {
  return new Promise(resolve => {
    let settled = false;
    const complete = (allow: LiveAttachAnswer) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', aborted);
      detach();
      resolve(allow);
    };
    const aborted = () => complete(false);
    promise.then(complete);
    signal.addEventListener('abort', aborted, { once: true });
    if (signal.aborted) aborted();
  });
}
