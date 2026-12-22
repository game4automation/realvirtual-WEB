// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * Analytics consent bar — a non-blocking question shown while the app
 * runs, but only when an analytics tracker is configured
 * (settings.json analytics.googleAnalyticsId) and the user has not yet answered.
 *
 * Google Analytics sets cookies and transfers personal data, so under GDPR /
 * §25 TDDDG it must not load without prior, active consent. This gate enforces
 * that: the returned promise resolves only after the user decides, and boot
 * observes the answer separately — so the app runs while analytics stays off.
 *
 * On private/self-hosted deploys with no analytics id, requireAnalyticsConsent()
 * resolves immediately and nothing is shown.
 *
 * plan-564 F14: `?consent=decline` (used by the agent launcher, allowed on any
 * link) is a SESSION DECLINE — modelled as its own outcome, never as consent:
 * the gate is skipped, the app starts, and the caller must not load analytics.
 */

import { createRoot, type Root } from 'react-dom/client';
import { ThemeProvider } from '@mui/material/styles';
import { Box, Typography, Button, Paper, Link } from '@mui/material';
import { consentNoticeHost } from './consent-notices';
import { rvDarkTheme } from './theme';
import { getAppConfig } from '../rv-app-config';
import {
  isAnalyticsConfigured, getAnalyticsConsentState, grantAnalyticsConsent, declineAnalyticsConsent,
  declineAnalyticsForSession, hasAnalyticsSessionDecline, readConsentUrlDirective, setAnalyticsQuestionOpen,
} from '../consent-store';

/**
 * How the analytics question was settled for this boot. Only `granted` may load
 * the tracker; `declined` starts the app without it; `not-configured` has no
 * tracker to load at all.
 */
export type AnalyticsConsentOutcome = 'not-configured' | 'granted' | 'declined';

/**
 * Resolve immediately when analytics is not configured, already answered or
 * declined for this session (link `?consent=decline`). Otherwise mount a
 * non-blocking bar and resolve once the user accepts or declines.
 */
let pending: Promise<AnalyticsConsentOutcome> | undefined;
let teardown: (() => void) | undefined;
export function resetAnalyticsGateForTests(): void {
  teardown?.(); teardown = undefined; pending = undefined;
  setAnalyticsQuestionOpen(false);
}
export function requireAnalyticsConsent(
  search: string = typeof window !== 'undefined' ? window.location.search : '',
): Promise<AnalyticsConsentOutcome> {
  if (!isAnalyticsConfigured()) return Promise.resolve('not-configured');
  const answer = getAnalyticsConsentState();
  if (answer !== 'undecided') return Promise.resolve(answer);
  if (readConsentUrlDirective(search) === 'decline') declineAnalyticsForSession();
  if (hasAnalyticsSessionDecline()) return Promise.resolve('declined');
  if (pending) return pending;

  pending = new Promise<AnalyticsConsentOutcome>((resolve) => {
    const el = document.createElement('div');
    el.id = 'rv-consent-gate-root';
    el.style.cssText = 'pointer-events:auto;width:100%;max-width:720px;container-type:inline-size';
    consentNoticeHost().append(el);
    const root: Root = createRoot(el);

    teardown = () => { root.unmount(); el.remove(); setAnalyticsQuestionOpen(false); };
    const finish = (outcome: 'granted' | 'declined') => {
      if (outcome === 'granted') grantAnalyticsConsent();
      else declineAnalyticsConsent();
      setAnalyticsQuestionOpen(false);
      // Defer unmount so it doesn't run during the component's own commit.
      setTimeout(() => {
        try { root.unmount(); } catch { /* ignore */ }
        if (el.parentNode) el.parentNode.removeChild(el);
        teardown = undefined;
        pending = undefined;
      }, 0);
      resolve(outcome);
    };

    root.render(
      <ThemeProvider theme={rvDarkTheme}>
        <ConsentGate onAccept={() => finish('granted')} onDecline={() => finish('declined')} />
      </ThemeProvider>,
    );
    setAnalyticsQuestionOpen(true);
  });
  return pending;
}

function ConsentGate({ onAccept, onDecline }: { onAccept: () => void; onDecline: () => void }) {
  const privacyUrl = getAppConfig().analytics?.privacyPolicyUrl;

  return (
      <Paper role="region" aria-label="Analytics & cookies" elevation={3} sx={{
        maxWidth: '100%', px: 1, py: 0.75, borderRadius: 1,
        bgcolor: '#202020', border: '1px solid rgba(255,255,255,0.08)',
        display: 'flex', alignItems: 'center', gap: 1,
        '@container (max-width: 600px)': { flexDirection: 'column', alignItems: 'stretch', gap: 0.25 },
      }}>

        <Typography sx={{ flex: 1, fontSize: 12, color: 'rgba(255,255,255,0.6)', lineHeight: 1.4 }}>
          We use Google Analytics to understand how the demo is used. It loads only after you accept.

        {privacyUrl && (<> {' '}
          <Link
            href={privacyUrl}
            target="_blank"
            rel="noopener noreferrer"
            sx={{ fontSize: 12, color: '#4fc3f7' }}
          >
            Privacy policy
          </Link>
        </>)}
        </Typography>

        <Box sx={{ display: 'flex', flexShrink: 0, gap: 0.5, justifyContent: 'flex-end' }}>
            <Button
              size="small"
              variant="text"
              onClick={onDecline}
              sx={{ textTransform: 'none', color: 'rgba(255,255,255,0.55)' }}
            >
              Decline
            </Button>
          <Button
            size="small"
            variant="contained"
            onClick={onAccept}
            sx={{ textTransform: 'none', fontWeight: 700, bgcolor: '#4fc3f7', '&:hover': { bgcolor: '#4fc3f7cc' } }}
          >
            Accept
          </Button>
        </Box>
      </Paper>
  );
}
