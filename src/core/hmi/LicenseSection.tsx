// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  Alert,
  Box,
  Button,
  CircularProgress,
  DialogActions,
  DialogContent,
  DialogTitle,
  Divider,
  Link,
  TextField,
  Typography,
} from '@mui/material';
import { RvDialog } from './RvDialog';
import {
  HourglassTop,
  VerifiedUserOutlined,
  WarningAmber,
} from '@mui/icons-material';
import { ISA_AMBER, ISA_GREEN } from './isa-colors';
import { OfflineActivationDialog } from './OfflineActivationDialog';
import {
  activateCommercialLicense,
  clearLicenseAction,
  deactivateLicense,
  getLicenseSnapshot,
  LICENSE_TERMS_URL,
  PRIVACY_POLICY_URL,
  subscribeLicenseStore,
  type LicenseStatus,
} from './license-store';
import { getConnectWriteSeat, subscribeConnectWriteSeat } from './connect-write-seat';
import { deriveLicensePresentation, deriveRegisterConnectPresentation } from './license-presentation';
import { RegisterConnectCard } from './RegisterConnectCard';

interface LicenseSectionProps {
  /** An explicit settings navigation focuses the inline registration form. */
  registrationRequest?: number;
  activationRequest?: number;
  onActivationRequestHandled?: (request: number) => void;
  onRegistrationRequestHandled?: (request: number) => void;
  serverUrl: string;
  /** Test seam for deterministic state rendering; production reads the shared store. */
  statusOverride?: LicenseStatus | null;
}

