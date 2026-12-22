// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-field-editors.tsx — Inline editor widgets for the Property Inspector.
 *
 * Contains NumberEditor, BooleanEditor, EnumEditor, StringEditor, Vector3Editor, Vector2Editor,
 * ObjectEditor, SubFieldRow, FieldEditor, and the flattenObjectFields utility.
 */

import { lazy, Suspense, useState, useRef, useCallback, useEffect, useId } from 'react';
import {
  Box,
  Typography,
  TextField,
  Select,
  MenuItem,
  Checkbox,
  Button,
  Slider,
} from '@mui/material';
import { LazyPanelBoundary } from './LazyPanelBoundary';
import type { EnumListEditorProps } from './rv-enum-list-editor';

import { DragNumberField } from './DragNumberField';
import { INSPECTOR_ROW_GAP } from './layout-constants';
import { InspectorRow } from './rv-inspector-row';
import { isCompleteDecimal, isInvalidDecimalDraft, parseDecimal } from './rv-number-format';
import { CODE_SX, NUMERIC_SX, ACCENT, DIVIDER, ERROR, FS, ICON_SIZE, INK_LOW, SUCCESS, inspectorInputSx } from './shared-sx';
import { type FieldType, ENUM_FIELDS, colorToHex, hexToColor } from './rv-inspector-helpers';

const LazyHexColorEditor = lazy(() => import('./rv-hex-color-editor').then(module => ({ default: module.HexColorEditor })));
const EnumListEditor = lazy(() => import('./rv-enum-list-editor').then(module => ({ default: module.EnumListEditor })));

interface HexColorEditorProps {
  value: string;
  onChange: (hex: string) => void;
  disabled?: boolean;
  describedBy?: string;
  ariaLabel?: string;
}

