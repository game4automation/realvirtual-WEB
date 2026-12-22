// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>


/**
 * rv-component-section.tsx — Collapsible component section for the Property Inspector.
 *
 * Groups fields by component type (Drive, Sensor, etc.) with a colored header,
 * consumedOnly filter support, and per-component reset.
 */

import { RegisteredSectionContent } from './RegisteredSectionContent';
import './rv-metadata-field-renderer';
import './rv-scene-settings-authoring-registrations';
import { fieldWriteArguments, type FieldCommandWriter } from './rv-field-write-arguments';
import { currentRunLease, subscribeRunLease } from './rv-run-lease';
import { getViewLockPolicy, subscribeViewLockPolicy } from '../rv-view-lock-policy';
import { isReleased } from '../rv-release-gate';
import { ensureExternalAxisInspector } from './rv-external-axis-inspector-entry';
import './rv-presentation-inspector';
import { ensureCoordinatedMotionInspector } from './rv-ikpath-coordinated-inspector';
import { ensureCollisionOverrideInspector } from './rv-collision-override-inspector';
import { lazy, Suspense, useState, useRef, useMemo, useCallback, useEffect, useId, useSyncExternalStore, type KeyboardEvent } from 'react';
import {
  Box,
  Typography,
  Tooltip,
  Button,
} from '@mui/material';
import { ExpandMore, ChevronRight } from '@mui/icons-material';
import type { RVViewer } from '../rv-viewer';
import type { Object3D } from 'three';
import type { SignalStore } from '../engine/rv-signal-store';
import { getProjectStore } from '../project/project-store';
import { getSceneStore } from './scene/scene-store-ref';
import { getConsumedFields } from '../engine/rv-extras-validator';
import { componentFieldErrors, fieldHasRules, fieldWriteRefusalOf, getFieldDescriptor, getRegisteredSchema, isFieldDisplayReadonly, isSignalSlotField } from '../engine/rv-component-registry';
import { LazyFieldTooltip } from './LazyFieldTooltip';
import { webOnlyFieldsOf } from '../engine/web-only-fields';
import {
  useSectionSlotModel,
  type RenderSlotRows,
  isPLCSignalComponent,
  PLCSignalSlot,
} from '../../plugins/signal-bind/InlineSignalSlots';
import { describeSignalType, PLCSignalSections } from './rv-plc-signal-inspector';
import { getLiveStateFor, readSignalValue } from './rv-value-resolver';
import { useUnitScaleBadges } from '../../plugins/signal-bind/unit-scale-badge';
import { signalTypeBadgeColor } from './signal-colors';
import {
  baseComponentType,
  classifyField,
  componentColor,
  formatDisplayValue,
  getFieldUnit,
  getSignalHeaderColor,
  inferFieldType,
  isComponentRef,
  isScriptableObject,
  isDeprecatedFieldHidden,
  isFieldHidden,
  isSignalComponentType,
} from './rv-inspector-helpers';
import { flattenObjectFields } from './rv-field-editors';
import { CadLiveInspector } from './cad-live-inspector';
import type { CADLinkCadLive } from '../editor/rv-asset-ops';
import { FieldOverrideDot, FieldRow, type FieldRowProps } from './rv-field-row';
import { SignalSlotRow } from './rv-signal-slot-row';
import { geometryRecipeRefusal } from '../editor/rv-geometry-recipe';
import { getActiveEditTarget, getActivePersistenceTarget, inheritedFieldValueOf, subscribeEditTarget, getEditTargetVersion } from './rv-edit-target';
import type { FieldEditState } from './rv-extras-editor';
import { LazyReferencePickerRow as ReferencePickerRow } from './LazyReferencePickerRow';
import { MaintenanceViewRow, MAINTENANCE_STEP_TYPE_FOR_VIEW } from './MaintenanceViewRow';
import { pickableReferenceFields, referenceFieldOrStruct } from './rv-reference-field';
import { referenceEditRefusal } from './rv-reference-edit-result';
import { getActiveAssetContext } from '../editor/active-asset-store';
import { fieldDisplayLabel } from './rv-field-label';
import { InspectorGutter, InspectorRow } from './rv-inspector-row';
import { fieldRendererRegistry, type FieldRendererProps } from './rv-field-renderer-registry';
import { componentActionRegistry, type ComponentAction, type ComponentActionContext } from './rv-component-action-registry';
import { ensureInspectorBootRegistrations } from './rv-inspector-boot-registrations';
import { aiTouchSx, useCommandView } from './rv-command-view';
import { commandRegistry } from './rv-command-registry';
import { getAiTouchMs } from './button-sim-state';
import { inspectorFieldKey, useInspectorFieldReveal } from './inspector-field-touch';
import { NUMERIC_SX, ACCENT, FS, ICON_SIZE, INK_HIGH, INK_LOW, INK_MID, ON_ACCENT, ROW_HOVER } from './shared-sx';
import { loadSet, persistCollapsed } from './collapse';
import { InspectorActionRow, InspectorSectionMenu, inspectorActionButtonSx, inspectorSegmentedGroupSx, segmentActions } from './rv-inspector-blocks';

// ── Expand state persistence (default: expanded) ────────────────────────

const SignalTextDisplay = lazy(() => import('./SignalTextDisplay').then(m => ({ default: m.SignalTextDisplay })));

// Idempotent: at startup the lazy inspector host has made these already (plan-2510).
ensureInspectorBootRegistrations();

type Groups = typeof import('./rv-field-groups');
let loadedGroups: Groups | null = null;
let groupsLoad: Promise<Groups> | null = null;
function loadGroups(): Promise<Groups> {
  return groupsLoad ??= import('./rv-field-groups')
    .then(async module => { await module.ensureUiMeta(); return loadedGroups = module; })
    .catch(error => { groupsLoad = null; throw error; });
}
export { loadGroups as loadFieldGroups };
const LS_KEY_COLLAPSED = 'rv-inspector-collapsed';
const LS_KEY_SECTION_COLLAPSED = 'rv-inspector-section-collapsed';
const HIT_MIN = 24;

/** Stable empty-actions array — shared by every section without registered actions. */
const EMPTY_ACTIONS: readonly import('./rv-component-action-registry').ComponentAction[] = Object.freeze([]);
const subscribeNoScene = (): (() => void) => () => {};

// ── Opt-in fields shown with their default (plan-577) ───────────────────

/**
 * Opt-in fields added to a component AFTER documents were written. The
 * inspector otherwise renders only stored keys, so an existing `MU` (`{}`) or
 * `GripTarget` would never offer them; these appear with their schema default
 * until the user sets them.
 */
const SEEDED_DEFAULT_FIELDS: Readonly<Record<string, readonly string[]>> = {
  Drive: ['LowerLimit', 'UpperLimit', 'JumpToLowerLimitOnUpperLimit'],
  AssetSocket: ['Accepts', 'Flip'],
  Zone: ['DetectMode', 'DetectWindow'],
  BarcodeReader: ['ReaderKind'],
  Sensor: ['PreciseTiming'],
  PoseSignals: ['Active', 'Frame'],
  MU: ['LoadSeatDepth'],
  GripTarget: ['LoadOnCarrier'],
  // plan-2330: the simulation step has a row also when the file has no opinion (60 Hz shown).
  SceneSettings: ['fixedTimeStepHz'],
  // Movable is a WEB component, so its defaults do not belong in the Unity exception registry.
  Movable: ['Rotate', 'SnapDeg'],
};

/** `data` plus the schema default of every seeded field it does not store (same object when nothing is missing). */
export function withSeededDefaults(componentType: string, data: Record<string, unknown>): Record<string, unknown> {
  // Registered additive fields need a row on older Unity exports too. Values
  // still come from schema semantics; displaying a default never writes extras.
  const seeded = [
    ...(SEEDED_DEFAULT_FIELDS[componentType] ?? []),
    ...webOnlyFieldsOf(componentType),
    ...Object.entries(getRegisteredSchema(componentType) ?? {})
      .filter(([, field]) => field.default != null && (field.type === 'vector3'
        || field.authoringDefault !== undefined || (field.type === 'componentRefArray' && field.refSignalTypes?.length)))
      .map(([name]) => name),
  ];
  let out: Record<string, unknown> | null = null;
  for (const [field, value] of Object.entries(fieldRendererRegistry.defaultsFor(componentType, data) ?? {})) {
    if (field in data) continue;
    out ??= { ...data };
    out[field] = value;
  }
  // A declared scalar reference has an editor even when absent in the file.
  // This is display state only, not an authored default or an extras write.
  for (const { field, array } of pickableReferenceFields(componentType)) {
    if (array || field in data) continue;
    out ??= { ...data };
    out[field] = null;
  }
  for (const field of seeded) {
    if (field in data) continue;
    const def = getFieldDescriptor(componentType, field)?.default;
    if (def === undefined) continue;
    out ??= { ...data };
    out[field] = def;
  }
  return out ?? data;
}

