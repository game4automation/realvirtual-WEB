// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { GLOBAL_LIBRARY_PROVIDER_ID } from '../../library/global-library-provider';
import { LIBRARY_PROJECTS_PROVIDER_ID } from '../../library/library-origin';
import { isLibraryProjectSource } from '../../library/library-projects-provider';
import type { RegisteredLibrarySource } from '../../library/library-source-registry';
import type { LibraryOrigin } from '../../library/library-types';
import { readProjectLibraries } from '../../library/project-libraries';
import type { RvProject } from '../../project/rv-project-types';
import type { RunDashboardVerb } from './dashboard-operations';
import type { DestructiveConfirmRequest } from './DestructiveConfirmDialog';

interface RemovalContext {
  providerId: string;
  origin: LibraryOrigin | null;
  inManifest: boolean;
  direct: boolean;
}

/** Only an independent subscription added by this user can be removed silently. */
export function libraryRemovalNeedsConfirmation({ providerId, origin, inManifest, direct }: RemovalContext): boolean {
  return providerId !== GLOBAL_LIBRARY_PROVIDER_ID || origin !== 'user' || inManifest || direct;
}

interface RemovalActions {
  getProject(): RvProject | null;
  getOrigin(url: string): LibraryOrigin | null;
  projectWarning(projectId: string, label: string): string;
  confirm(request: DestructiveConfirmRequest): void;
  runVerb: RunDashboardVerb;
  detach(ref: { url: string } | { projectId: string }): Promise<void>;
  onRemoved(): void;
}

export function requestLibraryRemoval({ providerId, source }: RegisteredLibrarySource, actions: RemovalActions) {
  const direct = isLibraryProjectSource(source) && source.direct;
  const byId = providerId === LIBRARY_PROJECTS_PROVIDER_ID && direct;
  if (!byId && !source.remove) return;
  const global = providerId === GLOBAL_LIBRARY_PROVIDER_ID;
  const inManifest = () => global && readProjectLibraries(actions.getProject()).includes(source.id);
  const confirm = libraryRemovalNeedsConfirmation({
    providerId, direct, inManifest: inManifest(), origin: global ? actions.getOrigin(source.id) : null,
  });
  const remove = () => {
    void actions.runVerb('Remove library', async () => {
      if (byId) {
        await actions.detach({ projectId: source.id });
      } else {
        // Detach manifest entries first. A failed write must leave the catalog attached.
        if (confirm && inManifest()) await actions.detach({ url: source.id });
        await source.remove!();
      }
      actions.onRemoved();
    }, confirm ? undefined : 'Library removed. Its files are not deleted.');
  };
  if (!confirm) return remove();
  actions.confirm({
    title: byId ? `Remove library '${source.label}'?` : 'Remove library',
    message: byId ? actions.projectWarning(source.id, source.label)
      : `Remove the library "${source.label}" from this viewer? Its files are not deleted.`,
    confirmLabel: 'Remove',
    onConfirm: remove,
  });
}
