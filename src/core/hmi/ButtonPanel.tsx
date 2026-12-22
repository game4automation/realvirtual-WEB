// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { lazy, useMemo, useState, useSyncExternalStore, useRef, useEffect, useCallback } from 'react';
import { Box, Paper } from '@mui/material';
import { ChevronLeft, ChevronRight } from '@mui/icons-material';
import { useViewer } from '../../hooks/use-viewer';
import { useSlot } from '../../hooks/use-slot';
import { FLOATING_TOP_MARGIN, LEFT_PANEL_ZINDEX } from './layout-constants';
import { useLeftWindowWidth } from '../../hooks/use-left-window-width';
import { useViewportInsets } from '../../hooks/use-viewport-insets';
import { useMobileLayout } from '../../hooks/use-mobile-layout';
import { LazyPanelBoundary } from './LazyPanelBoundary';
import { useCustomBranding } from './branding-store';
import { useActiveContexts } from './ui-context-store';
import { clearWelcomeModalRequest, requestWelcomeModal, useWelcomeModalRequested, useWelcomeWillShow } from './welcome-modal-store';
import { isRecordingMode } from '../recording-mode';
import { isInteractionLocked, subscribeUsageGate } from './usage-gate';
import { useMode } from '../../hooks/use-mode';
import { computeToolSections, countToolEntries } from './button-panel-sections';
import { FIELD_BORDER_HOVER, OVERLAY_TOOL_SURFACE } from './shared-sx';
import { TOOL_BUTTON_SURFACE_PROPS, TOOL_BUTTON_SURFACE_SX } from './tool-button-surface';

/* Logo URL: use BASE_URL so it resolves correctly under sub-folder deploys (e.g. Bunny CDN /demo/) */
const logoUrl = `${import.meta.env.BASE_URL}logo.png`;
const WelcomeModalHost = lazy(() => import('./WelcomeModal').then(m => ({ default: m.WelcomeModalHost })));

/**
 * BrandingContent — the logo image for the activity bar: the default realvirtual
 * mark, or a custom logo when custom branding is set. Constrained to fit the
 * narrow (30px) vertical activity bar — icon only, no text.
 */
function BrandingContent() {
  const custom = useCustomBranding();

  // No branding, or branding that doesn't override the activity-bar mark →
  // keep the default realvirtual logo. A project sets `logoUrl` only when it
  // wants its own mark here; the large CAD line leaves it so the platform logo stays.
  if (!custom?.logoUrl) {
    return <img src={logoUrl} alt="realvirtual" style={{ height: 24, width: 24 }} />;
  }
  return (
    <img
      src={custom.logoUrl}
      alt={custom.name ?? 'Logo'}
      style={{ height: 24, width: 'auto', maxWidth: 38, objectFit: 'contain' }}
    />
  );
}

// ── Logo Badge (the top mark of the left activity bar) ──────────────────

/** Clickable realvirtual (or custom) logo at the top of the activity bar.
 *  Opens the About / Welcome modal. Icon-only to fit the 30px vertical bar. */
export function LogoBadge({ hidden = false }: { hidden?: boolean } = {}) {
  const viewer = useViewer();
  const [sceneReady, setSceneReady] = useState(false);
  useEffect(() => {
    let active = true;
    // Before the first document opens, an idle scene is not the boot scene yet.
    void viewer.whenDocumentOpened().then(() => viewer.whenSceneReady()).then(() => {
      if (active) setSceneReady(true);
    }).catch(error => console.error('[welcome] Scene readiness failed', error));
    return () => { active = false; };
  }, [viewer]);
  // Two openings, kept in separate state on purpose:
  //  - `manualOpen`  — logo click or window request. Honoured in every workspace.
  //  - `autoPending` — first visit in this browser; the dialog shows itself.
  const manualOpen = useWelcomeModalRequested();
  const [autoPending, setAutoPending] = useState(true);

  // The terms fallback predicts this same opening before the scene is ready.
  const autoOpenAllowed = useWelcomeWillShow(autoPending);
  const usageLocked = useSyncExternalStore(subscribeUsageGate, isInteractionLocked, isInteractionLocked);
  const aboutOpen = manualOpen || (autoPending && sceneReady && autoOpenAllowed && !usageLocked);

  return (
    <>
      <Box
        sx={{
          display: hidden ? 'none' : 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          width: '100%',
          py: 0.5,
          cursor: 'pointer',
          borderRadius: 1,
          '&:hover': { backgroundColor: 'rgba(255,255,255,0.06)' },
        }}
        onClick={requestWelcomeModal}
        title={isRecordingMode() ? undefined : 'About'}
        aria-label="About"
        data-testid="rv-logo-badge"
      >
        <BrandingContent />
      </Box>

      {aboutOpen && (
        <LazyPanelBoundary label="Start">
          <WelcomeModalHost
            open={aboutOpen}
            auto={!manualOpen}
            onClose={() => {
              clearWelcomeModalRequest();
              setAutoPending(false);
            }}
          />
        </LazyPanelBoundary>
      )}
    </>
  );
}

