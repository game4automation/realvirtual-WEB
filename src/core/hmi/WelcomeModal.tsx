// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { WelcomeGallery } from './welcome-gallery/WelcomeGallery';
import { readLocalStorage, writeLocalStorage } from '../rv-safe-storage';

import { useEffect, useState } from 'react';
import { Box, Modal, Typography, Button, IconButton, Tooltip } from '@mui/material';
import CloseIcon from '@mui/icons-material/Close';
import SlideshowOutlinedIcon from '@mui/icons-material/SlideshowOutlined';
import { setWelcomeModalOpen, setWelcomeMustAccept, subscribeWelcomeModalCloseRequests, useWelcomeWillShow } from './welcome-modal-store';
import { useWindowClose } from './register-window';
import { OpenSourceLicensesLink } from './OpenSourceLicensesLink';
import { formatVersionFull } from '../rv-version';
import { getConnectAgentApproval, refreshConnectAgentApproval } from './ai-consent-store';
import { hasTermsConsent, TERMS_URL } from './terms-consent-store';
import { isTermsDeferred } from './usage-gate';
import { useKioskHasTour, startKioskFromWelcome } from '../../plugins/kiosk-plugin';

/**
 * Interface types realvirtual CONNECT ships today — the number the welcome
 * text quotes. The authoritative list is the CONNECT "Supported Protocols"
 * documentation page; further protocols exist in realvirtual for Unity and
 * must NOT be named here as if CONNECT spoke them.
 */
const CONNECT_PROTOCOL_COUNT = 15;

const TERMS_ACCEPTED_KEY = 'rv-terms-accepted';

// Session fallback so a throwing storage (Safari private mode) still holds
// the answer until the page is reloaded.
let sessionAccepted = false;

/**
 * True once the user accepted the beta note + license terms in this browser.
 *
 * Public demo build (plan-2209): a current acceptance of the demo terms in the
 * pre-boot terms gate already covers this — the demo never asks twice. The
 * define folds this branch away in every other build.
 */
export function hasAcceptedTerms(): boolean {
  if (getConnectAgentApproval()?.licenseAccepted === true) return true;
  if (sessionAccepted) return true;
  if (__RV_TERMS_GATE__ === 'demo' && hasTermsConsent('demo')) return true;
  return readLocalStorage(TERMS_ACCEPTED_KEY) === '1';
}

function recordTermsAccepted(): void {
  sessionAccepted = true;
  writeLocalStorage(TERMS_ACCEPTED_KEY, '1');
}

interface WelcomeModalProps {
  open: boolean;
  auto?: boolean;
  onClose: () => void;
  /** Optional: when supplied, a "Start Demo" button is rendered beside "Got it". */
  onStartDemo?: () => void;
}

/** Kiosk wiring is needed only when the welcome window is requested. */
export function WelcomeModalHost(props: Omit<WelcomeModalProps, 'onStartDemo'>) {
  const hasTour = useKioskHasTour();
  return <WelcomeModal {...props}
    onClose={() => { writeLocalStorage('rv-welcome-dismissed', '1'); props.onClose(); }}
    onStartDemo={hasTour ? startKioskFromWelcome : undefined} />;
}

