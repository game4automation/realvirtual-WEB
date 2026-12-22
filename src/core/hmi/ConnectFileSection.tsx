// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * ConnectFileSection — origin and save status of the model's CONNECT file in the CONNECT panel
 * (plan-2284 F8, F7, F5, F2).
 *
 * Shows a permanent label, configuration origin/value and separate save explanation, the
 * read-only notice, the credentials notice, interfaces the push refused, and the "gateway differs"
 * decision. The decision's buttons dispatch `connect.configLoad` with `action` + `confirm` — the same
 * command an agent calls (contract-commands-mcp R1/R2); nothing here decides on its own.
 */

import { useCallback, useId, useState, useSyncExternalStore } from 'react';
import { Box, Button, Collapse, DialogActions, DialogContent, DialogTitle, Tooltip, Typography } from '@mui/material';
import { RvDialog } from './RvDialog';
import { useWriteSeatTakeover } from './use-write-seat-takeover';
import WarningAmber from '@mui/icons-material/WarningAmber';
import { getConnectFileStatus, isConnectProjectReadOnly, setConnectFileStatus, subscribeConnectFileStatus } from './connect-file-status';
import {
  CANCEL_LABEL,
  CONFIGURATION_LABEL,
  connectFileSaveText,
  CREDENTIALS_KEPT_NOTICE,
  GATEWAY_DIFFERS,
  gatewayHeldByOther,
  GATEWAY_ONLY_READ_ONLY_NOTICE,
  GATEWAY_ONLY_VALUE,
  GATEWAY_VALUE,
  HOST_CONFIG_NOTICE,
  KEEP_GATEWAY_LABEL,
  LOAD_FROM_FILE_LABEL,
  NONE_ACTIVE_VALUE,
  NOT_SAVED_IN_PROJECT,
  OTHER_SESSION_VALUE,
  leaseHeldElsewhereText,
  PROJECT_FILE_LINKED_NOTICE,
  PROJECT_FILE_READ_ONLY_NOTICE,
  replacesOtherConfig,
  RESOLVE_LABEL,
  SAVE_IN_PROJECT_LABEL,
} from './connect-file-texts';
import { commandRegistry } from './rv-command-registry';
import { CONNECT_CONFIG_LOAD_COMMAND, ensureConnectCommandsRegistered } from './connect-commands';
import type { RVViewer } from '../rv-viewer';
import { connectLeaseHeldElsewhere, connectModelValuesReadable, connectLeaseReason, getConnectLease, LEASE_HELD_ELSEWHERE, NO_DOCUMENT_CONFIG, retryConnectDocumentLease, subscribeConnectLease, usesDocumentLease } from './connect-document-lease';
import { getConnectSnapshot, subscribeConnectStore } from './connect-state';
import { useConnectInterfaceCreate } from './connect-interface-create-ui';
import { getProjectStore } from '../project/project-store';

import { ERROR, FS, ICON_SIZE, INK_HIGH, INK_LOW, INK_MID, MONO, WARN } from './shared-sx';

const TEXT_ACTION_SX = {
  fontSize: FS.label, textTransform: 'none', minWidth: 0, px: 0, py: 0,
  alignSelf: 'flex-start', textAlign: 'left', whiteSpace: 'normal', overflowWrap: 'anywhere',
} as const;

