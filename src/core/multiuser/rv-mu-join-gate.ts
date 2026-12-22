// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { HOSTED_RELAY_URL } from './rv-mu-defaults';
export { HOSTED_RELAY_URL } from './rv-mu-defaults';

export type MultiuserTransport = 'auto' | 'connect' | 'same-machine' | 'hosted';
export const HOSTED_CONSENT_TEXT = "Session state is relayed encrypted through realvirtual's server";

export interface JoinGateInput {
  relayUrl: string;
  pageOrigin: string;
  /** Present only when CONNECT served this page, never a stored server proposal. */
  connectOrigin?: string;
  transport: MultiuserTransport;
  hostedConsentGiven: boolean;
  fromLink: boolean;
}
export interface JoinDecision {
  action: 'connect' | 'confirm-foreign-relay' | 'confirm-hosted';
  relayUrl: string;
}

/** WebSocket origins compare with HTTP page origins, including port. */
function origin(value: string): string | undefined {
  try {
    const url = new URL(value);
    if (url.username || url.password) return undefined;
    if (url.protocol === 'ws:') url.protocol = 'http:';
    if (url.protocol === 'wss:') url.protocol = 'https:';
    return /^https?:$/.test(url.protocol) ? url.origin : undefined;
  } catch { return undefined; }
}

export function decideJoin(input: JoinGateInput): JoinDecision {
  const relayUrl = input.relayUrl.trim() || (input.transport === 'hosted' ? HOSTED_RELAY_URL : '');
  const decision = (action: JoinDecision['action']): JoinDecision => ({ action, relayUrl });
  if (!relayUrl && input.transport === 'same-machine') return decision(input.fromLink ? 'confirm-foreign-relay' : 'connect');
  const relayOrigin = origin(relayUrl);
  const hosted = relayOrigin === origin(HOSTED_RELAY_URL);
  if (hosted && !input.hostedConsentGiven) return decision('confirm-hosted');
  const pageOrigin = origin(input.pageOrigin);
  if (relayOrigin && pageOrigin && origin(input.connectOrigin ?? '') === pageOrigin && relayOrigin === pageOrigin) {
    return decision('connect');
  }
  if (input.fromLink || !relayOrigin || (!hosted && relayOrigin !== pageOrigin)) return decision('confirm-foreign-relay');
  return decision('connect');
}
