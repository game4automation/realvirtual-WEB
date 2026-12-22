// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

// Operator-facing licence texts, split from license-store.ts so they load with the licence UI
// (ConnectPanel, LicenseSection) instead of the startup path (plan-2261, eager-source ratchet).

import { deriveConnectRegistrationState, humanizeReason, type LicenseStatus } from './license-store';
export { offlineActivationErrorMessage, activationErrorMessage, deactivationErrorMessage,
  rejectionLinks, LICENSE_MOVE_DOCS_URL } from './license-error-messages';

export function isRegistrationEmailValid(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
}

export const REGISTER_CONNECT_DONE_MS = 1600;

/** Every registration host uses this presentation; only the small phase flag is needed by eager chrome. */
export function deriveRegisterConnectPresentation(status: LicenseStatus | null) {
  const state = deriveConnectRegistrationState(status);
  const { phase } = state;
  const registration = status?.registration;
  const hint = registration?.status === 'portalUnreachable'
    ? 'The registration portal is currently unreachable. CONNECT will keep trying. For an air-gapped machine, choose Activate offline.'
    : registration?.status === 'expired'
      ? 'This registration request expired. Enter your email again to request a new link, or choose Activate offline.'
      : phase === 'waiting'
        ? `We sent you a link to confirm this computer. Click it, then come back here.${registration?.email ? ` (${registration.email})` : ''}`
        : undefined;
  return { ...state, email: registration?.email ?? '', hint,
    actionLabel: 'Register free',
  };
}

export interface LicensePresentation {
  kind: 'licensed' | 'free' | 'pending' | 'warning';
  label: string;
  detail?: string;
  actionLabel?: string;
  productLabel?: string;
}

/** Derive all operator-facing state from one backend snapshot. */
export function deriveLicensePresentation(status: LicenseStatus): LicensePresentation {
  const presentation = deriveTierPresentation(status);
  const productLabel = status.product === 'web-commercial' ? 'WEB Commercial'
    : status.product === 'connect-interface' ? 'Interface licence'
      : status.product === 'unknown' ? 'Unknown licence product' : undefined;
  return {
    ...presentation,
    ...(productLabel ? { productLabel } : {}),
    ...(status.product === 'unknown' || status.warning === 'LICENSE_PRODUCT_UNKNOWN'
      ? { kind: 'warning' as const } : {}),
  };
}

function deriveTierPresentation(status: LicenseStatus): LicensePresentation {
  if (status.state === 'Degraded') {
    return {
      kind: 'warning',
      label: `License degraded - ${humanizeReason(status.error)}`,
      actionLabel: 'Activate license...',
    };
  }
  switch (status.state) {
    case 'LicensedAnnual':
      return {
        kind: 'licensed',
        label: `License: Annual - ${status.maxSignals} signals`,
        detail: status.licenseKeyMasked ?? undefined,
        actionLabel: 'Deactivate...',
      };
    case 'LicensedLifetime':
      return {
        kind: 'licensed',
        label: `License: Lifetime - ${status.maxSignals >= 2_147_483_647 ? 'Unlimited' : status.maxSignals} signals`,
        detail: status.licenseKeyMasked ?? undefined,
        actionLabel: 'Deactivate...',
      };
    case 'LicensedCommunity':
      return {
        kind: 'free',
        label: `Free - ${status.admittedSignals} / ${status.maxSignals} signals`,
        actionLabel: 'Enter license key...',
      };
    case 'PendingRegistration':
      return {
        kind: 'pending',
        label: 'License: Waiting for confirmation',
        detail: status.registration?.email ? `Check ${status.registration.email}` : 'Check your inbox',
        actionLabel: 'I have a license key...',
      };
    case 'Unlicensed':
    default:
      return {
        kind: 'warning',
        label: 'License required',
        detail: 'Register free for 20 PLC signals - or activate a license key.',
        actionLabel: 'I have a license key...',
      };
  }
}
