// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Large, labelled app actions in a movable ControlWindow (plan-2824 D32). */

import { createContext, useContext, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Box, Button, IconButton, Tooltip, Typography } from '@mui/material';
import { ViewColumn, ViewStream } from '@mui/icons-material';
import { ControlWindow, type ControlWindowProps } from './ControlWindow';
import { getPanelState, loadPanelOrientation, savePanelOrientation, setPanelGeometry } from './floating-panel-store';
import { ACCENT, FIELD_BORDER, FS, ICON_SIZE, INK_MID } from './shared-sx';

type Orientation = 'row' | 'column';
const OrientationContext = createContext<Orientation>('row');
const BTN_W = 148;
/** Height of a row button (icon above the text) and of a column button (icon beside it). */
const ROW_BTN_H = 68;
const COLUMN_BTN_H = 44;
const GAP = 8;
const MIN_WIDTH = 240;
/** A column keeps the title readable next to the three header buttons. */
const COLUMN_WIDTH = 280;

export interface ActionBarButtonProps {
  icon: ReactNode;
  title: string;
  subline?: string;
  variant: 'primary' | 'secondary' | 'add';
  disabled?: boolean;
  reason?: string | null;
  onClick(): void;
  testId: string;
  dataAttrs?: Record<string, string>;
}

/** Keep refused commands focusable so keyboard users can discover the reason. */
export function ActionBarButton({
  icon, title, subline, variant, disabled, reason, onClick, testId, dataAttrs,
}: ActionBarButtonProps) {
  const row = useContext(OrientationContext) === 'row';
  const id = useId();
  const refusal = disabled && reason ? reason : '';
  const sublineId = subline ? `${id}-subline` : undefined;
  const reasonId = refusal && refusal !== subline ? `${id}-reason` : undefined;
  return (
    <Box component="span" sx={{ display: 'flex', ...(row ? { flex: 1, minWidth: 120 } : { width: '100%' }) }}>
      <Tooltip title={refusal} describeChild>
        <Button
          type="button"
          variant={variant === 'primary' ? 'contained' : 'outlined'}
          color={variant === 'secondary' ? 'inherit' : 'primary'}
          aria-disabled={disabled || undefined}
          onClick={disabled ? event => { event.preventDefault(); event.stopPropagation(); } : onClick}
          aria-label={title}
          aria-describedby={[sublineId, reasonId].filter(Boolean).join(' ') || undefined}
          data-testid={testId}
          {...dataAttrs}
          sx={{
            minHeight: 44, width: '100%', textTransform: 'none', gap: row ? 0.25 : 1, px: 1, py: row ? 0.375 : 0.75,
            display: 'flex', flexDirection: row ? 'column' : 'row', alignItems: 'center',
            justifyContent: row ? 'center' : 'flex-start', textAlign: row ? 'center' : 'left',
            ...(variant === 'secondary' ? { borderColor: FIELD_BORDER } : {}),
            '&[aria-disabled="true"]': { cursor: 'not-allowed', color: 'text.disabled', bgcolor: 'action.disabledBackground', boxShadow: 'none' },
            '&:focus-visible': { outline: `1px solid ${ACCENT}`, outlineOffset: 1 },
          }}
        >
          <Box component="span" sx={{ display: 'flex', '& .MuiSvgIcon-root': { fontSize: ICON_SIZE.touch } }}>
            {icon}
          </Box>
          <Box component="span" sx={{ display: 'flex', flexDirection: 'column', minWidth: 0, overflowWrap: 'anywhere' }}>
            <Typography component="span" sx={{ fontSize: FS.body, fontWeight: 500, lineHeight: 1.3 }}>
              {title}
            </Typography>
            {subline && (
              <Typography component="span" id={sublineId} data-testid={`${testId}-subline`}
                sx={{ fontSize: FS.label, lineHeight: 1.3, color: variant === 'primary' ? 'inherit' : INK_MID }}>
                {subline}
              </Typography>
            )}
          </Box>
        </Button>
      </Tooltip>
      {reasonId && <span hidden id={reasonId}>{refusal}</span>}
    </Box>
  );
}

/** Lay out the actions together and give each button the matching icon placement. */
export function ActionBar({ orientation, children }: { orientation: Orientation; children: ReactNode }) {
  return (
    <OrientationContext.Provider value={orientation}>
      <Box sx={{ display: 'flex', flexDirection: orientation, gap: GAP / 8, overflowX: 'auto', p: 0.25 }}>
        {children}
      </Box>
    </OrientationContext.Provider>
  );
}

