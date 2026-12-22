// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { useCallback, useRef, useState } from 'react';
import { Alert, Snackbar } from '@mui/material';
import { OpenSupersededError, prepareOpen, type OpenRequest } from '../../engine/rv-document-open';
import { connectFolderOf } from '../../engine/rv-local-filesystem';
import type { ProjectFileListing } from '../../project/backends/project-backend';
import { resetProjectOpProgress, startProjectOp } from '../../project/project-op-progress';
import type { ProjectStore } from '../../project/project-store';
import type { ProjectTreeNode } from '../../project/rv-project-tree';
import { FS } from '../shared-sx';
import { deleteDashboardEmptyFolder } from './dashboard-tree-move-io';

export type BeginSwitch = (label: string) => OpenRequest;
export type RunDashboardVerb = (label: string, fn: (beginSwitch: BeginSwitch) => Promise<unknown>, success?: string) => Promise<void>;

/** One operation at a time, including clicks before React has rendered the busy state. */
export function useDashboardOperations(store: Pick<ProjectStore, 'getBackend' | 'getProject' | 'applyManifestDelta'>) {
  const operationRef = useRef(false);
  const [operationLabel, setOperationLabel] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);

  /** Run a verb, surfacing failures instead of swallowing them. */
  const runVerb = useCallback<RunDashboardVerb>(async (label, fn, success) => {
    if (operationRef.current) return;
    operationRef.current = true;
    setSuccessMessage(null);
    setMessage(null);
    setOperationLabel(label.replace(/^Rename/, 'Renaming').replace(/^Delete/, 'Deleting'));
    startProjectOp();
    const saveOps = connectFolderOf((store.getBackend() as { directory?: unknown } | null)?.directory)?.ops;
    let request: OpenRequest | undefined;
    try {
      await fn(name => request = prepareOpen('project-switch', name));
      if (success) setSuccessMessage(success);
      else if (/^(Rename|Delete)/.test(label)) setSuccessMessage(`${label} completed.`);
    } catch (e) {
      if (e instanceof OpenSupersededError || (request && !request.current())) return;
      setMessage(saveOps?.saveFailure(e) ?? (e instanceof Error ? e.message : `${label} failed: ${String(e)}`));
    } finally {
      resetProjectOpProgress();
      setOperationLabel(null);
      operationRef.current = false;
    }
  }, [store]);

  // Capture the backend that rendered this row. Two backends can share a project id.
  const backend = store.getBackend();
  const deleteEmptyFolder = useCallback((
    node: Pick<ProjectTreeNode, 'rootId' | 'relPath'>,
    unavailable: ProjectFileListing['unavailable'],
    onDeleted: () => Promise<void>,
  ) => runVerb('Delete folder', async () => {
    const written = await deleteDashboardEmptyFolder(store, node.relPath, unavailable,
      { backend, projectId: node.rootId });
    if (!written) throw new Error('Could not update the project manifest.');
    await onDeleted();
  }), [store, backend, runVerb]);

  return { runVerb, deleteEmptyFolder, operationRef, operationLabel, busy: operationLabel !== null,
    message, setMessage, successMessage, setSuccessMessage };
}

/** Escape belongs to the window stack even while a result is visible. */
export function DashboardMessages({ message, setMessage, successMessage, setSuccessMessage }:
  Pick<ReturnType<typeof useDashboardOperations>, 'message' | 'setMessage' | 'successMessage' | 'setSuccessMessage'>) {
  return <>
    <Snackbar open={successMessage !== null} autoHideDuration={4000}
      onClose={(_, reason) => { if (reason !== 'escapeKeyDown') setSuccessMessage(null); }}
      anchorOrigin={{ vertical: 'bottom', horizontal: 'center' }}>
      <Alert severity="success" onClose={() => setSuccessMessage(null)} sx={{ fontSize: FS.body }}>
        {successMessage}
      </Alert>
    </Snackbar>
    <Snackbar open={message !== null} autoHideDuration={8000}
      onClose={(_, reason) => { if (reason !== 'escapeKeyDown') setMessage(null); }}
      anchorOrigin={{ vertical: 'bottom', horizontal: 'center' }}>
      <Alert severity="warning" onClose={() => setMessage(null)} sx={{ fontSize: FS.body }}>
        {message}
      </Alert>
    </Snackbar>
  </>;
}
