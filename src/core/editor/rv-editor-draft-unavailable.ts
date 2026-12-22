// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** An exact recovery request has lost its root; the visible document stays open. */
export class EditorDraftUnavailableError extends Error {
  constructor(readonly root: { projectId: string | null; rootDocumentId: string }) {
    super('The requested editor draft is no longer available.');
    this.name = 'EditorDraftUnavailableError';
  }
}