// ── Button Panel (floating contextual-tool toolbar) ─────────────────────

/**
 * ButtonPanel — the FLOATING left toolbar for contextual mode TOOLS contributed
 * via the `button-group` slot (e.g. the Layout Planner's grid/snap/delete tools,
 * measurement, …). It floats over the 3D view and shifts right to clear the
 * activity bar and any open left-docked window.
 *
 * NOT the activity bar — window-opener buttons live in ActivityBar.tsx.
 *
 * Sections (plan-2010): entries carrying a `group` render in fixed-rank
 * sections (ungrouped → editing → model → analysis → view → other groups, see
 * `button-panel-sections.ts`), each one wrapper with `data-rv-tool-group`. The
 * divider between two sections is CSS on the container: an empty wrapper (all
 * its components rendered `null`) is hidden by `:empty`, and only a non-empty
 * section that FOLLOWS another non-empty one draws the line — so there is never
 * a leading, trailing or doubled divider, whatever the components render.
 */
export function ButtonPanel({ dock = false }: { dock?: boolean } = {}) {
  const viewer = useViewer();
  const allEntries = useSlot('button-group');

  // Active UI contexts (planner, fpv, xr, …). Drives entry visibility filtering.
  const contexts = useActiveContexts();

  // Visibility filter (rule → evaluate; no rule → hidden in focused modes) and
  // the split into sections — one pure function, see button-panel-sections.ts.
  const { active: activeMode } = useMode();
  const sections = useMemo(
    () => computeToolSections(allEntries, contexts, activeMode),
    [allEntries, contexts, activeMode],
  );
  const entryCount = countToolEntries(sections);

  const isMobile = useMobileLayout();

  // Clear the activity bar (none for a receiver), a left window and the title bar.
  const { top: topInset, left } = useViewportInsets();
  const buttonLeftOffset = left + 8;

  // Scroll affordance for the mobile tool row — left/right chevrons appear only
  // when the row actually overflows in that direction.
  const scrollRef = useRef<HTMLDivElement>(null);
  const [scrollHint, setScrollHint] = useState({ left: false, right: false });
  const updateScrollHint = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const max = el.scrollWidth - el.clientWidth;
    setScrollHint({ left: el.scrollLeft > 1, right: el.scrollLeft < max - 1 });
  }, []);
  useEffect(() => {
    if (!isMobile) return;
    const el = scrollRef.current;
    if (!el) return;
    updateScrollHint();
    el.addEventListener('scroll', updateScrollHint, { passive: true });
    const ro = new ResizeObserver(updateScrollHint);
    ro.observe(el);
    return () => { el.removeEventListener('scroll', updateScrollHint); ro.disconnect(); };
  }, [isMobile, updateScrollHint, entryCount]);

  if (entryCount === 0) return null;

  const buttons = sections.map((section) => (
    <Box
      key={section.key}
      data-rv-tool-group={section.key}
      // The ungrouped section has no name — an unnamed `group` would only add noise.
      {...(section.label ? { role: 'group', 'aria-label': section.label } : null)}
      sx={{
        display: 'flex',
        flexDirection: isMobile ? 'row' : 'column',
        gap: 0.25,
        ...(isMobile && { '& > *': { flexShrink: 0 } }),
      }}
    >
      {section.entries.map(({ entry, key }) => {
        const Comp = entry.component;
        return <Comp key={key} viewer={viewer} />;
      })}
    </Box>
  ));

  // Dividers between non-empty sections (decision E3) — on the element whose
  // DIRECT children the section wrappers are.
  const sectionSx = isMobile
    ? {
      '& > [data-rv-tool-group]:empty': { display: 'none' },
      '& > [data-rv-tool-group]:not(:empty) ~ [data-rv-tool-group]:not(:empty)': {
        borderLeft: `1px solid ${FIELD_BORDER_HOVER}`, pl: 0.5, ml: 0.25,
      },
    }
    : {
      '& > [data-rv-tool-group]:empty': { display: 'none' },
      '& > [data-rv-tool-group]:not(:empty) ~ [data-rv-tool-group]:not(:empty)': {
        borderTop: `1px solid ${FIELD_BORDER_HOVER}`, pt: 0.5, mt: 0.25,
      },
    };

  const paper = (
    <Paper
      {...TOOL_BUTTON_SURFACE_PROPS}
      sx={{
        ...TOOL_BUTTON_SURFACE_SX,
        ...(isMobile && { borderRadius: 0 }),
        ...(isMobile && { width: '100%' }),
        ...(!isMobile && sectionSx),
      }}
    >
      {isMobile ? (
        <>
          <Box
            ref={scrollRef}
            sx={{
              display: 'flex', flexDirection: 'row', gap: 0.25,
              justifyContent: 'safe center',
              overflowX: 'auto', WebkitOverflowScrolling: 'touch',
              scrollbarWidth: 'none', '&::-webkit-scrollbar': { display: 'none' },
              '& > *': { flexShrink: 0 },
              // Touch-friendly hit targets (~44px) + slightly larger icons.
              '& .MuiIconButton-root': { minWidth: 44, minHeight: 44 },
              '& .MuiSvgIcon-root': { fontSize: 22 },
              ...sectionSx,
            }}
          >
            {buttons}
          </Box>
          {scrollHint.left && (
            <Box
              onClick={() => scrollRef.current?.scrollBy({ left: -120, behavior: 'smooth' })}
              aria-label="Scroll tools left"
              sx={{
                position: 'absolute', left: 0, top: 0, bottom: 0, width: 40,
                display: 'flex', alignItems: 'center', justifyContent: 'flex-start', pl: 0.25,
                cursor: 'pointer', pointerEvents: 'auto',
                background: `linear-gradient(to right, ${OVERLAY_TOOL_SURFACE} 45%, transparent)`,
              }}
            >
              <ChevronLeft sx={{ fontSize: 28, color: '#fff' }} />
            </Box>
          )}
          {scrollHint.right && (
            <Box
              onClick={() => scrollRef.current?.scrollBy({ left: 120, behavior: 'smooth' })}
              aria-label="Scroll tools right"
              sx={{
                position: 'absolute', right: 0, top: 0, bottom: 0, width: 40,
                display: 'flex', alignItems: 'center', justifyContent: 'flex-end', pr: 0.25,
                cursor: 'pointer', pointerEvents: 'auto',
                background: `linear-gradient(to left, ${OVERLAY_TOOL_SURFACE} 45%, transparent)`,
              }}
            >
              <ChevronRight sx={{ fontSize: 28, color: '#fff' }} />
            </Box>
          )}
        </>
      ) : buttons}
    </Paper>
  );

  // Inside the shared MobileBottomDock the dock owns positioning + safe-area.
  if (isMobile && dock) return paper;

  return (
    <Box
      sx={isMobile ? {
        position: 'fixed',
        left: 0,
        right: 0,
        bottom: 0,
        zIndex: LEFT_PANEL_ZINDEX,
        display: 'flex',
        pointerEvents: 'none',
        pb: 'env(safe-area-inset-bottom, 0px)',
      } : {
        position: 'fixed',
        left: buttonLeftOffset,
        top: topInset + FLOATING_TOP_MARGIN + 6,
        bottom: 8,
        zIndex: LEFT_PANEL_ZINDEX,
        display: 'flex',
        alignItems: 'center',
        pointerEvents: 'none',
      }}
    >
      {paper}
    </Box>
  );
}
