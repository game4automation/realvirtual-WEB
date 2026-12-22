// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
/** Per-consumer execution lifetime. No ambient viewer/command state. */
export interface ParametricRunOptions {
  signal?: AbortSignal;
  requestedByCommand?: boolean;
  /** Defaults to true for interactive rebuilds, false for commands. Automatic
   * placement and load replay must pass false so readiness never waits for UI. */
  allowConsentDialog?: boolean;
  /** Supplied by the lazy command body; core never constructs command refusals. */
  consentRequired?: (keys: string[], reason?: string) => Error;
}
export function checkParametricRequest(signal?: AbortSignal): void { signal?.throwIfAborted(); }
/** The work must also check signal/current before side effects. This detaches
 * the queue even from an uncancellable decode or third-party init hook. */
export function awaitParametricRequest<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const aborted = () => { cleanup(); reject(signal.reason); };
    signal.addEventListener('abort', aborted, { once: true });
    const cleanup = () => signal.removeEventListener('abort', aborted);
    work.then(value => { cleanup(); resolve(value); }, error => { cleanup(); reject(error); });
    if (signal.aborted) { cleanup(); aborted(); }
  });
}
