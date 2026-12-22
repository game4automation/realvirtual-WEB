// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * The card a visitor sees after opening a shared link (plan-386 §3.1).
 *
 * ## Presentational only
 *
 * Modelled on `AssetCard`, not on `AssetActiveCard`: the latter is a document
 * controller that owns loading, saving and dirty state, and none of that has a
 * counterpart here. This component receives a finished view model and a set of
 * callbacks and renders them. That is what keeps it testable without a viewer.
 *
 * ## It never disappears entirely
 *
 * Without an `rv_share` block the card shrinks to its label plus filename — it
 * does not vanish, so a visitor always sees that he is looking at a shared
 * model. (The former "loaded from <host>" row was dropped from the display on
 * Thomas' request; `info.originHost` and the trust checks behind it are
 * unchanged.)
 *
 * ## Placement
 *
 * Bottom-left of the 3D viewport region, never on the HMI chrome:
 * - desktop: left of the card = activity bar + any open left-docked window
 *   (`useViewportInsets().left`, handed in as `viewportLeft`) + the floating ButtonPanel column (8 + 46 + 8),
 *   bottom = `BOTTOM_BAR_HEIGHT + 12` — the floor every floating panel keeps
 *   above the search bar. Full-bleed (HMI hidden, FPV/XR): 16 px from the edge.
 * - compact layout (< 900 px): above the mobile tool dock and the search button
 *   (60 + 40 + 8 px plus safe area), 16 px from the left; at ≤ 600 px it spans
 *   the full width minus 16 px gutters.
 *
 * The expiry row follows the opposite rule: it appears **only** when the
 * provider actually set a deadline (F5). A default "expires: never" line would
 * teach visitors to ignore the row that matters.
 */

import { lazy, Suspense } from 'react';
import { Box, Paper, Typography, Button, IconButton, Link, Stack } from '@mui/material';
import {
  Close, ExpandLess, HourglassBottom, OpenInNew,
  BookmarkAddOutlined, BookmarkAdded, Lock,
} from '@mui/icons-material';
import type { SharedGlbInfo } from './rv-share-meta';
import { shareTierPolicy } from './rv-share-policy';
import { SHARE_CONTACT_URL, SHARE_CTA_URL, shareHttpsUrl } from './rv-share-links';
import { ACCENT, ERROR, FIELD_BORDER, FS, ICON_SIZE, INK_HIGH, INK_LOW, INK_MID } from '../hmi/shared-sx';
import { ACTIVITY_BAR_WIDTH, BOTTOM_BAR_HEIGHT } from '../hmi/layout-constants';

/** plan-2810 F11: the placed-asset list of a package loads lazily (ui-surfaces 10). */
const AssetList = lazy(() => import('./SharedGlbAssetList'));

/** Gap between the card and whatever chrome it clears. */
const GUTTER = 16;
/** The floating ButtonPanel column right of the activity bar: 8 gap + 46 wide + 8 gap. */
const BUTTON_COLUMN_CLEARANCE = 8 + ACTIVITY_BAR_WIDTH + 8;
/** Desktop floor: the same clearance every floating panel keeps above the search bar. */
const DESKTOP_BOTTOM = BOTTOM_BAR_HEIGHT + 12;
/** Compact floor: the search FAB (bottom 60, 40 tall) and the dock below it, plus a gap. */
const COMPACT_BOTTOM = 'calc(108px + env(safe-area-inset-bottom, 0px))';

/** The notice has no dismissal control, including in compact layouts. */
export function SharedGlbDemoNotice() {
  return (
    <Typography component="div" data-testid="shared-glb-demo-notice" sx={{ fontSize: 'inherit', lineHeight: 1.5 }}>
      Free demo share - not for commercial use. No support, no guarantee of availability. For commercial sharing,{' '}
      <Link href={shareHttpsUrl(SHARE_CONTACT_URL)} target="_blank" rel="noopener noreferrer" sx={{ color: ACCENT }}>
        contact realvirtual
      </Link>.
    </Typography>
  );
}

export interface SharedGlbInfoCardProps {
  /** The loaded share. `null` while loading or after a failure. */
  info: SharedGlbInfo | null;
  /** User-facing failure sentence (expired link, CORS, oversize …). */
  error?: string | null;
  loading?: boolean;
  /** "Open in realvirtual" — escalation into the full app (F12). */
  onOpenInApp?: (() => void) | undefined;
  /** "Add to my library" — the one write the receiver may ask for (F13). */
  onAddToLibrary?: (() => void) | undefined;
  /** Already bookmarked: the button says so instead of offering a second copy. */
  bookmarked?: boolean;
  onDismiss?: (() => void) | undefined;
  /** Closing the details keeps the shared-model and demo notice visible. */
  collapsed?: boolean;
  onExpand?: (() => void) | undefined;
  onReport?: (() => void) | undefined;
  /**
   * Left edge of the 3D viewport region in css-px (`useViewportInsets().left`:
   * activity bar + open left-docked window; 0 = full-bleed). Passed in by the
   * slot wrapper so the card itself stays renderable without a viewer.
   */
  viewportLeft?: number;
  /** Compact (mobile) layout — the card rises above the tool dock. */
  compact?: boolean;
}

