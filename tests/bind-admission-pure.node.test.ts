// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>
import { afterEach, describe, expect, it, vi } from 'vitest';
const slot = vi.hoisted(() => ({ store: null as unknown }));
vi.mock('../src/core/hmi/scene/scene-store-singleton', () => ({ getSceneStore: () => slot.store }));
import { resolveOpenPlan } from '@rv-private/plugins/asset-editor/editor-document-open';
import type { EditorPluginHost } from '@rv-private/plugins/asset-editor/editor-plugin-host';
import { installFakeDocumentProject } from './helpers/fake-document-project';
import { getProjectStore } from '../src/core/project/project-store';
import { documentBase, setOpenDocumentBase } from '../src/core/editor/active-asset-store';
import { setReceiverRestrictions, clearReceiverRestrictions, RECEIVER_EDIT_REFUSAL } from '../src/core/share/rv-receiver-restrictions';
import { setPendingAssetOpen, takePendingAssetOpen } from '@rv-private/plugins/asset-editor/shared/pending-open-store';

afterEach(() => {
  vi.restoreAllMocks(); clearReceiverRestrictions(); takePendingAssetOpen();
  setOpenDocumentBase(null); slot.store = null;
});

// Observe the existing bind boundary rather than import the not-yet-existing
// admission module. Baseline failures must be domain assertions, not imports.
describe('plan-2650 9.3: admission table through resolveOpenPlan', () => {
  for (const identity of ['same', 'foreign', 'missing', 'suspended'] as const) {
    for (const receiver of [false, true]) {
      it.each([true, false, undefined, 'absent'] as const)(`${identity}, receiver=${receiver}, backend=%s`, async writable => {
        const project = installFakeDocumentProject();
        try {
          if (writable === 'absent') vi.spyOn(getProjectStore(), 'getBackend').mockReturnValue(null);
          else Object.defineProperty(project.backend, 'writable', { configurable: true, value: writable });
          setReceiverRestrictions({ edit: receiver, export: false });
          const base = documentBase('scene2650', 'Scene');
          const handover = { document: {}, base };
          const begin = vi.fn(() => identity === 'suspended' ? null : handover);
          slot.store = { documentIdentity: () => identity === 'missing' ? null : base,
            livingDocument: () => handover.document, projectionSuspended: identity === 'suspended',
            beginProjectionHandover: begin };
          const candidate = identity === 'foreign' ? documentBase('other2650', 'Other', 'Other.glb') : base;
          setOpenDocumentBase(candidate); setPendingAssetOpen(candidate);
          const host = { boundScene: null, _activationEpoch: 1,
            _loadRecoverableDraft: async () => null, _restorableDescent: () => null,
            _validatedLastEditedBase: () => null, recovery: { offerShelvedDrafts: async () => null, clearOffered: () => {} },
          } as unknown as EditorPluginHost;
          const result = await resolveOpenPlan(host);
          const allowed = identity === 'same' && !receiver;
          expect(result.bind ?? null, 'an unlocked same document binds regardless of backend writability').toBe(allowed ? handover : null);
          expect(result.refusal).toBe(identity === 'same' && receiver ? RECEIVER_EDIT_REFUSAL : undefined);
          if (identity === 'same' && !allowed) expect(begin).not.toHaveBeenCalled();
          if (allowed) expect(begin).toHaveBeenCalledTimes(1);
        } finally { project.restore(); }
      });
    }
  }
});
