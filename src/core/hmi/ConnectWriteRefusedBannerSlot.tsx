// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { lazy, Suspense, useEffect, useState, useSyncExternalStore } from 'react';
import type { UISlotProps } from '../rv-ui-plugin';
import { useUIVisible } from './ui-context-store';
import { connectModelInputs, connectWriteRefusals } from './connect-store';
import { getConnectWriteSeat, subscribeConnectWriteSeat } from './connect-write-seat';
import { getConnectLease, subscribeConnectLease, usesDocumentLease, LEASE_HELD_ELSEWHERE } from './connect-document-lease';
import { evaluateWriteRefused } from './connect-write-refused-watch';

const LazyBanner = lazy(() => import('./ConnectWriteRefusedBanner'));
const CONNECT_WRITE_REFUSED_BANNER_ID = 'connect-write-refused-banner';

export function ConnectWriteRefusedBannerSlot({ viewer }: UISlotProps) {
  const visible = useUIVisible(CONNECT_WRITE_REFUSED_BANNER_ID);
  const seat = useSyncExternalStore(subscribeConnectWriteSeat, getConnectWriteSeat);
  const lease = useSyncExternalStore(subscribeConnectLease, getConnectLease);
  const inputs = useSyncExternalStore(connectModelInputs.subscribe, connectModelInputs.getSnapshot);
  const refusal = useSyncExternalStore(connectWriteRefusals.subscribe, connectWriteRefusals.getSnapshot);
  const [, tick] = useState(0);
  const verdict = evaluateWriteRefused({ now: Date.now(), modelInputs: inputs.count, refusal, seat,
    lease: { heldElsewhere: usesDocumentLease() && lease.error === LEASE_HELD_ELSEWHERE,
      holder: lease.holder, since: lease.since } });
  const token = JSON.stringify([verdict.key, refusal.count, refusal.at]);
  const show = visible && (verdict.show || verdict.status);
  useEffect(() => {
    if (verdict.hideAt === null) return;
    const timer = setTimeout(() => tick(n => n + 1), Math.max(0, verdict.hideAt - Date.now()));
    return () => clearTimeout(timer);
  }, [verdict.hideAt]);
  if (!show) return null;
  return <Suspense fallback={null}><LazyBanner variant={verdict.show ? 'banner' : 'status'} viewer={viewer} verdict={verdict} token={token} /></Suspense>;
}
