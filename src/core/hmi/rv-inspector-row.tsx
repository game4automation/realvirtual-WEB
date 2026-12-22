// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-inspector-row.tsx — the single shared layout primitive for Property
 * Inspector rows.
 *
 * Every `label → field` row (editable field, read-only live value, transform
 * vector, nested sub-field) routes through `InspectorRow` so the columns line
 * up identically across the whole inspector. The layout is a CSS Grid — grid
 * guarantees the field column starts/ends at the same x on every row, which
 * flex `minWidth/maxWidth` cannot promise once label lengths vary.
 *
 * Scalar row (4 tracks):
 *   [dot gutter] [label ≤40%] [flexible gap] [field ≤50%, right-anchored]
 * Full-width row (`fullWidthField`, 3 tracks) — for composite editors that
 * cannot fit 40% (Vector3, editable object expander):
 *   [dot gutter] [label ≤40%] [field fills the rest]
 */

import { Box, Typography, Tooltip } from '@mui/material';
import { createContext, useContext, type ReactNode } from 'react';
import {
  INSPECTOR_DOT_GUTTER,
  inspectorGutterWidth,
  INSPECTOR_LABEL_MAX,
  INSPECTOR_FIELD_MAX,
  INSPECTOR_FIELD_MIN,
  INSPECTOR_ROW_GAP,
  INSPECTOR_LABEL_LINES,
  inspectorLabelColumn,
  INSPECTOR_SCALAR_MAX,
} from './layout-constants';
import { FS, ROW_HOVER } from './shared-sx';

/**
 * The inspector grid's column template — the ONE definition of where the
 * label and the value column sit. `InspectorRow` and the other inspector
 * building blocks (`rv-inspector-blocks.tsx`) share it, so every value, button
 * row and disclosure summary starts on the same x (plan-510).
 */
export function inspectorGridColumns(fullWidthField = false): string {
  const start = `${inspectorGutterWidth} var(--rv-inspector-label-col, minmax(0, ${INSPECTOR_LABEL_MAX}))`;
  return fullWidthField
    ? `${start} 1fr`
    : `var(--rv-inspector-grid, ${start} 1fr minmax(${INSPECTOR_FIELD_MIN}px, ${INSPECTOR_FIELD_MAX}))`;
}

export const InspectorGutterContext = createContext(false);

export function InspectorGutter({ collapsed, children }: { collapsed: boolean; children: ReactNode }) {
  return (
    <InspectorGutterContext.Provider value={collapsed}>
      <Box className="rv-inspector-gutter" sx={{ '--rv-inspector-gutter': collapsed ? '0px' : `${INSPECTOR_DOT_GUTTER}px` }}>
        {children}
      </Box>
    </InspectorGutterContext.Provider>
  );
}

/** Horizontal padding of every inspector row (MUI spacing units). */
export const INSPECTOR_ROW_PX = 1;

export interface InspectorRowProps {
  /** Field name / label node (left column). */
  label: ReactNode;
  /** Native title (tooltip / a11y) for the truncated label. */
  labelTitle?: string;
  /** MUI color token or hex for the label text. Default `text.primary`. */
  labelColor?: string;
  /** Field-cell content (editor, chip, or read-only value). */
  children: ReactNode;
  /** Override / status dot for the leading gutter. Omit → empty gutter. */
  dot?: ReactNode;
  /** Composite fields (Vector3, object expander) opt out of the 40% field cap. */
  fullWidthField?: boolean;
  /** Fill the value column without changing the row's grid tracks. */
  wideField?: boolean;
  /** Field-cell main-axis alignment. `end` for toggles/chips; default `stretch`. */
  alignField?: 'end' | 'stretch';
  /** Optional element pinned to the right of the field cell (e.g. a reset button). */
  trailing?: ReactNode;
  /** Row opacity (dim ignored/disabled fields). Default 1. */
  opacity?: number;
  /** Min row height. Default 20 to match the hierarchy row height. */
  minHeight?: number;
  /** Vertical padding (MUI spacing units). Default 0. */
  py?: number;
  /** Wrap the row in a left-placed MUI Tooltip when set. */
  rowTooltip?: string;
  /** Tighter typography for nested sub-field rows. */
  dense?: boolean;
  /** Extra attributes on the row element (e.g. `data-rv-button-id` for the AI choreography). */
  dataAttrs?: Record<string, string>;
  /** Extra sx merged last onto the row (AI hover/press/afterglow). */
  sx?: Record<string, unknown>;
}

/**
 * @handbook inspector-row Inspector row
 * @purpose One label and one value on the shared two-column inspector grid.
 * @use For every field of a component, panel or popover; `alignField="end"` for short values, `fullWidthField` for long ones.
 * @avoid Hand-built label/value boxes or percentage columns (DESIGN.md: one value column).
 */
