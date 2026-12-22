// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Alert, Button, DialogActions, DialogContent, DialogTitle } from '@mui/material';
import { RvDialog } from '../hmi/RvDialog';
import type { ShareInput } from './rv-share-blob';
import type { RVViewer } from '../rv-viewer';
import { ShareDialog } from './ShareDialog';
import { fetchShareLimits } from './rv-share-session';
import { prepareShareBytes, shareGlbHasPlacements, SHARE_EMPTY_HINT, SHARE_PLACEMENTS_BLOCKED, type PreparedShare, type ShareBytesDeps } from './rv-share-bytes';
import { viewerShareBytesDeps } from './rv-share-source';
import { shareSizeBudget } from './rv-share-encrypt';
import { getSceneSettings } from '../engine/rv-asset-reference';
import { requireSharedModelExportAllowed } from './rv-share-store';
import { isReleased } from '../rv-release-gate';
import type { SharePackageSummary } from './rv-share-package-author';

/** What the dialog keeps of a prepared share: never the bytes themselves. */
type DialogState =
  | Exclude<PreparedShare, { status: 'ready' }>
  | { status: 'ready'; name: string; sizeBytes: number; packageSummary?: SharePackageSummary };

/** Mounted on demand by the share plugin dialog host. No upload before preflight. */
export function ShareCurrentModelDialog({ viewer, onClose, deps: injected }: {
  viewer: RVViewer;
  onClose(): void;
  deps?: ShareBytesDeps;
}) {
  useSyncExternalStore(viewer.modes.subscribe, viewer.modes.getSnapshot);
  const activeMode = viewer.modes.activeMode;
  const deps = useMemo(() => injected ?? viewerShareBytesDeps(viewer), [injected, viewer]);
  const [result, setResult] = useState<DialogState | null>(null);
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);
  const revision = useRef(0);
  // Buffer ownership (plan-2327 NFR memory): the prepared bytes live only here
  // until the share dialog takes them, then this reference is dropped. A retry
  // after a failed share prepares them again instead of keeping a copy around.
  const prepared = useRef<ShareInput | null>(null);
  const budget = useRef(0);
  /** A13: the running package build of the latest request; aborted by a new request and on unmount. */
  const building = useRef<AbortController | null>(null);
  const [progress, setProgress] = useState<string | null>(null);
  /** plan-2810 F9/F20: only this dialog builds packages, and only behind the gate. */
  const packages = isReleased('share.placements');
  const streaming = isReleased('share.largeEnvelope');
  const allowOpen = isReleased('share.receiverChoice');

  async function prepare(save: boolean) {
    const request = ++revision.current;
    building.current?.abort();
    building.current = null;
    setBusy(true);
    try {
      const doc = deps.document();
      const file = doc ? null : deps.loadedFile();
      if (!doc && !file) {
        setResult({ status: 'blocked', message: SHARE_EMPTY_HINT });
        return;
      }
      if ((doc?.hasPlacements && !packages) || (file && shareGlbHasPlacements(file.bytes))) {
        setResult({ status: 'blocked', message: SHARE_PLACEMENTS_BLOCKED });
        return;
      }
      if (doc?.dirty && !save) {
        setResult({ status: 'needs-save' });
        return;
      }
      const limits = await fetchShareLimits();
      if (!alive.current || request !== revision.current) return;
      if (!limits) throw new Error('The share service is unavailable. Try again later.');
      if (!limits.uploadsEnabled) throw new Error('Sharing is currently unavailable.');
      budget.current = shareSizeBudget(limits.maxFileBytes);
      const next = await prepareShareBytes(deps, budget.current, save, { allowPackage: packages && !!doc });
      if (!alive.current || request !== revision.current) return;
      if (next.status === 'cancelled') { onClose(); return; }
      if (next.status === 'ready' && next.package) {
        // plan-2810: the saved document and every referenced document, unchanged, in one container.
        const { buildSharePackage } = await import('./rv-share-package-author');
        const { ShareBundleError } = await import('./rv-share-bundle');
        if (!alive.current || request !== revision.current) return;
        setProgress('Collecting placed assets…');
        const controller = new AbortController();
        building.current = controller;
        let built: Awaited<ReturnType<typeof buildSharePackage>>;
        try {
          built = await buildSharePackage(viewer, next.bytes, next.name, {
            signal: controller.signal, budget: budget.current, allowOpen, asParts: streaming,
            ...(next.identity ? { rootIdentity: next.identity } : {}),
            onProgress: n => { if (alive.current && request === revision.current) setProgress(`Collecting placed assets… ${n} documents`); },
          });
        } catch (error) {
          if (!alive.current || request !== revision.current || controller.signal.aborted) return;
          prepared.current = null;
          // A17: a reference finding is in Problems — the dialog only names the refusal and points there;
          // a transport or size failure is the dialog's own message.
          const message = error instanceof Error ? error.message : String(error);
          setResult({ status: 'blocked', message: error instanceof ShareBundleError ? `${message} Details are in the Problems window.` : message });
          return;
        } finally {
          if (building.current === controller) building.current = null;
        }
        if (!alive.current || request !== revision.current) return;
        prepared.current = built.bytes;
        setResult({ status: 'ready', name: next.name, sizeBytes: built.bytes.byteLength, packageSummary: built.summary });
      } else if (next.status === 'ready') {
        prepared.current = next.bytes;
        setResult({ status: 'ready', name: next.name, sizeBytes: next.bytes.byteLength });
      } else {
        prepared.current = null;
        setResult(next);
      }
    } catch (error) {
      if (alive.current && request === revision.current) {
        setResult({ status: 'blocked', message: error instanceof Error ? error.message : String(error) });
      }
    } finally {
      if (alive.current && request === revision.current) { setBusy(false); setProgress(null); }
    }
  }

  useEffect(() => {
    alive.current = true;
    void prepare(false);
    return () => { alive.current = false; ++revision.current; prepared.current = null; building.current?.abort(); building.current = null; };
  }, [deps]); // The selected source is read afresh on every attempt.

  /** Hand the prepared bytes over exactly once; a later call (a retry) prepares again. */
  async function takeBytes(): Promise<ShareInput> {
    // plan-2563 F11: a dialog left open across a switch to an export-locked receiver model hands out nothing.
    requireSharedModelExportAllowed();
    const bytes = prepared.current;
    prepared.current = null;
    if (bytes) return bytes;
    const again = await prepareShareBytes(deps, budget.current, false, { allowPackage: packages });
    if (again.status === 'ready' && again.package) {
      const { buildSharePackage } = await import('./rv-share-package-author');
      return (await buildSharePackage(viewer, again.bytes, again.name, { budget: budget.current, allowOpen, asParts: streaming, ...(again.identity ? { rootIdentity: again.identity } : {}) })).bytes;
    }
    if (again.status === 'ready') return again.bytes;
    throw new Error(again.status === 'blocked' ? again.message
      : again.status === 'needs-save' ? 'Save your changes before sharing this model.'
        : 'Sharing was cancelled.');
  }

  if (result?.status === 'ready') {
    const settings = viewer.currentModelRoot ? getSceneSettings(viewer.currentModelRoot) : null;
    return <ShareDialog open onClose={onClose} suggestedName={result.name}
      activeMode={activeMode ? viewer.modes.descriptor(activeMode) : null}
      modelLocks={{ edit: settings?.ShareEditLocked === true, export: settings?.ShareExportLocked === true }}
      sizeBytes={result.sizeBytes} getBytes={takeBytes} packageSummary={result.packageSummary ?? null} />;
  }
  return <RvDialog open onClose={onClose} forcedReason={busy ? 'running-operation' : undefined} maxWidth="xs" fullWidth>
    <DialogTitle>Share this model</DialogTitle>
    <DialogContent>
      {result?.status === 'blocked'
        ? <Alert severity="info">{result.message}</Alert>
        : result?.status === 'needs-save'
          ? 'Save your changes before sharing this model.'
          : progress ?? 'Preparing saved model…'}
    </DialogContent>
    <DialogActions>
      <Button onClick={onClose} disabled={busy}>Cancel</Button>
      {result?.status === 'needs-save' && <Button variant="contained" disabled={busy}
        onClick={() => void prepare(true)}>Save and share</Button>}
    </DialogActions>
  </RvDialog>;
}