function HexColorPending({ value, disabled, describedBy, ariaLabel }: HexColorEditorProps) {
  return (
    <Box
      data-testid="hex-color-pending"
      role="group"
      aria-busy="true"
      aria-label={ariaLabel ?? 'Colour'}
      aria-describedby={describedBy}
      aria-disabled={disabled}
      sx={{ display: 'flex', alignItems: 'center', gap: 0.5, width: '100%', minWidth: 0 }}
    >
      <Box
        aria-hidden="true"
        sx={{ width: 28, height: 18, flexShrink: 0, border: `1px solid ${DIVIDER}`, borderRadius: 0.5,
          bgcolor: /^#[0-9a-f]{6}$/i.test(value) ? value : 'transparent' }}
      />
      <Typography sx={{ ...CODE_SX, fontSize: FS.label, height: 18 }}>
        {value.toUpperCase()}
      </Typography>
    </Box>
  );
}

export function HexColorEditor(props: HexColorEditorProps) {
  return (
    <LazyPanelBoundary label={props.ariaLabel ?? 'Colour'}>
      <Suspense fallback={<HexColorPending {...props} />}>
        <LazyHexColorEditor {...props} />
      </Suspense>
    </LazyPanelBoundary>
  );
}

// ── Field Editor Props ────────────────────────────────────────────────────

export function unsetValueLabel(value: string | number | null): 'off' | 'none' {
  return value === null || value === '' || value === -1 ? 'none' : 'off';
}

export interface FieldEditorProps {
  /** Report a vector-axis refusal through the owning row's error message. */
  onError?: (message: string | null) => void;
  describedBy?: string;
  unsetValue?: string | number | null;
  /** Declared absent-value label for optional booleans or numeric sentinels. */
  unsetLabel?: string;
  validate?: (value: unknown) => string | null;
  maxLength?: number;
  integer?: boolean;
  value: unknown;
  onChange: (value: unknown) => void;
  fieldType: FieldType | 'enum-list';
  enumList?: Omit<EnumListEditorProps, 'label' | 'value' | 'describedBy'>;
  fieldName: string;
  editable?: boolean;
  /** Optional unit suffix rendered inside number inputs (e.g. "mm", "mm/s"). */
  unit?: string;
  /** Enum choices from the component schema (wire values). When given they win
   *  over the name-keyed `ENUM_FIELDS` fallback, which only knows a handful of
   *  legacy fields (Direction, Active, CollisionRole ...). */
  options?: string[];
  valueUnavailable?: boolean;
  /** Inclusive bounds and drag step of a number field, from the schema
   *  (`minimum` / `maximum` / `step`, plan-673). Passed on to the number editor,
   *  which clamps a typed value on commit and a drag continuously — so a bound
   *  the writer would have to enforce is enforced at the input instead. */
  min?: number;
  max?: number;
  step?: number;
  /** Discrete canonical values of a NUMBER field (schema `options`, plan-2330). When
   *  given, the number field is a choice between exactly these values, labelled with
   *  {@link unit}; the value stays a number. */
  numberOptions?: readonly number[];
}

// ── NumberEditor ──────────────────────────────────────────────────────────

// Live commits while typing are gated by `isCompleteDecimal` (rv-number-format):
// mid-edit drafts like "1.", "1," or "-" don't snap the value to a premature
// parse result. Comma and dot are both decimal separators (plan-510).

/** Props of {@link NumberEditor}. `min`/`max`/`disabled`/`ariaLabel` are optional (plan-502 F8). */
export interface NumberEditorProps {
  /** Change after a refused commit to restore the authored value without losing keyboard focus. */
  resetKey?: number;
  unsetLabel?: string;
  /** Vector composition suppresses the scalar hint and reports bounds through its row. */
  onError?: (message: string | null) => void;
  unsetValue?: string | number | null;
  integer?: boolean;
  /** A malformed stored scalar may be displayed verbatim until explicitly replaced. */
  value: number | string | null;
  /** Explicit shared absent-value action; never converts null to a valid quantity. */
  onUnset?: () => void;
  onChange: (v: number) => void;
  unit?: string;
  /** Inclusive lower bound: drags clamp to it, a typed value is clamped on commit (blur/Enter). */
  min?: number;
  /** Inclusive upper bound (see `min`). */
  max?: number;
  /** Drag step per pixel (default 1); also derives the fraction digits (plan-650). */
  step?: number;
  /**
   * false = commit only at the END of an edit (blur, Enter, end of a drag) — for values whose
   * commit is expensive (plan-650: a parametric family regenerates once per commit). Default true.
   */
  liveCommit?: boolean;
  /** Refuse out-of-range drafts instead of clamping them on commit. */
  rangeBehavior?: 'clamp' | 'reject';
  disabled?: boolean;
  ariaLabel?: string; describedBy?: string;
  /** Blocking field rules, checked on drafts, explicit commits and drags. */
  validate?: (value: number) => string | null;
}

/** Clamp `n` into the optional range. */
export function clampToRange(n: number, min?: number, max?: number): number {
  let out = n;
  if (min !== undefined && Number.isFinite(min) && out < min) out = min;
  if (max !== undefined && Number.isFinite(max) && out > max) out = max;
  return out;
}

/** "0.5…1", "≥ 0", "> 0", "≤ 10" — the range hint shown next to a bounded field ('' without bounds).
 *  A minimum of `Number.MIN_VALUE` is the schema's spelling of "strictly positive" and reads "> 0". */
export function formatRangeHint(min?: number, max?: number): string {
  const lo = min !== undefined && Number.isFinite(min);
  const hi = max !== undefined && Number.isFinite(max);
  const positive = min === Number.MIN_VALUE;
  if (lo && hi) return positive ? `> 0, ≤ ${max}` : `${min}…${max}`;
  if (lo) return positive ? '> 0' : `≥ ${min}`;
  if (hi) return `≤ ${max}`;
  return '';
}

export function NumberEditor({ value, onChange, unit, min, max, step, integer, resetKey, liveCommit = true, rangeBehavior = 'clamp', disabled, describedBy, ariaLabel, validate: validateValue, unsetValue, unsetLabel, onUnset, onError }: NumberEditorProps) {
  const validate = integer
    ? (n: number) => validateValue?.(n) ?? (Number.isInteger(n) ? null : 'Enter a whole number')
    : validateValue;
  // Only a field whose declared unset value IS null shows a stored null as empty (plan-2711 B, MotionTarget.Rail);
  // every other field keeps the previous verbatim display of a stored null (field-row-unset-fallback).
  const [draft, setDraft] = useState((value === null && unsetValue === null ? '' : String(value)));
  const dirtyRef = useRef(false);
  const [dirty, setDirty] = useState(false);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const clamp = (n: number) => n === unsetValue ? n : clampToRange(n, min, max);
  const hint = formatRangeHint(min, max);
  const parsedDraft = parseDecimal(draft);
  const reportedRangeError = !!onError && parsedDraft !== null && clamp(parsedDraft) !== parsedDraft;
  // Keep an unacknowledged committed draft visible while the stored value is unset.
  const showUnset = unsetValue !== undefined && value === unsetValue
    && !dirty && (parsedDraft === unsetValue || draft === (value === null && unsetValue === null ? '' : String(value)));
  const rangeError = (n: number) => rangeBehavior === 'reject' && n !== unsetValue && clampToRange(n, min, max) !== n
    ? `Enter a value in range ${formatRangeHint(min, max)}.` : null;
  const validationError = showUnset || unsetValue === null && draft.trim() === '' ? null : parsedDraft !== null && rangeError(parsedDraft) || (validate
    ? parsedDraft === null ? 'Enter a finite number.' : validate(parsedDraft)
    : null);
  // The value a clamping commit just sent: its re-synced draft must not fire a
  // second live commit before the parent's value catches up.
  const clampedRef = useRef<number | null>(null);
  const resetRef = useRef(resetKey);

  // Re-sync draft when the external value changes from outside (gizmo drag,
  // reset, live signal, polling tick). We compare numerically against the
  // parsed draft so the user's in-progress typing is not clobbered. Only
  // user-edited drafts are protected while focused; untouched fields stay live.
  useEffect(() => {
    const reset = resetRef.current !== resetKey;
    resetRef.current = resetKey;
    // The latest draft, not the render's closure: an acknowledgement can arrive
    // after the next keystroke and must not clear that keystroke's dirty flag.
    const latest = draftRef.current;
    const parsed = parseDecimal(latest);
    // A matching complete draft is acknowledged by the parent, so later
    // external updates must remain visible even while the field has focus.
    const acknowledged = isCompleteDecimal(latest) && parsed === value;
    if (dirtyRef.current && !acknowledged && !reset) return;
    dirtyRef.current = false;
    setDirty(false);
    if (reset || parsed === null || parsed !== value) {
      setDraft((value === null && unsetValue === null ? '' : String(value)));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value, resetKey]);

  // Live commit on typing: fire onChange whenever the draft is a complete,
  // finite number that differs from the current external value. Drag scrubs
  // already commit live via onDragChange; this brings the keyboard path to
  // parity. Trailing-dot / lone-minus drafts are skipped so typing "1.5"
  // doesn't briefly snap to 1.
  useEffect(() => {
    if (disabled || !liveCommit || !dirtyRef.current) return;
    if (!isCompleteDecimal(draft)) return;
    const parsed = parseDecimal(draft);
    if (parsed === null) return;
    if (validate?.(parsed)) return;
    // A bounded field commits live only INSIDE its range: clamping mid-typing
    // would snap "0" (on the way to "0.7") to the minimum and clobber the draft.
    // Out-of-range drafts are clamped on blur/Enter.
    if (clamp(parsed) !== parsed) return;
    if (clampedRef.current !== null && parsed === clampedRef.current) return;
    clampedRef.current = null;
    if (parsed !== value) {
      onChange(parsed);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft]);

  const commit = useCallback(() => {
    if (disabled) return;
    if (!dirtyRef.current) {
      // An acknowledged live edit already cleared the dirty flag; blur still
      // normalises the typed spelling ("-9,5" -> "-9.5").
      const settled = parseDecimal(draft);
      if (settled !== null && settled === value) setDraft((value === null && unsetValue === null ? '' : String(value)));
      return;
    }
    if (unsetValue === null && draft.trim() === '' && onUnset) {
      dirtyRef.current = false; setDirty(false); onError?.(null); onUnset(); return;
    }
    const parsed = parseDecimal(draft);
    if (onError && parsed !== null && clamp(parsed) !== parsed) {
      onError(`Range ${hint}`);
      return;
    }
    onError?.(null);
    // Field-rule failures keep their draft and explanation until corrected.
    if (parsed !== null && rangeError(parsed)) return;
    if (validate && (parsed === null || validate(typeof unsetValue === 'number' && (
      (min !== undefined && unsetValue < min && parsed > unsetValue && parsed < min)
      || (max !== undefined && unsetValue > max && parsed < unsetValue && parsed > max)
    ) ? parsed : clamp(parsed)))) return;
    dirtyRef.current = false;
    setDirty(false);
    if (parsed === null) {
      setDraft((value === null && unsetValue === null ? '' : String(value)));
      return;
    }
    const clamped = clamp(parsed);
    if (clamped !== parsed) {
      clampedRef.current = clamped;
    }
    setDraft(String(clamped));
    if (clamped !== value) onChange(clamped);
  }, [draft, value, onChange, min, max, disabled, validate, unsetValue, rangeBehavior, onError, onUnset, hint]);

  const field = (
    <Box sx={{ width: '100%' }}>
    <DragNumberField
      compact
      value={showUnset ? '' : draft}
      dragOrigin={showUnset && typeof value === 'number' ? value : undefined}
      placeholder={showUnset ? unsetLabel ?? unsetValueLabel(unsetValue) : undefined}
      onValueChange={(next) => { dirtyRef.current = true; setDirty(true); draftRef.current = next; setDraft(next); }}
      onCommit={commit}
      onDragChange={liveCommit ? (n) => { const c = clampToRange(n, min, max); if (!disabled && !validate?.(c) && c !== value) onChange(c); } : undefined}
      min={min !== undefined && Number.isFinite(min) ? min : -Number.MAX_SAFE_INTEGER}
      max={max !== undefined && Number.isFinite(max) ? max : Number.MAX_SAFE_INTEGER}
      step={step !== undefined && step > 0 ? step : 1}
      fractionDigits={step !== undefined && step > 0 && step >= 1 ? 0 : 3}
      unit={showUnset && unsetValue !== null ? undefined : unit} // a state word ("off", "none") is not a quantity: no unit after it
      disabled={disabled}
      describedBy={describedBy} ariaLabel={ariaLabel}
      error={!showUnset && (isInvalidDecimalDraft(draft) || !!validationError || reportedRangeError)}
      sx={{ width: '100%' }}
    />
    {validationError && <Typography role="alert" sx={{ fontSize: FS.micro, color: 'error.main' }}>{validationError}</Typography>}
    {unsetLabel !== undefined && (typeof unsetValue === 'number' || unsetValue === null) && <Button size="small" disabled={disabled || value === unsetValue}
      aria-label={`Set ${ariaLabel ?? 'value'} to ${unsetLabel}`}
      onClick={() => {
        if (disabled) return;
        if (unsetValue === null) {
          dirtyRef.current = false; setDirty(false); setDraft(''); onUnset?.(); return;
        }
        if (validate?.(unsetValue)) return;
        dirtyRef.current = false; setDirty(false); setDraft(String(unsetValue)); onChange(unsetValue);
      }}
      sx={{ minHeight: 24, p: 0, fontSize: FS.micro, textTransform: 'none' }}>{unsetLabel}</Button>}
    </Box>
  );
  if (!hint || onError) return field;
  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, width: '100%' }} title={`Range ${hint}`}>
      <Box sx={{ flex: 1, minWidth: 0 }}>{field}</Box>
      <Typography
        component="span"
        data-testid="rv-number-range"
        sx={{ fontSize: FS.micro, color: INK_LOW, whiteSpace: 'nowrap', ...NUMERIC_SX }}
      >
        {hint}
      </Typography>
    </Box>
  );
}

// ── BooleanEditor ────────────────────────────────────────────────────────

export function BooleanEditor({ value, onChange, disabled, describedBy, ariaLabel }: {
  value: boolean; onChange: (v: boolean) => void; disabled?: boolean; ariaLabel?: string; describedBy?: string;
}) {
  // Minimal checkbox — the standard property-inspector boolean. Sits at the
  // field column's left edge (alignField="stretch") so it lines up with where
  // the number/enum input boxes begin. Compact padding; primary tint when on.
  return (
    <Checkbox
      size="small"
      checked={value}
      disabled={disabled}
      inputProps={ariaLabel ? { 'aria-label': ariaLabel, 'aria-describedby': describedBy } : { 'aria-describedby': describedBy }}
      onChange={(_, checked) => onChange(checked)}
      sx={{
        p: 0.125,
        color: INK_LOW,
        '&.Mui-checked': { color: 'primary.main' },
        '& .MuiSvgIcon-root': { fontSize: ICON_SIZE.md },
      }}
    />
  );
}

// ── EnumEditor ───────────────────────────────────────────────────────────

/** Three-value boolean. null sent through the row's commit callback means remove the field. */
export function OptionalBooleanEditor({ value, onChange, unsetLabel, disabled, describedBy, ariaLabel }: {
  value: unknown; onChange: (value: boolean | null) => void; unsetLabel: string;
  disabled?: boolean; describedBy?: string; ariaLabel: string;
}) {
  const current = value == null ? 'unset' : value === true ? 'on' : value === false ? 'off' : 'invalid';
  return <EnumEditor value={current} ariaLabel={ariaLabel} describedBy={describedBy} disabled={disabled}
    options={current === 'invalid' ? ['invalid', 'unset', 'on', 'off'] : ['unset', 'on', 'off']}
    labels={{ unset: unsetLabel, on: 'On', off: 'Off', invalid: String(value) }}
    onChange={next => { if (next !== 'invalid') onChange(next === 'unset' ? null : next === 'on'); }} />;
}

export function EnumEditor({ value, onChange, options, disabled, describedBy, ariaLabel, labels, disabledOptions, displayEmpty, valueUnavailable }: {
  value: string; onChange: (v: string) => void; options: string[]; disabled?: boolean; ariaLabel?: string; describedBy?: string; labels?: Readonly<Record<string, string>>;
  disabledOptions?: readonly string[];
  displayEmpty?: boolean;
  /** Show the stored value without offering it as a menu item. */
  valueUnavailable?: boolean;
}) {
  return (
    <Select
      size="small"
      value={valueUnavailable ? '' : value}
      disabled={disabled}
      displayEmpty={valueUnavailable || displayEmpty}
      renderValue={valueUnavailable ? () => value : undefined}
      // MUI's SelectInput keyboard handler gates on readOnly, even when disabled.
      inputProps={{ 'aria-describedby': describedBy, readOnly: disabled, ...(ariaLabel ? { 'aria-label': ariaLabel } : {}) }}
      onChange={(e) => { if (!disabled && !disabledOptions?.includes(e.target.value)) onChange(e.target.value); }}
      sx={{
        fontSize: FS.label,
        ...NUMERIC_SX,
        height: 18,
        width: '100%',
        ...inspectorInputSx,
        '& .MuiSelect-select:focus-visible': { outline: `2px solid ${ACCENT}`, outlineOffset: -2 },
        '& .MuiSelect-select': { py: 0.25, px: 1 },
      }}
    >
      {options.map((opt) => (
        <MenuItem key={opt} value={opt} disabled={disabledOptions?.includes(opt)} sx={{ fontSize: FS.label }}>{labels?.[opt] ?? opt}</MenuItem>
      ))}
    </Select>
  );
}

// ── NumberOptionsEditor ──────────────────────────────────────────────────

/**
 * plan-2330 — the standard editor of a NUMBER field with a fixed option list
 * (`FieldDescriptor.options`, e.g. `SceneSettings.fixedTimeStepHz` 60/100/250/500/1000 Hz).
 * Field-neutral: a keyboard-operable select whose items read `<value> <unit>`
 * (inspector-editors 1, 11); it commits the NUMBER, never a string. A stored value
 * outside the list stays visible and selected until the user picks another
 * (inspector-editors 4); a non-finite value shows empty.
 */
export function NumberOptionsEditor({ value, onChange, options, unit, disabled, describedBy, ariaLabel }: {
  value: unknown;
  onChange: (v: number) => void;
  options: readonly number[];
  unit?: string;
  disabled?: boolean;
  ariaLabel?: string; describedBy?: string;
}) {
  const current = typeof value === 'number' && Number.isFinite(value) ? value : null;
  const choices = current === null || options.includes(current) ? options : [current, ...options];
  const label = (v: number): string => (unit ? `${v} ${unit}` : String(v));
  return (
    <Select
      size="small"
      value={current === null ? '' : String(current)}
      disabled={disabled}
      displayEmpty
      inputProps={ariaLabel ? { 'aria-label': ariaLabel, 'aria-describedby': describedBy } : { 'aria-describedby': describedBy }}
      renderValue={(v) => (v === '' ? '' : label(Number(v)))}
      onChange={(e) => {
        const next = Number(e.target.value);
        if (Number.isFinite(next) && options.includes(next)) onChange(next);
      }}
      sx={{
        fontSize: FS.label,
        ...NUMERIC_SX,
        height: 18,
        width: '100%',
        ...inspectorInputSx,
        '& .MuiSelect-select': { py: 0.25, px: 1 },
      }}
    >
      {choices.map((opt) => (
        <MenuItem key={opt} value={String(opt)} disabled={!options.includes(opt)} sx={{ fontSize: FS.label }}>
          {label(opt)}
        </MenuItem>
      ))}
    </Select>
  );
}

// ── StringEditor ─────────────────────────────────────────────────────────

interface StringEditorProps {
  value: string;
  onChange: (v: string) => void;
  disabled?: boolean;
  ariaLabel?: string; describedBy?: string;
  maxLength?: number;
  validate?: (value: string) => string | null;
  multiline?: boolean;
  /** Optional native, keyboard-operable suggestions; free text remains accepted. */
  suggestions?: readonly string[];
  /** Explicit forms keep a local draft and submit it through their own Apply action. */
  commitOn?: 'blur' | 'change';
  placeholder?: string;
}

export function StringEditor(props: StringEditorProps) {
  return <StringInput {...props} />;
}

/** Free text grows with its contents. Enter is text, Ctrl/Cmd+Enter commits. */
export function MultilineStringEditor(props: Omit<StringEditorProps, 'multiline' | 'suggestions' | 'commitOn'>) {
  return <StringInput {...props} multiline autoGrow />;
}

function StringInput({ value, onChange, disabled, describedBy, ariaLabel, maxLength, validate, multiline = false,
  suggestions, placeholder, commitOn = 'blur', autoGrow }: StringEditorProps & { autoGrow?: boolean }) {
  const [localValue, setLocalValue] = useState(value);
  const suggestionId = useId();
  const error = validate?.(localValue);

  // Re-sync when the external value changes from outside — a selection change
  // (the inspector keys sections by component TYPE, so the editor instance is
  // reused across nodes), undo/redo, a reset. Without it the field kept showing
  // the first node's text (every `Group` read "axis1") and a blur would have
  // WRITTEN that stale text into the newly selected node. Mid-typing this does
  // not fire: `value` only changes on commit.
  useEffect(() => {
    setLocalValue(value);
  }, [value]);

  const handleBlur = () => {
    if (commitOn === 'blur' && !disabled && !error && localValue !== value) onChange(localValue);
  };

  return (<>
    <TextField
      size="small"
      className="rv-string-editor"
      multiline={multiline}
      minRows={multiline ? 2 : undefined}
      {...(multiline && !autoGrow ? { maxRows: 8 } : {})}
      disabled={disabled}
      error={!!error}
      helperText={error || undefined}
      placeholder={placeholder}
      value={localValue}
      onChange={(e) => {
        const next = e.target.value; setLocalValue(next);
        if (commitOn === 'change' && !disabled && !validate?.(next)) onChange(next);
      }}
      onBlur={handleBlur}
      onKeyDown={(e) => {
        if (disabled || e.nativeEvent.isComposing) return;
        if (autoGrow && e.key === 'Escape' && localValue !== value) {
          e.preventDefault();
          e.stopPropagation();
          setLocalValue(value);
        } else if (e.key === 'Enter' && (!multiline || e.ctrlKey || e.metaKey)) {
          if (autoGrow) e.preventDefault();
          handleBlur();
        }
      }}
      slotProps={{
        input: { sx: { fontSize: FS.label, ...NUMERIC_SX, height: multiline ? 'auto' : 18,
          ...(autoGrow && { px: 1, py: 0.5, '& textarea': { overflowWrap: 'anywhere' } }) } },
        htmlInput: { 'aria-describedby': describedBy, 'aria-label': ariaLabel, maxLength, list: suggestions ? suggestionId : undefined },
        formHelperText: { role: 'alert' },
      }}
      sx={{
        width: '100%',
        '& .MuiOutlinedInput-root': inspectorInputSx,
      }}
    />
    {suggestions && <datalist id={suggestionId}>{suggestions.map(option => <option key={option} value={option} />)}</datalist>}
  </>);
}

// ── Vector3Editor ────────────────────────────────────────────────────────

// ── Axis colors ──────────────────────────────────────────────────────────

const AXIS_COLORS = { x: ERROR, y: SUCCESS, z: ACCENT } as const;

/**
 * DragLabel — Unity-style draggable axis label.
 * Click-drag horizontally on the label to scrub the numeric value.
 * Sensitivity scales with drag distance; holding Shift for fine control.
 */
function DragLabel({
  axis,
  value,
  onDrag,
  onDragEnd,
  disabled,
  step,
}: {
  axis: 'x' | 'y' | 'z';
  value: number;
  onDrag: (newValue: number) => void;
  onDragEnd: () => void;
  disabled?: boolean;
  step?: number;
}) {
  const dragRef = useRef<{ startX: number; startValue: number } | null>(null);

  const handlePointerDown = useCallback((e: React.PointerEvent) => {
    if (disabled) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = { startX: e.clientX, startValue: value };
  }, [value, disabled]);

  const handlePointerMove = useCallback((e: React.PointerEvent) => {
    if (disabled || !dragRef.current) return;
    const dx = e.clientX - dragRef.current.startX;
    const sensitivity = (step ?? 0.1) * (e.shiftKey ? 0.1 : 1);
    const newValue = +(dragRef.current.startValue + dx * sensitivity).toFixed(4);
    onDrag(newValue);
  }, [onDrag, disabled, step]);

  const handlePointerUp = useCallback((e: React.PointerEvent) => {
    if (!dragRef.current) return;
    e.currentTarget.releasePointerCapture(e.pointerId);
    dragRef.current = null;
    onDragEnd();
  }, [onDragEnd]);

  return (
    <Typography
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      sx={{
        fontSize: FS.micro,
        fontWeight: 600,
        color: AXIS_COLORS[axis],
        width: 10,
        textAlign: 'center',
        textTransform: 'uppercase',
        flexShrink: 0,
        cursor: disabled ? 'default' : 'ew-resize',
        userSelect: 'none',
        '&:hover': { opacity: 0.8 },
      }}
    >
      {axis}
    </Typography>
  );
}

// ── ColorEditor ──────────────────────────────────────────────────────────

/** Compact slider and decimal input; dragging only updates the local draft. */
export function CompactSliderEditor({ value, min, max, step, onChange, disabled, describedBy, ariaLabel }: {
  value: number;
  min?: number;
  max?: number;
  step?: number;
  onChange: (value: number) => void;
  disabled?: boolean;
  ariaLabel?: string; describedBy?: string;
}) {
  const [draft, setDraft] = useState(String(value));
  const dirty = useRef(false);
  useEffect(() => { setDraft(String(value)); dirty.current = false; }, [value]);
  const commitNumber = () => {
    if (disabled || !dirty.current) return;
    dirty.current = false;
    const next = parseDecimal(draft);
    if (next === null) setDraft(String(value));
    else {
      setDraft(String(next));
      if (next !== value) onChange(next);
    }
  };
  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, width: '100%', minWidth: 0 }}>
      <Slider size="small" value={parseDecimal(draft) ?? value} min={min} max={max} step={step}
        disabled={disabled} aria-label={ariaLabel} slotProps={{ input: { 'aria-describedby': describedBy } }}
        onChange={(_, next) => setDraft(String(next))}
        onChangeCommitted={(_, next) => {
          if (!disabled && typeof next === 'number') {
            setDraft(String(next));
            dirty.current = false;
            if (next !== value) onChange(next);
          }
        }}
        sx={{ flex: 1, minWidth: 0, mx: 0.5,
          '& .MuiSlider-thumb': { width: 10, height: 10 },
          '& .MuiSlider-track': { height: 2 },
          '& .MuiSlider-rail': { height: 2, opacity: 0.2 } }} />
      <DragNumberField describedBy={describedBy} compact value={draft} disabled={disabled} ariaLabel={`${ariaLabel ?? 'Slider'} value`}
        min={min ?? 0} max={max ?? 100} step={step ?? 1}
        onValueChange={(next) => { dirty.current = true; setDraft(next); }} onCommit={commitNumber}
        sx={{ width: 52, flexShrink: 0 }} />
    </Box>
  );
}

