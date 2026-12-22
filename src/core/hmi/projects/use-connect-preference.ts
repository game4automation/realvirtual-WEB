// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { getConnectSnapshot } from '../connect-state';
import { getRecentDocumentsOpen, subscribeRecentDocumentsOpen, type ProjectsView } from './projects-dashboard-store';
import { projectStatesWithConnect, readyConnectFolderId, type ConnectRowsInput } from './bundled-project-rows';
import type { LinkedRowState } from './ProjectsList';

type MessageSetter = Dispatch<SetStateAction<string | null>>;
type RestoreWarning = { projectId: string; text: string };

/** Discover CONNECT on demand and prefer ready matches without losing browser probe results. */
export function useConnectPreference(
  rowStates: ReadonlyMap<string, LinkedRowState>,
  dashOpen: boolean,
  dashView: ProjectsView,
  setMessage: MessageSetter,
) {
  const [connectRows, setConnectRows] = useState<ConnectRowsInput>({ status: 'unavailable', rows: [] });
  const refreshConnectRows = useCallback(async (): Promise<ConnectRowsInput> => {
    let gatewayIsPage = false;
    try {
      gatewayIsPage = new URL(getConnectSnapshot().serverUrl).origin === window.location.origin;
    } catch { gatewayIsPage = false; }
    if (!gatewayIsPage) {
      setConnectRows(prev => (prev.status === 'unavailable' && prev.rows.length === 0 ? prev : { status: 'unavailable', rows: [] }));
      return { status: 'unavailable', rows: [] };
    }
    const { loadConnectProjectFolders } = await import('../../project/connect/connect-project-folders');
    const listed = await loadConnectProjectFolders();
    if (listed.status === 'available') setConnectRows({ status: 'available', rows: listed.rows });
    else if (listed.status === 'offline') setConnectRows(prev => ({ status: 'offline', rows: prev.rows }));
    else {
      setConnectRows({ status: 'unavailable', rows: [] });
      if (listed.code === 'IPV6_LOOPBACK') setMessage(listed.message);
    }
    return { status: listed.status, rows: listed.status === 'available' ? listed.rows : [] };
  }, [setMessage]);
  const preferredConnectFolderId = useCallback(async (projectId: string) =>
    readyConnectFolderId(await refreshConnectRows(), projectId), [refreshConnectRows]);
  useEffect(() => {
    if (dashOpen || getRecentDocumentsOpen()) void refreshConnectRows().catch(() => undefined);
    return subscribeRecentDocumentsOpen(() => {
      if (getRecentDocumentsOpen()) void refreshConnectRows().catch(() => undefined);
    });
  }, [dashOpen, dashView, refreshConnectRows]);
  const effectiveRowStates = useMemo(() => projectStatesWithConnect(rowStates, connectRows), [rowStates, connectRows]);
  return { connectRows, refreshConnectRows, preferredConnectFolderId, effectiveRowStates };
}

/** Called after the startup effect so an already covered restore warning clears in the same commit. */
export function useConnectRestoreWarning(
  connectRows: ConnectRowsInput,
  projectId: string | undefined,
  sourceKey: string | null | undefined,
  setMessage: MessageSetter,
  refusedProjectId?: string,
) {
  // A boot failure while a document is on screen is a notice instead of a dashboard.
  const [restoreNotice, setRestoreNotice] = useState<RestoreWarning | null>(null);
  const restoreWarningRef = useRef<RestoreWarning | null>(null);
  useEffect(() => {
    // A link can be listed as ready even though CONNECT returned an incomplete tree.
    const covered = (id: string) => (id !== refusedProjectId && readyConnectFolderId(connectRows, id) !== null)
      || (projectId === id && sourceKey?.startsWith('connect:') === true);
    if (restoreNotice && covered(restoreNotice.projectId)) setRestoreNotice(null);
    const warning = restoreWarningRef.current;
    if (warning && covered(warning.projectId)) {
      setMessage(prev => prev === warning.text ? null : prev);
      restoreWarningRef.current = null;
    }
  }, [connectRows, projectId, sourceKey, restoreNotice, setMessage, refusedProjectId]);
  return { restoreNotice, setRestoreNotice, restoreWarningRef };
}
