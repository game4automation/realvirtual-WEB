// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Alert, Box, Button, DialogActions, DialogContent, DialogContentText, DialogTitle, Typography } from '@mui/material';
import type { RVViewer } from '../rv-viewer';
import { answerConsent, nativeGrants } from '../project/rv-native-grants';
import { nativeConsentRevision, subscribeNativeConsent } from '../project/rv-native-consent-events';
import { discardNativeRequests } from '../project/rv-native-opening-lifecycle';
import { getAppConfig } from '../rv-app-config';
import { isServedByConnectOrigin } from './connect-state';
import { nativeConsentModel } from './rv-native-consent-model';
import { reportNativeConsentRequired, reportParametricGenerationProblem } from '../engine/rv-parametric-problems';
import { clearProblem } from './problems-store';
import { FS, INK_MID } from './shared-sx';
import { subscribeActiveAsset } from '../editor/active-asset-store';
import { RvDialog } from './RvDialog';

/** Lift the load hold (rv-viewer-simulation NATIVE_CONSENT_HOLD) once the opening has no open question. */
function releaseNativeConsentHold(viewer: { documentOpenId?: number; setSimulationPaused?(reason: string, on: boolean): void }, openId: number): void {
  if (viewer.documentOpenId !== openId || nativeGrants.inspectOpening(openId).unanswered.length) return;
  try { viewer.setSimulationPaused?.('native-consent', false); } catch { /* follower mode */ }
}

