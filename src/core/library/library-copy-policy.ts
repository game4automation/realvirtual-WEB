// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { getLibrarySource } from './library-source-registry';
import { getLibraryProjectLoader } from './library-project-loader';
import { librarySourceCategory } from './library-source-badge';

export const ONLINE_LIBRARY_COPY_NOTICE = 'Online library parts are curated and exist once, centrally. Customise a placement with component overrides.';

/** Resolve the identity pair, including loading/offline library project nodes. */
export function onlineLibraryCopyRefusal(origin: { providerId?: string; sourceId?: string; libraryProjectId?: string; kind?: string; url?: string } | null | undefined): string | null {
  if (!origin) return null;
  const sourceId = origin.libraryProjectId ?? origin.sourceId;
  const providerId = origin.libraryProjectId ? 'library-projects' : origin.providerId;
  const source = providerId && sourceId ? getLibrarySource(providerId, sourceId) : null;
  const node = providerId === 'library-projects' && sourceId ? getLibraryProjectLoader()?.getNode(sourceId) : null;
  let location: string | undefined = source?.location;
  if (node?.state.kind === 'ready') location = node.state.via;
  else if (/^https?:\/\//i.test(node?.hint ?? '')) location = 'hosted';
  const facts = {
    ...source,
    id: source?.id ?? (providerId === 'library-projects' ? sourceId : undefined),
    providerId, location,
    hint: node?.hint ?? origin.url ?? source?.hint ?? (providerId === 'global' ? sourceId : undefined),
  };
  return librarySourceCategory(facts) === 'hosted' ? ONLINE_LIBRARY_COPY_NOTICE : null;
}
