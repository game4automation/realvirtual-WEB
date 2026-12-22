// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { useEffect } from 'react';
import { useSettingsAnchor, getSettingsAnchor, clearSettingsAnchor } from '../settings-anchor-store';
import { useDeferredImportsPending } from '../deferred-component';
/**
 * The claim window starts only once the tab body has actually rendered: while a deferred
 * body import is in flight no timer runs; it (re)starts when the last import has settled.
 * A failed import drops the anchor via the surrounding LazyPanelBoundary.
 */
export function SettingsAnchorWindow({ tabId, onUnavailable }: { tabId: string | null; onUnavailable: (id: string) => void }) {
  const anchor = useSettingsAnchor();
  const importing = useDeferredImportsPending();
  useEffect(() => {
    if (!anchor || anchor.tabId !== tabId || importing) return;
    const timer = setTimeout(() => {
      if (getSettingsAnchor()?.seq !== anchor.seq) return;
      clearSettingsAnchor(anchor.seq);
      onUnavailable(anchor.sectionId);
    }, 2000);
    return () => clearTimeout(timer);
  }, [anchor, tabId, importing, onUnavailable]);
  return null;
}
