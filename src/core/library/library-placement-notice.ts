// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { LibraryCatalogEntry } from './library-types';
import { entryOriginOf, findLegacyOrigin } from './library-origin';
import { getLibrarySource } from './library-source-registry';
import { notifySimReadyPlacement } from './library-source-badge';
import { showInfoOverlay } from '../hmi/info-overlay-store';

/** All placement gestures use registry identity; the private import stays unchanged. */
export function notifyLibraryPlacement(entry: LibraryCatalogEntry): void {
  const origin = entryOriginOf(entry);
  const registered = origin.providerId && origin.sourceId
    ? { providerId: origin.providerId, source: getLibrarySource(origin.providerId, origin.sourceId) }
    : findLegacyOrigin(entry.id);
  if (!registered?.source) return;
  notifySimReadyPlacement({ ...registered.source, providerId: registered.providerId }, message => {
    showInfoOverlay(message, { autoHideMs: 12000, showSpinner: false });
  });
}