/**
 * A Unity Color `{r,g,b,a}` as a swatch with the browser's colour picker and
 * the hex value. The picker fires continuously while the user drags; the value
 * is written once, on the input's native `change` (picker closed / committed),
 * so a colour choice is ONE undoable edit. Alpha is preserved.
 */
export function ColorEditor({ value, onChange, disabled, describedBy, ariaLabel }: {
  value: { r: number; g: number; b: number; a?: number };
  onChange: (v: { r: number; g: number; b: number; a: number }) => void;
  disabled?: boolean;
  ariaLabel?: string; describedBy?: string;
}) {
  const hex = colorToHex(value);
  const [draft, setDraft] = useState(hex);
  const ref = useRef<HTMLInputElement | null>(null);
  const latest = useRef({ value, onChange });
  latest.current = { value, onChange };

  useEffect(() => { setDraft(hex); }, [hex]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const commit = () => {
      const next = hexToColor(el.value, latest.current.value);
      if (next && el.value.toLowerCase() !== colorToHex(latest.current.value)) latest.current.onChange(next);
    };
    el.addEventListener('change', commit);
    return () => el.removeEventListener('change', commit);
  }, []);

  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, width: '100%' }}>
      <Box
        component="input"
        type="color"
        ref={ref}
        aria-describedby={describedBy} aria-label={ariaLabel ?? 'Colour'}
        value={draft}
        disabled={disabled}
        onChange={(e: React.ChangeEvent<HTMLInputElement>) => setDraft(e.target.value)}
        sx={{
          width: 36, height: 18, p: 0, border: `1px solid ${DIVIDER}`, borderRadius: 0.5,
          bgcolor: 'transparent', cursor: disabled ? 'default' : 'pointer',
          '&::-webkit-color-swatch-wrapper': { p: 0.125 },
          '&::-webkit-color-swatch': { border: 'none', borderRadius: 0.5 },
        }}
      />
      <Typography component="span" sx={{ fontSize: FS.label, ...CODE_SX, color: INK_LOW }}>
        {draft.toUpperCase()}
      </Typography>
    </Box>
  );
}

