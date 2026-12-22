// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  Box,
  Button,
  Checkbox,
  Collapse,
  DialogActions,
  DialogContent,
  DialogTitle,
  Divider,
  FormControlLabel,
  FormControl,
  FormLabel,
  Link,
  LinearProgress,
  Radio,
  RadioGroup,
  Stack,
  TextField,
  Typography,
} from '@mui/material';
import { RvDialog } from '../hmi/RvDialog';
import { ContentCopy, Check, InfoOutlined, LockOutlined } from '@mui/icons-material';

import {
  SHARE_TERMS_VERSION,
  isValidShareEmail,
  loadShareEmail,
  saveShareEmail,
  hasShareTerms,
  fetchShareLimits,
  type ShareLimits,
  clearShareDraft,
  describeShareApiError,
  loadShareDraft,
  saveShareDraft,
  type ShareTermsAcceptance,
} from './rv-share-session';
import { loadShareConsent, saveShareConsent, clearShareConsent, buildTermsAcceptance, SHARE_CONSENT_KEY,
  type ShareConsent } from './rv-share-consent';
import { SHARE_TERMS_URL, shareHttpsUrl } from './rv-share-links';
import { SHARE_TERMS_TEXT } from './rv-share-terms-text';
import { MySharesPanel } from './MySharesPanel';
import { RV_SHARE_VERSION, type RvShareLevel, type RvShareMeta } from './rv-share-meta';
import type { ShareInput } from './rv-share-blob';
import { envelopeSizeFor, shareSizeBudget } from './rv-share-encrypt';
import {
  formatShareSize,
  isAbortError,
  runEncryptedShare,
  ShareBudgetError,
  type EncryptedShareProgress,
  type EncryptedShareResult,
  type ShareSecurity,
} from './rv-share-encrypted-flow';
import { ACCENT, FS, ICON_SIZE, INK_LOW, INK_MID, MONO } from '../hmi/shared-sx';
import { isReleased } from '../rv-release-gate';
import { RECEIVER_MODES, type ReceiverMode } from './rv-receiver-lock';
import type { ModeDescriptor } from '../rv-mode-manager';

export interface ShareDialogProps {
  open: boolean;
  onClose: () => void;
  /**
   * Produces the GLB and hands it over: the dialog stamps it with the metadata
   * the user just typed (exactly once), encrypts it and uploads only the
   * ciphertext. The caller must not keep its own reference afterwards.
   */
  getBytes: (meta: RvShareMeta) => ShareInput | Promise<ShareInput>;
  suggestedName?: string;
  /** Only for the header line and the early size check; the real size is the buffer's. */
  sizeBytes?: number;
  level?: RvShareLevel;
  activeMode?: ModeDescriptor | null;
  /** plan-2563 F10/F11: the model's own receiver locks (`SceneSettings.ShareEditLocked`/`ShareExportLocked`). */
  modelLocks?: { edit: boolean; export: boolean } | null;
  /** plan-2810: the model is shared as a package of its saved documents (the package line). */
  packageSummary?: { files: number; placements: number; parts: readonly { name: string; origin: 'project' | 'library'; license?: string }[] } | null;
}

/** plan-2810 D10: what a receiver of a package may do — said where the author decides. */
export const SHARE_PACKAGE_RECEIVER_NOTE = 'Receivers can view and run it; saving, copying, export and re-sharing are locked.';

type View = 'form' | 'working' | 'done' | 'shares';

/** plan-2563: what the receiver locks do — never copy protection; said where the author decides. */
export const SHARE_NO_COPY_PROTECTION = 'Neither lock is copy protection: the model data is sent to the receiver\'s browser.';

/** The note for the model's actual lock combination, or null when it sets none. */
export function shareLockNote(locks: { edit: boolean; export: boolean } | null | undefined): string | null {
  if (!locks?.edit && !locks?.export) return null;
  const what = locks.edit && locks.export
    ? 'Receivers cannot change, save, export or share this model in realvirtual.'
    : locks.edit
      ? 'Receivers cannot change this model in realvirtual, but can save an unchanged copy.'
      : 'Receivers cannot save, export or share this model in realvirtual, but can change it during their session.';
  return `${what} ${SHARE_NO_COPY_PROTECTION}`;
}
const SECURITY = [
  ['password', 'Link + password', 'Safest: link and password travel separately. After a reload, open the original link again.'],
  ['link-key', 'Link with key', 'The key is part of the link: anyone who has the link can open the model. Works as a bookmark.'],
  ['open', 'Open link', 'Not encrypted: stored readable on our server; anyone with the link can open and download it. Works as a bookmark.'],
] as const;
const WORKSPACES: Record<ReceiverMode, string> = {
  viewer: 'Viewer', hmi: 'HMI', commissioning: 'Commissioning', des: 'DES', planner: 'Planner',
};

