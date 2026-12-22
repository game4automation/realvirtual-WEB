// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { useEffect, useRef, useState } from 'react';
import { useOptionalViewer } from '../../hooks/use-viewer';
import { Button, DialogActions, DialogContent, DialogTitle } from '@mui/material';
import { RvDialog } from './RvDialog';
import { commandRegistry } from './rv-command-registry';
import { CONNECT_INTERFACE_CREATE_COMMAND, ensureConnectCommandsRegistered } from './connect-commands';
import { getOpenDocumentBase } from '../editor/active-asset-store';
import { getProjectStore } from '../project/project-store';
import type { ConnectInterfaceCreateArgs, ConnectInterfaceCreateResult } from './connect-file-sync';
import type { RVViewer } from '../rv-viewer';

type Decision = Extract<ConnectInterfaceCreateResult, { decision: string }>;
type Choice = Partial<ConnectInterfaceCreateArgs> | null;

/** Presentation only: every choice re-dispatches the same command with explicit arguments. */
export function useConnectInterfaceCreate(explicitViewer?: RVViewer | null) {
  // The registry builds its context from the viewer; a caller below the provider that passes none
  // (Add interface, edit and bridge dialogs, SEW import) must still dispatch with it, or every
  // dispatch is refused with "No viewer".
  const contextViewer = useOptionalViewer();
  const viewer = explicitViewer ?? contextViewer;
  const [decision, setDecision] = useState<Decision | null>(null);
  const answer = useRef<((choice: Choice) => void) | null>(null);
  useEffect(() => () => answer.current?.(null), []);
  const choose = (choice: Choice) => { const resolve = answer.current; answer.current = null; setDecision(null); resolve?.(choice); };
  const create = async (args: ConnectInterfaceCreateArgs = {}) => {
    const base = getOpenDocumentBase();
    const backend = getProjectStore().getBackend();
    const project = getProjectStore().getSnapshot().project?.id;
    let request = { ...args, document: args.document ?? (base?.kind === 'document' ? base.documentId ?? base.path : undefined) };
    ensureConnectCommandsRegistered();
    for (;;) {
      const open = getOpenDocumentBase();
      const sameBase = open === base || (open?.kind === 'document' && base?.kind === 'document'
        && open.documentId === base.documentId && open.path === base.path);
      if (getProjectStore().getBackend() !== backend || getProjectStore().getSnapshot().project?.id !== project
        || !sameBase) throw new Error('The open CONNECT document changed.');
      const result = await commandRegistry.execute<ConnectInterfaceCreateResult>(
        CONNECT_INTERFACE_CREATE_COMMAND, request, { origin: 'ui', ...(viewer ? { viewer } : {}) });
      if (!result.ok) throw new Error(result.reason);
      const value = result.value;
      if ('created' in value) return { ...value, destination: request.destination };
      setDecision(value);
      const choice = await new Promise<Choice>(resolve => { answer.current = resolve; });
      if (!choice) return null;
      request = { ...request, ...choice };
    }
  };
  const dialog = decision && (
    <RvDialog open onClose={() => choose(null)} maxWidth="sm" fullWidth>
      <DialogTitle>{decision.decision === 'destination-required'
        ? (decision.readOnly ? 'Where should this CONNECT configuration be kept?'
          : "Save this model's CONNECT configuration in the project?") : 'Replace CONNECT configuration?'}</DialogTitle>
      <DialogContent>
        {decision.decision === 'destination-required'
          ? (decision.readOnly
            ? 'This model is part of a read-only project (for example a demo or a delivered project), so the configuration cannot be saved in the project. It will be kept only on this CONNECT gateway.'
            : `Create ${decision.suggestedFile} and link it to "${decision.model}". Interface settings and signal mappings are saved automatically. Credentials stay on this CONNECT gateway.${decision.hostTakeover ? " The gateway's current interfaces are saved into it." : ''}`)
          : `This replaces the configuration stored on CONNECT for ${decision.otherDocument.name ?? decision.otherDocument.documentId}.`}
      </DialogContent>
      <DialogActions>
        {decision.decision === 'destination-required' ? (decision.readOnly ? (
          <Button onClick={() => choose({ destination: 'gateway' })}>Keep on CONNECT</Button>
        ) : <>
          <Button onClick={() => choose({ destination: 'project' })}>Save in project</Button>
          <Button onClick={() => choose({ destination: 'gateway' })}>Keep only on CONNECT</Button>
        </>) : <>
          <Button onClick={() => choose({ replaceGatewayConfig: true })}>Replace</Button>
          {!decision.readOnly && <Button onClick={() => choose({ destination: 'project', replaceGatewayConfig: true })}>Save in project instead</Button>}
        </>}
        <Button onClick={() => choose(null)}>Cancel</Button>
      </DialogActions>
    </RvDialog>
  );
  return { create, dialog };
}