type VectorEditorProps<V> = Pick<FieldEditorProps, 'describedBy' | 'min' | 'max' | 'step' | 'onError'> & {
  value: V;
  onChange: (value: V) => void;
  disabled?: boolean;
  ariaLabel?: string;
};

export function Vector3Editor({ value, onChange, describedBy, min, max, step, disabled, ariaLabel, onError }: VectorEditorProps<{ x: number; y: number; z: number }>) {
  const [local, setLocal] = useState({ x: String(value.x), y: String(value.y), z: String(value.z) });
  const dirty = useRef(new Set<'x' | 'y' | 'z'>());
  const outside = (draft: string) => {
    const n = parseDecimal(draft);
    return n !== null && clampToRange(n, min, max) !== n;
  };

  // Re-sync local strings whenever the external `value` changes — covers
  // Reset-to-zero, gizmo drag, undo/redo, and any other path that mutates
  // the underlying node from outside the input. We compare primitives in
  // deps so the effect skips frames where `value` reference changes but
  // numbers stay identical (the parent's polling tick triggers a fresh
  // object each 200ms). Mid-typing this effect doesn't fire because the
  // numeric `value` only updates on blur/drag.
  useEffect(() => {
    setLocal({ x: String(value.x), y: String(value.y), z: String(value.z) });
    dirty.current.clear();
  }, [value.x, value.y, value.z]);

  const handleBlur = (axis: 'x' | 'y' | 'z') => {
    // Opening or leaving a stored out-of-range value never normalizes it.
    if (disabled || !dirty.current.has(axis)) return;
    const parsed = parseDecimal(local[axis]);
    if (outside(local[axis])) {
      onError?.(`Range ${formatRangeHint(min, max)}`);
      return;
    }
    dirty.current.delete(axis);
    onError?.(null);
    const next = parsed ?? value[axis];
    setLocal((prev) => ({ ...prev, [axis]: String(next) }));
    if (next !== value[axis]) onChange({ ...value, [axis]: next });
  };

  const handleDrag = useCallback((axis: 'x' | 'y' | 'z', newValue: number) => {
    if (disabled || !Number.isFinite(newValue)) return;
    const next = clampToRange(newValue, min, max);
    setLocal((prev) => ({ ...prev, [axis]: String(next) }));
    if (next !== value[axis]) onChange({ ...value, [axis]: next });
  }, [onChange, value, min, max, disabled]);

  const handleDragEnd = useCallback(() => {
    // Sync local display with current value after drag completes
    setLocal({ x: String(value.x), y: String(value.y), z: String(value.z) });
  }, [value]);

  const axisStyle = {
    width: '100%',
    '& .MuiOutlinedInput-root': {
      ...inspectorInputSx,
      '&.Mui-error fieldset': { borderColor: 'error.main' },
    },
    // Tighten MUI's default 14px horizontal input padding so the three axis
    // cells stay compact in the narrow field column (0.625 × 8 = 5px).
    '& .MuiOutlinedInput-input': { px: 0.625 },
  };

  return (
    <Box sx={{ display: 'flex', gap: 0.25, width: '100%' }}>
      {(['x', 'y', 'z'] as const).map((axis) => (
        <Box key={axis} sx={{ flex: 1, minWidth: 0, display: 'flex', alignItems: 'center', gap: 0.125 }}>
          <DragLabel
            axis={axis}
            value={value[axis]}
            onDrag={(v) => handleDrag(axis, v)}
            onDragEnd={handleDragEnd}
            disabled={disabled} step={step}
          />
          <TextField
            size="small"
            type="text"
            value={local[axis]}
            disabled={disabled}
            error={isInvalidDecimalDraft(local[axis]) || outside(local[axis])}
            onChange={(e) => { dirty.current.add(axis); setLocal((prev) => ({ ...prev, [axis]: e.target.value })); }}
            onBlur={() => handleBlur(axis)}
            onKeyDown={(e) => { if (e.key === 'Enter') handleBlur(axis); }}
            slotProps={{
              input: { sx: { fontSize: FS.micro, ...NUMERIC_SX, height: 18 } },
              htmlInput: { min, max, step, 'aria-describedby': describedBy, inputMode: 'decimal', 'aria-label': ariaLabel ? `${ariaLabel} ${axis}` : `${axis} value` },
            }}
            sx={axisStyle}
          />
        </Box>
      ))}
    </Box>
  );
}

