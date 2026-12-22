// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import type { LicenseStatus } from './license-store';
import { getLicenseSnapshot } from './license-store';

/** CONNECT launch intent, independent of the viewer simulation mode. */
export type StartMode = 'gateway' | 'user' | 'developer';
export type StartModeDenial =
  | 'commercial-required' | 'no-web-hmi' | 'license-expired' | 'license-invalid' | 'phase-4-required';

/** What the caller knows about the machine; the license status alone cannot tell it. */
export interface StartModeContext {
  /** A user build is already installed on this machine. */
  userBuildInstalled?: boolean;
}

/**
 * Why `mode` may not be chosen, or null when it may (plan-2558).
 * Gateway is always allowed. `connect-interface` has no WEB HMI (K12). User and developer need
 * `web-commercial`. An expired commercial license (`Degraded`) blocks choosing or installing the
 * user build, but an already installed one keeps running (K6, U2: only updates stop).
 * Developer stays off until Phase 4. Missing or unknown products fail closed for HMI modes.
 */
export function getStartModeDenial(
  mode: StartMode, status: LicenseStatus | null, context: StartModeContext = {},
): StartModeDenial | null {
  if (mode === 'gateway') return null;
  if (status?.product === 'connect-interface') return 'no-web-hmi';
  if (status?.product !== 'web-commercial') return 'commercial-required';
  if (status.state === 'Degraded') {
    return mode === 'user' && context.userBuildInstalled === true ? null : 'license-expired';
  }
  if (!status.gatewayAllowed || (status.state !== 'LicensedAnnual' && status.state !== 'LicensedLifetime')) return 'license-invalid';
  // Developer authorization and workspace setup arrive together in Phase 4.
  return mode === 'developer' ? 'phase-4-required' : null;
}

/** Pure permission function over {@link getStartModeDenial}. */
export function canUseStartMode(mode: StartMode, status: LicenseStatus | null, context?: StartModeContext): boolean {
  return getStartModeDenial(mode, status, context) === null;
}

/** Selector using the current license-store snapshot. */
export function selectCanUseStartMode(mode: StartMode, context?: StartModeContext): boolean {
  return canUseStartMode(mode, getLicenseSnapshot().status, context);
}
