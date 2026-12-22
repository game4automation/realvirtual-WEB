// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * The `GET /agent-approval` query to CONNECT. Loaded by `refreshConnectAgentApproval()` in
 * ai-consent-store.ts only when a decision is pending (consent dialog, welcome modal, a connected
 * gateway); the result goes back through `applyConnectAgentApproval()`.
 */

import { getConnectSnapshot } from './connect-state';
import { applyConnectAgentApproval, isCurrentApprovalGeneration, type ConnectAgentApproval } from './ai-consent-store';

const AGENT_APPROVAL_TIMEOUT_MS = 2000;

/** A cross-origin request could trigger preflight / Local Network Access prompts. */
export async function fetchConnectAgentApproval(generation: number): Promise<void> {
  const serverUrl = getConnectSnapshot().serverUrl;
  let approval: ConnectAgentApproval | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (typeof location === 'undefined' || new URL(serverUrl).origin !== location.origin) return;
    const controller = new AbortController();
    timer = setTimeout(() => controller.abort(), AGENT_APPROVAL_TIMEOUT_MS);
    // This endpoint accepts only the local page; never attach CONNECT REST keys.
    const response = await fetch(`${serverUrl.replace(/\/$/, '')}/agent-approval`, {
      headers: { 'X-RV-Local-Page': '1' }, cache: 'no-store', signal: controller.signal,
    });
    if (response.status !== 200) return;
    const value: unknown = await response.json();
    if (!value || typeof value !== 'object' || Array.isArray(value)) return;
    const record = value as Record<string, unknown>;
    if (typeof record.alwaysAllowLocalAgents !== 'boolean' || typeof record.version !== 'string'
      || typeof record.licenseAccepted !== 'boolean') return;
    approval = { alwaysAllow: record.alwaysAllowLocalAgents, version: record.version, licenseAccepted: record.licenseAccepted };
  } catch {
    // Unreachable, older and rejecting gateways leave the existing browser gate in charge.
  } finally {
    clearTimeout(timer);
    if (isCurrentApprovalGeneration(generation)) applyConnectAgentApproval(serverUrl, approval);
  }
}