// ── Vector2Editor ────────────────────────────────────────────────────────

/**
 * plan-2333: a declared `Vector2` field (`{x, y}`, e.g. a UV tiling or a UV offset) —
 * two standard number editors side by side, each carrying the field's bounds and step
 * (contract-inspector-editors 1, 4). One commit per component edit (blur / Enter / end
 * of a drag), never per keystroke: a commit re-configures the component.
 */
export function Vector2Editor({ value, onChange, min, max, step, disabled, describedBy, ariaLabel, onError = () => {} }: VectorEditorProps<{ x: number; y: number }>) {
  const x = Number.isFinite(value?.x) ? value.x : 0;
  const y = Number.isFinite(value?.y) ? value.y : 0;
  const label = ariaLabel ?? 'Vector2';
  return (
    <Box sx={{ display: 'flex', gap: 0.5, width: '100%', minWidth: 0 }}>
      {(['x', 'y'] as const).map((axis) => (
        <Box key={axis} sx={{ flex: 1, display: 'flex', alignItems: 'center', gap: 0.25, minWidth: 0 }}>
          <Typography component="span" aria-hidden
            sx={{ fontSize: FS.micro, ...NUMERIC_SX, color: AXIS_COLORS[axis], flexShrink: 0 }}>
            {axis}
          </Typography>
          <NumberEditor describedBy={describedBy}
            onError={onError}
            value={axis === 'x' ? x : y}
            onChange={(v) => onChange(axis === 'x' ? { x: v, y } : { x, y: v })}
            min={min} max={max} step={step} liveCommit={false}
            disabled={disabled} ariaLabel={`${label} ${axis}`}
          />
        </Box>
      ))}
    </Box>
  );
}