export function InspectorRow({
  label,
  labelTitle,
  labelColor = 'text.primary',
  children,
  dot,
  fullWidthField = false,
  wideField = false,
  alignField = 'stretch',
  trailing,
  opacity = 1,
  minHeight = 20,
  py = 0,
  rowTooltip,
  dense = false,
  dataAttrs,
  sx,
}: InspectorRowProps) {
  // Scalar: gutter · label(≤40%) · spacer(1fr) · field(≤50%).
  // Full-width: gutter · label(≤40%) · field(1fr) — field spans the rest.
  const gridTemplateColumns = inspectorGridColumns(fullWidthField);
  const collapsed = useContext(InspectorGutterContext);

  const row = (
    <Box
      sx={{
        display: 'grid',
        gridTemplateColumns,
        columnGap: `${INSPECTOR_ROW_GAP}px`,
        alignItems: 'center',
        px: INSPECTOR_ROW_PX,
        py,
        minHeight,
        opacity,
        // Keep the label and reset dot beside the first line of a growing text field.
        ...(wideField && { '&:has(textarea) > :not(.rv-inspector-field)': { alignSelf: 'start', pt: 0.5 } }),
        '&:hover': { bgcolor: ROW_HOVER },
        ...sx,
      }}
      className="rv-inspector-row"
      {...dataAttrs}
    >
      {/* Leading gutter — override / status dot (col 1). */}
      <Box
        sx={{
          gridColumn: 1,
          width: inspectorGutterWidth,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
        }}
      >
        {!collapsed && dot}
      </Box>

      {/* Label (col 2) — capped at 40%, ellipsis-truncated. `minWidth:0` is
          required inside the minmax(0,…) track or the ellipsis never triggers. */}
      <Typography
        sx={{
          gridColumn: 2,
          fontSize: dense ? FS.micro : FS.label,
          color: labelColor,
          minWidth: 0,
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'var(--rv-inspector-label-wrap, nowrap)',
          display: 'var(--rv-inspector-label-display, block)',
          WebkitBoxOrient: 'vertical',
          WebkitLineClamp: INSPECTOR_LABEL_LINES,
        }}
        title={labelTitle}
      >
        {collapsed && dot && (
          <Box component="span" sx={{ display: 'inline-flex', verticalAlign: 'middle', mr: 0.5 }}>{dot}</Box>
        )}
        {label}
      </Typography>

      {/* Field cell — last track (col 4 scalar / col 3 full-width). The 1fr
          spacer track (col 3, scalar) stays empty, pinning the field right. */}
      <Box
        className="rv-inspector-field"
        sx={{
          gridColumn: fullWidthField ? 3 : 'var(--rv-inspector-value-column, 4)',
          width: '100%',
          maxWidth: fullWidthField || wideField ? undefined : 'var(--rv-inspector-scalar-max, none)',
          // A StringEditor can sit directly in the cell or inside FieldRow's validation wrapper.
          '&:has(> .rv-string-editor, > * > .rv-string-editor)': { maxWidth: 'none' },
          minWidth: 0,
          display: 'flex',
          alignItems: 'center',
          gap: trailing ? `${INSPECTOR_ROW_GAP}px` : 0,
          justifyContent: alignField === 'end' ? 'flex-end' : 'stretch',
        }}
      >
        {children}
        {trailing}
      </Box>
    </Box>
  );

  // Always wrapped: the element tree must not change when a tooltip appears. The first
  // live commit marks a field overridden (and gives it a tooltip); switching between a bare
  // row and a wrapped one remounted the row and dropped the focused editor mid-typing.
  return (
    <Tooltip title={rowTooltip ?? ''} placement="left" disableHoverListener={!rowTooltip}>
      {row}
    </Tooltip>
  );
}

/** Applied once on the inspector root, inherited by every section. */
export function inspectorLayoutSx(width: number) {
  const grid = `${inspectorGutterWidth} var(--rv-inspector-label-col) minmax(0, 1fr)`;
  return {
    '--rv-inspector-label-col': `${inspectorLabelColumn(width)}px`,
    '--rv-inspector-grid': grid,
    // CSS resolves nested variables where the grid is declared, before inheritance.
    '& .rv-inspector-gutter': { '--rv-inspector-grid': grid },
    '--rv-inspector-value-column': '3',
    '--rv-inspector-scalar-max': `${INSPECTOR_SCALAR_MAX}px`,
    '--rv-inspector-object-column': '1 / -1',
    '--rv-inspector-object-padding': '0px',
    '--rv-inspector-object-border': 'none',
    '& .rv-inspector-object .rv-inspector-row': { px: 0 },
    '--rv-inspector-label-wrap': 'normal',
    '--rv-inspector-label-display': '-webkit-box',
  } as const;
}
