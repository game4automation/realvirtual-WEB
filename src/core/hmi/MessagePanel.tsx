// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { useState, useEffect, useLayoutEffect, useSyncExternalStore } from 'react';
import { Box, IconButton, Tooltip } from '@mui/material';
import { ChevronRight, ChevronLeft, Close } from '@mui/icons-material';
import { useViewer } from '../../hooks/use-viewer';
import { useSlot } from '../../hooks/use-slot';
import { useMobileLayout } from '../../hooks/use-mobile-layout';
import { useViewportInsets } from '../../hooks/use-viewport-insets';
import { useMaintenanceMode, useMaintenanceInEditor } from '../../hooks/use-maintenance-mode';
import {
  useMessagePanelOpen,
  useMessagePanelMinimized,
  toggleMessagePanelMinimized,
} from './message-panel-store';
import { MaintenancePanel } from './MaintenancePanel';
import { useOverlayVisible } from '../../hooks/use-overlay-visible';
import { registerOverlayProducer, unregisterOverlayProducer } from '../overlay-visibility-store';
import { useActiveContexts, evaluateVisibilityRule } from './ui-context-store';
import { useCollisionAlert } from './collision-alert-store';
import { useDropAlert } from './drop-alert-store';

/** Shown in every mode, also where other messages are hidden (Thomas 2026-11-04). */
const ALWAYS_SHOWN_PLUGINS = new Set(['web-error', 'collision-alert', 'drop-alert']);

const CONTROL_SX = { bgcolor: 'rgba(0,0,0,0.4)', '&:hover': { bgcolor: 'rgba(0,0,0,0.6)' } } as const;

/** Marks a card wrapper; a slot component that renders `null` leaves its wrapper empty. */
const CARD_ATTR = 'data-message-card';

/** Card wrapper style: an empty wrapper takes no gap in the column. */
const CARD_SX = { '&:empty': { display: 'none' } } as const;

function columnHasCardContent(column: HTMLElement): boolean {
  for (const child of Array.from(column.children)) {
    if (child.hasAttribute(CARD_ATTR) && child.childNodes.length > 0) return true;
  }
  return false;
}

/**
 * True while at least one card in the column renders something. Most `messages`
 * entries render `null` until they have a finding (alarms, collisions, drops,
 * maintenance tiles), so `entries.length > 0` alone left the toggle and X over an
 * empty column. Read from the rendered children before paint (layout effect) and
 * kept current by a MutationObserver, so the controls appear with the first card
 * and leave with the last, without a frame of bare buttons.
 */