// ── flattenObjectFields ──────────────────────────────────────────────────

/** Flatten an object/array value into a list of { key, value } pairs for inline display as regular rows. */
export function flattenObjectFields(value: Record<string, unknown> | unknown[], prefix = ''): Array<{ key: string; value: unknown }> {
  if (Array.isArray(value)) {
    if (value.length === 0) return [];
    return value.flatMap((item, i) => {
      if (typeof item === 'object' && item !== null) {
        return Object.entries(item as Record<string, unknown>).map(([k, v]) => ({
          key: `${prefix}[${i}].${k}`,
          value: v,
        }));
      }
      return [{ key: `${prefix}[${i}]`, value: item }];
    });
  }
  return Object.entries(value)
    .filter(([, v]) => v !== null && v !== undefined)
    .map(([k, v]) => ({ key: prefix ? `${prefix}.${k}` : k, value: v }));
}

// ── SubFieldRow ──────────────────────────────────────────────────────────

/** Compact sub-field row for expanded object/array editing. */
export function SubFieldRow({ label, value, onChange, describedBy }: { describedBy?: string;
  label: string; value: unknown; onChange: (v: unknown) => void;
}) {
  const isBool = typeof value === 'boolean';
  return (
    <InspectorRow
      label={label}
      labelTitle={label}
      labelColor="text.disabled"
      dense
      minHeight={22}
      py={0.125}
      alignField="stretch"
    >
      {isBool ? (
        <BooleanEditor describedBy={describedBy} value={value} onChange={(v) => onChange(v)} />
      ) : typeof value === 'number' ? (
        <NumberEditor describedBy={describedBy} value={value} onChange={(v) => onChange(v)} />
      ) : (
        <StringEditor describedBy={describedBy} value={String(value ?? '')} onChange={(v) => onChange(v)} />
      )}
    </InspectorRow>
  );
}