// ── Read-only live row spec ──────────────────────────────────────────────

/**
 * A pre-formatted read-only row for the `readOnlyLive` ComponentSection mode.
 * A virtual-component field whose value is one of these renders its `display`
 * string verbatim with an optional accent `color` and an optional `onClick`
 * (used by the Snap "Paired with" row to navigate to the partner component).
 * Any non-spec field value is formatted through `formatDisplayValue`.
 */
export interface RuntimeRowSpec {
  /** Marks the value as a pre-formatted read-only row (vs. a raw data field). */
  readonly __runtimeRow: true;
  /** Already-formatted display text. */
  display: string;
  /** Optional accent color for the value (e.g. amber for "Occupied"). */
  color?: string;
  /** Optional click handler — renders the value as a clickable link. */
  onClick?: () => void;
}

export function runtimeRow(display: string, opts?: { color?: string; onClick?: () => void }): RuntimeRowSpec {
  return { __runtimeRow: true, display, color: opts?.color, onClick: opts?.onClick };
}

export function isRuntimeRow(value: unknown): value is RuntimeRowSpec {
  return typeof value === 'object' && value !== null && (value as RuntimeRowSpec).__runtimeRow === true;
}

function activateOnKey(handler: () => void) {
  return (event: KeyboardEvent<HTMLElement>): void => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      handler();
    }
  };
}

/** A single read-only label/value row for the `readOnlyLive` mode — same
 *  visual language as the editable field rows, but never an editor. Resolves
 *  a {@link RuntimeRowSpec} (color + clickable navigation) or a raw value. */
function ReadOnlyLiveRow({ fieldName, value, label, unit }: { fieldName: string; value: unknown; label?: string; unit?: string }) {
  const spec = isRuntimeRow(value) ? value : null;
  const text = spec ? spec.display : formatDisplayValue(value);
  const clickable = !!spec?.onClick;
  return (
    <InspectorRow
      label={label ?? fieldDisplayLabel(fieldName)}
      labelTitle={fieldName}
      labelColor={INK_LOW}
      minHeight={HIT_MIN}
      py={0.15}
    >
      <Typography
        onClick={spec?.onClick}
        role={clickable ? 'button' : undefined}
        tabIndex={clickable ? 0 : undefined}
        onKeyDown={clickable ? activateOnKey(() => spec?.onClick?.()) : undefined}
        sx={{
          fontSize: FS.label,
          ...NUMERIC_SX,
          color: spec?.color ?? 'text.primary',
          fontWeight: spec?.color ? 600 : 500,
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
          ...(clickable ? {
            display: 'flex',
            alignItems: 'center',
            minWidth: HIT_MIN,
            minHeight: HIT_MIN,
            cursor: 'pointer',
            '&:hover': { textDecoration: 'underline' },
            '&:focus-visible': { outline: `1px solid ${ACCENT}`, outlineOffset: 1, borderRadius: 0.5 },
          } : {}),
        }}
      >
        {text}{unit ? ` ${unit}` : ''}
      </Typography>
    </InspectorRow>
  );
}

// ── ComponentSection ─────────────────────────────────────────────────────

export interface ComponentSectionProps {
  /** Filtered-view presentation; editor semantics and defaults still come from the schema. */
  label?: string;
  /** Rows inside a composed card; preserve row and component override actions. */
  embedded?: boolean;
  fieldLabels?: Readonly<Record<string, string>>;
  fields?: readonly string[];
  readOnlyFields?: readonly string[];
  sectionId?: string;
  hideActions?: boolean;
  nodePath: string;
  node?: Object3D;
  componentType: string;
  data: Record<string, unknown>;
  overriddenFields: Set<string>;
  consumedOnly: boolean;
  signalValue?: string | null;
  summary?: string;
  /** Optional action element rendered in the component header (e.g. "Open AAS" button). */
  headerAction?: React.ReactNode;
  /** Optional extra content rendered inside the expanded card, below the field rows (e.g. BehaviorLiveStateSections). */
  extraContent?: React.ReactNode;
  /**
   * Optional per-field visibility (field rows AND signal-slot rows). A component
   * whose fields depend on a mode shows only the active ones (plan-2227: the
   * SignalConnector's Mode). Absent → every field, as before.
   */
  isFieldVisible?: (fieldName: string) => boolean;
  /**
   * Read-only live mode: render ALL `data` fields as visible read-only rows
   * under the normal collapsible header — no editors, no overlay, no
   * consumed/other split, no "N more fields" collapse, no signal short-circuit.
   * Used for ephemeral virtual components (live behavior state, snap data) that
   * flow through the SAME header/collapse/color pipeline as a real component.
   */
  readOnlyLive?: boolean;
  /** Explicit field owner command. args must capture the row's document/node target. */
  fieldWriter?: (field: string) => FieldCommandWriter | undefined;
  onFieldEdit: (fieldName: string, value: unknown, awaitCompletion?: boolean) => ReturnType<NonNullable<FieldRendererProps['onEdit']>>;
  onFieldReset: (fieldName: string) => void;
  onResetComponent: () => void;
  viewer: RVViewer | null;
  signalStore: SignalStore | null;
  getFieldEditState?: (fieldName: string) => FieldEditState | undefined;
  onConfirmFieldEdit?: (fieldName: string) => void;
  onCancelFieldEdit?: (fieldName: string) => void;
  baseResetDisabled?: boolean;
}

