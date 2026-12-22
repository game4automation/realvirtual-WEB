// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// Loaded only with the CONNECT/license UI or the AI setup checklist.
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Alert, Box, Button, Checkbox, FormControlLabel, Link, TextField, Typography } from '@mui/material';
import { fetchLicenseStatus, getLicenseSnapshot, LICENSE_TERMS_URL, PRIVACY_POLICY_URL, registerCommunityLicense,
  subscribeLicenseStore, type LicenseStatus } from './license-store';
import { deriveRegisterConnectPresentation, isRegistrationEmailValid, REGISTER_CONNECT_DONE_MS } from './license-presentation';
import { usePendingLicensePoll } from './use-pending-license-poll';
import { DIVIDER, FS, INK_MID } from './shared-sx';
import { useOptionalViewer } from '../../hooks/use-viewer';
import { commandRegistry } from './rv-command-registry';
import { CONNECT_OPEN_PANEL_COMMAND, ensureConnectCommandsRegistered } from './connect-commands';

interface RegisterConnectCardProps {
  serverUrl: string;
  statusOverride?: LicenseStatus | null;
  focusRequest?: number;
  onFocusHandled?: (request: number) => void;
  onDone?: () => void;
  onHaveLicenseKey?: () => void;
}

export function RegisterConnectCard({ serverUrl, statusOverride, focusRequest, onFocusHandled, onDone, onHaveLicenseKey }: RegisterConnectCardProps) {
  const viewer = useOptionalViewer();
  const snapshot = useSyncExternalStore(subscribeLicenseStore, getLicenseSnapshot);
  const status = statusOverride === undefined ? snapshot.status : statusOverride;
  const presentation = deriveRegisterConnectPresentation(status);
  usePendingLicensePoll(serverUrl, status, statusOverride === undefined);
  const [email, setEmail] = useState('');
  const [productUpdatesConsent, setProductUpdatesConsent] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const previous = useRef(presentation.phase);
  const [completed, setCompleted] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const focused = useRef<number | undefined>(undefined);
  const requestPending = useRef(false);
  const busy = snapshot.action === 'registering' || snapshot.action === 'activating' || snapshot.action === 'deactivating';

  useEffect(() => {
    const current = getLicenseSnapshot();
    if (statusOverride === undefined && !current.status && !current.loading && current.supported !== false) void fetchLicenseStatus(serverUrl);
  }, [serverUrl, statusOverride]);
  useEffect(() => {
    if (presentation.phase === 'done' && (previous.current === 'waiting' || previous.current === 'register')) setCompleted(true);
    previous.current = presentation.phase;
    if (presentation.showCard) { setDismissed(false); setCompleted(false); }
  }, [presentation.phase, presentation.showCard]);
  useEffect(() => {
    if (!completed) return;
    const timer = setTimeout(() => { setDismissed(true); onDone?.(); }, REGISTER_CONNECT_DONE_MS);
    return () => clearTimeout(timer);
  }, [completed, onDone]);
  useLayoutEffect(() => {
    if (focusRequest === undefined || focused.current === focusRequest || !root.current) return;
    focused.current = focusRequest;
    root.current.scrollIntoView({ block: 'nearest' });
    (input.current ?? root.current).focus({ preventScroll: true });
    onFocusHandled?.(focusRequest);
  }, [focusRequest, presentation.phase, onFocusHandled]);

  if (dismissed || presentation.phase === 'unavailable' || (presentation.phase === 'done' && !completed)) return null;
  return (
    <Box ref={root} tabIndex={-1} data-testid="register-connect-card" aria-label="Register CONNECT"
      sx={{ p: 1, border: `1px solid ${DIVIDER}`, borderRadius: 1, display: 'flex', flexDirection: 'column', gap: 1 }}>
      {presentation.phase === 'done' ? <Typography role="status" sx={{ fontSize: FS.body }}>CONNECT is registered.</Typography>
        : presentation.phase === 'waiting' ? <>
          <Typography role="status" sx={{ fontSize: FS.body }}>Check your inbox: {email || presentation.email}</Typography>
          <Typography sx={{ fontSize: FS.label, color: INK_MID }}>{presentation.hint}</Typography>
        </> : <>
          <Typography sx={{ fontSize: FS.body, color: INK_MID }}>
            Register free - 20 PLC signals and the AI window. Takes a minute; we send you a confirmation link.
          </Typography>
          {presentation.hint && <Typography sx={{ fontSize: FS.label, color: INK_MID }}>{presentation.hint}</Typography>}
          <Box component="form" onSubmit={event => {
            event.preventDefault();
            if (requestPending.current || busy || !isRegistrationEmailValid(email)) return;
            requestPending.current = true;
            setSubmitted(true);
            void registerCommunityLicense(serverUrl, email, productUpdatesConsent).finally(() => { requestPending.current = false; });
          }} sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
            <TextField inputRef={input} fullWidth size="small" type="email" label="Email" value={email}
              onChange={event => setEmail(event.target.value)} disabled={busy} autoComplete="email" />
            <FormControlLabel control={<Checkbox size="small" checked={productUpdatesConsent} disabled={busy}
              onChange={event => setProductUpdatesConsent(event.target.checked)} />}
              label={<Typography sx={{ fontSize: FS.label, color: INK_MID }}>
                Also keep me informed about product updates and news (optional, revocable at any time)
              </Typography>} />
            <Button type="submit" size="small" variant="contained" disabled={busy || !isRegistrationEmailValid(email)}
              sx={{ alignSelf: 'flex-start', textTransform: 'none', fontSize: FS.label }}>
              {snapshot.action === 'registering' ? 'Sending...' : presentation.actionLabel}
            </Button>
            <Typography sx={{ fontSize: 10, color: 'text.secondary', lineHeight: 1.4 }}>
              By registering you agree to the realvirtual{' '}
              <Link href={LICENSE_TERMS_URL} target="_blank" rel="noopener noreferrer" sx={{ fontSize: 10 }}>
                license terms
              </Link>
              . See our{' '}
              <Link href={PRIVACY_POLICY_URL} target="_blank" rel="noopener noreferrer" sx={{ fontSize: 10 }}>
                privacy policy
              </Link>
              {' '}for how we handle your email.
            </Typography>
            {presentation.phase === 'register' && <Button type="button" size="small" variant="text"
              sx={{ alignSelf: 'flex-start', textTransform: 'none', fontSize: FS.label }}
              onClick={() => {
                if (onHaveLicenseKey) onHaveLicenseKey();
                else if (viewer) {
                  ensureConnectCommandsRegistered();
                  void commandRegistry.execute(CONNECT_OPEN_PANEL_COMMAND, { section: 'license', activate: true }, { origin: 'ui', viewer });
                }
              }}>I have a license key...</Button>}
          </Box>
          {submitted && snapshot.action === 'error' && <Alert severity="error">{snapshot.actionMessage}</Alert>}
        </>}
    </Box>
  );
}