// ── ObjectEditor ─────────────────────────────────────────────────────────

/** Editable object/array field — always expanded with inline sub-fields. */
export function ObjectEditor({ value, onChange, describedBy }: { describedBy?: string;
  value: Record<string, unknown> | unknown[];
  onChange: (v: unknown) => void;
}) {
  // Empty arrays — just show []
  if (Array.isArray(value) && value.length === 0) {
    return <Typography sx={{ fontSize: FS.micro, ...CODE_SX, color: 'text.disabled' }}>[ ]</Typography>;
  }

  if (Array.isArray(value)) {
    return (
      <Box className="rv-inspector-object" sx={{ width: '100%', pl: `var(--rv-inspector-object-padding, ${INSPECTOR_ROW_GAP}px)`, borderLeft: `var(--rv-inspector-object-border, 1px solid ${DIVIDER})` }}>
        {value.map((item, i) => (
          <Box key={i}>
            {typeof item === 'object' && item !== null ? (
              Object.entries(item as Record<string, unknown>).map(([k, v]) => (
                <SubFieldRow describedBy={describedBy} key={k} label={`[${i}].${k}`} value={v}
                  onChange={(nv) => {
                    const arr = [...value];
                    arr[i] = { ...(arr[i] as Record<string, unknown>), [k]: nv };
                    onChange(arr);
                  }}
                />
              ))
            ) : (
              <SubFieldRow describedBy={describedBy} label={`[${i}]`} value={item}
                onChange={(nv) => { const arr = [...value]; arr[i] = nv; onChange(arr); }}
              />
            )}
          </Box>
        ))}
      </Box>
    );
  }

  // Object — always expanded, sub-fields inline
  const entries = Object.entries(value);
  return (
    <Box className="rv-inspector-object" sx={{ width: '100%', pl: `var(--rv-inspector-object-padding, ${INSPECTOR_ROW_GAP}px)`, borderLeft: `var(--rv-inspector-object-border, 1px solid ${DIVIDER})` }}>
      {entries.map(([k, v]) => (
        <SubFieldRow describedBy={describedBy} key={k} label={k} value={v}
          onChange={(nv) => onChange({ ...value, [k]: nv })}
        />
      ))}
    </Box>
  );
}