export function ComponentSection({ nodePath, node, componentType, data, overriddenFields, consumedOnly, signalValue, summary, headerAction, extraContent, isFieldVisible, readOnlyLive, fieldWriter: suppliedWriter, onFieldEdit: editField, onFieldReset, onResetComponent: resetComponent, viewer, signalStore, getFieldEditState, onConfirmFieldEdit, onCancelFieldEdit, baseResetDisabled = false, label, fieldLabels, fields: declaredFields, readOnlyFields, sectionId, hideActions, embedded = false }: ComponentSectionProps) {
  ensureExternalAxisInspector();
  ensureCoordinatedMotionInspector();
  ensureCollisionOverrideInspector();
  const editTargetVersion = useSyncExternalStore(subscribeEditTarget, getEditTargetVersion);
  const projectStore = getProjectStore();
  const backendWritable = useSyncExternalStore(projectStore.subscribe ?? subscribeNoScene,
    () => projectStore.getBackend?.()?.writable === true);
  const sceneStore = getSceneStore();
  const sceneTransient = useSyncExternalStore(typeof sceneStore?.subscribe === 'function' ? sceneStore.subscribe : subscribeNoScene,
    () => sceneStore?.getSnapshot?.()?.transient === true);
  useSyncExternalStore(subscribeViewLockPolicy, getViewLockPolicy);
  useSyncExternalStore(subscribeRunLease, currentRunLease);
  // Composed sections retain their complete read surface while every write path is closed.
  const compositionReadOnly = () => {
    if (!embedded || !viewer) return false;
    if (getViewLockPolicy().readOnlyInspector || currentRunLease() || !nodePath || !getActiveEditTarget().available) return true;
    const persistence = getActivePersistenceTarget();
    if (persistence === 'none' || persistence !== 'asset' && (sceneTransient || !projectStore.getBackend?.()?.writable)) return true;
    for (let at = node ?? viewer.registry?.getNode(nodePath); at; at = at.parent ?? undefined) {
      if (at.userData.realvirtual?.LayoutObject?.Locked || viewer.registry?.isReferenceNode(at)) return true;
      if (at === viewer.currentModelRoot) break;
    }
    return false;
  };
  readOnlyLive ||= compositionReadOnly();
  const writeScope = useMemo(() => ({}), [nodePath, node, componentType, viewer, viewer?.registry?.getNode(nodePath), viewer?.documentOpenId, viewer?.currentModelRoot, editTargetVersion]);
  const currentScope = useRef(writeScope);
  currentScope.current = writeScope;
  useEffect(() => { currentScope.current = writeScope; return () => { currentScope.current = {}; }; }, [writeScope]);
  const [writerErrors, setWriterErrors] = useState<{ scope: object; fields: Record<string, string | undefined> }>({ scope: writeScope, fields: {} });
  const writerError = (field: string) => writerErrors.scope === writeScope ? writerErrors.fields[field] : undefined;
  const summaryId = useId();
  const referenceNoticeId = useId();
  // A PLCInput/PLCOutput section header is a pure TYPE badge — it names the
  // direction while no value is in play, so the hue stays but the intensity is
  // always `weak` (plan-341 §2.8 b). Every other component keeps its type colour.
  const color = isSignalComponentType(componentType)
    ? signalTypeBadgeColor(componentType)
    : componentColor(componentType);
  const base = baseComponentType(componentType);
  // Keep the existing scene/variant writer outside asset authoring. In the
  // asset editor an empty signal string is an unset operation with undo.
  const fieldWriter = (field: string): FieldCommandWriter | undefined => suppliedWriter?.(field)
    ?? (isPLCSignalComponent(base) && getActivePersistenceTarget() === 'asset'
      && ['Comment', 'Unit', 'Format', 'OriginDataType', 'Global'].includes(field)
      ? { command: 'editor.signalSetField', args: (value: unknown) => ({ path: nodePath, field, value }) } : undefined);
  // Live readouts are display state only; editable values remain authored config.
  const live = viewer ? getLiveStateFor(viewer, nodePath, componentType) : null;
  const readouts = Object.fromEntries(Object.entries(live ?? {})
    .filter(([field]) => getFieldDescriptor(base, field)?.readonly === true));
  const [visibilityTick, bumpVisibility] = useState(0);
  useEffect(() => viewer ? fieldRendererRegistry.subscribeVisibility(base, viewer,
    () => bumpVisibility(revision => revision + 1)) : undefined, [base, viewer]);
  const [, refreshGroups] = useState(0);
  const groupRoot = useRef<HTMLDivElement>(null);
  const [groups, setGroups] = useState<Groups | null>(() => loadedGroups);
  const [ruleUi, setRuleUi] = useState<Groups | null>(() => loadedGroups);
  useEffect(() => {
    let live = true, stop: (() => void) | undefined;
    import('./rv-inspector-adapters').then(m => {
      if (live) stop = m.watchSection(groupRoot.current, setRuleUi, setGroups, loadGroups, () => bumpVisibility(n => n + 1));
    }).catch(() => undefined);
    return () => { live = false; stop?.(); };
  }, [base]);
  const rulesFor = (field: string, adapters: Groups | null = ruleUi) => adapters?.ruleCheckFor(base, field, data, { nodePath, viewer }) ?? {
    pending: fieldHasRules(base, field) ? 'Loading field rules…' : null,
    refusal: () => fieldHasRules(base, field) ? 'Loading field rules…' : null,
    warnings: () => [],
  };
  const validateField = (field: string, value: unknown, adapters: Groups | null = ruleUi) => {
    if (!adapters) return rulesFor(field).pending;
    const ownedWriter = !!fieldWriter(field);
    const refusal = adapters.fieldRejection(base, field, value, data, undefined, { ownedWriter });
    if (refusal) return refusal;
    // Generic string writes share their component check. Owner commands validate
    // their own operations (e.g. an empty name removes a binding, not a field write)
    // and their refusals are reported beside the row by onFieldEdit.
    const registry = viewer?.registry, owner = registry?.getNode(nodePath);
    const errors = !ownedWriter && getFieldDescriptor(base, field)?.type === 'string'
      ? componentFieldErrors(componentType, data, { [field]: value }, nodePath,
        registry && owner ? { registry, node: owner } : undefined) : undefined;
    return errors?.[field] ?? errors?.['*'] ?? rulesFor(field, adapters).refusal(value);
  };
  const onFieldEdit = (field: string, value: unknown, awaitCompletion?: boolean, reset = false): ReturnType<ComponentSectionProps['onFieldEdit']> => {
    if (readOnlyLive || compositionReadOnly() || readOnlyFields?.includes(field) || groupReadOnly(field)) return { ok: false, reason: 'Field is read-only' };
    const writer = fieldWriter(field);
    if (!writer) {
      const reason = fieldWriteRefusalOf(base, field);
      if (!reason) {
        // The row owns commands; the standard picker (also in draft dialogs)
        // stays onEdit-only. A struct reference commits its complete list.
        const references = referenceFieldOrStruct(componentType, field);
        if (!references) return awaitCompletion === undefined ? editField(field, value) : editField(field, value, awaitCompletion);
        const capturedTarget = getActiveEditTarget(), capturedDocument = capturedTarget.documentKey;
        const isCurrent = () => currentScope.current === writeScope && getActiveEditTarget() === capturedTarget
          && capturedTarget.documentKey === capturedDocument;
        return (async () => {
          const report = (message?: string | null) => {
            if (currentScope.current === writeScope) setWriterErrors(previous => ({ scope: writeScope,
              fields: { ...(previous.scope === writeScope ? previous.fields : {}), [field]: message ?? undefined } }));
          };
          try {
            const unavailable = referenceReadOnlyReason(field) ?? (!viewer ? 'No viewer' : undefined);
            if (unavailable) { report(unavailable); return { ok: false, reason: unavailable }; }
            // A picker can become interactive before the section's lazy rule
            // adapters arrive. Validate the first clear/pick after loading them,
            // while retaining the original document and explicit value (null clears).
            const adapters = ruleUi ?? await loadGroups();
            if (!isCurrent()) return { ok: false, reason: 'The document or field changed.' };
            const refusal = referenceReadOnlyReason(field) ?? validateField(field, value, adapters);
            if (refusal) { report(refusal); return { ok: false, reason: refusal }; }
            const asset = getActivePersistenceTarget() === 'asset';
            if (asset) (await import('./editor-command-descriptors')).ensureEditorCommandsRegistered();
            else (await import('./component-commands')).ensureComponentCommandsRegistered();
            if (!isCurrent()) return { ok: false, reason: 'The document or field changed.' };
            const result = await commandRegistry.execute(asset ? 'editor.setField' : 'component.setFields', asset
              ? { path: nodePath, componentType, fieldName: field, valueJson: JSON.stringify(value) }
              : { path: nodePath, type: componentType, props: JSON.stringify({ [field]: value }) },
            { viewer: viewer ?? undefined, origin: 'ui', isCurrent });
            const reason = referenceEditRefusal(result); report(reason);
            return reason ? { ok: false, reason } : { ok: true };
          } catch (error) {
            const reason = error instanceof Error ? error.message : String(error); report(reason);
            return { ok: false, reason };
          }
        })();
      }
      setWriterErrors(previous => ({ scope: writeScope,
        fields: { ...(previous.scope === writeScope ? previous.fields : {}), [field]: reason } }));
      return { ok: false, reason };
    }
    return (async () => {
      const report = (reason?: string) => {
        if (currentScope.current === writeScope) setWriterErrors(previous => ({ scope: writeScope,
          fields: { ...(previous.scope === writeScope ? previous.fields : {}), [field]: reason } }));
      };
      try {
        const refusal = readOnlyLive ? 'Field is read-only' : !viewer ? 'No viewer'
          : !ruleUi ? 'Loading field rules…' : validateField(field, value);
        if (refusal) { report(refusal); return { ok: false as const, reason: refusal }; }
        const args = reset && writer.resetArgs ? writer.resetArgs(value)
          : writer.args ? writer.args(value) : fieldWriteArguments(writer.argument, field, value);
        const result = await commandRegistry.execute(writer.command, args, {
          viewer: viewer ?? undefined, origin: 'ui', isCurrent: () => currentScope.current === writeScope,
        });
        const reason = referenceEditRefusal(result);
        report(reason ?? undefined);
        return reason ? { ok: false as const, reason } : { ok: true as const };
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        report(reason);
        return { ok: false as const, reason };
      }
    })();
  };
  const resetOwnedField = (field: string) => {
    if (readOnlyLive || compositionReadOnly() || baseResetDisabled) return;
    if (!fieldWriteRefusalOf(base, field)) { onFieldReset(field); return; }
    const inherited = inheritedFieldValueOf(nodePath, componentType, field, data[field]);
    void onFieldEdit(field, inherited ?? getFieldDescriptor(base, field)?.default ?? null, undefined, true);
  };
  const onResetComponent = () => {
    if (readOnlyLive || compositionReadOnly() || baseResetDisabled) return;
    const owned = [...overriddenFields].find(field => fieldWriteRefusalOf(base, field));
    if (owned) {
      setWriterErrors({ scope: writeScope, fields: { [owned]: `${fieldWriteRefusalOf(base, owned)}. Use the field reset instead.` } });
      return;
    }
    resetComponent();
  };
  const expandKey = `${nodePath}:${sectionId ?? componentType}`;
  const [showOther, setShowOther] = useState(() => !loadSet(LS_KEY_COLLAPSED).has(expandKey));
  const [ownSectionExpanded, setSectionExpanded] = useState(() => !loadSet(LS_KEY_SECTION_COLLAPSED).has(expandKey));
  const sectionExpanded = embedded || ownSectionExpanded;
  const slotModel = useSectionSlotModel({
    viewer, signalStore, nodePath, componentType, data, isFieldVisible,
    enabled: !readOnlyLive && sectionExpanded,
  });
  const boundFields = new Set(slotModel.rows.filter(row => row.mapping || row.targetName).map(row => row.slot));
  const groupPresentation = fieldRendererRegistry.groupPresentationFor(base, data, boundFields);
  const groupReadOnly = (field: string) => !!groupPresentation?.readOnly && groupPresentation.fields.includes(field);
  const componentResetDisabled = baseResetDisabled || !!groupPresentation?.visible && !!groupPresentation.readOnly;
  const toolSocketVisible = base !== 'RobotIK' || isReleased('robot.toolSocket');
  const globalVisible = !isSignalComponentType(componentType) || isReleased('signals.placementLocal');
  const visible = (f: string, bound = false) => {
    if (f === 'ToolSocket' && !toolSocketVisible) return false;
    if (f === 'Global' && !globalVisible) return false;
    // Filtered views never own fields outside their filter, including invalid stored scalars.
    if (declaredFields && isFieldVisible?.(f) === false) return false;
    // Withheld groups retain configured values, but never leak through the bound/invalid escape hatch.
    if (groupPresentation?.fields.includes(f)) return groupPresentation.visible && (isFieldVisible?.(f) ?? true);
    const fields = withSeededDefaults(base, data), at = { nodePath, viewer };
    if (groups) return groups.isVisible(base, f, data, at, isFieldVisible, bound, fields, groupRoot.current);
    const v = data[f], d = getFieldDescriptor(base, f), t = d?.type;
    return bound || (Object.hasOwn(data, f) && (
      t === 'number' ? typeof v !== 'number' || !Number.isFinite(v) || v < (d?.min ?? -Infinity) || v > (d?.max ?? Infinity)
      : t === 'enum' ? typeof v !== 'string' || !!d?.enumMap && !Object.hasOwn(d.enumMap, v)
      : (t === 'boolean' || t === 'string') && typeof v !== t
    )) || fieldRendererRegistry.isFieldVisible(base, f, fields, at) && (isFieldVisible?.(f) ?? true);
  };
  // Registered whole-width content (plan-2446 2c): only in the expanded body, independent of field visibility.
  const contentProps = { nodePath, ...(node ? { node } : {}), componentType, data, viewer,
    readOnly: !!readOnlyLive || !getActiveEditTarget().available,
    onFieldEdit };
  const sectionContent = sectionExpanded ? <RegisteredSectionContent {...contentProps} /> : null;

  const toggleOther = useCallback(() => {
    setShowOther(prev => {
      const next = !prev;
      persistCollapsed(LS_KEY_COLLAPSED, expandKey, !next);
      return next;
    });
  }, [expandKey]);

  const toggleSection = useCallback(() => {
    setSectionExpanded(prev => {
      const next = !prev;
      persistCollapsed(LS_KEY_SECTION_COLLAPSED, expandKey, !next);
      return next;
    });
  }, [expandKey]);

  /**
   * Flatten entries: if a value is a non-ref, non-vector3 object/array,
   * expand it into sub-field rows (e.g. Status.Connected, Status.Value).
   * This way objects like Status render as regular grayed-out field rows.
   */
  const flattenEntries = useCallback((entries: [string, unknown][]): [string, unknown][] => {
    const result: [string, unknown][] = [];
    for (const [key, value] of entries) {
      const ft = inferFieldType(key, value);
      if (ft === 'object' && !isComponentRef(value) && !isScriptableObject(value)) {
        // Flatten object/array sub-fields into regular rows
        const flat = flattenObjectFields(value as Record<string, unknown> | unknown[], key);
        for (const f of flat) result.push([f.key, f.value]);
      } else {
        result.push([key, value]);
      }
    }
    return result;
  }, []);

  // History before plan-2318: structural references an author could pick in the
  // editor (a step's sensor, drive or signal) were gated on an editor document.
  // There a field edit was an undoable document op; elsewhere the same fields
  // kept their read-only ReferenceDisplay row despite the planner's op log.
  // Declared semantics now select the same picker in every document. The active
  // document's persistence capability gates edits; placed component values use
  // the row's existing outermost-placement override route (node-identity 9).
  const pickable = useMemo(
    () => pickableReferenceFields(base)
      .filter(({ field }) => !fieldRendererRegistry.getRenderer(base, field)),
    // The schema chooses these rows independently of the active document.
    // Edit-target, backend and transient subscriptions update their write gate.
    [base],
  );
  const referenceReadOnlyReason = (field: string): string | undefined =>
    readOnlyLive || readOnlyFields?.includes(field) || groupReadOnly(field) || isFieldDisplayReadonly(getFieldDescriptor(base, field))
      ? 'Field is read-only'
      : !getActiveEditTarget().available ? 'No editable document is available'
        : getActivePersistenceTarget() === 'variant'
          ? 'Reference editing is read-only in a variant. Switch to Base to edit references.'
        : getActivePersistenceTarget() === 'none'
          || (getActivePersistenceTarget() !== 'asset' && (sceneTransient || !backendWritable))
          ? 'The document is not saveable. Save into project to edit references.'
          : undefined;
  const pickableNames = useMemo(() => new Set(pickable.map((p) => p.field)), [pickable]);
  const visibleReferences = pickable.filter(({ field }) => {
    const value = data[field];
    return visible(field, value != null && (!Array.isArray(value) || value.length > 0));
  });
  const referenceNotices = new Map<string, string>();
  for (const { field } of visibleReferences) {
    const reason = referenceReadOnlyReason(field);
    if (reason && !referenceNotices.has(reason)) referenceNotices.set(reason, `${referenceNoticeId}-${referenceNotices.size}`);
  }
  // Separate consumed fields (editable) from non-consumed (read-only)
  const { consumedEntries, otherEntries } = useMemo(() => {
    const consumed = new Set(getConsumedFields(base));
    const consumedRaw: [string, unknown][] = [];
    const otherRaw: [string, unknown][] = [];

    const fields = { ...withSeededDefaults(base, data), ...readouts };
    for (const field of declaredFields ?? []) if (!(field in fields)) {
      fields[field] = getFieldDescriptor(base, field)?.default;
    }
    // An omitted budget field is editable inheritance, not an absent property.
    if (base === 'BlockageBudget') for (const key of consumed) if (!(key in fields)) fields[key] = null;
    for (const [key, value] of Object.entries(fields)) {
      if (key.startsWith('_')) continue;
      if (base === 'CADLink' && (key === 'CadLive' || key === 'SolidCraft')) continue;
      if (isFieldHidden(base, key) && !declaredFields?.includes(key)) continue;
      // Presentation must never hide an invalid authored scalar (contract rule 4).
      // Use stored data, not seeded defaults, and leave it unchanged until an edit.
      const descriptor = getFieldDescriptor(base, key);
      if (!visible(key)) continue;
      // Rendering-precedence contract (plan-325 S3/S4): signal-slot keys are
      // removed from the generic FieldRow pipeline ENTIRELY — SignalSlotRow is
      // their only render path (also for value === null/undefined, where
      // inferFieldType would misclassify them as 'string' and open an editor).
      // Read-only groups retain raw wiring as a value when the workspace has no slot model.
      if (isSignalSlotField(base, key) && !groupReadOnly(key)) continue;
      // A pickable reference has its own row below (ReferencePickerRow).
      if (pickableNames.has(key)) continue;
      // A DEPRECATED field drives nothing. While it is empty it gets no row at
      // all; once a document actually carries a value it is shown read-only with
      // a "(deprecated)" tag (added by FieldRow), so the user can see why the
      // value has no effect instead of being offered an editor for a dead field.
      if (isDeprecatedFieldHidden(descriptor, value)) continue;
      // A read-only schema field (readonly:true OR scope:'des') renders its value
      // but never an editor → route it into the read-only ("other") branch rather
      // than the consumed/editable one. The "(DES)" tag is added by FieldRow.
      const isReadonly = isFieldDisplayReadonly(descriptor) || descriptor?.deprecated === true;
      // Explicitly grouped readouts belong beside their configuration fields;
      // FieldRow still enforces the descriptor's read-only gate.
      // Split schemas keep presentation groups in UI metadata, resolved here too.
      if (groupReadOnly(key) || declaredFields?.includes(key) || (consumed.has(key) && !isReadonly) || (descriptor?.readonly === true && groups?.fieldGroupOf(base, key, descriptor))) {
        consumedRaw.push([key, value]);
      } else {
        otherRaw.push([key, value]);
      }
    }

    // Consumed entries keep objects as-is (editable ObjectEditor handles them)
    // Other entries flatten objects into sub-field rows
    return { consumedEntries: consumedRaw, otherEntries: flattenEntries(otherRaw) };
  }, [base, data, readouts, flattenEntries, pickableNames, isFieldVisible, nodePath, viewer, groups, visibilityTick, declaredFields, groupPresentation, globalVisible]);

  // An MCP field write (web_editor_set_field / web_execute("component.setFields", …)) asks for its
  // row to be visible before the AI "clicks" it: open this section — and the
  // "more fields" block when the field lives there — without persisting, so the
  // user's own collapse preference survives the next selection.
  // Read-only sections also reveal: ik.target.openStBinding must show MotionTarget
  // in read-only documents and placed content. Expansion changes presentation only;
  // readOnlyLive still renders plain values and guards every field write below.
  const aiReveal = useInspectorFieldReveal();
  useEffect(() => {
    if (!aiReveal || aiReveal.path !== nodePath || aiReveal.componentType !== componentType) return;
    setSectionExpanded(true);
    const f = aiReveal.fieldName;
    if (otherEntries.some(([k]) => k === f || k.startsWith(`${f}.`))) setShowOther(true);
    // Only a NEW request reveals; a data change must not re-open what the user closed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [aiReveal?.seq]);
  const aiKeyOf = (fieldName: string): string | undefined =>
    !readOnlyLive && nodePath ? inspectorFieldKey(nodePath, componentType, fieldName) : undefined;

  // Action buttons contributed by plugins for this component type. Re-resolved
  // on every render — the registry is small and lookups are O(1); this keeps
  // visibility/isActive snappy without a separate tick-mechanism.
  const actions = useMemo(() => {
    // Look up by both the literal componentType (e.g. "ReplayRecording_1")
    // and its stripped base (e.g. "ReplayRecording") so plugins can register
    // against either form. Concrete-first lets a per-instance override beat
    // a generic base registration, should we ever ship one.
    const concrete = componentActionRegistry.get(componentType);
    const baseList = base !== componentType ? componentActionRegistry.get(base) : EMPTY_ACTIONS;
    return hideActions ? EMPTY_ACTIONS : [...concrete, ...baseList, ...componentActionRegistry.get('*')];
  }, [componentType, base, hideActions]);
  // plan-510 fix: operations stay in the body, component management goes into
  // the header's ⋮ menu (placement 'menu').
  const bodyActions = useMemo(() => actions.filter((a) => a.placement !== 'menu'), [actions]);
  const menuActions = useMemo(() => actions.filter((a) => a.placement === 'menu'), [actions]);

  // Re-evaluation tick — `isActive` reads from `node.userData`, which the
  // action mutates synchronously. React doesn't see that change on its own
  // (no state subscription), so we bump a local counter on every click to
  // force isActive() to re-run for the icon's active/outlined style.
  // Re-render is local to this section.
  const [actionTick, setActionTick] = useState(0);

  const actionCtx = useMemo<ComponentActionContext | null>(() => {
    if (!viewer || actions.length === 0) return null;
    const node = viewer.registry?.getNode(nodePath);
    if (!node) return null;
    return { node, nodePath, viewer, componentData: data, componentType };
    // actionTick is intentionally in deps so the ctx identity changes on
    // click — drives the actions.map() loop to re-evaluate isActive().
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewer, nodePath, data, actions.length, actionTick]);

  // plan-512 F8: badges on the scale fields of bound slots — from the same
  // evaluator as the Problems entries. Empty for virtual/live sections.
  const unitBadges = useUnitScaleBadges(readOnlyLive ? null : viewer, nodePath, componentType, data);
  const fieldRowProps = (fieldName: string) => ({
    fieldName, viewer, signalStore, nodePath, componentType,
    isOverridden: overriddenFields.has(fieldName),
    onEdit: (...args) => onFieldEdit(fieldName, ...args),
    onReset: () => resetOwnedField(fieldName),
    descriptor: fieldLabels?.[fieldName] ? { ...getFieldDescriptor(base, fieldName)!, label: fieldLabels[fieldName] }
      : getFieldDescriptor(base, fieldName),
    unit: getFieldUnit(base, fieldName, data, viewer?.registry?.getNode(nodePath)?.userData.realvirtual),
    aiKey: aiKeyOf(fieldName),
    validate: v => validateField(fieldName, v),
    ruleCheck: rulesFor(fieldName),
    editState: writerError(fieldName) ? { kind: 'error', reason: writerError(fieldName)!, revision: 0 } : getFieldEditState?.(fieldName),
    onConfirmEdit: () => onConfirmFieldEdit?.(fieldName),
    onCancelEdit: () => onCancelFieldEdit?.(fieldName),
    resetDisabled: baseResetDisabled,
  } satisfies Omit<FieldRowProps, 'value' | 'status'>);
  const fieldError = (field: string) => {
    const state = getFieldEditState?.(field);
    return writerError(field) ?? (state?.kind === 'error' ? state.reason : undefined);
  };

  // ── Read-only live short-circuit ──
  // A virtual component (live behavior state, snap data) renders ALL its data
  // fields as visible read-only rows under the NORMAL collapsible header. No
  // editor, no overlay, no consumed/other split, no "N more fields" collapse,
  // no signal short-circuit. Same header / collapse / color as a real section.
  if (readOnlyLive && !isPLCSignalComponent(base)) {
    // Only opt-in filtered views seed schema rows; virtual/live sections keep their exact stored-key path.
    const fields = isFieldVisible ? { ...Object.fromEntries(Object.entries(getRegisteredSchema(base) ?? {})
      .map(([field, descriptor]) => [field, descriptor.default !== undefined ? descriptor.default
        : descriptor.unsetLabel !== undefined || declaredFields?.includes(field)
          ? runtimeRow(descriptor.unsetLabel ?? 'Viewer default') : undefined])), ...data } : data;
    const entries = Object.entries(fields).filter(([k]) => !k.startsWith('_') && (k !== 'ToolSocket' || toolSocketVisible) && (k !== 'Global' || globalVisible)
      && (isFieldVisible?.(k) ?? true) && fieldRendererRegistry.isFieldVisible(base, k, data, { nodePath, viewer }));
    return (
      <Box ref={groupRoot}>
        {!embedded && <Box
          sx={{
            display: 'flex',
            alignItems: 'center',
            gap: 0.5,
            px: 1,
            py: 0.375,
            bgcolor: color + '11',
            borderBottom: `1px solid ${color}22`,
            borderTop: `1px solid ${color}22`,
          }}
        >
          <Box
            onClick={toggleSection}
            role="button"
            tabIndex={0}
            aria-expanded={sectionExpanded}
            aria-describedby={summary ? summaryId : undefined}
            onKeyDown={activateOnKey(toggleSection)}
            sx={{
              display: 'flex',
              alignItems: 'center',
              gap: 0.25,
              minHeight: HIT_MIN,
              cursor: 'pointer',
              userSelect: 'none',
              minWidth: 0,
              flex: summary ? 1 : undefined,
              '&:hover .rv-comp-title': { textDecoration: 'underline' },
              '&:focus-visible': { outline: `1px solid ${ACCENT}`, outlineOffset: 1, borderRadius: 0.5 },
            }}
          >
            {sectionExpanded
              ? <ExpandMore sx={{ fontSize: ICON_SIZE.sm, color: color }} />
              : <ChevronRight sx={{ fontSize: ICON_SIZE.sm, color: color }} />}
            <Typography
              className="rv-comp-title"
              sx={{ fontSize: FS.label, fontWeight: 700, color: color, letterSpacing: 0.5, textTransform: 'uppercase' }}
            >
              {label ?? (componentType === 'ParametricComponent' ? (viewer?.registry?.getNode(nodePath)?.name || componentType) : componentType)}
            </Typography>
            {summary && <Typography id={summaryId} aria-hidden="true" noWrap sx={{ minWidth: 0, fontSize: FS.label, color: INK_LOW }}>{summary}</Typography>}
          </Box>
          {signalValue != null && (
            <Typography sx={{ fontSize: FS.label, fontWeight: 600, ...NUMERIC_SX, ml: 'auto', color: getSignalHeaderColor(componentType, String(signalValue)) }}>
              {signalValue}
            </Typography>
          )}
          {headerAction}
        </Box>}
        {embedded && headerAction}
        {overriddenFields.size > 0 && <Button disabled size="small"
          aria-label={`Reset ${overriddenFields.size} override${overriddenFields.size !== 1 ? 's' : ''} for ${componentType}`}>
          {overriddenFields.size} override{overriddenFields.size !== 1 ? 's' : ''}
        </Button>}
        <InspectorGutter collapsed={overriddenFields.size === 0}>
        {sectionExpanded && entries.map(([fieldName, value]) => {
          const ReadOnlyRenderer = fieldRendererRegistry.getReadOnlyRenderer(base, fieldName);
          return <Box key={fieldName} data-field={fieldName}>
            {ReadOnlyRenderer ? <InspectorRow label={fieldLabels?.[fieldName] ?? fieldDisplayLabel(fieldName)}>
              <ReadOnlyRenderer value={value} fieldName={fieldName} componentType={componentType}
                nodePath={nodePath} viewer={viewer} signalStore={signalStore} data={withSeededDefaults(base, data)} />
            </InspectorRow> : <ReadOnlyLiveRow fieldName={fieldName} value={value} label={fieldLabels?.[fieldName]}
              unit={declaredFields?.includes(fieldName) && !isRuntimeRow(value) ? getFieldUnit(base, fieldName) : undefined} />}
          </Box>;
        })}
        {sectionExpanded && extraContent}
        {sectionContent}
        </InspectorGutter>
      </Box>
    );
  }

  // Signal cards show the authored properties even when the file omits them.
  if (isSignalComponentType(componentType)) {
    const rawValue = base.endsWith('Text') ? readSignalValue(signalStore, nodePath, data) : undefined;
    const valueText = signalValue ?? '—';
    const valueTitle = typeof rawValue === 'string' ? `"${rawValue}"` : valueText;
    const valueColor = getSignalHeaderColor(componentType, valueTitle);
    // A read-only rule group locks its signal fields like readOnlyFields (6.11.4 quick fix).
    const signalReadOnlyFields = groupPresentation?.readOnly ? [...(readOnlyFields ?? []), ...groupPresentation.fields] : readOnlyFields;
    return (
      <Box>
        {!embedded && <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, px: 1, py: 0.375, bgcolor: color + '11', borderBottom: `1px solid ${color}22`, borderTop: `1px solid ${color}22` }}>
          <Typography sx={{ fontSize: FS.label, fontWeight: 700, color, letterSpacing: 0.5, textTransform: 'uppercase' }}>
            {`Signal · ${describeSignalType(componentType).replace(' · ', ' ')}`}
          </Typography>
          <Typography title={valueTitle} sx={{ fontSize: FS.label, fontWeight: 600, ...NUMERIC_SX, ml: 'auto', color: valueColor }}>
            {typeof rawValue === 'string' ? (
              <Suspense fallback={null}><SignalTextDisplay value={rawValue}>{preview => preview}</SignalTextDisplay></Suspense>
            ) : valueText}
          </Typography>
          {headerAction}
        </Box>}
        {embedded && headerAction}
        <InspectorGutter collapsed={overriddenFields.size === 0}>
          <PLCSignalSections
            key={`${editTargetVersion}:${viewer?.documentOpenId}:${nodePath}:${componentType}`}
            viewer={viewer} nodePath={nodePath} componentType={componentType} data={withSeededDefaults(base, data)}
            readOnly={readOnlyLive} readOnlyFields={signalReadOnlyFields} isFieldVisible={isFieldVisible}
            fieldRowProps={fieldRowProps} />
          {extraContent}
          {sectionContent}
        </InspectorGutter>
      </Box>
    );
  }

  const actionCtxForBody = actionCtx;
  // One body action button (plan-510 fix: extracted so segment groups can share it).
  const renderBodyAction = (action: ComponentAction) => {
    const actionCtx = actionCtxForBody!;
    // plan-499: a command view renders through the command (reason,
    // afterglow, one execute per click) — see CommandActionButton.
    if (action.command) {
        return (
          <CommandActionButton
            key={action.id}
            action={action}
            ctx={actionCtx}
            onAfterClick={() => setActionTick(t => t + 1)}
          />
        );
      }
      const active = action.isActive ? action.isActive(actionCtx) : false;
      const Icon = action.icon;
      const button = (
        <Button
          key={action.id}
          size="small"
          // Explicit `color` overrides the theme primary — used by
          // axis-coded buttons (Splat Invert X/Y/Z = red/green/blue
          // to match Three.js axis convention). Falls back to MUI's
          // theme primary when not specified.
          color={action.color ? undefined : 'primary'}
          variant={active ? 'contained' : 'outlined'}
          onClick={() => {
            action.onClick(actionCtx);
            // Immediately re-evaluate isActive — the action mutated
            // userData synchronously, but React has no way to notice
            // without our nudge.
            setActionTick(t => t + 1);
          }}
          startIcon={Icon ? <Icon sx={{ fontSize: ICON_SIZE.sm }} /> : undefined}
          sx={{
            ...inspectorActionButtonSx,
            // Custom color path — overrides MUI's color prop. Active
            // = filled (contained), inactive = outlined; hover
            // brightens proportionally.
            ...(action.color ? {
              color: active ? ON_ACCENT : action.color,
              bgcolor: active ? action.color : 'transparent',
              borderColor: action.color,
              '&:hover': {
                bgcolor: active ? action.color : action.color + '22',
                borderColor: action.color,
              },
            } : {}),
          }}
        >
          {typeof action.label === 'function' ? action.label(actionCtx) : action.label ?? action.id}
        </Button>
      );
      return action.tooltip
        ? <Tooltip key={action.id} title={action.tooltip} placement="top">{button}</Tooltip>
        : button;
  };

  return (
    <Box ref={groupRoot} data-inspector-field-groups data-rules-ready={ruleUi?.rulesReady(base) ? "true" : undefined} onChangeCapture={event => {
      const row = (event.target as HTMLElement).closest<HTMLElement>('[data-field]');
      if (row) row.dataset.groupDraft = 'true';
    }}>
      {/* Embedded members keep management controls without another card header. */}
      <Box
        sx={{
          display: 'flex',
          alignItems: 'center',
          gap: 0.5,
          px: 1,
          py: 0.375,
          bgcolor: color + '11',
          borderBottom: `1px solid ${color}22`,
          borderTop: `1px solid ${color}22`,
          ...(embedded ? { display: overriddenFields.size || headerAction || menuActions.length ? 'flex' : 'none', bgcolor: 'transparent', border: 0 } : {}),
        }}
      >
        {!embedded && <Box
          onClick={toggleSection}
          onDoubleClick={() => { if (actionCtx) actions.find(a => a.titleDoubleClick && (!a.visible || a.visible(actionCtx)))?.onClick(actionCtx); }}
          role="button"
          tabIndex={0}
          aria-expanded={sectionExpanded}
          aria-describedby={summary ? summaryId : undefined}
          onKeyDown={activateOnKey(toggleSection)}
          sx={{
            display: 'flex',
            alignItems: 'center',
            gap: 0.25,
            minHeight: HIT_MIN,
            cursor: 'pointer',
            userSelect: 'none',
            minWidth: 0,
            flex: summary ? 1 : undefined,
            '&:hover .rv-comp-title': { textDecoration: 'underline' },
            '&:focus-visible': { outline: `1px solid ${ACCENT}`, outlineOffset: 1, borderRadius: 0.5 },
          }}
        >
          {sectionExpanded
            ? <ExpandMore sx={{ fontSize: ICON_SIZE.sm, color: color }} />
            : <ChevronRight sx={{ fontSize: ICON_SIZE.sm, color: color }} />}
          <Typography
            className="rv-comp-title"
            sx={{
              fontSize: FS.label,
              fontWeight: 700,
              color: color,
              letterSpacing: 0.5,
              textTransform: 'uppercase',
            }}
          >
            {label ?? (componentType === 'ParametricComponent' ? (viewer?.registry?.getNode(nodePath)?.name || componentType) : componentType)}
          </Typography>
          {summary && <Typography id={summaryId} aria-hidden="true" noWrap sx={{ minWidth: 0, fontSize: FS.label, color: INK_LOW }}>{summary}</Typography>}
        </Box>}
        {signalValue != null && (
          <Typography
            sx={{
              fontSize: FS.label,
              fontWeight: 600,
              ...NUMERIC_SX,
              ml: 'auto',
              color: getSignalHeaderColor(componentType, String(signalValue)),
            }}
          >
            {signalValue}
          </Typography>
        )}
        {headerAction}
        {menuActions.length > 0 && actionCtx && (
          <Box sx={{ ml: signalValue == null && overriddenFields.size === 0 ? 'auto' : 0, order: 1 }}>
            <InspectorSectionMenu
              actions={menuActions}
              ctx={actionCtx}
              onAfterClick={() => setActionTick(t => t + 1)}
            />
          </Box>
        )}
        {overriddenFields.size > 0 && (
          <Tooltip title={componentResetDisabled ? (baseResetDisabled ? 'Switch to Base to reset base values' : 'Legacy fields are read-only') : 'Click to reset all overrides for this component'} placement="top">
            <Typography
              onClick={componentResetDisabled ? undefined : (e) => { e.stopPropagation(); onResetComponent(); }}
              role="button"
              tabIndex={componentResetDisabled ? -1 : 0}
              aria-disabled={componentResetDisabled || undefined}
              aria-label={`Reset ${overriddenFields.size} override${overriddenFields.size !== 1 ? 's' : ''} for ${componentType}`}
              onKeyDown={componentResetDisabled ? undefined : activateOnKey(onResetComponent)}
              sx={{
                display: 'flex',
                alignItems: 'center',
                minHeight: HIT_MIN,
                fontSize: FS.label,
                color: componentResetDisabled ? INK_LOW : ACCENT,
                ml: 'auto',
                cursor: componentResetDisabled ? 'default' : 'pointer',
                '&:hover': componentResetDisabled ? undefined : { color: INK_HIGH, textDecoration: 'underline' },
                '&:focus-visible': { outline: `1px solid ${ACCENT}`, outlineOffset: 1, borderRadius: 0.5 },
              }}
            >
              {overriddenFields.size} override{overriddenFields.size !== 1 ? 's' : ''}
            </Typography>
          </Tooltip>
        )}
      </Box>

      {sectionExpanded && (
      // Padded body — adds breathing room before the first field (after the
      // header) and after the last field (before the next component section).
      <InspectorGutter collapsed={overriddenFields.size === 0}>
      <Box sx={{ py: 1 }}>
      {ruleUi && <ruleUi.RuleLoadNotice component={base} retry={() => loadGroups().then(setGroups)} />}
      {ruleUi && <ruleUi.BlendUnavailableNotice component={base} data={data} />}
      {base === 'CADLink' && (data.CadLive || (data.SolidCraft as { Role?: string } | undefined)?.Role === 'root') &&
        <CadLiveInspector viewer={viewer} link={(data.CadLive ?? { ...(data.SolidCraft as object), Source: 'solidcraft',
          DesignId: (data.SolidCraft as { DesignPath?: string }).DesignPath ?? '' }) as CADLinkCadLive} />}
      {/* Consumed (editable) fields */}
      {slotModel.notice}
      {(() => {
        const renderRows: RenderSlotRows = (rows, renderSlot) => {
        // Use the subscribed, resolved models: SignalLinks and placement mappings
        // intentionally leave the raw componentRef field empty. Visibility applies
        // all presentation gates here, preserving every resolved binding.
        const slots = rows.filter(row => visible(row.slot, !!(row.mapping || row.targetName)));
        const byField = new Map(slots.map(row => [row.slot, row]));
        const entries: [string, unknown][] = [...consumedEntries.filter(([field]) => !byField.has(field)),
          ...slots.map(slot => [slot.slot, undefined] as [string, unknown])];
        const renderEntry = ([fieldName, value]: [string, unknown]) => {
        const slot = byField.get(fieldName);
        if (groupReadOnly(fieldName)) return slot
          ? <><SignalSlotRow key={fieldName} row={slot} viewer={viewer ?? undefined} readOnly />
              {data[fieldName] != null && !slot.targetName && !slot.mapping &&
                <ReadOnlyLiveRow fieldName="Stored reference" value={data[fieldName]} />}</>
          : <ReadOnlyLiveRow key={fieldName} fieldName={fieldName} label={fieldLabels?.[fieldName]}
              value={value} unit={getFieldUnit(base, fieldName)} />;
        if (slot) return renderSlot(slot);
        if (readOnlyFields?.includes(fieldName)) return <ReadOnlyLiveRow key={fieldName} fieldName={fieldName}
          label={fieldLabels?.[fieldName]} value={value === undefined ? runtimeRow('Viewer default') : value}
          unit={value === undefined ? undefined : getFieldUnit(base, fieldName)} />;
        // Check for a custom field renderer plugin
        const CustomRenderer = fieldRendererRegistry.getRenderer(componentType, fieldName)
          ?? fieldRendererRegistry.getRenderer(base, fieldName);
        const recipeRefusal = geometryRecipeRefusal(viewer, getActiveEditTarget().assetDocument ?? null, nodePath, componentType, fieldName);
        const valueOnly = fieldRendererRegistry.isValueEditor(componentType, fieldName)
          || fieldRendererRegistry.isValueEditor(base, fieldName);
        if (CustomRenderer && !valueOnly && !recipeRefusal && !isFieldDisplayReadonly(getFieldDescriptor(base, fieldName))) {
          // The custom renderer spans the full section-body width and aligns its
          // own title/rows to the inspector's label/value columns internally.
          return (
            <><CustomRenderer
              key={fieldName}
              value={value}
              fieldName={fieldName}
              displayLabel={fieldLabels?.[fieldName]}
              writeCommand={fieldWriter(fieldName)?.command}
              componentType={componentType}
              nodePath={nodePath}
              viewer={viewer}
              signalStore={signalStore}
              onEdit={referenceFieldOrStruct(componentType, fieldName) && referenceReadOnlyReason(fieldName)
                ? undefined : (...args) => onFieldEdit(fieldName, ...args)}
              data={withSeededDefaults(base, data)}
              ruleCheck={rulesFor(fieldName)}
            />{referenceFieldOrStruct(componentType, fieldName) && referenceReadOnlyReason(fieldName) && <InspectorRow label="">
              <Typography role="note" sx={{ fontSize: FS.micro, color: INK_LOW }}>{referenceReadOnlyReason(fieldName)}</Typography>
            </InspectorRow>}{fieldError(fieldName) && <Typography role="alert" sx={{ fontSize: FS.micro }}>{fieldError(fieldName)}</Typography>}</>
          );
        }
        return (
          <FieldRow
            key={fieldName}
            {...fieldRowProps(fieldName)}
            value={value}
            status="consumed"
            derived={unitBadges.get(fieldName)}
            valueEditor={CustomRenderer && valueOnly && !recipeRefusal ? commit => <CustomRenderer
              key={`${nodePath}:${componentType}:${fieldName}`}
              value={value} fieldName={fieldName} componentType={componentType}
              nodePath={nodePath} viewer={viewer} signalStore={signalStore}
              data={withSeededDefaults(base, data)} onEdit={commit} ruleCheck={rulesFor(fieldName)}
            /> : undefined}
          />
        );
      }; return groups
        ? groups.renderFieldGroups(base, componentType, entries, renderEntry, () => refreshGroups(t => t + 1), groupRoot.current, expandKey, getFieldEditState, groupPresentation)
        : entries.filter(entry => !groupReadOnly(entry[0])).map(entry => <div key={entry[0]} data-field={entry[0]}>{renderEntry(entry)}</div>);
        };
        // The complete keyed field list always belongs to this section, even
        // when linking or its manager becomes available (inspector-editors 12, 13).
        return renderRows(slotModel.rows, slotModel.renderRow);
      })()}
      {slotModel.picker}

      {/* Inline signal-slot rows (plan-325): EVERY componentRef+signal schema
          field renders as a SignalSlotRow — also when the GLB has no value.
          The keys were removed from the FieldRow pipeline above; binding runs
          through SignalBindingManager + persistence, never onFieldEdit. */}
      {Array.from(referenceNotices, ([reason, id]) => <InspectorRow key={reason} label="">
        <Typography id={id} role="note" sx={{ fontSize: FS.micro, color: INK_LOW }}>{reason}</Typography>
      </InspectorRow>)}
      {visibleReferences.map(({ field, target, array }) => (
        <ReferencePickerRow
          key={`ref:${field}`}
          fieldName={field}
          componentType={componentType}
          label={<LazyFieldTooltip fieldName={field} componentType={base}>{fieldDisplayLabel(field)}</LazyFieldTooltip>}
          value={data[field]}
          target={target}
          array={array}
          ordered={array}
          dot={overriddenFields.has(field) ? <FieldOverrideDot fieldName={field} onReset={() => resetOwnedField(field)}
            disabled={baseResetDisabled || !!referenceReadOnlyReason(field)}
            disabledReason={referenceReadOnlyReason(field)} /> : undefined}
          error={fieldError(field)}
          disabled={!!referenceReadOnlyReason(field)}
          disabledReason={referenceReadOnlyReason(field)}
          disabledReasonId={referenceNotices.get(referenceReadOnlyReason(field) ?? '')}
          viewer={viewer}
          nodePath={nodePath}
          onEdit={(v) => {
            const reason = referenceReadOnlyReason(field);
            if (reason) return { ok: false, reason };
            return onFieldEdit(field, v, true);
          }}
          validate={v => validateField(field, v)}
        />
      ))}

      {/* plan-522: "Save current view" on a maintenance step — editor only (captureView). */}
      {base === MAINTENANCE_STEP_TYPE_FOR_VIEW && getActiveAssetContext() !== null && (
        <MaintenanceViewRow onEdit={(f, v) => onFieldEdit(f, v)} />
      )}


      {/* plan-418 F6: a raw PLC signal node (PLCInput… / PLCOutput…) IS the
          signal, so its section gets the ONE synthetic `Value` bind row — same row component,
          same persistence, and the only surface that also explains a
          fail-closed slot (duplicate name / unregistered signal). */}
      {isPLCSignalComponent(base) && (
        <PLCSignalSlot
          viewer={viewer}
          nodePath={nodePath}
          componentType={componentType}
        />
      )}

      {/* Action buttons contributed by plugins (e.g. Splat Invert X/Y/Z,
          Drive Jog, Sensor Reset). Rendered between consumed fields and the
          collapsible "other fields" section so they sit visually with the
          editable area, not with the diagnostic dump.
          Styling: theme primary accent — intentionally NOT the component's
          own color, so the buttons read consistently across all sections and
          stand out from the section's text/header tint.
          Layout (plan-510): InspectorActionRow — a pure layout wrapper that
          starts the buttons on the value column's edge; the buttons and
          their action logic are unchanged. Consecutive actions sharing a
          `group` render as ONE segmented control (Jog − | Stop | Jog +);
          `placement: 'menu'` actions live in the header's ⋮ menu instead. */}
      {bodyActions.length > 0 && actionCtx && (
        <InspectorActionRow data-testid="rv-component-actions">
          {segmentActions(bodyActions.filter((a) => !a.visible || a.visible(actionCtx))).map((segment) => {
            const rendered = segment.items.map((action) => renderBodyAction(action));
            return segment.group
              ? (
                <Box key={`group-${segment.group}`} data-testid={`rv-action-group-${segment.group}`} sx={inspectorSegmentedGroupSx}>
                  {rendered}
                </Box>
              )
              : rendered;
          })}
        </InspectorActionRow>
      )}

      {/* Collapsible other (read-only) fields — hidden when consumedOnly is active.
          Exception: a component with NO consumed fields at all is pure metadata (JTData,
          CADLink). For those the filter would leave an empty section behind, so their values
          stay visible — the filter exists to hide diagnostic noise next to real fields, not to
          blank out a component that has nothing else to show. */}
      {(!consumedOnly || consumedEntries.length === 0) && otherEntries.length > 0 && (
        <>
          <Box
            onClick={toggleOther}
            role="button"
            tabIndex={0}
            aria-expanded={showOther}
            onKeyDown={activateOnKey(toggleOther)}
            sx={{
              display: 'flex',
              alignItems: 'center',
              minHeight: HIT_MIN,
              px: 1,
              py: 0.125,
              cursor: 'pointer',
              '&:hover': { bgcolor: ROW_HOVER },
              '&:focus-visible': { outline: `1px solid ${ACCENT}`, outlineOffset: -1 },
            }}
          >
            <ExpandMore sx={{
              fontSize: ICON_SIZE.xs,
              color: INK_LOW,
              transform: showOther ? 'rotate(0deg)' : 'rotate(-90deg)',
              transition: 'transform 0.15s',
            }} />
            <Typography sx={{ fontSize: FS.label, color: INK_LOW, ml: 0.25 }}>
              {otherEntries.length} more field{otherEntries.length !== 1 ? 's' : ''}
            </Typography>
          </Box>
          {showOther && otherEntries.map(([fieldName, value]) => (
            <FieldRow
              key={fieldName}
              {...fieldRowProps(fieldName)}
              value={value}
              status={classifyField(componentType, fieldName)}
            />
          ))}
        </>
      )}

      {extraContent}
      {sectionContent}
      </Box>
      </InspectorGutter>
      )}
    </Box>
  );
}

