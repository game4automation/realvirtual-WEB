// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { useState, useRef, useEffect, useImperativeHandle } from 'react';
import type { ReactNode, Ref, RefObject } from 'react';
import { Box, Tooltip, Typography } from '@mui/material';
import { DragNumberField } from './DragNumberField';
import { parseDecimal } from './rv-number-format';
import { FS, INK_LOW } from './shared-sx';

/** Width (px) of the value field; every numeric row ends in the same column. */
const VALUE_FIELD_WIDTH = 84;
/** Pointer travel (px) that crosses a bounded range once when scrubbing the label. */
const SCRUB_RANGE_PIXELS = 300;

/** What a scrub surface outside the editor (the row's label) drives. */
export interface NumberScrubApi {
  /** The value a scrub starts from: the valid draft, else the committed value. */
  value(): number;
  begin(): void;
  /** Preview `n` (clamped to the bounds, snapped to the step). */
  scrub(n: number): void;
  /** Commit the scrubbed draft; a scrub that changed nothing commits nothing. */
  end(): void;
  cancel(): void;
}

/** Value change per pixel of label scrub: the step, but never slower than the range in {@link SCRUB_RANGE_PIXELS}. */
export function scrubPerPixel(min: number | undefined, max: number | undefined, step: number | undefined): number {
  const bounded = min !== undefined && max !== undefined && Number.isFinite(min) && Number.isFinite(max) && min < max;
  if (bounded) return Math.max(step ?? 0, (max - min) / SCRUB_RANGE_PIXELS);
  return step ?? 1;
}

/**
 * Unity-style scrub label: dragging the field's NAME horizontally changes its
 * value (Shift = ten times finer). It owns only the pointer gesture; draft,
 * bounds, snapping, preview and commit stay in the editor behind `api`.
 */
export function DragScrubLabel({ children, api, perPixel, disabled }: {
  children: ReactNode; api: RefObject<NumberScrubApi | null>; perPixel: number; disabled?: boolean;
}) {
  const drag = useRef<{ x: number; value: number } | null>(null);
  return <Box component="span" data-testid="rv-scrub-label"
    onPointerDown={e => {
      const target = api.current;
      if (disabled || e.button !== 0 || !target) return;
      e.preventDefault();
      e.currentTarget.setPointerCapture(e.pointerId);
      drag.current = { x: e.clientX, value: target.value() };
      target.begin();
    }}
    onPointerMove={e => {
      if (!drag.current) return;
      api.current?.scrub(drag.current.value + (e.clientX - drag.current.x) * perPixel * (e.shiftKey ? 0.1 : 1));
    }}
    onPointerUp={e => {
      if (!drag.current) return;
      e.currentTarget.releasePointerCapture(e.pointerId);
      drag.current = null;
      api.current?.end();
    }}
    onPointerCancel={() => { if (drag.current) { drag.current = null; api.current?.cancel(); } }}
    sx={{ display: 'block', overflow: 'hidden', textOverflow: 'ellipsis', userSelect: 'none', touchAction: 'none',
      cursor: disabled ? 'default' : 'ew-resize' }}>
    {children}
  </Box>;
}

/**
 * Schema-driven numeric control. Draft validation precedes every commit.
 *
 * One compact value field with its unit — typed, scrubbed at its left edge, or
 * scrubbed from outside through `scrubRef` (the row's label, Unity style). The
 * range and the default live in the field's tooltip; a bound violation or a
 * snap hint adds a line only while it applies. ArrowUp/Down step the value
 * (Shift = coarse), PageUp/Down step coarsely.
 */