/** The sole product importer of answerConsent. No command or macro can answer. */
export function NativeConsentDialog({ viewer }: { viewer: RVViewer }) {
  useSyncExternalStore(subscribeNativeConsent, nativeConsentRevision, nativeConsentRevision);
  const [, refresh] = useState(0);
  const [showCode, setShowCode] = useState(false);
  const [readyOpenId, setReadyOpenId] = useState<number | null>(null);
  const paper = useRef<HTMLDivElement>(null);
  const attachPaper = useCallback((element: HTMLDivElement | null) => { paper.current = element; element?.focus(); }, []);
  const model = nativeConsentModel(viewer);
  const fileCount = model.fileFamilies.length, commandCount = model.commandFamilies.length;
  const fileGroup = `${fileCount} ${fileCount === 1 ? 'family' : 'families'} from the loaded file`;
  const commandGroup = `${commandCount} ${commandCount === 1 ? 'family' : 'families'} requested by a command`;
  const introduction = fileCount > 0 && commandCount > 0
    ? `${model.label}: ${fileGroup} and ${commandGroup} contain native code.`
    : fileCount > 0 ? `${model.label} contains native code in ${fileGroup}.`
      : commandCount > 0 ? `${model.label}: ${commandGroup} ${commandCount === 1 ? 'contains' : 'contain'} native code.`
        : `${model.label} contains native code.`;
  const pending = model.openId > 0 && model.openId === readyOpenId && model.keys.length > 0;
  useEffect(() => {
    let current = true;
    void viewer.whenSceneReady().then(() => {
      if (current && viewer.documentOpenId === model.openId) setReadyOpenId(model.openId);
    });
    return () => { current = false; };
  }, [viewer, model.openId]);
  useEffect(() => {
    const changed = () => refresh(n => n + 1);
    const off = subscribeActiveAsset(changed);
    viewer.on('model-loaded', changed);
    return () => { off(); viewer.off('model-loaded', changed); discardNativeRequests(viewer.documentOpenId); };
  }, [viewer]);
  const questionKeys = model.keys.join(':');
  const commandKeys = model.commandKeys.join(':');
  useEffect(() => { setShowCode(commandKeys.length > 0); paper.current?.focus(); }, [model.openId, pending, questionKeys, commandKeys]);
  const choose = (answer: 'deny' | 'session' | 'always') => {
    // Only answer the rendered snapshot. Bytes arriving before React commits
    // another render must keep their own unanswered question.
    const current = nativeConsentModel(viewer);
    const keys = model.keys.filter(key => current.keys.includes(key));
    if (current.openId !== model.openId || !keys.length) return;
    const byteKeys = model.byteKeys.filter(key => keys.includes(key));
    nativeGrants.describeOpening(current.openId, model.label);
    answerConsent(current.openId, answer, keys);
    if (answer === 'deny') {
      reportNativeConsentRequired({ requestId: 'native-dialog', keys, openId: current.openId }, model.commandKeys.length ? 'command' : 'load');
      releaseNativeConsentHold(viewer, current.openId);
    } else {
      const state = nativeGrants.inspectOpening(current.openId);
      const blocked = [...new Set([...state.unanswered, ...state.denied, ...state.requests.flatMap(request => request.keys)])]
        .filter(key => !nativeGrants.isGranted(current.openId, key));
      if (blocked.length) reportNativeConsentRequired({ requestId: 'native-dialog', keys: blocked, openId: current.openId },
        state.commandKeys.some(key => blocked.includes(key)) ? 'command' : 'load');
      else clearProblem(`parametric-generation:consent-required:${current.openId}`);
      void import('../editor/rv-native-consent-regenerate').then(m => m.regenerateNativeConsentFamilies(viewer, current.openId, byteKeys))
        .catch(error => {
          if (viewer.documentOpenId === current.openId) reportParametricGenerationProblem(current.label, error);
        })
        .finally(() => releaseNativeConsentHold(viewer, current.openId));
    }
  };
  return <RvDialog open={pending} maxWidth="sm" fullWidth onClose={() => choose('deny')}
    aria-labelledby="rv-native-consent-title" aria-describedby="rv-native-consent-description"
    PaperProps={{ ref: attachPaper, tabIndex: -1 }}
    onKeyDown={event => {
      event.stopPropagation();
      if (event.key === 'Escape') { event.preventDefault(); choose('deny'); }
      if (event.key === 'Enter' && !(event.target instanceof HTMLButtonElement)) event.preventDefault();
    }}>
    <DialogTitle id="rv-native-consent-title">Run component code?</DialogTitle>
    <DialogContent>
      <DialogContentText id="rv-native-consent-description">
        {introduction}
        {' '}This code runs with full access to this browser tab. Saved geometry remains visible until you allow it.
      </DialogContentText>
      {(getAppConfig().hostedDeploy === true || isServedByConnectOrigin()) && <Alert severity="warning">
        This code can access project data and PLC signals in this session.
      </Alert>}
      <Button aria-expanded={showCode} aria-controls="rv-native-code" onClick={() => setShowCode(value => !value)}>Show code</Button>
      <Box id="rv-native-code">{[
        { title: 'From the loaded file', families: model.fileFamilies },
        { title: 'Requested by a command', families: model.commandFamilies },
      ].filter(group => group.families.length > 0).map(group => <Box component="section" aria-label={group.title} key={group.title}>
        <Typography component="h3">{group.title}</Typography>
        {group.title === 'Requested by a command' && <Typography>
          This code was submitted by a command (AI agent, macro or tool), rather than read from the loaded file.
        </Typography>}
        {showCode && group.families.map((family, i) => <Box key={`${family.key}:${i}`} sx={{ mb: 2 }}>
          <Typography>{family.name} · {family.runtime}</Typography>
          <Typography sx={{ fontFamily: 'monospace', fontSize: FS.label, color: INK_MID }}>{family.key.slice(0, 12)}</Typography>
          <Box component="pre" aria-label={`Code for ${family.name}`} sx={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', fontSize: FS.label }}>{family.code}</Box>
        </Box>)}</Box>)}</Box>
    </DialogContent>
    <DialogActions>
      <Button onClick={() => choose('deny')}>Don't run</Button>
      <Button onClick={() => choose('session')}>For this session</Button>
      <Button onClick={() => choose('always')} variant="contained">Always for this model</Button>
    </DialogActions>
  </RvDialog>;
}