type CopyTarget = 'complete' | 'link' | 'password';

/** F11: the information mail of an encrypted share never contains the opening link. */
export const SHARE_MAIL_HINT = "We'll email you a button to delete this share, but not the link: it is shown only here, so keep it safe. Your address is never shown in the link.";
export const SHARE_CONTACT_HINT = 'Only used to contact you about this share. Never shown in the link.';
export const SHARE_KEY_NOTE = 'This link is the key. The key is not stored on our servers. If the link is lost, nobody can open the model again, not even realvirtual. Send the password through a different channel (e.g. phone instead of e-mail). The link may remain in browser history, mail or chat, so share it only with people who may see the model.';

/** Envelope budget of the server limits; 0 (nothing fits) for an unusable value. */
function budgetOf(limits: ShareLimits | null): number {
  if (!limits) return 0;
  try { return shareSizeBudget(limits.maxFileBytes); } catch { return 0; }
}

export function ShareDialog({
  open,
  onClose,
  getBytes,
  suggestedName = 'Shared model',
  sizeBytes,
  level,
  activeMode,
  modelLocks,
  packageSummary,
}: ShareDialogProps) {
  const [view, setView] = useState<View>('form');
  const [name, setName] = useState(suggestedName);
  const [email, setEmail] = useState('');
  const [emailTouched, setEmailTouched] = useState(false);
  const [consent, setConsent] = useState<ShareConsent | null>(null);
  const [termsExpanded, setTermsExpanded] = useState(false);
  const [shareMode, setShareMode] = useState<ReceiverMode | null>(null);
  const choice = isReleased('share.receiverChoice');
  const [selected, setSelected] = useState<ShareSecurity>('password');
  const security = choice ? selected : 'password';
  const openLink = security === 'open';
  const [manualCopy, setManualCopy] = useState(false);
  const modeLockReleased = isReleased('share.modeLock');
  const receiverMode = activeMode && (RECEIVER_MODES as readonly string[]).includes(activeMode.id)
    ? activeMode.id as ReceiverMode : null;

  const [progress, setProgress] = useState<EncryptedShareProgress | null>(null);
  // The opening secrets live only here, only while the dialog shows them (F5).
  const [shared, setShared] = useState<EncryptedShareResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<CopyTarget | null>(null);
  const [busy, setBusy] = useState(false);

  // Lifecycle (plan-2327 §3.3): every run has a generation. Closing, cancelling
  // or starting again bumps it and aborts the run; whatever an older generation
  // resolves to afterwards (link, password, error) is dropped unseen.
  const generation = useRef(0);
  const controller = useRef<AbortController | null>(null);
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const discardRun = useCallback(() => {
    generation.current++;
    controller.current?.abort();
    controller.current = null;
    if (copiedTimer.current) clearTimeout(copiedTimer.current);
    copiedTimer.current = null;
    setShared(null);
    setProgress(null);
    setCopied(null);
    setManualCopy(false);
    setBusy(false);
  }, []);

  // Closed from outside (the `open` prop) is the same as Close: nothing survives.
  useEffect(() => {
    if (open) return;
    discardRun();
    setView('form');
    setError(null);
    setTermsExpanded(false);
    setShareMode(null);
    setSelected('password');
  }, [open, discardRun]);
  useEffect(() => { setShareMode(null); }, [activeMode?.id]);
  useEffect(() => () => {
    generation.current++;
    controller.current?.abort();
    controller.current = null;
    if (copiedTimer.current) clearTimeout(copiedTimer.current);
  }, []);

  // Restore optional form fields. Consent has its own versioned store.
  useEffect(() => {
    if (!open) return;
    const draft = loadShareDraft();
    if (draft?.name) setName(draft.name);
    setEmail(loadShareEmail());
    setEmailTouched(false);
  }, [open]);

  const [limits, setLimits] = useState<ShareLimits | null>(null);
  const [limitsLoading, setLimitsLoading] = useState(true);
  const [limitsRevision, setLimitsRevision] = useState(0);
  const refreshLimits = useCallback(() => setLimitsRevision(n => n + 1), []);
  const limitsRequest = useRef(0);
  useEffect(() => {
    const request = ++limitsRequest.current;
    setLimits(null);
    setLimitsLoading(true);
    if (!open) return;
    void fetchShareLimits().then(result => {
      if (request !== limitsRequest.current) return;
      setLimits(result);
      setLimitsLoading(false);
    });
    return () => { ++limitsRequest.current; };
  }, [open, limitsRevision]);

  const termsVersion = limits?.termsVersion ?? SHARE_TERMS_VERSION;
  // The user can only accept wording this page actually shows. A server that
  // already runs a newer version than the bundled text cannot be accepted here.
  const termsOutdated = termsVersion !== SHARE_TERMS_TEXT.version;
  useEffect(() => {
    if (open) setConsent(termsOutdated ? null : loadShareConsent(termsVersion));
  }, [open, termsVersion, termsOutdated]);
  // Revoking (or accepting) in another tab or dialog must not leave this one authorized.
  useEffect(() => {
    if (!open || typeof window === 'undefined') return;
    const onStorage = (e: StorageEvent) => {
      if (e.key === null || e.key === SHARE_CONSENT_KEY) setConsent(termsOutdated ? null : loadShareConsent(termsVersion));
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [open, termsVersion, termsOutdated]);

  const persistDraft = useCallback(() => {
    saveShareDraft({ name });
  }, [name]);

  const setAcceptance = (checked: boolean) => {
    if (checked) setConsent(saveShareConsent(termsVersion));
    else { clearShareConsent(); setConsent(null); }
  };
  const validConsent = !termsOutdated && consent?.version === termsVersion && hasShareTerms(buildTermsAcceptance(consent));

  const meta = useMemo<RvShareMeta>(() => ({
    // plan-413: writers emit the current version exclusively. Leaving a literal
    // `1` here would label a block that already carries the v2 level spellings.
    v: RV_SHARE_VERSION,
    ...(name.trim() ? { name: name.trim() } : {}),
    ...(level ? { level } : {}),
    ...(modeLockReleased && shareMode && (choice || shareMode === receiverMode) ? { mode: shareMode } : {}),
    allowDownload: false,
  }), [name, level, modeLockReleased, shareMode, receiverMode, choice]);

  // F9: budget the bytes on the wire, including any envelope overhead.
  const budget = budgetOf(limits);
  const uploadSize = sizeBytes && !openLink ? envelopeSizeFor(sizeBytes) : sizeBytes;
  const large = isReleased('share.largeEnvelope');
  const budgetLine = large && uploadSize && limits
    ? `${formatShareSize(uploadSize)} of ${formatShareSize(budget).replace(/\.0 MB$/, ' MB')}` : '';
  const tooLarge = Boolean(limits && uploadSize && uploadSize > budget);
  const validEmail = isValidShareEmail(email);
  const emailError = emailTouched && !validEmail;
  const canShare = validEmail && validConsent && consent?.version === limits?.termsVersion && Boolean(limits?.uploadsEnabled)
      && !tooLarge;

  const doUpload = useCallback(async (accepted: ShareTermsAcceptance) => {
    if (!limits) return;
    discardRun();
    const run = generation.current;
    const current = () => run === generation.current;
    const abort = new AbortController();
    controller.current = abort;
    setError(null);
    setView('working');
    setBusy(true);
    setProgress({ step: 'stamping' });
    try {
      const result = await runEncryptedShare({
        getBytes: () => getBytes(meta),
        meta, security,
        serverMaxBytes: limits.maxFileBytes,
        upload: { terms: accepted, email: email.trim(), filename: name },
        signal: abort.signal,
        onProgress: p => { if (current()) setProgress(p); },
      });
      if (!current()) return; // a late result of a closed or cancelled run
      controller.current = null;
      setProgress(null);
      setShared(result);
      clearShareDraft();
      setView('done');
      refreshLimits();
    } catch (e) {
      if (!current()) return;
      controller.current = null;
      setProgress(null);
      setError(isAbortError(e) ? null : describeShareApiError(e));
      setView('form');
    } finally {
      if (current()) setBusy(false);
    }
  }, [getBytes, meta, security, limits, email, name, refreshLimits, discardRun]);

  const handleShare = useCallback(async () => {
    setError(null);

    setEmailTouched(true);
    if (!validEmail) return;
    saveShareEmail(email);
    if (!canShare || !consent) return;
    persistDraft();
    await doUpload(buildTermsAcceptance(consent));
  }, [email, validEmail, consent, canShare, persistDraft, doUpload]);

  const handleCopy = useCallback((target: CopyTarget, value: string, input: HTMLInputElement | null) => {
    // A two-second confirmation and nothing else (same shape as MultiuserPanel.copyShareLink).
    const run = generation.current;
    const fallback = () => {
      if (run !== generation.current) return;
      if (!input && target === 'complete') { setManualCopy(true); return; }
      input?.focus();
      input?.select();
      setError('The text could not be copied. It is selected: copy it manually.');
    };
    if (!navigator.clipboard?.writeText) { fallback(); return; }
    navigator.clipboard.writeText(value).then(() => {
      if (run !== generation.current) return;
      setCopied(target);
      if (copiedTimer.current) clearTimeout(copiedTimer.current);
      copiedTimer.current = setTimeout(() => setCopied(null), 2000);
    }).catch(fallback);
  }, []);

  const handleCancel = useCallback(() => {
    discardRun();
    setError(null);
    setView('form');
  }, [discardRun]);

  const handleClose = useCallback(() => {
    discardRun();
    setView('form');
    setError(null);
    setTermsExpanded(false);
    setShareMode(null);
    setSelected('password');
    onClose();
  }, [onClose, discardRun]);

  const title = view === 'shares' ? 'My shared links' : view === 'done' ? 'Link ready' : 'Share';

  return (
    <RvDialog open={open} onClose={handleClose} maxWidth="sm" fullWidth data-testid="share-dialog">
      <DialogTitle sx={{ pb: 0.5 }}>
        {title}
        {(view === 'form' || view === 'working') && (
          <Typography component="span" sx={{ float: 'right', fontSize: FS.body, color: 'text.secondary', mt: 0.75 }}>
            {!packageSummary && budgetLine ? budgetLine : sizeBytes ? formatShareSize(sizeBytes) : ''}{level ? ` · ${level}` : ''}
          </Typography>
        )}
      </DialogTitle>

      <DialogContent>
        {error && <Alert severity="error" sx={{ mb: 1.5 }} data-testid="share-error">{error}</Alert>}
        {packageSummary && (view === 'form' || view === 'working') && (
          <Typography sx={{ fontSize: FS.body, color: 'text.secondary', mb: 1.5 }} data-testid="share-package-line"
            title={packageSummary.parts.map(p => `${p.name} — ${p.origin === 'library' ? `library · ${p.license ?? ''}` : 'project asset'}`).join('; ')}>
            {`Package · ${packageSummary.files} file${packageSummary.files === 1 ? '' : 's'} · ${packageSummary.placements} placed asset${packageSummary.placements === 1 ? '' : 's'}`}
            {sizeBytes && limits ? ` · ${budgetLine || `${formatShareSize(sizeBytes)} of ${formatShareSize(budget)}`}` : ''}
            {'. '}{SHARE_PACKAGE_RECEIVER_NOTE}
          </Typography>
        )}

        {view === 'shares' && (
          <MySharesPanel onDeleted={refreshLimits} />
        )}

        {view === 'form' && (
          <Stack spacing={1.5} sx={{ mt: 1 }}>
            <TextField
              label="Name" size="small" value={name}
              onChange={e => setName(e.target.value)}
              inputProps={{ 'data-testid': 'share-name' }}
            />
            {modeLockReleased && (
              <FormControl>
                <FormLabel id="share-opens-as-label" sx={{ fontSize: FS.body }}>Opens as</FormLabel>
                <RadioGroup aria-labelledby="share-opens-as-label" value={choice || shareMode === receiverMode ? shareMode ?? 'normal' : 'normal'}
                  onChange={e => setShareMode(RECEIVER_MODES.find(id => id === e.target.value) ?? null)}>
                  <FormControlLabel value="normal" control={<Radio size="small" />}
                    label={<Typography sx={{ fontSize: FS.body }}>Normal — model settings decide</Typography>} />
                  {choice ? RECEIVER_MODES.map(id => (
                    <FormControlLabel key={id} value={id} control={<Radio size="small" />}
                      label={<Typography sx={{ fontSize: FS.body }}>{WORKSPACES[id]}</Typography>} />
                  )) : receiverMode && activeMode && (
                    <FormControlLabel value={receiverMode} control={<Radio size="small" />}
                      label={<Typography sx={{ fontSize: FS.body }}>In this workspace: {activeMode.label}</Typography>} />
                  )}
                </RadioGroup>
              </FormControl>
            )}
            {modeLockReleased && shareLockNote(modelLocks) && (
              <Alert severity="info" data-testid="share-lock-note" sx={{ fontSize: FS.body }}>{shareLockNote(modelLocks)}</Alert>
            )}
            {choice && (
              <FormControl>
                <FormLabel id="share-security-label" sx={{ fontSize: FS.body }}>Security</FormLabel>
                <RadioGroup aria-labelledby="share-security-label" value={security}
                  onChange={e => setSelected(SECURITY.find(([id]) => id === e.target.value)?.[0] ?? 'password')}>
                  {SECURITY.map(([id, label, detail]) => (
                    <FormControlLabel key={id} value={id} control={<Radio size="small" />}
                      label={<Typography sx={{ fontSize: FS.body }}>{label}
                        <Box component="span" sx={{ display: 'block', color: INK_MID }}>{detail}</Box>
                      </Typography>} />
                  ))}
                </RadioGroup>
              </FormControl>
            )}
            {openLink && <Alert severity="info" sx={{ fontSize: FS.body }}>
              Open link: the export lock only hides buttons; anyone with this link can fetch the file.
            </Alert>}
            <TextField
              label="E-mail" size="small" required type="email" value={email}
              onChange={e => { setEmail(e.target.value); setEmailTouched(true); }}
              error={emailError}
              helperText={emailError ? 'Enter a valid e-mail address.' : limits?.mailEnabled
                ? openLink ? "We'll email you the link and a button to delete this share." : SHARE_MAIL_HINT
                : SHARE_CONTACT_HINT}
              inputProps={{ 'data-testid': 'share-email' }}
            />
            <Typography sx={{ fontSize: FS.body }} data-testid="share-limits">
              {limitsLoading ? 'Loading upload limits...' : limits
                ? `Maximum file size: ${formatShareSize(budget)}.`
                : 'Upload limits could not be loaded. Please try again.'}
            </Typography>
            {!limitsLoading && !limits && <Button size="small" onClick={refreshLimits}>Retry</Button>}
            {limits && !limits.uploadsEnabled && <Alert severity="info">Uploads are temporarily disabled.</Alert>}
            {tooLarge && uploadSize && (
              <Alert severity="warning" sx={{ py: 0.5, fontSize: FS.body }} data-testid="share-too-large">
                {new ShareBudgetError(uploadSize, budget, openLink).message}
              </Alert>
            )}
            {!openLink && <Stack direction="row" spacing={1} alignItems="flex-start" data-testid="share-encryption-note">
              <LockOutlined sx={{ fontSize: ICON_SIZE.md, color: ACCENT, mt: 0.25 }} />
              <Box>
                <Typography sx={{ fontSize: FS.body, fontWeight: 600 }}>End-to-end encrypted</Typography>
                <Typography sx={{ fontSize: FS.body, color: INK_MID }}>
                  The key is created in your browser and never sent to us.
                </Typography>
              </Box>
            </Stack>}
            <Alert severity="info" icon={false} sx={{ py: 0.5, fontSize: FS.body }} data-testid="share-notice">
              {choice ? 'This share is available' : 'Anyone with the link can view this model'} for {limits?.expiryDays ?? 30} days. It is stored on realvirtual servers in the EU. Do not share anything confidential.
            </Alert>
            <Box>
              <Button size="small" onClick={() => setTermsExpanded(expanded => !expanded)}
                aria-expanded={termsExpanded} aria-controls="share-full-terms"
                data-testid="share-terms-toggle">
                Read the full terms
              </Button>
              <Collapse in={termsExpanded} unmountOnExit>
                <Box id="share-full-terms" data-testid="share-terms-text"
                  sx={{ maxHeight: 240, overflow: 'auto', p: 1 }}>
                  {SHARE_TERMS_TEXT.draft && (
                    <Alert severity="warning" data-testid="share-terms-draft" sx={{ mb: 1 }}>
                      Draft - not yet legally reviewed. The wording may change before release.
                    </Alert>
                  )}
                  <Typography component="h3" sx={{ fontSize: FS.title, fontWeight: 'bold', mb: 1 }}>
                    {SHARE_TERMS_TEXT.title}
                  </Typography>
                  {SHARE_TERMS_TEXT.sections.map(section => (
                    <Box key={section.id}>
                      <Typography component="h4" sx={{ fontSize: FS.body, fontWeight: 'bold' }}>
                        {section.id} {section.heading}
                      </Typography>
                      <Typography component="p" sx={{ fontSize: FS.body, mb: 1.5 }}>{section.body}</Typography>
                    </Box>
                  ))}
                </Box>
              </Collapse>
            </Box>
            {validConsent ? (
              <Stack direction="row" spacing={1} alignItems="center">
                <Typography sx={{ fontSize: FS.body }}>
                  Terms accepted on {new Date(consent!.acceptedAt).toLocaleDateString()}.{' '}
                  <Link href={shareHttpsUrl(SHARE_TERMS_URL)} target="_blank" rel="noopener noreferrer">realvirtual Share terms</Link>
                </Typography>
                <Button size="small" onClick={() => setAcceptance(false)} data-testid="share-terms-revoke">Revoke</Button>
              </Stack>
            ) : (
              <>
                {termsOutdated ? (
                  <Alert severity="info" sx={{ py: 0.5, fontSize: FS.body }} data-testid="share-terms-outdated">
                    {termsVersion > SHARE_TERMS_TEXT.version
                      ? 'The service has newer terms than this page shows. Reload the page to read and accept them.'
                      : 'The share service is being updated to new terms. Please try again shortly.'}
                  </Alert>
                ) : (
                  <FormControlLabel control={<Checkbox size="small" checked={false}
                    onChange={e => setAcceptance(e.target.checked)}
                    inputProps={{ 'data-testid': 'share-terms' } as never} />}
                    label={<Typography sx={{ fontSize: FS.body }}>I accept the <Link href={shareHttpsUrl(SHARE_TERMS_URL)} target="_blank" rel="noopener noreferrer">realvirtual Share terms</Link></Typography>} />
                )}
              </>
            )}
          </Stack>
        )}

        {view === 'working' && (
          <Stack spacing={1.5} sx={{ mt: 2 }} data-testid="share-uploading">
            <Typography sx={{ fontSize: FS.body }} data-testid="share-progress-label">{openLink && progress?.step === 'uploading' ? 'Uploading the model…' : progressLabel(progress)}</Typography>
            <LinearProgress
              variant={progressPercent(progress) === null ? 'indeterminate' : 'determinate'}
              value={progressPercent(progress) ?? 0}
            />
          </Stack>
        )}

        {view === 'done' && shared && (
          <Stack spacing={1.5} sx={{ mt: 1 }} data-testid="share-done">
            {choice ? (
              <SecretField label="Link" value={shared.link} copied={copied === 'link'}
                testId="share-link" copyTestId="share-copy" onCopy={input => handleCopy('link', shared.link, input)} />
            ) : <>
              <SecretField
                label="Link (opens directly)" value={shared.complete} copied={copied === 'complete'}
                testId="share-link" copyTestId="share-copy"
                onCopy={input => handleCopy('complete', shared.complete, input)}
              />
              <Divider sx={{ fontSize: FS.label, color: INK_LOW }}>or send separately</Divider>
              <SecretField
                label="Link" value={shared.link} copied={copied === 'link'}
                testId="share-link-separate" copyTestId="share-copy-link"
                onCopy={input => handleCopy('link', shared.link, input)}
              />
            </>}
            {shared.password && (
              <SecretField label="Password" value={shared.password} copied={copied === 'password'} mono
                testId="share-password" copyTestId="share-copy-password"
                onCopy={input => handleCopy('password', shared.password, input)} />
            )}
            {choice && shared.password && (
              <Button size="small" onClick={() => handleCopy('complete', shared.complete, null)}>
                {copied === 'complete' ? 'Copied' : 'Copy link with password'}
              </Button>
            )}
            {manualCopy && <TextField label="Link with password" value={shared.complete} size="small"
              autoFocus onFocus={e => e.target.select()} InputProps={{ readOnly: true }} />}
            <Stack direction="row" spacing={1} alignItems="flex-start" data-testid="share-key-note">
              <InfoOutlined sx={{ fontSize: ICON_SIZE.md, color: ACCENT, mt: 0.25 }} />
              <Typography sx={{ fontSize: FS.body, color: INK_MID }}>
                {shared.password ? SHARE_KEY_NOTE : openLink
                  ? 'Anyone with this link can download the model.'
                  : 'Keep this link safe. It contains the only key to the model.'}{' '}
                <Box component="span" data-testid="share-expires">Expires: {formatExpiry(shared.expiresAt)}.</Box>
              </Typography>
            </Stack>
            <Box>
              <Button size="small" onClick={() => setView('shares')} data-testid="share-open-myshares">
                My shared links
              </Button>
            </Box>
          </Stack>
        )}
      </DialogContent>

      <DialogActions sx={{ px: 3, pb: 2, flexDirection: 'column', alignItems: 'stretch', gap: 1 }}>

        <Stack direction="row" justifyContent="space-between">
          <Box>
            {view === 'form' && <Button size="small" onClick={() => setView('shares')}>My shared links</Button>}
          </Box>

          <Stack direction="row" spacing={1}>
            {view === 'working' && (
              <Button onClick={handleCancel} size="small" data-testid="share-cancel">Cancel</Button>
            )}
            <Button onClick={handleClose} size="small" data-testid="share-close">Close</Button>

            {view === 'form' && (
              <Button
                variant="contained" size="small" disabled={!canShare || busy}
                onClick={() => void handleShare()}
                data-testid="share-submit"
              >
                Create link
              </Button>
            )}

            {view === 'shares' && (
              <Button size="small" onClick={() => setView(shared ? 'done' : 'form')}>Back</Button>
            )}
          </Stack>
        </Stack>
      </DialogActions>
    </RvDialog>
  );
}

/** One read-only value of the result view with its own copy button. */
function SecretField({ label, value, copied, mono, testId, copyTestId, onCopy }: {
  label: string;
  value: string;
  copied: boolean;
  mono?: boolean;
  testId: string;
  copyTestId: string;
  onCopy: (input: HTMLInputElement | null) => void;
}) {
  const input = useRef<HTMLInputElement | null>(null);
  return (
    <Stack direction="row" spacing={1} alignItems="center">
      <TextField
        label={label} size="small" fullWidth value={value}
        inputRef={input}
        InputProps={{ readOnly: true }}
        inputProps={{ 'data-testid': testId, spellCheck: false, ...(mono ? { style: { fontFamily: MONO } } : {}) }}
      />
      <Button
        size="small" onClick={() => onCopy(input.current)}
        startIcon={copied ? <Check sx={{ fontSize: ICON_SIZE.sm }} /> : <ContentCopy sx={{ fontSize: ICON_SIZE.sm }} />}
        data-testid={copyTestId} aria-label={`Copy ${label.toLowerCase()}`}
      >
        {copied ? 'Copied' : 'Copy'}
      </Button>
    </Stack>
  );
}

function progressPercent(progress: EncryptedShareProgress | null): number | null {
  if (progress?.step !== 'encrypting' || !progress.total) return null;
  return Math.min(100, Math.round(((progress.done ?? 0) / progress.total) * 100));
}

function progressLabel(progress: EncryptedShareProgress | null): string {
  switch (progress?.step) {
    case 'encrypting': {
      const percent = progressPercent(progress);
      return percent === null ? 'Encrypting…' : `Encrypting… ${percent} %`;
    }
    case 'creating': return 'Preparing the upload…';
    case 'uploading': return 'Uploading the encrypted model…';
    case 'confirming': return 'Publishing the link…';
    case 'done': return 'Done.';
    default: return 'Preparing the model…';
  }
}

function formatExpiry(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return 'unknown';
  return date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
}
