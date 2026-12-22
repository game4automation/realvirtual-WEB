// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { randomUuid } from '../../core/engine/rv-random-uuid';
import { onParametricTeardown } from './planner-parametric-lifecycle';
// Below web_execute's 120-second budget, including time spent in the edit queue.
export const PARAMETRIC_COMMAND_DEADLINE_MS = 90_000;
export function parametricRequestRefusal(message: string, openId?: number, keys: string[] = [],
  kind: 'consent-required' | 'timeout' | 'aborted' = 'consent-required'): Error {
  // Preserve the discriminator read by isNativeConsentFailure/rethrowNativeConsent.
  // The command response uses kind to distinguish consent, timeout and cancellation.
  return Object.assign(new Error(message), { code: 'consent-required', kind,
    requestId: randomUuid(), keys, openId: openId ?? null });
}
/** Only layout.setParams registers a tracked lifetime. */
export function parametricCommandLifetime(owner: object, signal?: AbortSignal, openId?: number) {
  const controller = new AbortController();
  const aborted = () => controller.abort(parametricRequestRefusal('Parametric request aborted. Retry the command.', openId, [], 'aborted'));
  const off = onParametricTeardown(owner, aborted);
  signal?.addEventListener('abort', aborted, { once: true });
  if (signal?.aborted) aborted();
  const timer = setTimeout(() => controller.abort(parametricRequestRefusal(
    'Parametric request timed out while waiting for the edit queue or geometry rebuild. Retry the command.', openId, [], 'timeout')), PARAMETRIC_COMMAND_DEADLINE_MS);
  return { signal: controller.signal, dispose() { off(); clearTimeout(timer); signal?.removeEventListener('abort', aborted); } };
}
