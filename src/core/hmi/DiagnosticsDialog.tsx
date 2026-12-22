// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { useEffect, useRef, useState } from 'react';
import {
  Box, Button, Checkbox, DialogActions, DialogContent, DialogTitle, FormControlLabel,
  TextField, ToggleButton, ToggleButtonGroup, Typography,
} from '@mui/material';
import { RvDialog } from './RvDialog';
import {
  exportDiagnostics, previewDiagnostics, type DiagnosticsPreview,
} from '../diagnostics/rv-diagnostics-export';
import { DIVIDER, FIELD_BG, FS, INK_LOW, INK_MID } from './shared-sx';
import { markDiagnosticsSeen } from '../diagnostics/rv-diagnostics-unread';
import type { DiagnosticsImage, DiagnosticsKind, DiagnosticsSnapshot, DiagnosticsTicket, DiagnosticsWindow } from '../diagnostics/rv-diagnostics-send';

const SUPPORT_ADDRESS = 'professional@realvirtual.io';
const MAIL_TEXT = 'Please find the attached realvirtual diagnostics bundle. It contains runtime logs and environment information, but no geometry.';
type SendClient = typeof import('../diagnostics/rv-diagnostics-send');

export interface DiagnosticsDialogProps {
  open: boolean;
  onClose: () => void;
  mode?: 'save' | 'send';
  preview?: typeof previewDiagnostics;
  save?: typeof exportDiagnostics;
  /** Per-request consent/send deadline in ms. Defaults to 60 s; tests may use shorter deadlines. */
  sendTimeoutMs?: number;
  kind?: DiagnosticsKind;
  note?: string;
  images?: DiagnosticsImage[];
  minutes?: DiagnosticsWindow;
  onSent?: (ticket: DiagnosticsTicket) => void;
}

function line(entry: DiagnosticsPreview['first'][number]): string {
  return `${new Date(entry.t).toLocaleTimeString()} ${entry.src} ${entry.lvl} ${entry.cat} ${entry.msg}`;
}