// ── FieldEditor (dispatcher) ─────────────────────────────────────────────

export function FieldEditor({ value, onChange, fieldType, fieldName, editable, unit, options, valueUnavailable, enumList, min, max, step, integer, numberOptions, validate, maxLength, unsetValue, unsetLabel, describedBy, onError }: FieldEditorProps) {
  const input = { describedBy, ariaLabel: fieldName, onChange };
  const control = { ...input, disabled: editable === false };
  const range = { ...control, min, max, step };
  switch (fieldType) {
    case 'enum-list':
      return enumList && editable ? <LazyPanelBoundary label={fieldName}>
        <EnumListEditor {...enumList} label={fieldName} value={value} describedBy={describedBy} />
      </LazyPanelBoundary> : null;
    case 'boolean':
      if (unsetLabel !== undefined) return <OptionalBooleanEditor {...control} value={value} unsetLabel={unsetLabel} />;
      return <BooleanEditor {...input} value={value as boolean} />;
    case 'number':
      if (numberOptions?.length) {
        return <NumberOptionsEditor {...control} value={value} options={numberOptions} unit={unit} />;
      }
      return <NumberEditor {...range} value={value as number} unit={unit} integer={integer}
        validate={validate} unsetValue={unsetValue} unsetLabel={unsetLabel}
        onUnset={unsetValue === null ? () => { if (!validate?.(null)) onChange(null); } : undefined} />;
    case 'enum': {
      const current = String(value);
      const choices = options ?? ENUM_FIELDS[fieldName] ?? ENUM_FIELDS.Direction;
      // Preserve unknown legacy choices. Locked values are display-only.
      return <EnumEditor {...input} value={current} valueUnavailable={valueUnavailable}
        options={valueUnavailable || choices.includes(current) ? choices : [current, ...choices]} />;
    }
    case 'color':
      return <ColorEditor {...input} value={value as { r: number; g: number; b: number; a?: number }} disabled={!editable} />;
    case 'hex-color':
      return <LazyPanelBoundary label={fieldName}><HexColorEditor {...input} value={String(value ?? '')} disabled={!editable} /></LazyPanelBoundary>;
    case 'vector3':
      return <Vector3Editor {...range} onError={onError} value={value as { x: number; y: number; z: number }} />;
    case 'vector2':
      return <Vector2Editor {...range} onError={onError} value={value as { x: number; y: number }} />;
    case 'object':
      // Editable objects use inline sub-field editors
      return editable
        ? <ObjectEditor describedBy={describedBy} value={value as Record<string, unknown> | unknown[]} onChange={onChange} />
        : null; // Read-only objects are flattened into regular FieldRows by ComponentSection
    case 'multiline-string':
      return <MultilineStringEditor {...control} validate={validate} maxLength={maxLength} value={String(value ?? '')}
        placeholder={unsetValue === '' ? unsetValueLabel(unsetValue) : undefined} />;
    case 'string':
    default:
      return <StringEditor {...control} validate={validate} maxLength={maxLength} value={String(value ?? '')}
        placeholder={unsetValue === '' ? unsetValueLabel(unsetValue) : undefined} />;
  }
}
