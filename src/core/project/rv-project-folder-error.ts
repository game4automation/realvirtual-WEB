// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { ProjectReadProvider } from './backends/project-backend';
import { LegacyFormatError } from './rv-legacy-format';

/** A linked project's manifest can no longer be read; this is not a document conflict. */
export class ProjectFolderLostError extends Error {
  readonly code = 'project-folder-lost' as const;

  constructor() {
    super('The project folder is lost or unreachable — re-link it (Projects > Add an existing project folder)');
    this.name = 'ProjectFolderLostError';
  }
}

/** Save/open preflight only: generic backend reads/writes also serve document retirement. */
export async function assertProjectFolderAvailable(backend: ProjectReadProvider | null): Promise<void> {
  if (backend?.kind !== 'folder' || !backend.hasReadManifest) return;
  try {
    if (!await backend.readManifest()) throw new ProjectFolderLostError();
  } catch (error) {
    // A legacy manifest is present. Leave format handling to the existing read/open path.
    if (error instanceof LegacyFormatError) return;
    throw error;
  }
}
