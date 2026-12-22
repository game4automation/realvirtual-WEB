// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { viewerService } from '../core/hmi/usage-gate';
import { installServiceStartTarget } from '../core/hmi/connect-service-target';
import type { RVViewer } from '../core/rv-viewer';

/** One exchange per boot. Neither the one-time token nor the session enters storage. */
export async function attestViewerService(params: URLSearchParams): Promise<void> {
  if (!params.has('service')) return;
  viewerService.attempted = true;
  viewerService.sessionId = '';
  viewerService.trustProjectCode = false;
  try {
    const response = await fetch('/web/service/attest', {
      method: 'POST', credentials: 'same-origin', mode: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: params.get('service') }),
    });
    const body: unknown = await response.json();
    if (!response.ok || !body || typeof body !== 'object'
      || !('sessionId' in body) || typeof body.sessionId !== 'string' || !body.sessionId.trim()) {
      throw new Error('Attestation refused');
    }
    viewerService.sessionId = body.sessionId;
    viewerService.trustProjectCode = params.get('trustProjectCode') === '1';
    viewerService.project = params.get('project') ?? '';
    // plan-2687 fix 1/5: the start target is captured here, once; openDocument() rewrites ?doc later.
    installServiceStartTarget(params.get('doc'));
  } catch {
    // Do not log a request, response or error object that could contain credentials.
    console.warn('[Headless mode] terms not confirmed');
  } finally {
    params.delete('service');
    const url = new URL(window.location.href);
    url.searchParams.delete('service');
    window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash);
  }
}

/** Open the bridge before model loading, so failed/slow loads still report their state. */
export async function startViewerService(viewer: RVViewer): Promise<boolean> {
  if (!viewerService.sessionId) return false;
  const { McpBridgePlugin } = await import('../plugins/mcp-bridge-plugin');
  viewer.use(new McpBridgePlugin(), 'core');
  return true;
}
