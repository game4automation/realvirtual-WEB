// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { isLoopbackHostname as isGatewayLoopback } from './connect-state';
export { isGatewayLoopback };

/** Minimal Permissions API seam, also usable by browsers without these permission names. */
export interface GatewayPermissions {
  query(descriptor: { name: PermissionName }): PromiseLike<{ state: PermissionState }>;
}

/** Query only the target's permission; an unknown split name falls back to legacy Chrome. Never prompts. */
export async function gatewayNetworkPermission(
  serverUrl: string,
  permissions: GatewayPermissions | undefined,
): Promise<PermissionState | undefined> {
  if (!permissions) return undefined;
  const name = isGatewayLoopback(new URL(serverUrl).hostname) ? 'loopback-network' : 'local-network';
  try {
    return (await permissions.query({ name: name as PermissionName })).state;
  } catch (error) {
    // Unknown permission names throw TypeError. Other failures do not establish a denial either.
    if (!(error instanceof TypeError)) return undefined;
  }
  try {
    return (await permissions.query({ name: 'local-network-access' as PermissionName })).state;
  } catch {
    return undefined;
  }
}
