// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { documentLink } from '../../project/rv-document-link';
import { normalizeShowcase, SHOWCASE_GALLERY_AREAS } from '../../project/rv-showcase';
import type { RvProject, RvDocumentEntry } from '../../project/rv-project-types';
import type { ProjectBackend } from '../../project/backends/project-backend';

export interface GallerySource {
  project: RvProject;
  backend: ProjectBackend;
  route: { kind: 'bundled'; code: string; isDemo: boolean } | { kind: 'local' } | { kind: 'hosted'; url: string };
}
export interface GalleryCard { source: GallerySource; document: RvDocumentEntry }
export function collectGallery(sources: readonly GallerySource[]) {
  return SHOWCASE_GALLERY_AREAS.map(({ id, label, categories }) => ({ id, label,
    cards: sources.flatMap(source => (source.project.documents ?? []).flatMap(document => {
      const showcase = normalizeShowcase(document.showcase);
      return showcase && categories.some(category => category === showcase.Category)
        ? [{ source, document: { ...document, showcase } }] : [];
    })).sort((a, b) => Number(b.document.showcase.Featured) - Number(a.document.showcase.Featured)
      || a.document.showcase.Order - b.document.showcase.Order || a.document.name.localeCompare(b.document.name)),
  })).filter(group => group.cards.length > 0);
}
export function galleryLink(card: GalleryCard, base: string): string {
  const url = new URL(base);
  url.search = '';
  const route = card.source.route;
  if (route.kind === 'hosted') url.searchParams.set('projectUrl', route.url);
  if (route.kind === 'local') url.searchParams.set('project', card.source.project.id);
  else if (route.kind === 'bundled' && !route.isDemo) url.searchParams.set('project', route.code);
  return documentLink(url.href, card.document.id);
}