// ── Command-view action (plan-499) ───────────────────────────────────────

/**
 * An inspector action that is a VIEW of a command (`ComponentAction.command`):
 * disabled + tooltip = the command's `enabled()` reason (the same text an MCP
 * tool bound to that command returns as `{error}`), the MCP choreography's
 * hover/press and the AI afterglow land on this button, and a click is ONE
 * `execute(..., {origin:'ui'})` — never `action.onClick` as well.
 */
function CommandActionButton({ action, ctx, onAfterClick }: {
  action: ComponentAction;
  ctx: ComponentActionContext;
  onAfterClick: () => void;
}) {
  const cmd = action.command!;
  const view = useCommandView({
    id: cmd.id,
    args: () => cmd.args(ctx),
    viewer: ctx.viewer,
    ...(cmd.buttonKey ? { buttonKey: cmd.buttonKey } : {}),
  });
  const active = action.isActive ? action.isActive(ctx) : false;
  const Icon = action.icon;
  const label = typeof action.label === 'function' ? action.label(ctx) : action.label ?? action.id;
  const tip = view.disabled ? (view.reason ?? action.tooltip ?? '') : (action.tooltip ?? '');
  const button = (
    <Button
      size="small"
      color={action.color ? undefined : 'primary'}
      variant={active ? 'contained' : 'outlined'}
      disabled={view.disabled}
      onClick={() => { view.onClick(); onAfterClick(); }}
      startIcon={Icon ? <Icon sx={{ fontSize: ICON_SIZE.sm }} /> : undefined}
      {...view.dataAttrs}
      aria-description={view.touch ? 'Triggered by AI' : undefined}
      sx={{
        ...inspectorActionButtonSx,
        ...(view.simPhase === 'hover' || view.simPhase === 'pressed' ? { bgcolor: `${ACCENT}2e` } : null),
        ...(view.touch ? aiTouchSx(view.aiTouch, getAiTouchMs()) : null),
      }}
    >
      {label}
    </Button>
  );
  if (!tip) return button;
  // A disabled Button fires no events — the tooltip (= the reason) needs a wrapper.
  return (
    <Tooltip title={tip} placement="top">
      {view.disabled ? <span style={{ display: 'inline-flex' }}>{button}</span> : button}
    </Tooltip>
  );
}
