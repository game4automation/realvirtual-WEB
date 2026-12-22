// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { useEffect, useState } from 'react';
import type { SignalStore } from '../engine/rv-signal-store';

/** Signal names and captions can change without a new value or a change in signal count. */
export function useSignalCatalogRevision(store?: SignalStore | null) {
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!store) return;
    const update = () => setRevision(n => n + 1);
    const offPlc = store.onPlcIndexChanged(update);
    const offCatalog = store.onCatalogChanged(update);
    return () => { offPlc(); offCatalog(); };
  }, [store]);
  return revision;
}