export function WelcomeModal({ open, auto = true, onClose, onStartDemo }: WelcomeModalProps) {
  const [checkingApproval, setCheckingApproval] = useState(open);
  // Only automatic openings wait for CONNECT; a logo click opens immediately.
  const welcomeExpected = useWelcomeWillShow();
  const suppress = auto && (checkingApproval || !welcomeExpected);
  useEffect(() => {
    if (!open) return;
    let mounted = true;
    setCheckingApproval(true);
    void refreshConnectAgentApproval().finally(() => { if (mounted) setCheckingApproval(false); });
    return () => { mounted = false; };
  }, [open]);
  // Track visibility in the welcome-modal-store so KioskPlugin can pause idle
  // detection while the modal blocks interaction. Cleanup on unmount sets false.
  useEffect(() => {
    setWelcomeModalOpen(open && !suppress);
    return () => { setWelcomeModalOpen(false); };
  }, [open, suppress]);



  // First visit in this browser: the dialog is an acceptance gate. Reading
  // storage at render is fine — the component renders only while visible.
  // Deferred demo visits never turn this orientation dialog into a clickwrap.
  const mustAccept = open && !isTermsDeferred() && !hasAcceptedTerms();

  const acceptAndClose = () => {
    if (!isTermsDeferred()) recordTermsAccepted();
    onClose();
  };

  // The Start entry's second press (W2). In the forced terms state (W4) the
  // request is refused — the dialog asks for an answer and has no X.
  useEffect(() => {
    if (!open || suppress) return;
    return subscribeWelcomeModalCloseRequests(() => { if (!mustAccept) onClose(); });
  }, [open, suppress, mustAccept, onClose]);
  // The forced state, for the `welcome` opener's closeRefusal (W11, plan-2578 P4).
  useEffect(() => {
    setWelcomeMustAccept(open && !suppress && mustAccept);
    return () => { setWelcomeMustAccept(false); };
  }, [open, suppress, mustAccept]);
  // X, Escape and backdrop are views of `ui.panel.close {panelId:'welcome'}` (W2):
  // the opener asks for the close, the subscription above runs `onClose`. No
  // direct path (commands-mcp 2); a test mounting the modal alone registers it.
  const requestClose = useWindowClose('welcome');

  if (!open || suppress) return null;

  return (
    <Modal
      open={open}
      // MUI ignores defaultPrevented: an Escape a field already consumed must not
      // close the overlay (plan-2578 §2.3, R2-1).
      onClose={mustAccept ? undefined : (event: { defaultPrevented?: boolean }, reason) => {
        if (reason === 'escapeKeyDown' && event.defaultPrevented) return;
        requestClose();
      }}
      sx={{
        position: 'fixed',
        inset: 0,
        zIndex: 10000,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        bgcolor: 'rgba(0,0,0,0.6)',
        pointerEvents: 'auto',
      }}
    >
      <Box
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby="welcome-title"
        sx={{
          width: '100vw',
          height: '100dvh',
          maxWidth: 'none',
          maxHeight: 'none',
          borderRadius: 0,
          bgcolor: '#1e1e1e',
          color: 'text.primary',
          backgroundImage: 'none',
          backdropFilter: 'none',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          overflow: 'hidden',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Full-width application entry points and supporting information. */}
        <Box
          sx={{
            width: '100%',
            boxSizing: 'border-box',
            flex: 1,
            minHeight: 0,
            overflowY: 'auto',
            overscrollBehavior: 'contain',
            '& > *': { flexShrink: 0 },
            p: { xs: 3, sm: 4, lg: 6 },
            display: 'flex',
            flexDirection: 'column',
            gap: 2.5,
          }}
        >
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.25 }}>
            <Typography variant="h6" sx={{ fontWeight: 700, color: '#4fc3f7' }}>
              realvirtual
            </Typography>
            {/* X top right = Cancel (ui-surfaces W4/W12, plan-2578). Absent while
                the dialog is the terms gate: there it forces an answer. */}
            {!mustAccept && (
              <Tooltip title="Close">
                <IconButton aria-label="Close" onClick={requestClose} data-testid="welcome-close" sx={{ ml: 'auto' }}>
                  <CloseIcon />
                </IconButton>
              </Tooltip>
            )}
          </Box>
          <Typography id="welcome-title" component="h1" variant="h3">What would you like to do?</Typography>
          <WelcomeGallery acceptAndClose={acceptAndClose} />

          <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', md: 'minmax(0, 1fr) minmax(0, 1fr)' }, gap: { xs: 3, md: 6 }, borderTop: 1, borderColor: 'divider', pt: 3 }}>
            <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2, maxWidth: '75ch' }}>
              <Typography variant="body2" sx={{ color: 'text.secondary', lineHeight: 1.7 }}>
                A browser-based digital twin platform for industrial automation — from CAD
                import and kinematics to virtual commissioning, 3D HMI and material flow,
                live in the browser.
              </Typography>



            </Box>
            <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2, maxWidth: '75ch' }}>
              <Typography variant="body2" sx={{ color: 'text.secondary', lineHeight: 1.7 }}>
                One link is all it takes. Share interactive 3D digital twins with operators,
                service technicians, sales teams, and customers — directly in the browser,
                on any device, no installation required.
                No cloud lock-in. Your data, your server.
              </Typography>

              <Typography variant="body2" sx={{ color: 'text.secondary', lineHeight: 1.7 }}>
                Build the twin in the browser as well: import STEP, JT, USD or FBX geometry,
                structure and kinematize it, size drives from the resulting forces, and run
                the line — no CAD round trip and no installation.
              </Typography>

              <Typography variant="body2" sx={{ color: 'text.secondary', lineHeight: 1.7 }}>
                Then connect it to the real controller with{' '}
                <a href="https://realvirtual.io/en/products/connect/" target="_blank" rel="noopener noreferrer" style={{ color: '#4fc3f7', textDecoration: 'none' }}>
                  realvirtual CONNECT
                </a>, the local gateway that speaks {CONNECT_PROTOCOL_COUNT} industrial protocols —
                Siemens S7 and PLCSIM Advanced, OPC UA, Beckhoff TwinCAT ADS, Modbus TCP,
                EtherNet/IP, MQTT, Bosch Rexroth ctrlX, Keba, Festo AX, FANUC, Denso and
                ABB RobotStudio. That is what makes virtual commissioning work in a browser:
                your PLC program drives the twin exactly as it drives the machine.
              </Typography>

              <Typography variant="body2" sx={{ color: 'text.secondary', lineHeight: 1.7 }}>
                Attach documents, maintenance guides,
                and technical drawings directly to 3D components. Build product configurators,
                KPI dashboards, and training environments — all from a single GLB export.
              </Typography>

            </Box>
          </Box>

          <Typography variant="body2" sx={{ color: 'text.secondary', lineHeight: 1.7 }}>
            <strong style={{ color: '#fff' }}>Some features are in beta</strong> — realvirtual is in
            active development. Features marked Beta may still change.
            Open source under the <strong style={{ color: '#fff' }}>AGPL-3.0 license</strong>.
            Provided as is, without warranty of any kind — see the{' '}
            <a href="https://realvirtual.io/en/terms/" target="_blank" rel="noopener noreferrer" style={{ color: '#4fc3f7', textDecoration: 'none' }}>
              license terms
            </a>.
            Part of the{' '}
            <a href="https://realvirtual.io" target="_blank" rel="noopener noreferrer" style={{ color: '#4fc3f7', textDecoration: 'none' }}>
              realvirtual.io
            </a>{' '}
            industrial digital twin platform.
          </Typography>

          <Typography variant="body2" sx={{ color: 'text.secondary', lineHeight: 1.7 }}>
            <a href="https://github.com/game4automation/realvirtual-WEB" target="_blank" rel="noopener noreferrer" style={{ color: '#4fc3f7', textDecoration: 'none' }}>
              github.com/game4automation/realvirtual-WEB
            </a>
          </Typography>

          <OpenSourceLicensesLink />
          <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.25 }}>
            <Typography variant="caption" sx={{ color: 'text.secondary', fontFamily: 'monospace', fontSize: 10 }}>
              realvirtual {formatVersionFull()}
            </Typography>
            <Typography variant="caption" sx={{ color: 'text.secondary' }}>
              &copy; 2025 realvirtual GmbH
            </Typography>
          </Box>

        </Box>
        <Box
          component="footer"
          sx={{
            width: '100%',
            boxSizing: 'border-box',
            flexShrink: 0,
            borderTop: 1,
            borderColor: 'divider',
            px: { xs: 3, sm: 4, lg: 6 },
            pt: 2,
            pb: 'max(16px, env(safe-area-inset-bottom))',
          }}
        >
          {(__RV_TERMS_GATE__ === 'demo' || isTermsDeferred()) && (
            <Typography variant="body2" data-testid="welcome-terms-notice" sx={{ color: 'text.secondary', fontSize: 12 }}>
              By using the demo you agree to the{' '}
              <Box component="a" href={TERMS_URL} target="_blank" rel="noopener noreferrer"
                sx={{ color: 'primary.main', display: 'inline-flex', alignItems: 'center', minHeight: 44 }}>
                terms of use
              </Box>.
            </Typography>
          )}
          {mustAccept && (
            <Typography variant="caption" sx={{ color: 'text.secondary', lineHeight: 1.6 }}>
              By continuing you acknowledge that some features are in beta and accept the
              license terms.
            </Typography>
          )}

          <Box sx={{ display: 'flex', justifyContent: onStartDemo ? 'space-between' : 'flex-end', mt: 1, gap: 1 }}>
            {onStartDemo && (
              <Button
                variant="contained"
                color="primary"
                size="small"
                startIcon={<SlideshowOutlinedIcon />}
                onClick={() => { acceptAndClose(); onStartDemo(); }}
                data-testid="welcome-start-demo"
                sx={{ textTransform: 'none', fontWeight: 600, minHeight: 44 }}
              >
                Start Demo
              </Button>
            )}
            <Button
              variant="contained"
              size="small"
              onClick={acceptAndClose}
              data-testid="welcome-dismiss"
              sx={{ textTransform: 'none', fontWeight: 600, minHeight: 44 }}
            >
              {mustAccept ? 'Accept & continue' : 'Got it'}
            </Button>
          </Box>
        </Box>
      </Box>
    </Modal>
  );
}