export interface ActionPanelProps extends Pick<ControlWindowProps,
  'title' | 'panelId' | 'registeredWindow' | 'subtitle' | 'defaultPosition' | 'defaultCollapsed' | 'children'> {
  defaultSize?: { w: number; h: number };
  /** Number of actions to fit when the title-bar switch changes the shape. */
  buttonCount: number;
  footer?: ReactNode;
  testId?: string;
}

function panelSize(orientation: Orientation, count: number) {
  const gaps = Math.max(0, count - 1) * GAP;
  // Allow for the ControlWindow header, frame, padding and button focus rings.
  return orientation === 'row'
    ? { w: Math.max(MIN_WIDTH, count * BTN_W + gaps + 24), h: ROW_BTN_H + 60 }
    : { w: COLUMN_WIDTH, h: count * COLUMN_BTN_H + gaps + 60 };
}

/** A collapsible action window. Resizing drives layout until the user chooses a direction. */
export function ActionPanel({
  title, panelId, buttonCount, defaultSize = panelSize('row', buttonCount), footer, children, testId, ...windowProps
}: ActionPanelProps) {
  const [choice, setChoice] = useState<Orientation | 'auto'>(() => loadPanelOrientation(panelId) ?? 'auto');
  const [shape, setShape] = useState<Orientation>(defaultSize.w > defaultSize.h ? 'row' : 'column');
  const [body, setBody] = useState<HTMLDivElement | null>(null);
  const [fitRequest, setFitRequest] = useState(0);
  const fitPending = useRef(false);

  useEffect(() => {
    // Observe the available area, independent of the height of the buttons and footer.
    // The ref changes when FloatingPanel remounts its content after a collapse.
    const viewport = body?.closest('[id^="rv-panel-content-"]');
    if (!viewport || choice !== 'auto') return;
    const observer = new ResizeObserver(([{ contentRect: { width, height } }]) => {
      setShape(width > height ? 'row' : 'column');
    });
    observer.observe(viewport);
    return () => observer.disconnect();
  }, [body, choice]);

  useEffect(() => {
    // After a switch, fit the height to what the buttons and the footer really take: the
    // estimate in panelSize cannot know the footer or the sublines' line breaks.
    if (!fitPending.current || !body) return;
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        fitPending.current = false;
        const viewport = body.closest<HTMLElement>('[id^="rv-panel-content-"]');
        const region = body.closest<HTMLElement>('[role="region"]');
        const rect = getPanelState(panelId).rect;
        const box = body.parentElement;
        if (!viewport || !region || !rect || !box) return;
        const px = (v: string) => parseFloat(v) || 0;
        const bodyStyle = getComputedStyle(body), boxStyle = getComputedStyle(box);
        const content = body.getBoundingClientRect().height + px(bodyStyle.marginTop) + px(bodyStyle.marginBottom)
          + px(boxStyle.paddingTop) + px(boxStyle.paddingBottom);
        const chrome = region.getBoundingClientRect().height - viewport.clientHeight;
        const h = Math.ceil(content + chrome);
        if (content > 0 && Math.abs(h - rect.h) > 1) setPanelGeometry(panelId, [rect.x, rect.y, rect.w, h]);
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [fitRequest, body, panelId]);

  const orientation = choice === 'auto' ? shape : choice;
  const next = orientation === 'row' ? 'column' : 'row';
  const label = next === 'column' ? 'Arrange buttons in a column' : 'Arrange buttons in a row';
  const Icon = next === 'column' ? ViewStream : ViewColumn;
  function switchOrientation() {
    setChoice(next);
    savePanelOrientation(panelId, next);
    const rect = getPanelState(panelId).rect;
    if (!rect) return;
    const { w, h } = panelSize(next, buttonCount);
    setPanelGeometry(panelId, [rect.x, rect.y, w, h]);
    fitPending.current = true;
    setFitRequest((n) => n + 1);
  }

  return (
    <ControlWindow
      {...windowProps}
      title={title} panelId={panelId} resizable
      defaultWidth={defaultSize.w} defaultHeight={defaultSize.h} minWidth={MIN_WIDTH} minHeight={96}
      headerExtras={
        <IconButton size="small" aria-label={label} title={label} onClick={switchOrientation}
          sx={{ width: 32, height: 32 }}>
          <Icon sx={{ fontSize: ICON_SIZE.lg }} />
        </IconButton>
      }
    >
      <Box ref={setBody} role="group" aria-label={title} data-testid={testId} sx={{ my: -0.75 }}>
        <ActionBar orientation={orientation}>{children}</ActionBar>
        {footer}
      </Box>
    </ControlWindow>
  );
}