export function LicenseSection({ serverUrl, statusOverride, registrationRequest, onRegistrationRequestHandled, activationRequest, onActivationRequestHandled }: LicenseSectionProps) {
  const seat = useSyncExternalStore(subscribeConnectWriteSeat, getConnectWriteSeat);
  const snapshot = useSyncExternalStore(subscribeLicenseStore, getLicenseSnapshot);
  const status = statusOverride === undefined ? snapshot.status : statusOverride;
  const supported = statusOverride === undefined ? snapshot.supported : true;
  const [dialogOpen, setDialogOpen] = useState(false);
  const [offlineDialogOpen, setOfflineDialogOpen] = useState(false);
  const [licenseKey, setLicenseKey] = useState('');
  const [deactivateKey, setDeactivateKey] = useState('');
  const handledActivation = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (activationRequest === undefined || handledActivation.current === activationRequest || !status || supported === false) return;
    handledActivation.current = activationRequest;
    setDialogOpen(true);
    onActivationRequestHandled?.(activationRequest);
  }, [activationRequest, status, supported, onActivationRequestHandled]);

  if (supported === false) return null;

  if (!status) {
    return snapshot.loading ? (
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, mt: 0.5 }}>
        <CircularProgress size={10} aria-label="Checking license" />
        <Typography sx={{ fontSize: 11, color: 'text.secondary' }}>License: Checking...</Typography>
      </Box>
    ) : null;
  }

  const writeSeats = status.writeSeats ?? (seat.supported && seat.generation >= 0 ? seat : null);
  const presentation = deriveLicensePresentation(status);
  const registration = deriveRegisterConnectPresentation(status);
  const warning = presentation.kind === 'warning';
  const pending = presentation.kind === 'pending';
  const licensed = status.state === 'LicensedAnnual' || status.state === 'LicensedLifetime';
  const color = warning ? ISA_AMBER : 'rgba(255,255,255,0.70)';
  // Icon signals the license tier at a glance: green = full commercial license,
  // amber = free tier or degraded/warning, neutral = pending.
  const iconColor = presentation.kind === 'licensed'
    ? ISA_GREEN
    : presentation.kind === 'free' || warning ? ISA_AMBER : color;
  const busy = snapshot.action === 'registering'
    || snapshot.action === 'activating'
    || snapshot.action === 'deactivating';

  const closeDialog = () => {
    if (busy) return;
    setDialogOpen(false);
    clearLicenseAction();
  };

  return (
    <>
      <RegisterConnectCard key={serverUrl} serverUrl={serverUrl} statusOverride={statusOverride}
        focusRequest={registrationRequest} onFocusHandled={onRegistrationRequestHandled} onHaveLicenseKey={() => { clearLicenseAction(); setDialogOpen(true); }} />
      {!registration.showCard && <Box
        data-testid="license-status-line"
        sx={{ display: 'flex', alignItems: 'flex-start', gap: 0.5, mt: 0.5, minWidth: 0 }}
      >
        {warning ? (
          <WarningAmber role="img" aria-label="License warning" sx={{ fontSize: 13, color: iconColor, mt: 0.1 }} />
        ) : pending ? (
          <HourglassTop role="img" aria-label="License pending" sx={{ fontSize: 13, color: iconColor, mt: 0.1 }} />
        ) : (
          <VerifiedUserOutlined role="img" aria-label="License active" sx={{ fontSize: 13, color: iconColor, mt: 0.1 }} />
        )}
        <Box sx={{ minWidth: 0, flex: 1 }}>
          <Typography sx={{ fontSize: 11, fontWeight: 500, color, lineHeight: 1.35 }}>
            {presentation.label}
          </Typography>
          {presentation.detail && !registration.showCard && (
            <Typography sx={{ fontSize: 10, color, lineHeight: 1.35 }}>
              {presentation.detail}
            </Typography>
          )}
          {presentation.productLabel && (
            <Typography sx={{ fontSize: 10, color, lineHeight: 1.35 }}>
              Product: {presentation.productLabel}
            </Typography>
          )}
          {status.features && ([
            ['mcp', 'MCP'], ['aiAssistant', 'AI assistant'], ['historian', 'Historian'],
            ['cadImport', 'CAD/JT import'], ['webHmi', 'WEB HMI'],
          ] as const).filter(([feature]) => status.features?.[feature] === false).map(([feature, label]) => (
            <Typography key={feature} sx={{ fontSize: 10, color: 'text.secondary', lineHeight: 1.35 }}>
              {label} - not included in the interface licence
            </Typography>
          ))}
          {(status.product === 'unknown' || status.warning === 'LICENSE_PRODUCT_UNKNOWN') && (
            <Typography role="alert" sx={{ fontSize: 10, color: ISA_AMBER, lineHeight: 1.35 }}>
              Unknown licence product. Product features are restricted. Check the licence with the issuer.
            </Typography>
          )}
        </Box>
        {presentation.actionLabel && !registration.showCard && (
          <Button
            size="small"
            variant="text"
            onClick={() => { clearLicenseAction(); setDialogOpen(true); }}
            sx={{ minWidth: 0, p: 0, fontSize: 10, textTransform: 'none', whiteSpace: 'nowrap' }}
          >
            {presentation.actionLabel}
          </Button>
        )}
      </Box>}
      {registration.showCard && registration.phase !== 'register' && <Button size="small" variant="text" disabled={busy}
        onClick={() => { clearLicenseAction(); setDialogOpen(true); }}
        sx={{ px: 0, fontSize: 10, textTransform: 'none' }}>{presentation.actionLabel}</Button>}

      {writeSeats && !registration.showCard && <Box sx={{ display: 'flex', justifyContent: 'space-between', gap: 1, mt: 0.5 }}>
        <Typography sx={{ fontSize: 11, color: 'text.secondary' }}>Write seats</Typography>
        <Typography sx={{ fontSize: 11, color: 'text.secondary' }}>{`${writeSeats.used} / ${writeSeats.max} in use`}</Typography>
      </Box>}

      <RvDialog
        open={dialogOpen}
        onClose={closeDialog}
        forcedReason={busy ? 'running-operation' : undefined}
        maxWidth="xs"
        fullWidth
        slotProps={{
          paper: {
            elevation: 0,
            sx: {
              bgcolor: 'rgba(30,30,30,0.78)',
              backdropFilter: 'blur(calc(16px * var(--rv-ui-blur-scale, 1)))',
              backgroundImage: 'none',
              border: '1px solid rgba(255,255,255,0.08)',
              borderRadius: '4px',
            },
          },
        }}
      >
        <DialogTitle sx={{ fontSize: 14, fontWeight: 600 }}>
          {licensed ? 'realvirtual CONNECT license' : 'Activate realvirtual CONNECT'}
        </DialogTitle>
        <DialogContent sx={{ display: 'flex', flexDirection: 'column', gap: 1.5 }}>
          {!licensed && (
            <Alert severity="info" sx={{ '& .MuiAlert-message': { fontSize: 11, lineHeight: 1.5 } }}>
              realvirtual CONNECT and its interfaces are currently in <strong>beta</strong>.
              If you run into problems or have questions, please contact{' '}
              <Link href="mailto:info@realvirtual.io" sx={{ fontSize: 11 }}>
                info@realvirtual.io
              </Link>
              .
            </Alert>
          )}

          {licensed && (
            <Box>
              <Typography sx={{ fontSize: 12, fontWeight: 600, mb: 0.5 }}>Deactivate this device</Typography>
              <Typography sx={{ fontSize: 11, color: 'text.secondary', mb: 1 }}>
                Releases this machine&apos;s seat so the license can be activated on another device.
                Enter your license key to confirm.
              </Typography>
              <TextField
                fullWidth
                size="small"
                label="License key"
                value={deactivateKey}
                onChange={(event) => setDeactivateKey(event.target.value)}
                disabled={busy}
                inputProps={{ spellCheck: false }}
                sx={{ '& .MuiInputBase-input': { fontSize: 12, fontFamily: 'monospace' } }}
              />
              <Button
                size="small"
                variant="outlined"
                color="error"
                onClick={() => void deactivateLicense(serverUrl, deactivateKey)}
                disabled={busy || !deactivateKey.trim()}
                sx={{ mt: 1, textTransform: 'none', fontSize: 11 }}
              >
                {snapshot.action === 'deactivating' ? 'Deactivating...' : 'Deactivate license'}
              </Button>
            </Box>
          )}

          {snapshot.actionMessage && (
            <Box aria-live="polite" aria-atomic="true">
              {snapshot.actionMessage && (
                <Alert
                  severity={snapshot.action === 'error' ? 'error' : 'success'}
                >
                  {snapshot.actionMessage}
                  {snapshot.actionLinks.length > 0 && (
                    <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 1.5, mt: 0.5 }}>
                      {snapshot.actionLinks.map((link) => (
                        <Link
                          key={link.href}
                          href={link.href}
                          target="_blank"
                          rel="noopener noreferrer"
                          sx={{ fontSize: 11 }}
                        >
                          {link.label}
                        </Link>
                      ))}
                    </Box>
                  )}
                </Alert>
              )}
            </Box>
          )}

          {!licensed && (
          <>
          <Divider sx={{ borderColor: 'rgba(255,255,255,0.08)' }} />

          <Box>
            <Typography sx={{ fontSize: 12, fontWeight: 600, mb: 0.5 }}>Activate a license key</Typography>
            <TextField
              fullWidth
              size="small"
              label="License key"
              value={licenseKey}
              onChange={(event) => setLicenseKey(event.target.value)}
              disabled={busy}
              inputProps={{ spellCheck: false }}
              sx={{ '& .MuiInputBase-input': { fontSize: 12, fontFamily: 'monospace' } }}
            />
            <Button
              size="small"
              variant="contained"
              onClick={() => void activateCommercialLicense(serverUrl, licenseKey)}
              disabled={busy || !licenseKey.trim()}
              sx={{ mt: 1, textTransform: 'none', fontSize: 11 }}
            >
              {snapshot.action === 'activating' ? 'Activating...' : 'Activate license'}
            </Button>
            <Button
              size="small"
              variant="text"
              onClick={() => { setDialogOpen(false); clearLicenseAction(); setOfflineDialogOpen(true); }}
              disabled={busy}
              sx={{ display: 'block', mt: 0.5, px: 0, fontSize: 10, textTransform: 'none' }}
            >
              No internet on this computer? Activate offline
            </Button>
          </Box>

          <Typography sx={{ fontSize: 10, color: 'text.secondary', lineHeight: 1.4 }}>
            By activating you agree to the{' '}
            <Link
              href={LICENSE_TERMS_URL}
              target="_blank"
              rel="noopener noreferrer"
              sx={{ fontSize: 10 }}
            >
              realvirtual license terms
            </Link>
            . See our{' '}
            <Link
              href={PRIVACY_POLICY_URL}
              target="_blank"
              rel="noopener noreferrer"
              sx={{ fontSize: 10 }}
            >
              privacy policy
            </Link>
            {' '}for how we handle your email.
          </Typography>
          </>
          )}
        </DialogContent>
        <DialogActions>
          <Button onClick={closeDialog} disabled={busy} sx={{ textTransform: 'none' }}>Close</Button>
        </DialogActions>
      </RvDialog>
      <OfflineActivationDialog
        open={offlineDialogOpen}
        onClose={() => setOfflineDialogOpen(false)}
        serverUrl={serverUrl}
        initialLicenseKey={licenseKey}
      />
    </>
  );
}

