// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { readLocalStorage, writeLocalStorage } from '../../core/rv-safe-storage';
import { loadCloseMeshesPref, saveCloseMeshesPref } from './close-meshes-pref';

/**
 * UnifiedImportDialog.tsx — the one Import dialog for all providers
 * (plan-238 §3.1). Tabs are rendered DYNAMICALLY from the provider registry;
 * unavailable providers show a setup hint instead of the import form.
 *
 * The dialog CONFIGURES an import; the job itself runs in the import-job
 * store. While the job runs the dialog STAYS OPEN as a blocking modal —
 * importing mutates the asset being edited, so the user must not keep
 * editing mid-import. The X, Esc and a backdrop click behave like the Cancel
 * button while busy (abort, stay open — plan-2578 W4/W9). The component stays mounted
 * (`keepMounted`) so the provider tabs keep their state.
 *
 * There is no additive-vs-replace choice: the sink follows the workspace mode,
 * because the two modes mean different things.
 *
 *   - **editor**  → `AssetEditorPlugin.importItems()`. Editor mode edits ONE
 *     library object and has no scene, so an import is always an addition to the
 *     current asset (an undoable `importCad` op).
 *   - **planner** → `importObject()` (op log, undo/redo, autosave), which also
 *     offers the floor auto-align that only makes sense for a scene placement.
 *
 * "Open an arbitrary GLB as the scene" is not an import — it is the model
 * picker's job (`hmi/settings/ModelTab`, `hmi/scene/SceneWindow`).
 */

import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert, Box, Button, Checkbox, DialogActions, DialogContent,
  DialogTitle, FormControlLabel, LinearProgress, Tab, Tabs,
  Tooltip, Typography,
} from '@mui/material';
import { UploadFile } from '@mui/icons-material';
import type { RVViewer } from '../../core/rv-viewer';
import {
  importProviderRegistry,
  type CadImportProvider,
  type ImportFilePicker,
  type ImportProviderInput,
} from '../../core/import/rv-import-provider';
import {
  abortImportJob, dismissImportOutcome, startImportJob, useImportJob,
} from './import-job-store';
import { RvDialog } from '../../core/hmi/RvDialog';
import { isReleased } from '../../core/rv-release-gate';
import { commandRegistry } from '../../core/hmi/rv-command-registry';

import { ImportSources, isImportSource } from './import-sources';

const ImportFileTab = lazy(() => import('./import-file-tab'));

/**
 * Map known failure signatures to an actionable next step. Raw engine errors
 * ("memory access out of bounds") name the problem but not the fix — the
 * remediation line restores the user's agency after a failed import.
 */
export function remediationFor(message: string): string | null {
  const m = message.toLowerCase();
  if (/license limit|commercial license/.test(m)) {
    return 'A commercial license imports CAD files of any size — converted natively on '
      + 'realvirtual CONNECT, with no browser memory ceiling.';
  }
  if (/memory access out of bounds|out of memory|allocation fail|wasm memory|heap limit/.test(m)) {
    return 'The in-browser CAD engine ran out of memory — try a lower tessellation quality '
      + 'or convert via realvirtual CONNECT.';
  }
  if (/unreachable|failed to fetch|networkerror|load failed|timed? ?out/.test(m)) {
    return 'The server could not be reached — check that realvirtual CONNECT is running '
      + 'and reachable, then try again.';
  }
  if (/unsupported|not supported|unknown format|failed to parse|unexpected token|invalid glb|corrupt/.test(m)) {
    return 'The file could not be read — check that it is a valid, uncorrupted file in a '
      + 'supported format.';
  }
  return null;
}

/**
 * The one failure that has a shop, not a fix: the licensed CAD size. The gateway's
 * error text is all the dialog sees, so the link is derived from the text — the
 * same signature `remediationFor` recognises.
 */
export const CAD_LICENSE_CTA_URL = 'https://realvirtual.io/en/products/connect/';
export function licenseCtaFor(message: string): { label: string; href: string } | null {
  return /license limit|commercial license/i.test(message)
    ? { label: 'Get a license', href: CAD_LICENSE_CTA_URL }
    : null;
}