/** Default export for `React.lazy` in the CONNECT panel (configuration origin, lease and save status). */
export default function ConnectFileSection({ viewer, compact = false }: { viewer: RVViewer | null; compact?: boolean }) {
  const status = useSyncExternalStore(subscribeConnectFileStatus, getConnectFileStatus);
  const lease = useSyncExternalStore(subscribeConnectLease, getConnectLease);
  const connect = useSyncExternalStore(subscribeConnectStore, getConnectSnapshot);
  const takeover = useWriteSeatTakeover(viewer);
  const projectStore = getProjectStore();
  const documentId = lease.document?.documentId ?? status.documentId;
  const canSaveInProject = useSyncExternalStore(projectStore.subscribe, () => {
    const project = projectStore.getSnapshot();
    const document = project.documents.find(d => d.id === documentId);
    return !!document && (!lease.document || lease.document.projectId === project.project?.id)
      && !isConnectProjectReadOnly(projectStore.getBackend(), project, document);
  });
  const creation = useConnectInterfaceCreate(viewer);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expandedConflict, setExpandedConflict] = useState<typeof status.conflict>(null);
  const decisionId = useId();
  const keepReasonId = useId();

  const decide = useCallback(async (action: 'load' | 'keep') => {
    const c = getConnectFileStatus().conflict;
    if (!c) return;
    ensureConnectCommandsRegistered();
    setBusy(true);
    setError(null);
    const result = await commandRegistry.execute(
      CONNECT_CONFIG_LOAD_COMMAND,
      { document: c.document, action, confirm: { fileRevision: c.fileRevision, gatewayRevision: c.gatewayRevision } },
      { origin: 'ui', ...(viewer ? { viewer } : {}) },
    );
    setBusy(false);
    if (!result.ok) setError(result.reason);
  }, [viewer]);

  const cancel = useCallback(() => {
    setError(null);
    setExpandedConflict(null);
    setConnectFileStatus({ conflict: null });
  }, []);

  const leaseReason = connectModelValuesReadable() ? null : connectLeaseReason();
  const documentLease = usesDocumentLease();
  const boundToOpen = status.documentId === lease.document?.documentId && !!status.path;
  const gatewayOnly = documentLease && !leaseReason && !!lease.webDocument && !boundToOpen;
  const document = projectStore.getSnapshot().documents.find(d => d.id === documentId);
  const linked = !!status.path && (status.pushMode || !!status.conflict) && (!documentLease || boundToOpen || !!status.conflict);
  const fileReadOnly = status.readOnly || (!!document && !canSaveInProject);
  // A reader of the same document is admitted to read values, but CONNECT is still held elsewhere: say so and offer the takeover.
  const otherSession = leaseReason === LEASE_HELD_ELSEWHERE || connectLeaseHeldElsewhere();
  const conflict = otherSession ? null : status.conflict;
  const otherDocument = conflict?.otherDocument;
  const hostConfig = !leaseReason && !gatewayOnly && !linked && connect.interfaces.length > 0;
  const value = otherSession ? OTHER_SESSION_VALUE
    : otherDocument ? GATEWAY_VALUE
    : conflict ? conflict.ref
    : leaseReason ? NONE_ACTIVE_VALUE
    : gatewayOnly ? GATEWAY_ONLY_VALUE
    : linked ? status.path!
    : hostConfig ? GATEWAY_VALUE : NONE_ACTIVE_VALUE;
  const pathValue = !otherSession && !otherDocument && (!!conflict || (!leaseReason && !gatewayOnly && linked));
  const explanation = otherSession ? leaseHeldElsewhereText(LEASE_HELD_ELSEWHERE, lease.holder, lease.since)
      + (leaseReason === NO_DOCUMENT_CONFIG ? ` ${NO_DOCUMENT_CONFIG}` : '')
    : conflict ? (otherDocument ? `${gatewayHeldByOther(otherDocument.name ?? otherDocument.documentId)}.` : `${GATEWAY_DIFFERS}.`)
    : leaseReason ?? (gatewayOnly ? (canSaveInProject ? NOT_SAVED_IN_PROJECT : GATEWAY_ONLY_READ_ONLY_NOTICE)
      : linked ? (connectFileSaveText(status, fileReadOnly) || PROJECT_FILE_LINKED_NOTICE)
      : hostConfig ? HOST_CONFIG_NOTICE : NO_DOCUMENT_CONFIG);
  const warning = otherSession || !!conflict;
  const saveError = status.state === 'not-saved' ? connectFileSaveText(status, false) : null;
  const explanationError = !warning && (explanation === saveError || (!!leaseReason && leaseReason !== NO_DOCUMENT_CONFIG));
  const readOnlyNotice = explanation === PROJECT_FILE_READ_ONLY_NOTICE
    || explanation === GATEWAY_ONLY_READ_ONLY_NOTICE;
  const keepAllowed = status.conflict?.actions.includes('keep') ?? false;
  const decisionOpen = !!conflict && expandedConflict === conflict;
  const compactLine = compact && !warning && !explanationError && !error && !status.previousSaveError
    && !saveError && !decisionOpen && !status.ignoredLogins && status.refused.length === 0;

  return (
    <Box data-testid="connect-file-section" sx={{ display: compactLine ? 'grid' : 'flex', gridTemplateColumns: 'minmax(0, 1fr)', flexDirection: 'column', gap: 0.5, flexShrink: 0, minWidth: 0 }}>
      {creation.dialog}
      <Typography sx={{ fontSize: FS.label, color: INK_LOW, flexShrink: 0 }}>{CONFIGURATION_LABEL}</Typography>
      <Typography noWrap={compactLine} title={value} sx={{ minWidth: 0, fontSize: FS.body, color: INK_HIGH, overflowWrap: 'anywhere', ...(pathValue ? { fontFamily: MONO } : {}) }}>
        {value}
      </Typography>
      <Box data-testid={readOnlyNotice ? 'connect-file-readonly' : undefined} sx={{ minWidth: 0, gridColumn: '1 / -1' }}>
        <Typography title={explanation}
          data-testid="connect-file-status"
          sx={{
            display: 'flex', alignItems: 'flex-start', gap: 0.5, fontSize: FS.label, lineHeight: 1.4,
            color: warning ? WARN : explanationError ? ERROR : INK_MID, overflowWrap: 'anywhere', whiteSpace: 'normal',
          }}
        >
          {warning && <WarningAmber sx={{ fontSize: ICON_SIZE.sm, flexShrink: 0 }} />}
          {explanation}
        </Typography>
      </Box>
      {otherSession && <Button variant="text" size="small" sx={TEXT_ACTION_SX} disabled={busy} onClick={() => {
        setBusy(true);
        setError(null);
        void retryConnectDocumentLease()
          .catch(e => setError(e instanceof Error ? e.message : String(e)))
          .finally(() => setBusy(false));
      }}>Retry</Button>}
      {otherSession && takeover.enabled === true && <Button variant="text" size="small" sx={TEXT_ACTION_SX}
        data-testid="connect-lease-takeover" disabled={busy || takeover.busy} onClick={takeover.ask}>Take over</Button>}
      {otherSession && takeover.error && <Typography sx={{ fontSize: FS.label, color: ERROR, overflowWrap: 'anywhere' }}>
        {takeover.error}
      </Typography>}
      <RvDialog open={takeover.confirmOpen} onClose={takeover.cancel} maxWidth="xs" fullWidth>
        <DialogTitle sx={{ fontSize: FS.body }}>Take over CONNECT?</DialogTitle>
        <DialogContent><Typography sx={{ fontSize: FS.body }}>The other session loses control and becomes read-only.</Typography></DialogContent>
        <DialogActions>
          <Button onClick={takeover.cancel}>Cancel</Button>
          <Button data-testid="connect-lease-takeover-confirm" disabled={takeover.busy || takeover.enabled !== true} onClick={takeover.confirm}>Take over</Button>
        </DialogActions>
      </RvDialog>
      {conflict ? <Button variant="text" size="small" sx={TEXT_ACTION_SX}
        aria-expanded={decisionOpen} aria-controls={decisionId}
        onClick={() => setExpandedConflict(decisionOpen ? null : conflict)}>
        {RESOLVE_LABEL}
      </Button> : gatewayOnly && canSaveInProject && <Button variant="text" size="small" sx={{ ...TEXT_ACTION_SX, gridColumn: '1 / -1', justifySelf: 'start' }} onClick={() => {
        setError(null);
        void creation.create({ document: lease.document?.documentId, destination: 'project' })
          .catch(e => setError(e instanceof Error ? e.message : String(e)));
      }}>{SAVE_IN_PROJECT_LABEL}</Button>}
      {status.previousSaveError && <Typography sx={{ fontSize: FS.label, color: ERROR, overflowWrap: 'anywhere' }}>
        {status.previousSaveError}
      </Typography>}
      {saveError && explanation !== saveError && <Typography sx={{ fontSize: FS.label, color: ERROR, overflowWrap: 'anywhere' }}>
        {saveError}
      </Typography>}
      {status.pushMode && status.ignoredLogins && (
        <Typography data-testid="connect-file-credentials" sx={{ fontSize: FS.label, color: INK_MID, overflowWrap: 'anywhere' }}>
          {CREDENTIALS_KEPT_NOTICE}
        </Typography>
      )}
      {status.refused.map(r => (
        <Typography
          key={r.interfaceId}
          data-testid="connect-file-refused"
          sx={{ fontSize: FS.label, color: ERROR, overflowWrap: 'anywhere' }}
        >
          {`${r.interfaceId}: ${r.reason}`}
        </Typography>
      ))}
      <Collapse in={decisionOpen} unmountOnExit>
        {conflict && <Box id={decisionId} data-testid="connect-file-conflict" sx={{ display: 'flex', flexDirection: 'column', gap: 0.5, minWidth: 0 }}>
          <Typography sx={{ fontSize: FS.label, color: INK_MID, overflowWrap: 'anywhere' }}>
            {`${conflict.ref}: ${conflict.diffSummary}`}
          </Typography>
          {otherDocument && <Typography sx={{ fontSize: FS.label, color: INK_MID, overflowWrap: 'anywhere' }}>
            {replacesOtherConfig(otherDocument.name ?? otherDocument.documentId)}
          </Typography>}
          <Box sx={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 0.5 }}>
            <Button
              size="small" variant="text" disabled={busy}
              data-testid="connect-file-load"
              onClick={() => { void decide('load'); }}
              sx={TEXT_ACTION_SX}
            >
              {LOAD_FROM_FILE_LABEL}
            </Button>
            <Tooltip title={keepAllowed ? '' : (conflict.keepDisabledReason ?? '')}>
              <span>
                <Button
                  size="small" variant="text" disabled={busy || !keepAllowed}
                  data-testid="connect-file-keep"
                  aria-describedby={!keepAllowed && conflict.keepDisabledReason ? keepReasonId : undefined}
                  onClick={() => { void decide('keep'); }}
                  sx={TEXT_ACTION_SX}
                >
                  {KEEP_GATEWAY_LABEL}
                </Button>
              </span>
            </Tooltip>
            <Button
              size="small" variant="text" disabled={busy}
              data-testid="connect-file-cancel"
              onClick={cancel}
              sx={{ ...TEXT_ACTION_SX, color: INK_MID }}
            >
              {CANCEL_LABEL}
            </Button>
          </Box>
          {!keepAllowed && conflict.keepDisabledReason && <Typography id={keepReasonId} sx={{ fontSize: FS.label, color: INK_MID, overflowWrap: 'anywhere' }}>
            {conflict.keepDisabledReason}
          </Typography>}
        </Box>}
      </Collapse>
      {error && <Typography data-testid="connect-file-error" sx={{ fontSize: FS.label, color: ERROR, overflowWrap: 'anywhere' }}>{error}</Typography>}
    </Box>
  );
}