function useCardContent(column: HTMLElement | null): boolean {
  const [has, setHas] = useState(false);
  useLayoutEffect(() => {
    if (!column) { setHas(false); return; }
    const check = () => setHas(columnHasCardContent(column));
    check();
    const observer = new MutationObserver(check);
    observer.observe(column, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [column]);
  return has;
}

/**
 * The column's toggle and X (W2/W7/W12), shared by desktop and mobile. Expanded:
 * the toggle is pressed and the X runs the same action (the column tucks away).
 * Closed: only the toggle, not pressed, to bring it back.
 */
function MessagesControls({ expanded }: { expanded: boolean }) {
  return (
    <Box sx={{ alignSelf: 'flex-end', pointerEvents: 'auto', display: 'flex', gap: 0.5, mb: expanded ? 0 : 0.5 }}>
      <Tooltip title={expanded ? 'Minimize messages' : 'Expand messages'} placement="left">
        <IconButton size="small" aria-pressed={expanded} data-testid="messages-toggle"
          onClick={toggleMessagePanelMinimized} sx={CONTROL_SX}>
          {expanded ? <ChevronRight fontSize="small" /> : <ChevronLeft fontSize="small" />}
        </IconButton>
      </Tooltip>
      {expanded && (
        <Tooltip title="Close" placement="left">
          <IconButton size="small" aria-label="Close" data-testid="messages-close"
            onClick={toggleMessagePanelMinimized} sx={CONTROL_SX}>
            <Close fontSize="small" />
          </IconButton>
        </Tooltip>
      )}
    </Box>
  );
}

/** Core layout container for messages (right side). Renders 'messages' slot entries.
 *  When maintenance mode is active, swaps to the MaintenancePanel stepper.
 *  Desktop supports a minimized peek mode that expands individual cards on click
 *  (never on hover, ui-surfaces W6, plan-2578). The minimize button is the column's
 *  toggle (`aria-pressed` = expanded) and the X top right runs the same action —
 *  on mobile too, where the closed column leaves only the toggle to reopen it. */
export function MessagePanel({ alarmsOnly = false }: { alarmsOnly?: boolean }) {
  const viewer = useViewer();
  /**
   * plan-2572 Phase 3 (F6): the editor's in-place test run is active and the
   * `maintenance.authoringTools` gate is open (computed here, next to
   * `useMaintenanceMode`). Then a running guide shows its stepper although the
   * panel is otherwise alarms-only, also with zero findings.
   */
  const maintenanceInEditor = useMaintenanceInEditor(viewer);
  // Honour `visibilityRule` exactly as ActivityBar and ButtonPanel do. Entries
  // WITHOUT a rule stay always-visible (the documented UISlotEntry invariant);
  // mode-gated ones (the UI registry injects `shownOnlyInAny: ['mode:<id>']`
  // for any plugin declaring `modes`) must not count towards the panel's
  // content check, or a planner-only tile would keep the whole message column
  // — minimize chevron and 'status' overlay presence included — alive in every
  // other mode while rendering nothing.
  const contexts = useActiveContexts();
  const allEntries = useSlot('messages');
  const alarmCount = useSyncExternalStore(
    (cb) => viewer.errorStore.subscribe(cb),
    () => viewer.errorStore.getCount(),
  );
  const collisionCount = useCollisionAlert().pairs.length;
  const dropCount = useDropAlert().drops.length;
  const findingCount = alarmCount + collisionCount + dropCount;
  const entries = allEntries.filter((e) => !alarmsOnly || ALWAYS_SHOWN_PLUGINS.has(e.pluginId ?? '')).filter(
    (e) => !e.visibilityRule || evaluateVisibilityRule(e.visibilityRule, contexts),
  );
  const isMobile = useMobileLayout();
  const [expandedIdx, setExpandedIdx] = useState(-1);
  /** Minimized desktop column: the card a click slid into view, -1 = none. */
  const [peekIdx, setPeekIdx] = useState(-1);
  /** The rendered column (desktop, minimized desktop or mobile), null while none is. */
  const [columnEl, setColumnEl] = useState<HTMLDivElement | null>(null);
  const hasCardContent = useCardContent(columnEl);
  const maintenanceState = useMaintenanceMode();
  const messagePanelOpen = useMessagePanelOpen();
  const minimized = useMessagePanelMinimized();
  const topOffset = useViewportInsets().top;

  const isMaintenanceActive = (!alarmsOnly || maintenanceInEditor) && maintenanceState.mode !== 'idle';

  // A click outside the minimized column slides an expanded card back (W9: a
  // click outside closes what is not a window).
  useEffect(() => {
    if (peekIdx < 0) return;
    const away = (e: PointerEvent) => {
      if (!columnEl?.contains(e.target as Node)) setPeekIdx(-1);
    };
    document.addEventListener('pointerdown', away);
    return () => document.removeEventListener('pointerdown', away);
  }, [peekIdx, columnEl]);

  // Overlay-visibility (plan-250): the right-side message/alarm stack is part of
  // the 'status' category. Content-driven presence (register only while there is
  // something to show), registered BEFORE the visibility gate.
  const catVisible = useOverlayVisible('status');
  const hasStatusContent = isMaintenanceActive || (messagePanelOpen && entries.length > 0 && (!alarmsOnly || findingCount > 0));
  useEffect(() => {
    if (!hasStatusContent) return;
    registerOverlayProducer('status');
    return () => unregisterOverlayProducer('status');
  }, [hasStatusContent]);

  if (alarmsOnly && findingCount === 0 && !isMaintenanceActive) return null;
  if (!catVisible) return null; // 'status' overlay category switched off

  // ── Maintenance Mode: show MaintenancePanel instead of messages ──
  if (isMaintenanceActive) {
    return (
      <Box
        data-ar-show
        sx={{
          position: 'fixed',
          right: 8,
          top: topOffset,
          bottom: 0,
          width: 320,
          zIndex: 1200,
          pointerEvents: 'none',
          display: 'flex',
          flexDirection: 'column',
          justifyContent: 'center',
          gap: 1,
        }}
      >
        <MaintenancePanel />
      </Box>
    );
  }

  if (!messagePanelOpen) return null;
  if (entries.length === 0) return null;

  // ── Desktop: vertical centered column on the right ──
  if (!isMobile) {
    // Minimized desktop mode: peek tabs, a click expands one card.
    if (minimized) {
      return (
        <Box
          ref={setColumnEl}
          data-ar-show
          sx={{
            position: 'fixed',
            right: 0,
            top: 0,
            bottom: 0,
            zIndex: 1200,
            display: 'flex',
            flexDirection: 'column',
            justifyContent: 'center',
            gap: 0.5,
            pointerEvents: 'none',
          }}
        >
          {hasCardContent && <MessagesControls expanded={false} />}
          {entries.map((entry, i) => {
            const Comp = entry.component;
            const isPeeked = peekIdx === i;
            return (
              <Box
                key={`msg-${i}`}
                data-ui-panel
                data-message-card
                data-testid="message-peek"
                // The first click on a tucked-away card only slides it out — it
                // must not also press a button in the visible strip.
                onClickCapture={(e) => {
                  if (isPeeked) return;
                  e.preventDefault();
                  e.stopPropagation();
                  setPeekIdx(i);
                }}
                sx={{
                  pointerEvents: 'auto',
                  width: 300,
                  cursor: isPeeked ? undefined : 'pointer',
                  transform: isPeeked ? 'translateX(0)' : 'translateX(calc(100% - 36px))',
                  transition: 'transform 0.25s ease',
                  ...CARD_SX,
                }}
              >
                <Comp viewer={viewer} />
              </Box>
            );
          })}
        </Box>
      );
    }

    // Full desktop column with a minimize button at the top.
    return (
      <Box
        ref={setColumnEl}
        data-ar-show
        sx={{
          position: 'fixed',
          right: 8,
          top: topOffset,
          bottom: 0,
          width: 300,
          zIndex: 1200,
          pointerEvents: 'none',
          display: 'flex',
          flexDirection: 'column',
          justifyContent: 'center',
          gap: 1,
          overflow: 'auto',
        }}
      >
        {hasCardContent && <MessagesControls expanded />}
        {entries.map((entry, i) => {
          const Comp = entry.component;
          return <Box key={`msg-${i}`} data-ui-panel data-message-card sx={CARD_SX}><Comp viewer={viewer} /></Box>;
        })}
      </Box>
    );
  }

  // ── Mobile: peek tabs at right edge, slide-in on tap ──
  // Each card renders fully but is shifted off-screen via translateX.
  // Only the left ~36px (colored border + icon) peeks from the right edge.
  // Tapping slides the full card into view. Toggle and X on top close the
  // column like on desktop (W2, Codex P1-6); closed, only the toggle stays at
  // the right edge to bring it back.
  return (
    <Box
      ref={setColumnEl}
      data-ar-show
      sx={{
        position: 'fixed',
        right: 0,
        top: 0,
        bottom: 0,
        zIndex: 1200,
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'center',
        gap: 0.5,
        pointerEvents: 'none',
      }}
    >
      {hasCardContent && <MessagesControls expanded={!minimized} />}
      {entries.map((entry, i) => {
        const Comp = entry.component;
        const isOpen = expandedIdx === i;
        return (
          <Box
            key={`msg-${i}`}
            data-message-card
            // Closed, the cards stay mounted but hidden: their content decides
            // whether the toggle that brings the column back is shown at all.
            hidden={minimized}
            onClick={() => setExpandedIdx(isOpen ? -1 : i)}
            sx={{
              pointerEvents: 'auto',
              width: 300,
              transform: isOpen ? 'translateX(0)' : 'translateX(calc(100% - 36px))',
              transition: 'transform 0.25s ease',
              cursor: 'pointer',
              ...CARD_SX,
            }}
          >
            <Comp viewer={viewer} />
          </Box>
        );
      })}
    </Box>
  );
}
