// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { installTermsUi } from '../../src/core/hmi/usage-gate';
import { hasTermsConsent } from '../../src/core/hmi/terms-consent-store';

/**
 * Installs the real terms dialog and deferred notice, as src/boot/boot-viewer.ts does at boot.
 * usage-gate.ts never imports that React UI itself (embed HMI ratchet), so a test that drives
 * the real gate without booting the viewer calls this once at module level.
 */
export function installRealTermsUi(): void {
  installTermsUi({
    hasConsent: hasTermsConsent,
    gate: () => import('../../src/core/hmi/terms-gate'),
    notice: () => import('../../src/core/hmi/deferred-terms-notice'),
  });
}
