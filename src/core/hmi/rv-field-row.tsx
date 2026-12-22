// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-field-row.tsx — Single field row for the Property Inspector.
 *
 * Renders a field name, override indicator, and either an editor widget,
 * a reference badge, or a read-only display value.
 */

import { Suspense, useCallback, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react';
import {
  Box,
  Button,
  Typography,
  IconButton,
  Tooltip,
} from '@mui/material';
import { Circle, Link as LinkIcon, LinkOff, WarningAmber } from '@mui/icons-material';
import { CAD_LIVE_DRIVE_FIELDS } from '../editor/rv-asset-ops';
import type { RVViewer } from '../rv-viewer';
import type { SignalStore } from '../engine/rv-signal-store';
import type { FieldDescriptor } from '../engine/rv-component-registry';
import { enumGateRefusal, isFieldDisplayReadonly } from '../engine/rv-component-registry';
import { LazyFieldTooltip } from './LazyFieldTooltip';
import {
  inferFieldType,
  isComponentRef,
  isStoredAddressRecord,
  isScriptableObject,
  formatDisplayValue,
  displayUnit,
  type FieldStatus,
} from './rv-inspector-helpers';
import { getActivePersistenceTarget, getActiveEditTarget, subscribeEditTarget, getEditTargetVersion } from './rv-edit-target';
import { geometryRecipeRefusal } from '../editor/rv-geometry-recipe';
import { FieldEditor, NumberEditor } from './rv-field-editors';
import { ReferenceDisplay, ScriptableObjectDisplay } from './rv-reference-display';
import { fieldDisplayLabel } from './rv-field-label';
import { FieldMessage } from './rv-inspector-hint';
import { InspectorRow } from './rv-inspector-row';
import { NUMERIC_SX, ACCENT, ERROR, FS, ICON_SIZE, INK_LOW } from './shared-sx';
import type { FieldEditState } from './rv-extras-editor';
import { getAiTouchMs, useAiTouch, useButtonSimState, type AiTouchView, type ButtonSimPhase } from './button-sim-state';
import { aiSimPhaseSx, aiTouchSx } from './rv-command-view';
import { fieldRowActionsFor, fieldRowDecorationFor } from './rv-field-row-actions';
const HIT_MIN = 24;

// ── Editability decision (pure, React-free → unit-testable) ─────────────────

/**
 * Decide whether a field row exposes an editor.
 * A field is editable only when it is a CONSUMED schema field, is not a
 * structural reference, and its schema descriptor does not mark it read-only for
 * display (`readonly:true` OR `scope:'des'` — DES-only config is never editable).
 *
 * plan-325: SIGNAL references (`isSignalRefType`) are the one reference kind
 * that IS editable — as Unlink/Change through the SignalSlotRow binding path,
 * never through a value editor. Pass `isSignalRef` to open the gate for them;
 * sensor/drive/other structural references stay read-only.
 *
 * A `deprecated` field is never editable either: it only reaches a row when the
 * document carries a value, and the row exists to EXPLAIN that value, not to
 * invite the user to tune a field nothing reads. This is display only — the
 * overlay/MCP write guards read `isFieldDisplayReadonly`, so a migration tool
 * can still clear the value.
 */
export function isFieldEditable(
  status: FieldStatus,
  isReference: boolean,
  descriptor?: FieldDescriptor,
  isSignalRef = false,
): boolean {
  return status === 'consumed'
    && (!isReference || isSignalRef)
    && descriptor?.deprecated !== true
    && !isFieldDisplayReadonly(descriptor);
}

// ── FieldRow ──────────────────────────────────────────────────────────────

export interface FieldRowProps {
  ruleCheck?: import('./rv-inspector-rules').InspectorRuleCheck;
  validate?: (value: unknown) => string | null;
  /** Custom value editor for editable rows outside confirmation/applying states. */
  valueEditor?: ReactNode | ((commit: FieldRowProps['onEdit']) => ReactNode);
  fieldName: string;
  value: unknown;
  status: FieldStatus;
  isOverridden: boolean;
  onEdit: (value: unknown, awaitCompletion?: boolean) => unknown;
  onReset: () => void;
  viewer: RVViewer | null;
  signalStore: SignalStore | null;
  /** Schema descriptor for this field — supplies the optional `readonly` flag.
   *  Looked up and passed by the caller (rv-component-section). */
  descriptor?: FieldDescriptor;
  /** Optional unit suffix for numeric fields (e.g. "mm", "mm/s"). Rendered inside
   *  the number input (right) when editable, or after the value when read-only. */
  unit?: string;
  /** Registry path of the node carrying this field — a reference resolves relative to its asset (plan-757 F7). */
  nodePath?: string;
  /**
   * plan-512 F8: this number field is the scale field of a bound slot and the
   * unit logic has something to say about it (auto / manual / conflict /
   * mismatch / unknown / not-effective / not-applied). Rendered as a badge
   * after the label; it coexists with the override dot in the gutter (a manual
   * value IS an override). Absent → today's rendering, unchanged.
   */
  derived?: FieldRowDerived;
  /**
   * Choreography key of this row ({@link inspectorFieldKey}). Set → the row is
   * addressable as `data-rv-button-id`, so an MCP field write hovers/presses it
   * like a button and leaves the AI afterglow on it. Absent → no AI visuals.
   */
  aiKey?: string;
  /**
   * Concrete component key of the section (`Source`, `Drive_1`). Set → plugin field-row
   * actions (`rv-field-row-actions.ts`, e.g. "Show in planning window") may add a control
   * to the row's trailing slot. Absent → no actions.
   */
  componentType?: string;
  /** Variant apply/refusal state for this exact row. */
  editState?: FieldEditState;
  onConfirmEdit?: () => void;
  onCancelEdit?: () => void;
  /** Base reset is unavailable while edits persist to a variant. */
  resetDisabled?: boolean;
}

/** Row sx for the AI choreography: hover/press while the write is on its way, then the afterglow. */
export function fieldRowAiSx(phase: ButtonSimPhase | null, touch: AiTouchView): Record<string, unknown> {
  return phase === 'hover' || phase === 'pressed' ? aiSimPhaseSx(phase) : aiTouchSx(touch, getAiTouchMs());
}

/** The unit badge of a scale field (plan-512) — status kind, tooltip, reset action. */
export interface FieldRowDerived {
  status: { kind: 'auto' | 'manual' | 'conflict' | 'mismatch' | 'unknown' | 'not-effective' | 'not-applied' };
  tooltip: string;
  onResetToAuto?: () => void;
}

function UnitScaleBadge({ fieldName, derived }: { fieldName: string; derived: FieldRowDerived }) {
  const kind = derived.status.kind;
  const icon = kind === 'auto'
    ? <LinkIcon sx={{ fontSize: ICON_SIZE.sm }} />
    : kind === 'manual'
      ? <LinkOff sx={{ fontSize: ICON_SIZE.sm }} />
      : <WarningAmber sx={{ fontSize: ICON_SIZE.sm }} />;
  const color = kind === 'auto' ? 'info.main' : 'warning.main';
  const common = {
    'data-testid': 'unit-scale-badge',
    'data-unit-status': kind,
    title: derived.tooltip,
    'aria-label': `${fieldName} unit scale: ${kind}`,
  };
  if (kind === 'manual' && derived.onResetToAuto) {
    const reset = derived.onResetToAuto;
    return (
      <IconButton
        {...common}
        size="small"
        onClick={(e) => { e.stopPropagation(); reset(); }}
        sx={{ ml: 0.5, width: HIT_MIN, height: HIT_MIN, p: 0, color }}
      >
        {icon}
      </IconButton>
    );
  }
  return (
    <Box component="span" {...common} sx={{ ml: 0.5, display: 'inline-flex', alignItems: 'center', verticalAlign: 'middle', color }}>
      {icon}
    </Box>
  );
}

/** Shared override affordance for ordinary fields and the standard reference row. */
export function FieldOverrideDot({ fieldName, onReset, disabled = false, disabledReason }: {
  fieldName: string; onReset: () => void; disabled?: boolean; disabledReason?: string;
}) {
  const button = <IconButton size="small" disabled={disabled}
    onClick={disabled ? undefined : event => { event.stopPropagation(); onReset(); }}
    sx={{ width: HIT_MIN, height: HIT_MIN, p: 0, color: ACCENT }}
    title={disabled ? undefined : 'Reset to default'} aria-label={`reset ${fieldName} to default`}>
    <Circle sx={{ fontSize: ICON_SIZE.dot }} />
  </IconButton>;
  return disabled ? <Tooltip title={disabledReason ?? 'Switch to Base to reset base values'}><span>{button}</span></Tooltip> : button;
}

export function FieldRow({ fieldName, value, status, isOverridden, onEdit, onReset, viewer, signalStore, descriptor, unit, nodePath, derived, aiKey, componentType, editState, onConfirmEdit, onCancelEdit, resetDisabled = false, valueEditor, validate, ruleCheck }: FieldRowProps) {
  useSyncExternalStore(subscribeEditTarget, getEditTargetVersion);
  const recipeRefusal = nodePath && componentType
    ? geometryRecipeRefusal(viewer, getActiveEditTarget().assetDocument ?? null, nodePath, componentType, fieldName) : null;
  resetDisabled ||= !!recipeRefusal;
  const aiPhase = useButtonSimState(aiKey ?? '');
  const aiTouch = useAiTouch(aiKey ?? '');
  const actionCtx = componentType ? { viewer, nodePath, componentType, fieldName } : null;
  const rowActions = actionCtx ? fieldRowActionsFor(actionCtx) : [];
  const actionIds = JSON.stringify(rowActions.map((action) => action.id));
  const valueActions = useMemo(
    () => componentType ? fieldRowActionsFor({ viewer, nodePath, componentType, fieldName }) : [],
    [actionIds, viewer, nodePath, componentType, fieldName],
  );
  const subscribeValue = useCallback((listener: () => void) => {
    const removers = valueActions.map((action) => action.subscribeValue?.(listener));
    return () => removers.forEach((remove) => remove?.());
  }, [valueActions]);
  // The snapshot must retain the parent's value when an action stops supplying
  // an override, even after this render selects a different effective value.
  const authoredValue = value;
  const effectiveValue = useSyncExternalStore(
    subscribeValue,
    () => {
      if (actionCtx) for (const action of rowActions) {
        const next = action.readValue?.(actionCtx);
        if (next !== undefined) return next;
      }
      return authoredValue;
    },
  );
  value = effectiveValue;
  const [ruleMessage, setRuleMessage] = useState<string | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);
  useEffect(() => { setRuleMessage(null); setWarnings([]); }, [nodePath, componentType, fieldName]);
  const warningIds = warnings.map((_, index) => `rv-warning-${encodeURIComponent(JSON.stringify([nodePath, componentType, fieldName, index]))}`);
  const describedBy = warningIds.join(' ') || undefined;
  const commit = (next: unknown, ...args: [awaitCompletion?: boolean]) => {
    const refusal = ruleCheck?.refusal(next) ?? (valueEditor === undefined ? validate?.(next) : null);
    // Loading and failure messages are derived from pending, never retained as a rejection.
    setRuleMessage(ruleCheck?.pending ? null : refusal ?? null);
    setWarnings(ruleCheck?.warnings(next) ?? []);
    if (!refusal) return onEdit(next, ...args);
    return { ok: false, reason: refusal };
  };
  const rowDecoration = actionCtx ? fieldRowDecorationFor(actionCtx, rowActions) : undefined;
  const trailing = rowActions.length > 0 ? (
    <Suspense fallback={null}>
      {rowActions.map((a) => (
        <a.component key={a.id} viewer={viewer} nodePath={nodePath} componentType={componentType!} fieldName={fieldName} />
      ))}
    </Suspense>
  ) : undefined;
  // The schema knows the type; the value-based guess is only for fields the
  // schema does not describe. Before this, every enum outside the small
  // name-keyed ENUM_FIELDS list (RibbonRoller.Axis, RibbonSide, SpinMode, ...)
  // rendered as a free text box although rv-odt.json declares its choices.
  // Optional booleans opt in through metadata, independently of the stored value.
  const unsetLabel = descriptor?.type === 'number' || (descriptor?.type === 'boolean' && descriptor.default === undefined) ? descriptor.unsetLabel : undefined;
  const gates = descriptor?.enumGates;
  const schemaEnum = descriptor?.type === 'enum' && descriptor.enumMap
    ? Object.keys(descriptor.enumMap) : undefined;
  // Filter in the lazy inspector row. Keep the stored value separate from the
  // available choices so opening a document never rewrites a locked value.
  const choices = gates && schemaEnum ? schemaEnum.filter(v => !enumGateRefusal(gates, v)) : schemaEnum;
  // plan-2333: a declared Vector2 keeps its two-number editor also without a value.
  // plan-2330: a number with a declared option list keeps its choice also without a value.
  const fieldType = descriptor?.enumItems ? 'enum-list'
    : schemaEnum ? 'enum' : descriptor?.type === 'boolean' ? 'boolean'
    : descriptor?.type === 'string' && descriptor.format === 'hex-color' ? 'hex-color'
    : descriptor?.type === 'string' && descriptor.format === 'multiline' ? 'multiline-string'
    : descriptor?.type === 'number' ? 'number'
    : descriptor?.type === 'vector2' ? 'vector2'
    : descriptor?.type === 'vector3' && value == null && descriptor.default != null ? 'vector3' : inferFieldType(fieldName, value);
  // plan-2330 (inspector-editors 11): every choice of a number-options field is labelled
  // with its unit, also where the caller passed none - the schema descriptor knows it.
  const choiceUnit = unit ?? (descriptor?.unit ? displayUnit(descriptor.unit) : undefined);
  const isReference = fieldType === 'reference' || fieldType === 'scriptableobject';
  // References are always read-only (structural links, not user-editable values);
  // a readonly schema descriptor also forces read-only display.
  const isEditable = !recipeRefusal && isFieldEditable(status, isReference, descriptor);
  // DES-only config: shown read-only with a "(DES)" tag so the user knows the
  // value is consumed by the discrete-event scheduler, not the live view.
  const isDes = descriptor?.scope === 'des';
  // Deprecated config: the field survives in the schema so an older document
  // still loads, but nothing reads it. It only reaches a row at all when the
  // document carries a value (see `isDeprecatedFieldHidden`), and then the tag
  // is the whole point — it explains why the value is ignored.
  const isDeprecated = descriptor?.deprecated === true;

  // The editable object expander still spans the full field width; the (now
  // compact) Vector3 editor fits the capped field column and right-aligns with
  // the other input fields.
  const fullWidthField = (fieldType === 'object' || fieldType === 'enum-list') && isEditable;

  const node = nodePath ? viewer?.registry?.getNode(nodePath) : undefined;
  const rv = node?.userData?.realvirtual;
  const enumList = descriptor?.enumItems && isEditable && valueEditor === undefined ? enumListProps(descriptor.enumItems) : undefined;

  function enumListProps(items: NonNullable<FieldDescriptor['enumItems']>) {
    const target = getActiveEditTarget();
    const documentKey = target.documentKey ?? target;
    const openId = viewer?.documentOpenId;
    const address = node && viewer?.registry?.getAddressForNode(node);
    const hadComponent = componentType && rv?.[componentType] != null;
    function targetRefusal() {
      const active = getActiveEditTarget();
      if ((active.documentKey ?? active) !== documentKey || viewer?.documentOpenId !== openId
        || ((viewer || active.documentKey) && !active.available)) {
        return 'The original document is unavailable.';
      }
      if (viewer && nodePath && componentType) {
        const current = viewer.registry?.getNode(nodePath);
        if (!current || current !== node || (address != null && viewer.registry?.getAddressForNode(current) !== address)
          || (hadComponent && current.userData.realvirtual?.[componentType] == null)) {
          return 'The original component is unavailable.';
        }
      }
    }
    return {
      ...items, viewer, documentKey,
      fieldKey: JSON.stringify([openId, address ?? nodePath, node?.uuid, componentType, fieldName]),
      confirmation: editState?.kind === 'confirm' ? (discard: () => void, candidate: string) =>
        confirmEditor(() => {
          const reason = targetRefusal();
          if (reason || candidate === JSON.stringify(value ?? null) || candidate !== JSON.stringify(editState.value)) {
            setRuleMessage(reason ?? 'The original draft is unavailable.');
            return;
          }
          onConfirmEdit?.();
        }, discard) : undefined,
      onChange(next: string[]) {
        const reason = targetRefusal();
        if (reason) throw new Error(reason);
        return commit(next, true);
      },
    };
  }
  const cadJoint = rv?.CadLiveLink?.Role === 'joint' || rv?.SolidCraftLink?.Role === 'joint' || rv?.CADLink?.SolidCraft?.Role === 'joint';
  const fromCad = componentType === 'Drive' && cadJoint && (CAD_LIVE_DRIVE_FIELDS as readonly string[]).includes(fieldName);
  const labelNode = (
    <>
      {descriptor?.label ?? fieldDisplayLabel(fieldName)}
      {fromCad && <Typography component="span" variant="caption" color="text.secondary" data-testid="cad-live-origin"> from CAD</Typography>}
      {derived && <UnitScaleBadge fieldName={fieldName} derived={derived} />}
      {isDes && (
        <Box
          component="span"
          sx={{ ml: 0.5, fontSize: FS.label, color: INK_LOW, fontStyle: 'italic' }}
        >
          (DES)
        </Box>
      )}
      {isDeprecated && (
        <Box
          component="span"
          sx={{ ml: 0.5, fontSize: FS.label, color: INK_LOW, fontStyle: 'italic' }}
        >
          (deprecated)
        </Box>
      )}
    </>
  );

  const shared = editState?.kind === 'error' && editState.code === 'shared-field';
  const [confirmBase, setConfirmBase] = useState(false);
  const [editorRevision, setEditorRevision] = useState(0);
  const deferNumber = getActivePersistenceTarget() === 'variant' && (viewer?.simTime ?? 0) > 0;
  // Explicitly labelled absent-value choices (e.g. Unlimited) work before rules load.
  // Other sentinels keep their existing rule metadata display; null is not a stored sentinel.
  const numberUnsetValue = descriptor?.type === 'number' && unsetLabel !== undefined ? descriptor.unsetValue : undefined;
  const editorUnsetValue = ruleCheck?.unsetValue ?? numberUnsetValue;
  const editorValue = !enumList && editState?.kind === 'confirm' ? editState.value
    : value == null && numberUnsetValue !== undefined ? numberUnsetValue
    : (fieldType === 'hex-color' || fieldType === 'multiline-string') && value == null ? descriptor?.default ?? ''
    : descriptor?.type === 'boolean' && value == null && unsetLabel === undefined ? descriptor.default ?? false
    : descriptor?.type === 'vector2' && value == null ? descriptor.default ?? { x: 0, y: 0 }
    : descriptor?.type === 'vector3' && value == null && descriptor.default != null ? descriptor.default : value;
  function confirmEditor(onConfirmEdit: FieldRowProps['onConfirmEdit'], discard?: () => void) {
    return editState?.kind === 'confirm' ? (
      <Box role="alertdialog" aria-label={`Apply ${fieldName}`} sx={{ width: '100%' }}>
        <Typography sx={{ fontSize: FS.micro, color: INK_LOW }}>Applying this value resets the simulation to t = 0.</Typography>
        <Box sx={{ display: 'flex', gap: 0.5, mt: 0.25 }}>
          <Button size="small" onClick={onConfirmEdit} sx={{ minHeight: 24, px: 0.5, fontSize: FS.micro, textTransform: 'none' }}>Apply and reset</Button>
          <Button size="small" autoFocus onClick={() => { discard?.(); setEditorRevision(r => r + 1); onCancelEdit?.(); }} sx={{ minHeight: 24, px: 0.5, fontSize: FS.micro, textTransform: 'none' }}>Cancel</Button>
        </Box>
      </Box>
    ) : null;
  }
  const switchBase = async () => {
    const plugin = viewer?.getPlugin('variants') as { commandRuntime(): Promise<{ activate(id: null): Promise<unknown> }> } | undefined;
    await (await plugin?.commandRuntime())?.activate(null);
    setConfirmBase(false);
  };

  return (
    <>
    <InspectorRow
      label={<LazyFieldTooltip {...{ fieldName, componentType, status, isOverridden, isReference, isDeprecated, isDes, unit }} reason={recipeRefusal?.reason}>{labelNode}</LazyFieldTooltip>}
      dataAttrs={aiKey ? { 'data-rv-button-id': aiKey, ...(aiPhase ? { 'data-rv-sim-phase': aiPhase } : {}) } : undefined}
      sx={{
        ...(aiKey ? fieldRowAiSx(aiPhase, aiTouch) : {}),
        ...(rowDecoration ?? {}),
        ...(fullWidthField ? {
          '& > .rv-inspector-field': { gridColumn: 'var(--rv-inspector-object-column, 3)' },
        } : {}),
      }}
      // plan-2477: vector rows draw no unit, so the label's native title names it for every row with one.
      labelTitle={unit ? `${fieldName} [${unit}]` : fieldName}
      labelColor={isEditable || isReference ? 'text.primary' : INK_LOW}
      fullWidthField={fullWidthField}
      wideField={fieldType === 'string' || fieldType === 'multiline-string'}
      trailing={trailing}
      alignField={isReference ? 'end' : 'stretch'}
      opacity={isEditable || isReference ? 1 : (status === 'consumed' ? 1 : 0.5)}
      dot={isOverridden ? <FieldOverrideDot fieldName={fieldName} onReset={onReset}
        disabled={resetDisabled} disabledReason={recipeRefusal?.reason} /> : undefined}
    >
      {editState?.kind === 'applying' ? (
        <Typography data-testid="variant-field-applying" sx={{ fontSize: FS.label, color: INK_LOW }}>
          Applying…
        </Typography>
      ) : !enumList && (isComponentRef(value) || isStoredAddressRecord(value)) ? (
        <ReferenceDisplay
          value={value as { type: string; path?: string; address?: string; unresolvedPath?: string; componentType: string }}
          viewer={viewer} signalStore={signalStore} ownerPath={nodePath}
        />
      ) : !enumList && isScriptableObject(value) ? (
        <ScriptableObjectDisplay value={value as Record<string, unknown>} />
      ) : isEditable ? (
        <Box sx={{ width: '100%', minWidth: 0 }}>
          {valueEditor !== undefined ? (typeof valueEditor === 'function' ? valueEditor(commit) : valueEditor) : fieldType === 'number' && !descriptor?.options?.length && (deferNumber || editState?.kind === 'confirm') ? <NumberEditor
            key={`${editorRevision}:${editState?.revision ?? 0}`}
            value={editorValue as number} onChange={commit} liveCommit={false} ariaLabel={fieldName}
            describedBy={describedBy} unsetValue={editorUnsetValue} unsetLabel={unsetLabel}
            onUnset={editorUnsetValue === null ? () => commit(null) : undefined}
            validate={validate}
            unit={unit} min={descriptor?.min} max={descriptor?.max} step={descriptor?.step} integer={descriptor?.integer}
          /> : <FieldEditor
            key={`${editorRevision}:${editState?.revision ?? 0}`}
            value={editorValue} onChange={commit} fieldType={fieldType} fieldName={fieldName} editable
            enumList={enumList} maxLength={descriptor?.maxLength}
            unsetLabel={unsetLabel}
            describedBy={describedBy} unsetValue={editorUnsetValue}
            validate={validate}
            unit={descriptor?.options?.length ? choiceUnit : unit} options={choices} numberOptions={descriptor?.options}
            valueUnavailable={!!gates && !!enumGateRefusal(gates, editorValue)}
            onError={setRuleMessage}
            min={descriptor?.min} max={descriptor?.max} step={descriptor?.step} integer={descriptor?.integer}
          />}
          {!enumList && confirmEditor(onConfirmEdit)}
          {ruleMessage && <Typography role="alert" sx={{ fontSize: FS.micro, color: ERROR }}>{ruleMessage}</Typography>}
          {ruleCheck?.pending && fieldType !== 'number' && <Typography role="status" sx={{ fontSize: FS.micro, color: INK_LOW }}>{ruleCheck.pending}</Typography>}
          {(fieldType !== 'number' || descriptor?.options?.length) && validate?.(value) && <Typography role="alert" sx={{ fontSize: FS.micro, color: ERROR }}>{validate(value)}</Typography>}
          {editState?.kind === 'error' && (<>
            <Typography data-testid="variant-field-error" sx={{ mt: 0.25, fontSize: FS.micro, color: shared ? INK_LOW : ERROR, overflowWrap: 'anywhere' }}>
              {shared ? 'Shared by all variants. Edit in Base configuration.' : editState.reason}
            </Typography>
            {shared && <>
              <Button size="small" sx={{ minHeight: 24, px: 0.5, fontSize: FS.micro, textTransform: 'none' }} onClick={() => (viewer?.simTime ?? 0) > 0 ? setConfirmBase(true) : void switchBase()}>Switch to Base…</Button>
              {confirmBase && <Box role="alertdialog" aria-label="Switch to Base">
                <Typography>Switching to Base resets the simulation to t = 0.</Typography>
                <Button size="small" sx={{ minHeight: 24, px: 0.5, fontSize: FS.micro, textTransform: 'none' }} onClick={() => void switchBase()}>Switch and reset</Button>
                <Button size="small" sx={{ minHeight: 24, px: 0.5, fontSize: FS.micro, textTransform: 'none' }} onClick={() => setConfirmBase(false)}>Cancel</Button>
              </Box>}
            </>}
          </>)}
        </Box>
      ) : (
        <Box>
        <Typography
          sx={{
            fontSize: FS.label,
            ...NUMERIC_SX,
            color: INK_LOW,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
        >
          {formatDisplayValue(value)}
          {unit && typeof value === 'number' ? (
            <Box component="span" sx={{ color: INK_LOW, ml: 0.5 }}>{unit}</Box>
          ) : null}
        </Typography>
        {/* plan-2347: a recipe field refused up-front says why it is read-only. */}
        {recipeRefusal && <Typography data-testid="geometry-recipe-readonly-reason" sx={{ fontSize: FS.micro, color: INK_LOW }}>{recipeRefusal.reason}</Typography>}
        </Box>
      )}
    </InspectorRow>
    {warnings.map((warning, index) => <FieldMessage key={warningIds[index]} id={warningIds[index]} severity="warning" text={warning} />)}
    </>
  );
}
