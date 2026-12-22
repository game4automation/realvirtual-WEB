// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { useState } from 'react';
import type { RVViewer } from '../rv-viewer';
import { getOpenDocumentBase } from '../editor/active-asset-store';
import { getProjectStore } from '../project/project-store';
import { getConnectLease } from './connect-document-lease';
import { CONNECT_WRITE_SEAT_TAKEOVER_COMMAND, ensureConnectCommandsRegistered } from './connect-commands';
import { commandRegistry } from './rv-command-registry';
import { getConnectWriteSeat } from './connect-write-seat';

function takeoverArgs() {
  const lease = getConnectLease();
  const base = getOpenDocumentBase();
  return lease.document ?? (base?.kind === 'document'
    ? { projectId: getProjectStore().getSnapshot().project?.id ?? null, documentId: base.documentId } : {});
}

export function useWriteSeatTakeover(viewer: RVViewer | null) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  ensureConnectCommandsRegistered();
  const enabled = commandRegistry.enabled(CONNECT_WRITE_SEAT_TAKEOVER_COMMAND, takeoverArgs(), viewer ?? undefined);
  const reason = enabled === true ? '' : enabled.reason;
  const takeOver = () => {
    setOpen(false);
    setBusy(true);
    setError(null);
    void commandRegistry.execute(CONNECT_WRITE_SEAT_TAKEOVER_COMMAND, takeoverArgs(),
      { origin: 'ui', ...(viewer ? { viewer } : {}) })
      .then(result => {
        // Hold refusals are rendered from the seat store so their countdown can expire.
        if (!result.ok && getConnectWriteSeat().refusedReason !== 'hold') setError(result.reason);
      })
      .catch(e => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setBusy(false));
  };
  return { enabled, reason, busy, error, confirmOpen: open,
    ask: () => setOpen(true), cancel: () => setOpen(false), confirm: takeOver };
}
