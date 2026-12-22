// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * plugins/asset-editor/shared/pending-open-store.ts — community stub for the COMMERCIAL asset editor (plan-434).
 *
 * The GLB authoring UI lives in the private sibling. Without it `@rv-private/*`
 * resolves here, so the core still type-checks, builds and runs — the editor is
 * simply absent. Every export is an inert no-op; nothing in this file is reached
 * unless the caller is an editor-only code path, which a community build never
 * enters (no AssetEditorPlugin, no Editor mode).
 */

import type { AssetBase } from '../../../../core/editor/rv-asset-document';

export interface ResumeDraftRoot { projectId: string | null; rootDocumentId: string }
export type PendingAssetOpen = AssetBase & { resumeDraft?: ResumeDraftRoot };

//! Nothing can be handed to an editor that does not exist.
export function setPendingAssetOpen(base: AssetBase, resumeDraft?: ResumeDraftRoot): PendingAssetOpen {
  return { ...base, ...(resumeDraft ? { resumeDraft } : {}) };
}
export function takePendingAssetOpen(_expected?: PendingAssetOpen): PendingAssetOpen | null { return null; }
export function peekPendingAssetOpen(): PendingAssetOpen | null { return null; }