export function DiagnosticsDialog({
  open, onClose, mode = 'save', preview = previewDiagnostics, save = exportDiagnostics, sendTimeoutMs,
  kind: initialKind = 'problem', note: initialNote = '', images: initialImages, minutes: initialMinutes = 15, onSent,
}: DiagnosticsDialogProps) {
  const [minutes, setMinutes] = useState<DiagnosticsWindow>(15);
  const [data, setData] = useState<DiagnosticsPreview | null>(null);
  const [client, setClient] = useState<SendClient | null>(null);
  const [supported, setSupported] = useState<boolean | null>(null);
  const [suggestSupported, setSuggestSupported] = useState(false);
  const [kind, setKind] = useState<DiagnosticsKind>('problem');
  const [includeLog, setIncludeLog] = useState(true);
  const [note, setNote] = useState('');
  const [email, setEmail] = useState('');
  const [licenseId, setLicenseId] = useState<string | null>(null);
  const [emailError, setEmailError] = useState('');
  const [snapshot, setSnapshot] = useState<DiagnosticsSnapshot | null>(null);
  const [expired, setExpired] = useState(false);
  const [consent, setConsent] = useState(false);
  const [preparing, setPreparing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  // Image problems stay visible next to the strip; a preview refresh clears only the general message.
  const [imageMessage, setImageMessage] = useState('');
  const [ticket, setTicket] = useState<DiagnosticsTicket | null>(null);
  const [revision, setRevision] = useState(0);
  const [images, setImages] = useState<DiagnosticsImage[]>([]);
  const [projectLink, setProjectLink] = useState<string | null>(null);
  const imageBusy = useRef(false);
  const imageSession = useRef(0);
  const [imagesPreparing, setImagesPreparing] = useState(false);
  const action = useRef<AbortController | null>(null);
  const snapshotRequest = useRef<AbortController | null>(null);
  const inputRevision = useRef(0);
  const actionBusy = useRef(false);
  const emailValid = client?.isDiagnosticsEmailValid(email) ?? false;
  const suggestion = mode === 'send' && suggestSupported && kind === 'suggestion';
  const logIncluded = mode !== 'send' || !suggestSupported || includeLog;
  const noteValid = !suggestion || note.trim().length > 0;

  useEffect(() => {
    if (!open) return;
    markDiagnosticsSeen();
    setConsent(false);
    setSnapshot(null);
    setTicket(null);
    setMessage('');
    setSupported(null);
    setSuggestSupported(false);
    setKind(initialKind);
    setNote(initialNote);
    setMinutes(initialMinutes);
    setImages(initialImages ?? []);
    setProjectLink(null);
    setIncludeLog(initialKind !== 'suggestion');
    inputRevision.current += 1;
    setEmail('');
    setLicenseId(null);
    setEmailError('');
    setPreparing(false);
    setBusy(false);
    imageBusy.current = false;
    setImagesPreparing(false);
    actionBusy.current = false;
    const controller = new AbortController();
    if (mode === 'send') {
      void import('../diagnostics/rv-diagnostics-send').then(async module => {
        const available = await module.supportsDiagnosticsSend(controller.signal);
        const suggestions = available && await module.supportsDiagnosticsSuggest(controller.signal);
        const contact = available ? await module.prefillDiagnosticsContact(controller.signal) : null;
        if (!controller.signal.aborted) {
          setEmail(contact?.email ?? ''); setLicenseId(contact?.licenseId ?? null);
          setProjectLink(module.diagnosticsProjectLink(contact?.customerProjectLink));
          setClient(module); setSupported(available); setSuggestSupported(suggestions);
        }
      }).catch(() => { if (!controller.signal.aborted) setSupported(false); });
    }
    return () => { controller.abort(); snapshotRequest.current?.abort(); action.current?.abort(); inputRevision.current += 1; imageSession.current += 1; };
  }, [open, mode, initialKind, initialNote, initialMinutes, initialImages]);

  useEffect(() => {
    if (!open || (mode === 'send' && supported !== false)) return;
    let live = true;
    setData(null);
    void preview(minutes).then(value => { if (live) setData(value); })
      .catch(() => { if (live) setMessage('The preview is unavailable. You can still use Save file.'); });
    return () => { live = false; };
  }, [open, mode, supported, minutes, preview]);

  useEffect(() => {
    if (!open || mode !== 'send' || !supported || !client || imagesPreparing) return;
    const controller = new AbortController();
    snapshotRequest.current = controller;
    const requestRevision = inputRevision.current;
    setConsent(false);
    setPreparing(true);
    setMessage('');
    setTicket(null);
    if (!emailValid) { setPreparing(false); return () => controller.abort(); }
    const timer = setTimeout(() => {
      if (controller.signal.aborted) return;
      void client.createDiagnosticsSnapshot(minutes, note, email, logIncluded ? licenseId : undefined, controller.signal,
        { ...(suggestSupported ? { kind, includeLog } : {}), images, senderKind: 'user' }).then(value => {
        if (controller.signal.aborted || requestRevision !== inputRevision.current) return;
        setSnapshot(value);
        setExpired(false);
        setConsent(false);
        setPreparing(false);
      }).catch(error => {
        if (controller.signal.aborted || requestRevision !== inputRevision.current) return;
        setPreparing(false);
        if (error instanceof client.DiagnosticsSendError && error.code === 'email-invalid') {
          setEmailError(client.diagnosticsSendErrorMessage(error));
        } else setMessage(client.diagnosticsSendErrorMessage(error));
      });
    }, 300);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [open, mode, supported, client, minutes, note, email, emailValid, licenseId, revision, kind, includeLog, logIncluded, suggestSupported, images, imagesPreparing]);

  useEffect(() => {
    if (!open || !snapshot) return;
    const expire = () => {
      setExpired(true);
      setConsent(false);
      setMessage('This preview has expired. Refresh the preview and give consent again.');
    };
    const remaining = Date.parse(snapshot.expiresAt) - Date.now();
    if (!Number.isFinite(remaining) || remaining <= 0) { expire(); return; }
    const timer = setTimeout(expire, remaining);
    return () => clearTimeout(timer);
  }, [open, snapshot]);

  const invalidate = () => {
    snapshotRequest.current?.abort();
    inputRevision.current += 1;
    setRevision(value => value + 1);
    setConsent(false);
    setSnapshot(null);
    setTicket(null);
    setMessage('');
    if (supported) setPreparing(true);
  };
  const close = () => {
    snapshotRequest.current?.abort(); action.current?.abort(); inputRevision.current += 1; imageSession.current += 1; onClose();
  };
  const addImages = async (files: File[]) => {
    if (!files.length) { setImageMessage('No image files were found. Paste or drop PNG, JPEG or WebP files.'); return; }
    if (busy || actionBusy.current) { setImageMessage('Please wait for the current action to finish, then add your images again.'); return; }
    if (ticket) { setImageMessage('This report has already been sent. Open a new report to add images.'); return; }
    if (imageBusy.current) { setImageMessage('Images are still being prepared. Please add these images again when preparation finishes.'); return; }
    if (images.length + files.length > 5) { setImageMessage('Add up to 5 images.'); return; }
    imageBusy.current = true;
    setImagesPreparing(true);
    invalidate();
    // Snapshot refreshes and edits must not discard a paste while the browser decodes it.
    const session = imageSession.current;
    let imageClient = client;
    try {
      imageClient ??= await import('../diagnostics/rv-diagnostics-send');
      if (session !== imageSession.current) return;
      const prepared = await imageClient.prepareDiagnosticsImages(files);
      if (session !== imageSession.current) return;
      invalidate(); setImageMessage(''); setImages(current => [...current, ...prepared]);
    } catch (error) {
      if (session === imageSession.current) setImageMessage(imageClient
        ? imageClient.diagnosticsSendErrorMessage(error)
        : 'Image support could not be loaded. Please paste or drop your images again.');
    }
    finally {
      if (session === imageSession.current) { imageBusy.current = false; setImagesPreparing(false); }
    }
  };
  const liveSnapshot = snapshot !== null && !preparing && !expired && Date.parse(snapshot.expiresAt) > Date.now();
  const send = async () => {
    if (!client || !snapshot || !emailValid || !noteValid || emailError || !consent || !liveSnapshot || Date.parse(snapshot.expiresAt) <= Date.now()
      || actionBusy.current || imageBusy.current || ticket) return;
    actionBusy.current = true;
    setBusy(true);
    setMessage('');
    const controller = new AbortController();
    action.current = controller;
    try {
      // This is the only send trigger. Opening, editing and checking consent never send.
      const result = await client.sendDiagnosticsSnapshot(snapshot, controller.signal, sendTimeoutMs);
      if (!controller.signal.aborted) {
        const sent = { ...result, customerProjectLink: client.diagnosticsProjectLink(result.customerProjectLink) ?? projectLink };
        setTicket(sent); setConsent(false); onSent?.(sent);
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        setConsent(false);
        if (error instanceof client.DiagnosticsSendError && ['snapshot-expired', 'snapshot-changed'].includes(error.code)) setExpired(true);
        if (error instanceof client.DiagnosticsSendError && error.code === 'email-invalid') {
          setEmailError(client.diagnosticsSendErrorMessage(error));
        } else setMessage(client.diagnosticsSendErrorMessage(error));
      }
    } finally {
      if (action.current === controller) {
        if (!controller.signal.aborted) setBusy(false);
        actionBusy.current = false;
        action.current = null;
      }
    }
  };
  const saveFile = async () => {
    if (actionBusy.current) return;
    actionBusy.current = true;
    setBusy(true);
    const controller = new AbortController();
    action.current = controller;
    const requestRevision = inputRevision.current;
    try {
      if (mode === 'send' && supported && client && snapshot && liveSnapshot) {
        await client.saveDiagnosticsSnapshot(snapshot, controller.signal);
        setMessage('');
        return;
      }
      if (mode === 'send' && supported && client && !logIncluded) {
        snapshotRequest.current?.abort();
        setConsent(false);
        setSnapshot(null);
        setPreparing(true);
        setTicket(null);
        setMessage('');
        const value = await client.createDiagnosticsSnapshot(minutes, note, email, undefined, controller.signal, { kind, includeLog: false, images });
        if (controller.signal.aborted || requestRevision !== inputRevision.current) return;
        setSnapshot(value);
        setExpired(false);
        setPreparing(false);
        await client.saveDiagnosticsSnapshot(value, controller.signal);
        return;
      }
      await save({ minutes });
    } catch (error) {
      if (!controller.signal.aborted) {
        if (client && error instanceof client.DiagnosticsSendError && error.code === 'snapshot-expired') {
          setExpired(true);
          setConsent(false);
          setMessage(client.diagnosticsSendErrorMessage(error));
        } else if (client && !logIncluded) {
          setMessage(client.diagnosticsSendErrorMessage(error));
        } else setMessage(mode === 'send' && supported
          ? 'The preview file could not be saved. Please try again; the same preview is kept.'
          : 'The diagnostics file could not be saved. Please try again.');
      }
    } finally {
      if (action.current === controller) {
        if (!controller.signal.aborted) setBusy(false);
        if (!controller.signal.aborted && !logIncluded) setPreparing(false);
        actionBusy.current = false;
        action.current = null;
      }
    }
  };

  const copy = (text: string) => {
    void navigator.clipboard?.writeText(text).catch(() => setMessage('Copy failed. Select and copy the text manually.'));
  };
  return (
    <RvDialog open={open} onClose={close} maxWidth="sm" fullWidth PaperProps={{ elevation: 0 }}>
      <DialogTitle sx={{ fontSize: 14 }}>{mode === 'send' ? suggestion ? 'Suggest an improvement' : 'Report a problem' : 'Save diagnostics'}</DialogTitle>
      <DialogContent sx={{ display: 'flex', flexDirection: 'column', gap: 1.5 }}>
        {mode === 'send' && supported && suggestSupported && (
          <ToggleButtonGroup exclusive size="small" value={kind} disabled={busy} aria-label="Report type"
            onChange={(_, value: DiagnosticsKind | null) => {
              if (value && value !== kind) { invalidate(); setKind(value); setIncludeLog(value === 'problem'); }
            }}>
            <ToggleButton value="problem">Report a problem</ToggleButton>
            <ToggleButton value="suggestion">Suggest an improvement</ToggleButton>
          </ToggleButtonGroup>
        )}
        <Box>
          <Typography sx={{ fontSize: 11, color: INK_MID, mb: 0.5 }}>Time window (minutes)</Typography>
          <ToggleButtonGroup exclusive size="small" value={minutes} disabled={busy || !logIncluded}
            aria-label="Time window (minutes)" onChange={(_, value: DiagnosticsWindow | null) => {
              if (value) { invalidate(); setMinutes(value); }
            }}>
            {[5, 15, 30, 60].map(value => <ToggleButton key={value} value={value}>{value}</ToggleButton>)}
          </ToggleButtonGroup>
        </Box>
        {mode === 'send' && supported === null && <Typography role="status">Checking CONNECT capabilities…</Typography>}
        {mode === 'send' && supported ? (
          <>
            <TextField label="Your e-mail address" type="email" required size="small" value={email} disabled={busy}
              error={!!emailError || (email.length > 0 && !emailValid)}
              onChange={event => { invalidate(); setEmailError(''); setEmail(event.target.value); }}
              helperText={<>{emailError ? `${emailError} ` : email.length > 0 && !emailValid ? 'Enter a valid e-mail address (up to 254 characters). ' : ''}
                {'Used only to reply to your report. Stored with the report and deleted after 90 days.'}</>} />
            {logIncluded && licenseId && <TextField label="License ID (optional)" size="small" value={licenseId}
              slotProps={{ input: { readOnly: true } }} />}
            <TextField label={suggestion ? 'What would you like to see improved?' : 'What happened?'} required={suggestion}
              multiline minRows={2} size="small" value={note} disabled={busy}
              onChange={event => { invalidate(); setNote(event.target.value.slice(0, 2000)); }}
              slotProps={{ htmlInput: { maxLength: 2000 }, formHelperText: { sx: { fontFamily: 'monospace' } } }}
              helperText={`${note.length} / 2000 characters`} />
            {suggestSupported && <FormControlLabel control={<Checkbox checked={includeLog} disabled={busy} size="small"
              onChange={event => { invalidate(); setIncludeLog(event.target.checked); }} />} label="Include diagnostic log" />}
            <Box role="group" aria-label="Report images" tabIndex={0}
              onPaste={event => {
                const files = Array.from(event.clipboardData.files);
                if (files.length) { event.preventDefault(); void addImages(files); }
              }}
              onDragOver={event => event.preventDefault()}
              onDrop={event => { event.preventDefault(); void addImages(Array.from(event.dataTransfer.files)); }}>
              <Typography>Images ({images.length}/5) · Paste or drop PNG, JPEG or WebP files</Typography>
              <Typography>Only add images you may share; they are sent with the report.</Typography>
              <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 1 }}>
                {images.map((image, index) => <Box key={index}>
                  <Box component="img" src={`data:${image.mime};base64,${image.dataBase64}`} alt={image.name} sx={{ maxHeight: 80, maxWidth: 120 }} />
                  <Button size="small" disabled={busy || !!ticket} aria-label={`Remove image ${index + 1}`}
                    onClick={() => { invalidate(); setImageMessage(''); setImages(current => current.filter((_, i) => i !== index)); }}>Remove {image.name}</Button>
                </Box>)}
              </Box>
              {imageMessage && <Typography role="alert" sx={{ fontSize: FS.body, color: INK_MID }}>{imageMessage}</Typography>}
            </Box>
            <Typography data-testid="diagnostics-scope" sx={{ fontSize: 13, fontFamily: 'monospace' }}>
              {snapshot
                ? `${snapshot.scope.tabs} tabs · ${snapshot.scope.windowMinutes} min · ${snapshot.scope.lines} lines · ${snapshot.scope.droppedLines} dropped lines`
                : preparing ? 'Preparing preview…' : 'No live preview'}
              {logIncluded && snapshot?.browserEntriesMayBeMissing && ' · Newest browser entries may be missing'}
            </Typography>
            {!liveSnapshot && <Typography sx={{ fontSize: 11, color: INK_MID }}>
              {logIncluded ? 'Without a live preview, Save file creates a local diagnostics export.'
                : 'Without a live preview, Save file requests a new snapshot without a log.'}
            </Typography>}
            <Typography sx={{ fontSize: 11, color: INK_MID }}>
              {logIncluded
                ? 'Contains node and signal names and error messages, no geometry. Isolated numbers in error messages may remain. Stored by realvirtual for 90 days, then deleted.'
                : 'Sends: your note, e-mail address and version numbers. No log, no model data. Stored by realvirtual for 90 days, then deleted.'}
              {logIncluded && suggestSupported && ' Includes warning/error logs, state snapshots with model names and counts, and version numbers.'}
              {logIncluded && suggestSupported && licenseId && ' Includes your license ID.'}
              {' The report, including your e-mail address and your note, goes to realvirtual support, who may reply to that address. Your e-mail address is stored with the report for 90 days, then deleted. The report is marked as an unverified sender. Nothing is sent until you click Send to realvirtual support.'}
            </Typography>
            <FormControlLabel control={<Checkbox checked={consent} disabled={!liveSnapshot || busy || imagesPreparing || !!ticket}
              onChange={event => setConsent(event.target.checked)} size="small" />}
              label={logIncluded ? 'I consent to sending this preview, note and e-mail address to realvirtual support.'
                : 'I consent to sending my note, e-mail address and version numbers to realvirtual support.'} />
            <Button size="small" disabled={busy || preparing || !emailValid} onClick={() => {
              setEmailError('');
              snapshotRequest.current?.abort(); inputRevision.current += 1;
              setConsent(false); setTicket(null); setPreparing(true); setRevision(value => value + 1);
            }}
              sx={{ alignSelf: 'flex-start' }}>Refresh preview</Button>
          </>
        ) : (mode === 'save' || supported === false) && (
          <>
            <Typography data-testid="diagnostics-counts" sx={{ fontSize: 13, fontFamily: 'monospace' }}>
              {data ? `${data.lines} lines · ${data.errors} errors · ${data.warnings} warnings` : 'Preparing preview…'}
            </Typography>
            <Typography sx={{ fontSize: 12, color: INK_MID }}>
              Sources: Browser ✓ · CONNECT {data?.sources.connect ? '✓ included' : 'not available'}
            </Typography>
            <Box sx={{ bgcolor: FIELD_BG, border: `1px solid ${DIVIDER}`, borderRadius: 1, p: 1, maxHeight: 160, overflow: 'auto' }}>
              {[...(data?.first ?? []), ...(data?.last ?? [])].map((entry, index) => (
                <Typography key={`${entry.t}-${index}`} sx={{ fontSize: 11, fontFamily: 'monospace', color: INK_MID, whiteSpace: 'pre-wrap' }}>
                  {line(entry)}
                </Typography>
              ))}
            </Box>
            <Typography sx={{ fontSize: 11, color: INK_LOW }}>Contains node and signal names, no geometry.</Typography>
            {mode === 'save' && (
              <>
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                  <Typography sx={{ fontSize: 12, color: INK_MID }}>To: {SUPPORT_ADDRESS}</Typography>
                  <Button size="small" onClick={() => copy(SUPPORT_ADDRESS)}>Copy</Button>
                </Box>
                <Button size="small" onClick={() => copy(MAIL_TEXT)} sx={{ alignSelf: 'flex-start' }}>Copy mail text</Button>
              </>
            )}
          </>
        )}
        {mode === 'send' && supported === false && (
          <Typography sx={{ fontSize: 12, color: INK_MID }}>Send the file to professional@realvirtual.io</Typography>
        )}
        {message && <Typography role="alert" sx={{ fontSize: 12, color: INK_MID }}>{message}</Typography>}
        {ticket && (
          <Box role="status">
            <Typography>Sent · Ticket <Box component="span" sx={{ fontFamily: 'monospace' }}>{ticket.ticketId}</Box></Typography>
            {(client?.diagnosticsProjectLink(ticket.customerProjectLink) ?? projectLink) && <Typography>
              Your open reports: <a href={client?.diagnosticsProjectLink(ticket.customerProjectLink) ?? projectLink!} target="_blank" rel="noopener">Open reports</a>
            </Typography>}
            <Button size="small" onClick={() => copy(ticket.ticketId)}>Copy ticket</Button>
          </Box>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={close}>{ticket ? 'Close' : 'Cancel'}</Button>
        <Button variant={supported ? 'outlined' : 'contained'} disabled={busy}
          onClick={() => { void saveFile(); }}>{mode === 'send' ? 'Save file' : 'Save'}</Button>
        {mode === 'send' && supported && (
          <Button variant="contained" disabled={!emailValid || !noteValid || !!emailError || !consent || !liveSnapshot || busy || imagesPreparing || !!ticket}
            onClick={() => { void send(); }}>{busy ? 'Working…' : 'Send to realvirtual support'}</Button>
        )}
      </DialogActions>
    </RvDialog>
  );
}