interface UnifiedImportDialogProps {
  viewer: RVViewer;
  open: boolean;
  onClose: () => void;
}

/** Subscribe to registry + per-provider availability changes. */
function useProviders(open: boolean): CadImportProvider[] {
  const [, bump] = useState(0);
  const [providers, setProviders] = useState<CadImportProvider[]>(() => importProviderRegistry.list());

  useEffect(() => {
    if (!open) return;
    setProviders(importProviderRegistry.list());
    const offRegistry = importProviderRegistry.onChange(() => {
      setProviders(importProviderRegistry.list());
    });
    return offRegistry;
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const offs = providers.map(p => {
      try { return p.onAvailabilityChange(() => bump(n => n + 1)); } catch { return () => undefined; }
    });
    return () => { for (const off of offs) off(); };
  }, [open, providers]);

  return providers;
}

/** Remember the last-used provider across dialog opens (localStorage). */
const LAST_PROVIDER_KEY = 'rv.import.lastProvider';

function loadLastProviderId(): string | null {
  try { return readLocalStorage(LAST_PROVIDER_KEY); } catch { return null; }
}

export function UnifiedImportDialog({ viewer, open, onClose }: UnifiedImportDialogProps) {
  const providers = useProviders(open);
  const fileTabEnabled = isReleased('import.fileTab');
  const [activeId, setActiveId] = useState<string | null>(() => fileTabEnabled ? 'file' : loadLastProviderId());
  const fileTabActive = fileTabEnabled && !providers.some(p => p.id === activeId && isImportSource(p));
  const isEditor = viewer.modes.activeMode === 'editor';
  const [alignToFloor, setAlignToFloor] = useState(true);
  // plan-783: remembered in the dialog (never in a command's resolveArgs).
  const [closeMeshes, setCloseMeshesState] = useState<boolean>(loadCloseMeshesPref);
  const setCloseMeshes = useCallback((v: boolean) => {
    setCloseMeshesState(v);
    saveCloseMeshesPref(v);
  }, []);
  const inputsRef = useRef(new Map<string, ImportProviderInput | null>());
  const [hasInput, setHasInput] = useState(false);
  const [commandError, setCommandError] = useState<string | null>(null);
  // The active tab's local file picker — rendered as the footer's
  // "Choose files…" button (registered via useRegisterFilePicker).
  const [filePicker, setFilePicker] = useState<ImportFilePicker | null>(null);

  // The job lives in the store, not here — the dialog is one of its two views.
  const job = useImportJob();
  const busy = job.status === 'running';
  const outcome = job.outcome;
  const cancelled = outcome?.kind === 'cancelled';
  const errors = outcome && outcome.kind !== 'cancelled' ? outcome.errors : [];
  const warnings = outcome?.warnings ?? [];
  const progress = busy ? job.progress : null;

  // Keep a valid active tab as providers come and go.
  const active = useMemo(
    () => (fileTabEnabled ? providers.find(p => p.id === activeId && isImportSource(p)) : providers.find(p => p.id === activeId) ?? providers[0]) ?? null,
    [providers, activeId, fileTabEnabled],
  );

  // A pure success needs no dialog: close it and let the tile confirm briefly.
  useEffect(() => {
    if (open && outcome?.kind === 'success') onClose();
  }, [open, outcome, onClose]);

  const selectTab = useCallback((id: string) => {
    setActiveId(id);
    setCommandError(null);
    try { writeLocalStorage(LAST_PROVIDER_KEY, id); } catch { /* private mode */ }
    dismissImportOutcome();
    setHasInput((inputsRef.current.get(id) ?? null) !== null);
  }, []);

  const doImport = useCallback(async () => {
    if (!active || active.availability() !== 'ready' || busy) return;
    const input = inputsRef.current.get(active.id);
    if (!input) return;
    setCommandError(null);
    dismissImportOutcome();
    if (active.command) {
      try {
        const command = active.command(input);
        const result = await commandRegistry.execute(command.id, command.args, { origin: 'ui', viewer });
        if (result.ok) onClose();
        else setCommandError(result.reason);
      } catch (error) {
        setCommandError(error instanceof Error ? error.message : String(error));
      }
      return;
    }
    // A tab may ask for its result to be LOCKED once placed — the DXF tab does,
    // because a hall floor plan is a reference to build on, not something to
    // nudge (plan-741 §2.7). The intent travels in the tab's own input rather
    // than through the provider, which knows nothing about sinks. Editor mode
    // has no layout objects, so the flag is planner-only.
    const lockedReference = input.kind === 'custom'
      ? Boolean((input.data as { options?: { lockedReference?: boolean } } | undefined)?.options?.lockedReference)
      : false;
    // The dialog stays open and blocks the workspace while the job runs —
    // progress renders below, Cancel aborts.
    startImportJob(viewer, active, input, {
      isEditor, alignToFloor, locked: !isEditor && lockedReference, closeMeshes,
    });
  }, [active, isEditor, alignToFloor, closeMeshes, viewer, busy, onClose]);

  const ctx = useMemo(() => ({
    viewer,
    visible: open,
    close: onClose,
    setInput: (input: ImportProviderInput | null) => {
      if (active) {
        // Synchronous publication lets setInput + submit in one event use the new selection.
        inputsRef.current.set(active.id, input);
        setHasInput(input !== null);
      }
    },
    submit: doImport,
    registerFilePicker: (picker: ImportFilePicker | null) => setFilePicker(picker),
  }), [viewer, open, onClose, active, doImport]);

  // Cancel a running import (keeps the dialog open WITH the selection and
  // settings — whoever cancels a slow import to lower the quality must not
  // redo the setup); otherwise consume the outcome and close.
  const cancelOrClose = useCallback(() => {
    if (busy) {
      abortImportJob();
      return;
    }
    if (outcome) dismissImportOutcome();
    onClose();
  }, [busy, outcome, onClose]);

  const availability = active?.availability() ?? 'needs-setup';
  const canImport = !fileTabActive && !!active && availability === 'ready' && hasInput && !busy;

  return (
    <RvDialog
      open={open}
      // Stays mounted while a job runs so the provider tabs keep their state
      // across collapse-to-tile and reopen (the button unmounts us when idle).
      keepMounted
      onClose={(_, reason) => {
        // The X is the Cancel button's path (W4): abort a running import and
        // stay open, otherwise consume the outcome and close. While an import
        // runs, Esc and a backdrop click take the same path (W8/W9: Cancel,
        // the dialog is not forced) — abort and stay open with the selection.
        if (reason === 'closeButton' || busy) { cancelOrClose(); return; }
        onClose();
      }}
      // Sized to the tab strip, not the generic sm dialog — the widest row
      // (six 12px tabs / the 150px+field setting rows) needs ~420px.
      maxWidth={false}
      slotProps={{ paper: { sx: { width: 420, maxWidth: 'calc(100vw - 32px)' } } }}
      data-testid="unified-import-dialog"
    >
      <DialogTitle
        sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 14, fontWeight: 600, px: 2, pt: 1.5, pb: 0.75 }}
      >
        Import
      </DialogTitle>
      <DialogContent
        sx={{
          px: 2,
          pt: 0,
          pb: 1.5,
          // ONE alert styling for the whole dialog, provider tabs included:
          // compact tinted glass instead of MUI's heavy dark slabs. Info stays
          // neutral (blue is action/selection, not information); warning /
          // error / success carry their state tint — always with icon + text.
          // bgcolor needs !important: the theme's MuiPaper override forces the
          // glass tier with !important, and Alert is a Paper.
          '& .MuiAlert-root': {
            py: 0.25,
            px: 1.25,
            fontSize: 12,
            fontWeight: 400,
            lineHeight: 1.5,
            alignItems: 'center',
            borderRadius: 1,
            border: '1px solid rgba(255,255,255,0.08)',
            bgcolor: 'rgba(255,255,255,0.04) !important',
            color: 'text.primary',
          },
          '& .MuiAlert-icon': { mr: 1, py: 0.5, '& svg': { fontSize: 16 } },
          '& .MuiAlert-message': { py: 0.5 },
          '& .MuiAlert-action': { pt: 0, mr: -0.5 },
          '& .MuiAlert-standardSuccess': { bgcolor: 'rgba(102,187,106,0.08) !important', borderColor: 'rgba(102,187,106,0.3)', color: 'text.primary' },
          '& .MuiAlert-standardWarning': { bgcolor: 'rgba(255,167,38,0.08) !important', borderColor: 'rgba(255,167,38,0.3)', color: 'text.primary' },
          '& .MuiAlert-standardError': { bgcolor: 'rgba(239,83,80,0.08) !important', borderColor: 'rgba(239,83,80,0.3)', color: 'text.primary' },
          '& .MuiAlert-standardInfo': { color: 'text.primary' },
        }}
      >
        {!fileTabEnabled && <Tabs
          value={fileTabActive ? 'file' : active?.id ?? false}
          onChange={(_, v) => selectTab(v)}
          sx={{
            minHeight: 30,
            borderBottom: '1px solid rgba(255,255,255,0.08)',
            '& .MuiTab-root': {
              minHeight: 30,
              minWidth: 0,
              px: 1.25,
              textTransform: 'none',
              fontSize: 12,
              fontWeight: 500,
            },
          }}
        >
          {providers.map(p => <Tab key={p.id} value={p.id} label={p.label} />)}
        </Tabs>}

        {providers.length === 0 && (
          <Typography variant="caption" sx={{ color: 'text.secondary' }}>
            No import providers registered.
          </Typography>
        )}

        <Box sx={{ minHeight: 148 }}>
          {fileTabEnabled && !fileTabActive && <Button disabled={busy} onClick={() => selectTab('file')}>← Back</Button>}
          {fileTabActive ? <Suspense fallback={<Typography>Loading file import...</Typography>}>
            <ImportFileTab viewer={viewer} options={{ isEditor, alignToFloor, closeMeshes }} />
          </Suspense> : active && active.renderConfigTab(ctx)}
          {fileTabActive && <ImportSources providers={providers} onSelect={selectTab} busy={busy} />}

          {!fileTabActive && active && availability !== 'ready' && (
            <Alert severity="info" sx={{ mt: 1.25 }}>
              {availability === 'connecting'
                ? `Connecting to ${active.label}…`
                : active.setupHint ?? `${active.label} needs to be set up before importing.`}
            </Alert>
          )}
        </Box>

        {busy && (
          <Box sx={{ mt: 1.5 }}>
            {/* Determinate as soon as the provider can report a fraction. STEP
                tessellation has no measurable progress (occt exposes no callback)
                — the percentage there is a calibrated estimate and the detail
                line says so ("~1 min 20 s remaining" / "taking longer than
                expected…"). */}
            <LinearProgress
              variant={progress?.percent != null ? 'determinate' : 'indeterminate'}
              value={progress?.percent != null ? progress.percent * 100 : undefined}
            />
            <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 1, mt: 0.5 }}>
              <Typography sx={{ fontSize: 12, color: 'text.primary' }} noWrap>
                {progress?.label ?? 'Importing…'}
              </Typography>
              {progress?.percent != null && (
                <Typography sx={{ fontFamily: 'monospace', fontSize: 11, color: 'text.primary', flexShrink: 0 }}>
                  {Math.round(progress.percent * 100)}%
                </Typography>
              )}
            </Box>
            {progress?.detail && (
              <Typography
                sx={{ display: 'block', fontFamily: 'monospace', fontSize: 11, color: 'text.secondary' }}
                noWrap
              >
                {progress.detail}
              </Typography>
            )}
          </Box>
        )}

        {cancelled && !busy && (
          <Alert severity="info" sx={{ mt: 1.25 }}>
            Import cancelled — your file selection and settings are kept.
          </Alert>
        )}
        {commandError && <Alert severity="error" sx={{ mt: 1.25 }}>{commandError}</Alert>}

        {/* A warnings-only import DID place the model — say so explicitly
            instead of leaving success implicit behind a warning. */}
        {outcome?.kind === 'warning' && outcome.importedNames.length > 0 && (
          <Alert severity="success" sx={{ mt: 1.25 }}>
            Import complete — {outcome.importedNames.join(', ')}.
          </Alert>
        )}

        {errors.map((e, i) => {
          const hint = remediationFor(e);
          const cta = licenseCtaFor(e);
          return (
            <Alert key={`e${i}`} severity="error" sx={{ mt: 1.25 }}>
              {e}
              {hint && (
                <Typography variant="caption" component="div" sx={{ mt: 0.25 }}>
                  {hint}
                </Typography>
              )}
              {cta && (
                <Button
                  size="small"
                  variant="contained"
                  color="error"
                  href={cta.href}
                  target="_blank"
                  rel="noreferrer"
                  sx={{ mt: 0.75, textTransform: 'none', fontSize: 12, py: 0.25 }}
                >
                  {cta.label}
                </Button>
              )}
            </Alert>
          );
        })}
        {warnings.map((w, i) => (
          <Alert key={`w${i}`} severity="warning" sx={{ mt: 1.25 }}>{w}</Alert>
        ))}
      </DialogContent>

      {/* One footer row: the planner's floor toggle on the left (editor mode
          needs no sink note — the sink follows the mode), actions right. */}
      <DialogActions
        sx={{ px: 2, py: 1.25, gap: 1, justifyContent: 'space-between', borderTop: '1px solid rgba(255,255,255,0.08)' }}
      >
        {isEditor && !fileTabEnabled && (
          <Box sx={{ flex: 1, minWidth: 0 }}>
            <Tooltip title="CAD sources (STEP, IGES, SolidWorks, Parasolid, NX): weld open edges within 0.01 mm so every part is a closed mesh. Shape and shading do not change. Other formats are imported unchanged.">
              <FormControlLabel
                control={<Checkbox size="small" checked={closeMeshes} onChange={(_, v) => setCloseMeshes(v)} sx={{ py: 0.25 }} />}
                label="Close meshes"
                sx={{ mr: 0, ml: -0.75, '& .MuiFormControlLabel-label': { fontSize: 12, color: 'text.secondary' } }}
              />
            </Tooltip>
          </Box>
        )}
        {!isEditor && (
          <Box sx={{ flex: 1, minWidth: 0 }}>
            <Tooltip title="Turn off for multi-part CAD assemblies that must keep their original positions.">
              <FormControlLabel
                control={<Checkbox size="small" checked={alignToFloor} onChange={(_, v) => setAlignToFloor(v)} sx={{ py: 0.25 }} />}
                label="Auto-align to floor"
                sx={{ mr: 0, ml: -0.75, '& .MuiFormControlLabel-label': { fontSize: 12, color: 'text.secondary' } }}
              />
            </Tooltip>
          </Box>
        )}
        <Box sx={{ display: 'flex', gap: 1, flexShrink: 0 }}>
          {!fileTabEnabled && filePicker && (
            <Button
              size="small"
              variant="outlined"
              startIcon={<UploadFile sx={{ fontSize: 16 }} />}
              onClick={filePicker.openPicker}
              disabled={busy}
              sx={{ textTransform: 'none' }}
            >
              {filePicker.label}
            </Button>
          )}
          <Button size="small" onClick={cancelOrClose} sx={{ textTransform: 'none' }}>
            {busy ? 'Cancel import' : errors.length > 0 || warnings.length > 0 || cancelled ? 'Close' : 'Cancel'}
          </Button>
          {(!fileTabEnabled || !fileTabActive) && <Button size="small" onClick={doImport} disabled={!canImport} variant="contained" sx={{ textTransform: 'none', px: 2 }}>
            {busy ? 'Importing…' : 'Import'}
          </Button>}
        </Box>
      </DialogActions>
    </RvDialog>
  );
}
