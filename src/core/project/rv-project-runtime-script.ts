// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-project-runtime-script — the project-code wiring of the model plugin manager (stage 2b).
 *
 * One place for the two options the boot hands to `ModelPluginManager`: where a project's
 * compiled code is read from, and the consent it runs under. Kept out of the boot file so the
 * test that checks consent drives exactly the wiring the app uses (plan-2394 rework 2).
 */

import { arrayBufferOf } from './rv-scene-record';
import { getProjectStore } from './project-store';
import type { ModelPluginManagerOptions } from '../rv-model-plugin-manager';

export function projectRuntimeScriptOptions(): Pick<ModelPluginManagerOptions, 'runtimeScriptSource' | 'runtimeScriptConsent'> {
  return {
    // The source is the ACTIVE backend of the moment (the open project changes under a
    // long-lived manager), and reading a file is all the manager is given — no write side.
    runtimeScriptSource: () => {
      const store = getProjectStore();
      const backend = store.getBackend();
      const opening = backend?.codeOpening;
      const projectIdentity = store.getCodeConsentIdentity() ?? undefined;
      return backend
        ? {
          projectIdentity, opening,
          isCurrent: () => store.getBackend() === backend && backend.codeOpening === opening && !opening?.closed,
          readBytes: async (rel: string) => {
            const record = await backend.readDocument(rel);
            return record ? arrayBufferOf(record.bytes) : null;
          },
        }
        : null;
    },
    // Carry the captured activation so a one-opening answer expires on project switch.
    runtimeScriptConsent: async ({ scriptRef, projectIdentity, verifiedOrigin, opening, isCurrent }) => {
      const { runtimeScriptConsentFor } = await import('./rv-project-code-consent');
      if (isCurrent?.() === false) return false;
      return runtimeScriptConsentFor(projectIdentity, scriptRef, verifiedOrigin, opening);
    },
  };
}
