// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * React hook for subscribing to multiuser state changes.
 *
 * Returns the current MultiuserSnapshot from the MultiuserPlugin,
 * updated on every 'multiuser-changed' event.
 */

import { useEffect, useState } from 'react';
import { useViewer } from './use-viewer';
import type { MultiuserPluginAPI } from '../core/types/plugin-types';
import type { MultiuserSnapshot } from '../plugins/multiuser-plugin';

/** Default state when MultiuserPlugin is not loaded. */
const INITIAL: MultiuserSnapshot = {
  connected: false,
  sessionActive: false,
  status: 'idle',
  statusMessage: '',
  serverUrl: '',
  localName: 'Browser',
  localRole: 'observer',
  playerCount: 0,
  players: [],
  pendingConfirmation: null,
};

/** Subscribe to multiuser-changed events. Returns current snapshot. */
export function useMultiuser(): MultiuserSnapshot {
  const viewer = useViewer();
  const [snapshot, setSnapshot] = useState(() => viewer.getPlugin<MultiuserPluginAPI>('multiuser')?.snapshot ?? INITIAL);
  useEffect(() => {
    const off = viewer.on('multiuser-changed', setSnapshot);
    // Catch URL joins emitted before this UI mounted or before its effect subscribed.
    setSnapshot(viewer.getPlugin<MultiuserPluginAPI>('multiuser')?.snapshot ?? INITIAL);
    return off;
  }, [viewer]);
  return snapshot;
}
