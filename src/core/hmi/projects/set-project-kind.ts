// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { getFolderHandle, projectHandleKey } from '../../engine/rv-local-filesystem';
import type { ProjectStore } from '../../project/project-store';
import { recordLinkedProject } from '../../project/rv-project-linked';
import { updateManifestCas } from '../../project/rv-project-storage';
import { canonicalNameOf, type RvProjectKind } from '../../project/rv-project-types';
import { normalizeKind } from './project-kind-filter';

/** Manifest metadata only: never opens a project or reloads an open document (plan-2532). */
export async function setProjectKind(
  id: string,
  kind: RvProjectKind,
  store: Pick<ProjectStore, 'acceptConfirmedProjectMetadata'>,
): Promise<void> {
  if (kind === 'examples') throw new Error('The examples kind is reserved for publication.');
  if (normalizeKind(kind) === null) throw new Error('Unknown project kind.');
  const dir = await getFolderHandle(projectHandleKey(id), { prompt: false });
  if (!dir) throw new Error('That project folder is not accessible — open it once first.');
  const { project } = await updateManifestCas(dir, current => {
    if (!current || current.id !== id) throw new Error('That project folder has no matching readable project.json.');
    if (current.kind === 'examples') throw new Error('Cannot reclassify an examples project.');
    return { ...current, kind };
  });
  recordLinkedProject({ id, name: project.name, slug: project.canonicalName || canonicalNameOf(project.name),
    folderName: dir.name, kind: project.kind ?? null, opened: false });
  await store.acceptConfirmedProjectMetadata(project, dir);
}