export function ValidatedNumberEditor({ value, min = -Infinity, max = Infinity, step, sliderStep, defaultValue,
  unit, disabled, ariaLabel, onChange, onDraft, onCancel, scrubRef }: {
  value: number; min?: number; max?: number; step?: number; sliderStep?: number; defaultValue: number;
  unit?: string; disabled?: boolean; ariaLabel: string; onChange: (value: number) => void;
  onDraft?: (value: number) => void; onCancel?: () => void; scrubRef?: Ref<NumberScrubApi>;
}) {
  const [draft, setDraft] = useState(String(value));
  const dirty = useRef(false);
  const last = useRef(value);
  const draftRef = useRef(String(value));
  const cancelled = useRef(false);
  const scrubbing = useRef(false);
  const setText = (text: string) => { draftRef.current = text; setDraft(text); };
  useEffect(() => {
    if (!dirty.current && !scrubbing.current) { setText(String(value)); last.current = value; }
  }, [value]);
  const number = parseDecimal(draft);
  const error = number === null ? 'Enter a number' : number < min ? `min. ${min} ${unit ?? ''}`
    : number > max ? `max. ${max} ${unit ?? ''}` : '';
  const snap = (n: number) => {
    const base = Number.isFinite(min) ? min : 0;
    if (!step) return n;
    const low = Math.ceil(Number(((min - base) / step).toPrecision(12)));
    const high = Math.floor(Number(((max - base) / step).toPrecision(12)));
    return Number((base + Math.max(low, Math.min(high, Math.round((n - base) / step))) * step).toPrecision(12));
  };
  const commit = (n: number) => {
    if (disabled) return;
    const next = snap(n);
    setText(String(next)); dirty.current = false;
    if (next !== last.current) { last.current = next; onChange(next); }
    else onCancel?.();
  };
  const cancel = () => {
    cancelled.current = true; scrubbing.current = false; dirty.current = false;
    setText(String(last.current)); onCancel?.();
  };
  const preview = (n: number) => {
    if (disabled || !Number.isFinite(n) || n < min || n > max) return;
    cancelled.current = false; dirty.current = true;
    const next = snap(n); setText(String(next)); onDraft?.(next);
  };
  useImperativeHandle(scrubRef, () => ({
    value: () => parseDecimal(draftRef.current) ?? last.current,
    begin: () => { cancelled.current = false; scrubbing.current = true; },
    scrub: n => { if (scrubbing.current && !cancelled.current) preview(Math.min(max, Math.max(min, n))); },
    end: () => {
      const wasScrubbing = scrubbing.current;
      scrubbing.current = false;
      if (wasScrubbing && dirty.current && !cancelled.current) commit(Number(draftRef.current));
    },
    cancel,
  }));
  // A scrub owns pointer capture outside the control. Escape must cancel even
  // when focus is still in the viewport; the later pointerup must not commit.
  useEffect(() => {
    if (!onCancel) return;
    const escape = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && scrubbing.current) { e.preventDefault(); e.stopPropagation(); cancel(); }
    };
    document.addEventListener('keydown', escape, true);
    return () => document.removeEventListener('keydown', escape, true);
  });
  const suffix = unit ? ` ${unit}` : '';
  const rangeHint = [
    Number.isFinite(min) && Number.isFinite(max) ? `${min} to ${max}${suffix}`
      : Number.isFinite(min) ? `min. ${min}${suffix}` : Number.isFinite(max) ? `max. ${max}${suffix}` : '',
    `default ${defaultValue}${suffix}`,
  ].filter(Boolean).join(', ');
  // Left/Right and Home/End stay with the text caret; the value steps vertically.
  const key = (e: React.KeyboardEvent) => {
    const inc = step ?? 1;
    const coarse = sliderStep ?? inc * 10;
    const current = number ?? value;
    let next: number;
    switch (e.key) {
      case 'ArrowUp': next = current + (e.shiftKey ? coarse : inc); break;
      case 'ArrowDown': next = current - (e.shiftKey ? coarse : inc); break;
      case 'PageUp': next = current + coarse; break;
      case 'PageDown': next = current - coarse; break;
      default: return;
    }
    e.preventDefault(); e.stopPropagation(); commit(Math.min(max, Math.max(min, next)));
  };
  return <Box sx={{ width: '100%', minWidth: 0 }} onKeyDownCapture={e => {
    if (e.key === 'Escape' && onCancel) { e.preventDefault(); e.stopPropagation(); cancel(); }
    else key(e);
  }}>
    <Box sx={{ display: 'flex', justifyContent: 'flex-end', minWidth: 0 }}>
      <Tooltip title={rangeHint} describeChild enterDelay={400} placement="left">
        <Box data-testid="rv-number-range" sx={{ width: VALUE_FIELD_WIDTH, flex: '0 0 auto' }}>
          <DragNumberField compact value={draft} min={min} max={max} step={step ?? 0.01} unit={unit}
            disabled={disabled || min === max} ariaLabel={ariaLabel} error={!!error}
            onValueChange={s => { cancelled.current = false; dirty.current = true; setText(s); }}
            onDragChange={preview} onCancel={onCancel ? cancel : undefined}
            onCommit={() => {
              const n = parseDecimal(draftRef.current);
              if (dirty.current && !cancelled.current && n !== null && n >= min && n <= max) commit(n);
            }} />
        </Box>
      </Tooltip>
    </Box>
    {error && <Typography role="alert" sx={{ color: 'error.main', fontSize: FS.label, textAlign: 'right' }}>{error}</Typography>}
    {!error && number !== null && snap(number) !== number
      && <Typography sx={{ fontSize: FS.label, color: INK_LOW, textAlign: 'right' }}>{"→"} {snap(number)}</Typography>}
  </Box>;
}
