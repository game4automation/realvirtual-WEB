// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { readSessionStorage, removeSessionStorage, writeSessionStorage } from '../rv-safe-storage';

/**
 * GPUWarningBanner — Top-of-screen banner shown when the active GPU
 * is integrated graphics (warning) or a software fallback (critical).
 *
 * Common silent perf trap: Edge / Chrome on Windows runs on the
 * integrated GPU because the OS GPU preference defaults to "Power
 * saving" or "Let Windows decide." The customer doesn't notice until
 * frame rate is bad. This banner surfaces the issue at startup with
 * an actionable hint.
 *
 * Dismissal model (both per session, each severity under its own
 * sessionStorage key, so the banner returns in a fresh tab/window):
 *  - 'warning' (integrated detected): dismissed means gone.
 *  - 'critical' (software fallback): dismissible as well — a banner
 *    that cannot be closed covers the top of the viewport for good on
 *    a machine that has no GPU to switch to (customer report, industrial
 *    PC). Because the page still renders on the CPU, a small red status
 *    icon stays in the top-right corner instead; one click on it shows
 *    the banner again.
 *
 * Mounted as a direct child of HMIShell (alongside SharedViewBanner)
 * so the CSS-zoom inheritance works correctly. The analysis is read
 * from the viewer via a 1 s polling effect — slow on purpose, this is
 * a one-time-at-startup decision, not a per-frame indicator.
 */

import { useState, useEffect } from 'react';
import { Box, Typography, IconButton, Tooltip } from '@mui/material';
import { Warning, Error as ErrorIcon, Close } from '@mui/icons-material';
import { useViewer } from '../../hooks/use-viewer';
import { isMobileDevice } from '../../hooks/use-mobile-layout';
import type { GPUAnalysis } from '../engine/rv-gpu-info';
import { useViewportInsets } from '../../hooks/use-viewport-insets';
import { useHmiVisible } from './hmi-visibility-store';
import { FLOATING_TOP_MARGIN } from './layout-constants';
import { ISA_AMBER, ISA_RED } from './isa-colors';

const DISMISS_KEY = 'rv-gpu-warning-dismissed';
const CRITICAL_DISMISS_KEY = 'rv-gpu-critical-dismissed';
/** Room for the "Show HMI" eye button, which owns the top-right corner while the HMI is hidden. */
const HMI_RESTORE_CLEARANCE = 44;

export function GPUWarningBanner() {
  const viewer = useViewer();
  const [analysis, setAnalysis] = useState<GPUAnalysis | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const [criticalDismissed, setCriticalDismissed] = useState(false);
  const insets = useViewportInsets();
  const hmiVisible = useHmiVisible();

  // Honour a session-scoped dismissal — sessionStorage so the banner
  // returns on a fresh tab/window but stays away during this session.
  useEffect(() => {
    try {
      if (readSessionStorage(DISMISS_KEY) === '1') setDismissed(true);
      if (readSessionStorage(CRITICAL_DISMISS_KEY) === '1') setCriticalDismissed(true);
    } catch { /* private mode: best-effort */ }
  }, []);

  // Poll the viewer for analysis. Slow interval — analysis is static
  // after the async adapter probe resolves (~1 frame), so we just
  // need to catch that one transition and then we're done.
  useEffect(() => {
    let lastSig = '';
    const tick = () => {
      const a = viewer.getGPUAnalysis();
      const sig = a ? `${a.severity}|${a.tier}|${a.discreteAvailableConfirmed}` : '';
      if (sig !== lastSig) {
        lastSig = sig;
        setAnalysis(a);
      }
    };
    tick();
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
  }, [viewer]);

  // Render rules: nothing for ok / unknown; a dismissed warning hides;
  // a dismissed critical shrinks to the status icon in the corner.
  // Suppress entirely on mobile — mobile GPUs (Adreno/Mali/PowerVR)
  // match the integrated pattern and the action text ("Windows
  // Settings → ...") is meaningless on a phone or tablet.
  if (isMobileDevice()) return null;
  if (!analysis || analysis.severity === 'ok') return null;
  if (analysis.severity === 'warning' && dismissed) return null;

  const isCritical = analysis.severity === 'critical';
  const fg = isCritical ? ISA_RED : ISA_AMBER;
  const bg = isCritical ? 'rgba(180,30,30,0.95)' : 'rgba(180,110,20,0.95)';
  const Icon = isCritical ? ErrorIcon : Warning;

  const handleDismiss = () => {
    if (isCritical) {
      writeSessionStorage(CRITICAL_DISMISS_KEY, '1');
      setCriticalDismissed(true);
      return;
    }
    writeSessionStorage(DISMISS_KEY, '1');
    setDismissed(true);
  };

  const handleReopen = () => {
    removeSessionStorage(CRITICAL_DISMISS_KEY);
    setCriticalDismissed(false);
  };

  // A dismissed critical banner collapses to a status icon in the top-right
  // corner: clear of the top centre and of the floating top-left toolbar.
  const collapsed = isCritical && criticalDismissed;

  return (
    <Box
      data-ui-panel
      role={collapsed ? undefined : isCritical ? 'alert' : 'status'}
      sx={{
        position: 'fixed',
        zIndex: 9500,
        pointerEvents: 'auto',
        ...(collapsed
          ? {
              top: insets.top + FLOATING_TOP_MARGIN,
              right: insets.right + FLOATING_TOP_MARGIN + (hmiVisible ? 0 : HMI_RESTORE_CLEARANCE),
            }
          : { top: 8, left: '50%', transform: 'translateX(-50%)', maxWidth: 'calc(100vw - 32px)' }),
      }}
    >
      {collapsed ? (
        <Tooltip title={`${analysis.message ?? 'Rendering on the CPU.'} Click for details.`} placement="left">
          <IconButton
            data-testid="gpu-critical-status"
            size="small"
            onClick={handleReopen}
            aria-label="Show graphics warning"
            sx={{
              p: 0.5,
              color: '#fff',
              bgcolor: bg,
              border: `1px solid ${fg}`,
              '&:hover': { bgcolor: 'rgba(200,40,40,1)' },
            }}
          >
            <ErrorIcon sx={{ fontSize: 18 }} />
          </IconButton>
        </Tooltip>
      ) : (
      <Box data-testid="gpu-warning-banner" sx={{
        display: 'flex',
        alignItems: 'center',
        gap: 1.25,
        px: 2,
        py: 1,
        bgcolor: bg,
        border: `1px solid ${fg}`,
        borderRadius: 1,
        boxShadow: '0 4px 16px rgba(0,0,0,0.4)',
        backdropFilter: 'blur(calc(8px * var(--rv-ui-blur-scale, 1)))',
      }}>
        <Icon sx={{ fontSize: 20, color: '#fff', flexShrink: 0 }} />
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.25 }}>
          <Typography sx={{ fontSize: 12, fontWeight: 600, color: '#fff', lineHeight: 1.3 }}>
            {analysis.message}
          </Typography>
          {analysis.action && (
            <Typography sx={{ fontSize: 11, color: 'rgba(255,255,255,0.85)', lineHeight: 1.3 }}>
              {analysis.action}
            </Typography>
          )}
        </Box>
        <IconButton
          size="small"
          onClick={handleDismiss}
          aria-label="Dismiss warning"
          sx={{
            color: 'rgba(255,255,255,0.7)',
            p: 0.3,
            ml: 0.5,
            flexShrink: 0,
            '&:hover': { color: '#fff' },
          }}
        >
          <Close sx={{ fontSize: 16 }} />
        </IconButton>
      </Box>
      )}
    </Box>
  );
}
