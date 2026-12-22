// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { lazy, Suspense, useEffect, useSyncExternalStore } from 'react';
import {
  fetchUnseenNews, getNewsSnapshot, markConnectNewsSeen, markNewsSeen, subscribeNewsStore,
} from '../news-store';
import { useMayShowStartupModal, useStartupModalRegistration } from './startup-modal-coordinator';

const NewsDialog = lazy(() => import('./NewsDialog').then(m => ({ default: m.NewsDialog })));

export interface NewsDialogHostProps {
  /** Full WEB shells fetch public news; CONNECT minimal shells consume only the gateway queue. */
  includeWeb: boolean;
}

/** Queue arbitration stays eager; the presentation loads only for visible news. */
export function NewsDialogHost({ includeWeb }: NewsDialogHostProps) {
  const news = useSyncExternalStore(subscribeNewsStore, getNewsSnapshot, getNewsSnapshot);
  const mayShow = useMayShowStartupModal('news');
  useEffect(() => { if (includeWeb) void fetchUnseenNews('web'); }, [includeWeb]);
  const source = includeWeb && news.webItems.length > 0 ? 'web'
    : news.connectItems.length > 0 ? 'connect' : null;
  const items = source === 'web' ? news.webItems : source === 'connect' ? news.connectItems : [];
  const visible = source !== null && mayShow;
  useStartupModalRegistration('news', visible);
  if (!visible || !source) return null;
  return (
    <Suspense fallback={null}>
      <NewsDialog key={source} items={items}
        onSeen={source === 'web' ? markNewsSeen : (id) => { void markConnectNewsSeen(id); }} />
    </Suspense>
  );
}