/** Human date for the expiry row; falls back to the raw ISO string. */
function formatExpiry(iso: string): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return iso;
  return new Date(t).toLocaleDateString();
}

export function SharedGlbInfoCard({
  info,
  error = null,
  loading = false,
  onOpenInApp,
  onAddToLibrary,
  bookmarked = false,
  onDismiss,
  collapsed = false,
  onExpand,
  onReport,
  viewportLeft = 0,
  compact = false,
}: SharedGlbInfoCardProps) {
  if (!info && !error && !loading) return null;

  const left = compact || viewportLeft === 0 ? GUTTER : viewportLeft + BUTTON_COLUMN_CLEARANCE;

  const meta = info?.meta ?? null;
  const policy = shareTierPolicy(info?.tier);
  const followUps = !policy.viewerLock && !info?.encrypted;
  const expiresAt = info?.shareExpiresAt ?? meta?.expiresAt;
  // "assembly · Thomas Strigl · CC-BY-4.0" — only the parts that exist, so a
  // bare file does not render a row of orphaned separators.
  const subtitle = [meta?.level, meta?.author, meta?.license].filter(Boolean).join(' · ');

  return (
    <Paper
      elevation={0}
      sx={{
        position: 'absolute',
        left,
        '--rv-share-card-bottom': compact ? COMPACT_BOTTOM : `${DESKTOP_BOTTOM}px`,
        // The evaluation badge sits above the search too. Reserve its height,
        // including two lines on narrow phones, instead of drawing over it.
        'body:has(#rv-demo-notice) &': {
          '--rv-share-card-bottom': compact
            ? 'calc(176px + env(safe-area-inset-bottom, 0px))' : `${DESKTOP_BOTTOM + 48}px`,
        },
        bottom: 'var(--rv-share-card-bottom)',
        zIndex: 12,
        width: 360,
        maxWidth: `calc(100vw - ${left + GUTTER}px)`,
        // Phone width: full width minus the gutters, nothing beside it.
        '@media (max-width: 600px)': { left: GUTTER, right: GUTTER, width: 'auto', maxWidth: 'none' },
        maxHeight: 'calc(100dvh - var(--rv-share-card-bottom) - 64px)',
        overflowY: 'auto',
        p: collapsed && info ? 0.5 : 2,
        borderRadius: 1,
        bgcolor: 'background.paper',
        backdropFilter: 'blur(calc(16px * var(--rv-ui-blur-scale, 1)))',
        '@media (hover: none) and (pointer: coarse)': {
          backdropFilter: 'blur(calc(8px * var(--rv-ui-blur-scale, 1)))',
        },
        border: `1px solid ${FIELD_BORDER}`,
        typography: 'body1',
        color: INK_HIGH,
        pointerEvents: 'auto',
      }}
      data-testid="shared-glb-info-card"
    >
      {collapsed && info ? (
        <Button onClick={onExpand} aria-label="Show shared model details" aria-expanded={false}
          data-testid="shared-glb-summary" size="small" fullWidth
          sx={{ justifyContent: 'flex-start', gap: 0.5, fontSize: FS.label, color: INK_HIGH,
            textTransform: 'none', whiteSpace: 'nowrap' }}>
          <ExpandLess sx={{ fontSize: ICON_SIZE.sm, flexShrink: 0 }} />
          <Box component="span" data-testid={policy.demoNotice ? 'shared-glb-demo-notice' : undefined}
            sx={{ overflowX: 'auto' }}>
            {policy.demoNotice ? 'Shared model · Demo — not for commercial use' : 'Shared model'}
          </Box>
        </Button>
      ) : (
        <>
          <Stack direction="row" alignItems="flex-start" spacing={1}>
            <Box sx={{ flex: 1, minWidth: 0 }}>
              <Typography
                sx={{
                  fontSize: FS.label,
                  letterSpacing: 1,
                  textTransform: 'uppercase',
                  color: INK_MID,
                }}
              >
                {error ? 'Shared link' : 'Shared model'}
              </Typography>
              <Typography
                sx={{
                  fontSize: FS.title,
                  lineHeight: 1.3,
                  fontWeight: 600,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
                title={info?.name ?? undefined}
              >
                {loading && !info ? 'Loading…' : (info?.name ?? 'Not available')}
              </Typography>
              {subtitle && (
                <Typography sx={{ fontSize: FS.label, color: INK_LOW, mt: 0.25 }}>
                  {subtitle}
                </Typography>
              )}
            </Box>
            {onDismiss && (
              <IconButton size="small" onClick={onDismiss} aria-label="Dismiss" sx={{ mt: -0.5, mr: -0.5 }}>
                <Close sx={{ fontSize: ICON_SIZE.md, color: INK_LOW }} />
              </IconButton>
            )}
          </Stack>

          {error && (
            <Typography
              data-testid="shared-glb-error"
              sx={{ fontSize: 'inherit', color: ERROR, mt: 1, lineHeight: 1.4 }}
            >
              {error}
            </Typography>
          )}

          {info && (
            <>
              <Box sx={{ height: '1px', bgcolor: FIELD_BORDER, my: 1, '&:last-child': { display: 'none' } }} />

              {/* Expiry — only when the provider set one (F5). */}
              {expiresAt && (
                <Stack direction="row" spacing={0.75} alignItems="center">
                  <HourglassBottom sx={{ fontSize: ICON_SIZE.sm, color: INK_LOW }} />
                  <Typography data-testid="shared-glb-expiry" sx={{ fontSize: FS.label, color: INK_MID }}>
                    Shared link - expires {formatExpiry(expiresAt)}
                  </Typography>
                </Stack>
              )}

              {/* Encrypted — the link was opened with a password (plan-560). */}
              {info.encrypted && (
                <Stack direction="row" spacing={0.75} alignItems="center" sx={{ mt: 0.5 }}>
                  <Lock sx={{ fontSize: ICON_SIZE.sm, color: INK_LOW }} />
                  <Typography data-testid="shared-glb-encrypted" sx={{ fontSize: FS.label, color: INK_MID }}>
                    Encrypted — opened with password
                  </Typography>
                </Stack>
              )}

              {info.embeddedOrigins.length > 0
                && <Suspense fallback={null}><AssetList origins={info.embeddedOrigins} /></Suspense>}

              {followUps && onOpenInApp && (
                <Stack direction="row" spacing={1} sx={{ mt: 1.5 }}>
                  <Button
                    data-testid="shared-glb-open-in-app"
                    size="small"
                    variant="outlined"
                    startIcon={<OpenInNew sx={{ fontSize: ICON_SIZE.sm }} />}
                    onClick={onOpenInApp}
                    disabled={loading}
                    sx={{ fontSize: FS.label, textTransform: 'none', flex: 1, borderColor: `${ACCENT}55`, color: ACCENT }}
                  >
                    Open in realvirtual
                  </Button>
                </Stack>
              )}

              {followUps && onAddToLibrary && (
                <Stack direction="row" spacing={1} sx={{ mt: 1 }}>
                  <Button
                    data-testid="shared-glb-bookmark"
                    size="small"
                    variant="text"
                    startIcon={bookmarked
                      ? <BookmarkAdded sx={{ fontSize: ICON_SIZE.sm }} />
                      : <BookmarkAddOutlined sx={{ fontSize: ICON_SIZE.sm }} />}
                    onClick={onAddToLibrary}
                    disabled={bookmarked}
                    sx={{ fontSize: FS.label, textTransform: 'none', flex: 1, color: INK_MID }}
                  >
                    {bookmarked ? 'In my library' : 'Add to my library'}
                  </Button>
                </Stack>
              )}
              {policy.demoNotice && <Box sx={{ mt: 1 }}><SharedGlbDemoNotice /></Box>}

              {policy.branding && (
                <Stack data-testid="shared-glb-branding" spacing={0.75}
                  sx={{ mt: 1.25, pt: 1, borderTop: `1px solid ${FIELD_BORDER}` }}>
                  <Typography sx={{ fontSize: FS.label }}>Made with realvirtual</Typography>
                  <Button component="a" href={shareHttpsUrl(SHARE_CTA_URL)} target="_blank" rel="noopener"
                    data-testid="shared-glb-cta" size="small" variant="outlined"
                    sx={{ fontSize: FS.label, textTransform: 'none', color: ACCENT, borderColor: `${ACCENT}55` }}>
                    Share your own model - free
                  </Button>
                </Stack>
              )}

              {info.shareId && onReport && (
                <Button data-testid="shared-glb-report-link" size="small" onClick={onReport}
                  sx={{ mt: 0.5, p: 0, fontSize: FS.label, textTransform: 'none', color: INK_MID, textDecoration: 'underline' }}>
                  Report this model
                </Button>
              )}
            </>
          )}
        </>
      )}
    </Paper>
  );
}
