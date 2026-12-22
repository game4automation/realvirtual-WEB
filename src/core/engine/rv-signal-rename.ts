// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-signal-rename.ts — the PLANNER of a signal rename (plan-590 Phase 3).
 *
 * `planSignalRename(viewer, path, newName, env)` answers, WITHOUT changing
 * anything, what renaming the PLC signal at `path` to `newName` would touch:
 * one {@link SignalRenameStep} per write (and one informational step for the
 * path references that stay valid), the wire effects CONNECT computes in its
 * dry run, warnings, and the BLOCKERS that make the rename fail closed
 * (plan §2.3). The coordinator (`rv-signal-rename-coordinator.ts`) executes a
 * plan; the dialog and the command show one.
 *
 * Reference kinds (plan §2.3):
 *
 *  | kind             | written how                                         |
 *  |------------------|-----------------------------------------------------|
 *  | `signal-name`    | `rv_extras.<PLC*>.Name` (setField, model document)   |
 *  | `string-field`   | a fixed string signal field whose value IS the name  |
 *  | `operator-panel` | every `signal` key of `WebOperatorPanel.Config`      |
 *  | `metadata`       | every `<signal>` tag of `RuntimeMetadata.content`    |
 *  | `plc-program`    | `PLCProgram.Code` — pragma replaced / added (PLC seam)|
 *  | `signal-link`    | node `SignalLinks.Mappings` (`signal`, `carrierSignalName`) |
 *  | `placed-mapping` | `PlacementMeta.signalMappings` in the owning document |
 *  | `historian`      | historian trend selection (journal)                  |
 *  | `connect`        | the gateway configuration (`POST /config/signals/rename`) |
 *  | `path-reference` | nothing — a `ComponentReference {path}` stays valid  |
 *
 * Completeness scope (plan Entscheidungs-Log): the OPEN document, its scene
 * overlay, the planner placements, the historian selection and the ACTIVE
 * CONNECT configuration. Assets that are not loaded, other scenes and other
 * projects are not searched — {@link SIGNAL_RENAME_SCOPE} says so in the preview.
 *
 * Performance contract: one pass over the registry nodes plus O(1) store
 * lookups; the path-reference count comes from the cached usage index. Target
 * < 100 ms at 20 000 signals (`signal-rename-plan.perf.test.ts`).
 */

import type { Object3D } from 'three';
import type { NodeRegistry } from './rv-node-registry';
import type { SignalStore } from './rv-signal-store';
import type { SignalUsage } from './rv-signal-usage-index';
import type {
  ConnectSignalRenameOutcome,
  ConnectSignalRenameStatus,
  ConnectSignalRenameWireChange,
} from '../hmi/connect-types';

// ─── Ports (what the planner / coordinator read and write) ───────────────

/** Structural slice of a signal mapping (`SignalMapping`, layout planner) — no plugin import. */
export interface SignalRenameMapping {
  signal: string;
  sourceKind?: 'connect' | 'internal';
  carrierSignalName?: string;
  [key: string]: unknown;
}

/** CONNECT, as the rename needs it (default: `connect-store`). */
export interface SignalRenameConnectPort {
  /** True while a gateway is connected — only then is its configuration searched. */
  isConnected(): boolean;
  /** The locally cached interface list — used to tell an OLD gateway's references apart. */
  interfaces(): ReadonlyArray<{
    id: string;
    signals?: ReadonlyArray<{ name: string }>;
    topics?: ReadonlyArray<{ signals?: ReadonlyArray<{ name: string }> | null }> | null;
  }>;
  renameSignal(
    oldName: string, newName: string, renameRevision: string | null, preview: boolean, operationId: string | null,
  ): Promise<ConnectSignalRenameOutcome>;
  fetchStatus(operationId: string): Promise<ConnectSignalRenameStatus | null>;
}

/** Planner placements with their signal mappings (default: the layout-planner store). */
export interface SignalRenamePlacedPort {
  list(): ReadonlyArray<{ id: string; label?: string; signalMappings?: readonly SignalRenameMapping[] }>;
  /** Store/runtime fallback for placements without a writable document. */
  update?(id: string, mappings: SignalRenameMapping[]): void;
}

/** Historian trend selection (default: `historian-store`). */
export interface SignalRenameHistorianPort {
  selected(): readonly string[];
  setSelected(names: string[]): void;
}

/** Field access of one document — what the PLC adapter writes `PLCProgram.Code` through. */
export interface SignalRenameCodeTarget {
  /** Awaitable setField in THIS document; rejects when the op was refused. */
  setField(nodePath: string, componentType: string, fieldName: string, value: unknown, prev: unknown): Promise<void>;
  /** Current value of a field in this document's live tree. */
  readField(nodePath: string, componentType: string, fieldName: string): unknown;
}

/** One ST program edit of a rename (computed by the PLC adapter). */
export interface SignalRenamePlcEdit {
  nodePath: string;
  programName: string;
  prevCode: string;
  nextCode: string;
  /** `pragma-replaced`: the `@signal` pragma held the old name; `pragma-added`: the identifier did. */
  change: 'pragma-replaced' | 'pragma-added';
  /** 1-based declaration lines that changed. */
  lines: number[];
}

/** What the PLC adapter says about a rename. */
export interface SignalRenamePlcPlan {
  edits: SignalRenamePlcEdit[];
  blockers: string[];
  warnings?: string[];
}

/**
 * The PLC seam of the rename (plan-590 §2.3 "ST-Programm"). The private PLC
 * plugin registers it ({@link registerSignalRenamePlcAdapter}); without the
 * private PLC there are no ST programs to rename and the seam is absent.
 */
export interface SignalRenamePlcAdapter {
  /** Side-effect-free: the program edits and blockers of renaming `oldName` → `newName`. */
  planRename(scene: Object3D | null | undefined, oldName: string, newName: string,
    options?: { keepLocal: boolean; scopeRoot: Object3D }): SignalRenamePlcPlan;
  /** Resolve all bindings against the original tree and return ONE folded edit per program.
   * keepLocal=true for scope moves; false for Global toggles. scopeRoot is the
   * trigger's scope root (the signal's enclosing placement for a Global toggle).
   * Implementations must not mutate programs or scene state while planning. */
  planBatchRename?(scene: Object3D | null | undefined,
    pairs: readonly { oldName: string; newName: string }[],
    options: { keepLocal: boolean; scopeRoot: Object3D }): SignalRenamePlcPlan;
  /**
   * Write `code` into `PLCProgram.Code` of `nodePath` in THE GIVEN document —
   * awaitable, errors propagate. With `expect`, the code is compiled first and
   * the write refused unless the contextual bindings contain `expect.signal`
   * (and not `expect.absent`). Folded scope edits instead pass the program's
   * original `prevCode`; refuse a stale value before writing. `programNode` is
   * the captured object identity, including after a trigger changes its path.
   */
  writePlcCode(
    doc: SignalRenameCodeTarget, nodePath: string, code: string,
    expect?: { signal: string; absent?: string } | { prevCode: string },
    programNode?: Object3D | null,
  ): Promise<void>;
  /**
   * Point an open editor buffer of `nodePath` at `code` (after a write, undo or
   * redo) — only when the buffer still shows `replaces` (never over unsaved work).
   */
  refreshBuffer?(nodePath: string, code: string, replaces?: string): void;
}

/** Existing single-provider CONNECT file-settle seam; importing it loads no coordinator. */
export type SignalRenameFileSettle = () => Promise<{ ok: boolean; reason?: string } | null>;
let fileSettle: SignalRenameFileSettle | null = null;
export function setSignalRenameFileSettle(fn: SignalRenameFileSettle | null): void { fileSettle = fn; }
export function getSignalRenameFileSettle(): SignalRenameFileSettle | null { return fileSettle; }

let _plcAdapter: SignalRenamePlcAdapter | null = null;

/** Register (or clear) the PLC seam. Called by the private PLC plugin. */
export function registerSignalRenamePlcAdapter(adapter: SignalRenamePlcAdapter | null): void {
  _plcAdapter = adapter;
}

/** The registered PLC seam, or null without the private PLC. */
export function getSignalRenamePlcAdapter(): SignalRenamePlcAdapter | null {
  return _plcAdapter;
}

/** What the planner reads besides the viewer. Every port is optional. */
export interface SignalRenamePlanEnvironment {
  connect?: SignalRenameConnectPort | null;
  placed?: SignalRenamePlacedPort | null;
  historian?: SignalRenameHistorianPort | null;
  /** Default: the registered seam ({@link getSignalRenamePlcAdapter}); `null` = no PLC. */
  plc?: SignalRenamePlcAdapter | null;
}

/** The part of the viewer the planner reads. */
export interface SignalRenameViewerLike {
  readonly registry: NodeRegistry | null | undefined;
  readonly signalStore: SignalStore | null | undefined;
  readonly scene?: Object3D | null;
  /** The cached usage index (plan-566) — the path-reference count comes from it. */
  readonly signalUsage?: { usages(name: string): readonly SignalUsage[] } | null;
}

// ─── Plan ────────────────────────────────────────────────────────────────

export type SignalRenameStepKind =
  | 'signal-name'
  | 'string-field'
  | 'operator-panel'
  | 'metadata'
  | 'plc-program'
  | 'signal-link'
  | 'placed-mapping'
  | 'historian'
  | 'connect'
  | 'path-reference';

/** Display order of the step kinds (preview groups). */
export const SIGNAL_RENAME_STEP_KINDS: readonly SignalRenameStepKind[] = [
  'signal-name', 'string-field', 'operator-panel', 'metadata', 'plc-program',
  'signal-link', 'placed-mapping', 'historian', 'connect', 'path-reference',
];

/** Which document a field step writes: the model (asset / scene) or the scene overlay. */
export type SignalRenameDocRole = 'model' | 'overlay';

/** One step of a rename. */
export interface SignalRenameStep {
  kind: SignalRenameStepKind;
  /** Primary text (node, program, placement, interface). */
  label: string;
  /** Secondary text (component.field, "pragma added", "3 path references stay valid", …). */
  detail?: string;
  /** False for an informational step (path references). */
  write: boolean;
  /** Field steps: the document that carries the write. */
  doc?: SignalRenameDocRole;
  nodePath?: string;
  componentType?: string;
  field?: string;
  value?: unknown;
  prev?: unknown;
  /** placed-mapping */
  placedId?: string;
  /** plc-program */
  programName?: string;
  /** path-reference: how many references. */
  count?: number;
}

/** CONNECT side of a plan. */
export interface SignalRenameConnectInfo {
  /**
   * `not-connected` — no gateway, nothing searched; `no-references` — the
   * gateway does not know the name; `rename` — the gateway renames;
   * `unsupported` — an old gateway without the endpoint; `error` — the dry run failed.
   */
  state: 'not-connected' | 'no-references' | 'rename' | 'unsupported' | 'error';
  changedInterfaces: Array<{ id: string; topics?: string[] | null }>;
  changedMappings: number;
  inactiveProfiles: string[];
  liveInGateway: boolean;
}

/** The plan of one rename (plan §2.4 `SignalRenamePlan`, extended). */
export interface SignalRenamePlan {
  oldName: string;
  newName: string;
  /** Registry path of the signal node. */
  nodePath: string;
  /** PLC type of the signal (`PLCInputBool`, …). */
  signalType: string;
  steps: SignalRenameStep[];
  wireChanges: ConnectSignalRenameWireChange[];
  warnings: string[];
  blockers: string[];
  /** The CONNECT revision the apply must echo; null without a CONNECT step. */
  renameRevision: string | null;
  /** Every model path that registers the old name. */
  owners: string[];
  /** Completeness scope — shown in the preview. */
  scope: string;
  connect: SignalRenameConnectInfo;
  /** Number of steps per kind (writes, and path references counted by reference). */
  counts: Record<SignalRenameStepKind, number>;
  /** True when CONNECT reported wire effects — the apply needs `confirmWireChange`. */
  requiresWireConfirmation: boolean;
  /** True when there is no blocker. */
  ok: boolean;
}

/** The completeness scope of a rename (plan Entscheidungs-Log). */
export const SIGNAL_RENAME_SCOPE =
  'Searched: the open document, its scene overlay, planner bindings, the historian selection and the active '
  + 'CONNECT configuration. Assets that are not loaded, other scenes and other projects are not searched.';

/** Validate a new signal name on its own (no store): `null` when acceptable, else the reason. */
export function validateSignalRenameName(newName: string): string | null {
  if (typeof newName !== 'string' || newName.length === 0) return 'The new name is empty.';
  if (newName.trim() !== newName) return 'The new name must not start or end with white space.';
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(newName)) return 'The new name contains control characters.';
  return null;
}

// ─── Rewrites (pure) ─────────────────────────────────────────────────────

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Deep copy of `x` with every `signal: oldName` replaced; counts the replacements. */
function replacePanelSignals(x: unknown, oldName: string, newName: string, counter: { n: number }, binding?: (name: string) => string): unknown {
  if (Array.isArray(x)) return x.map((v) => replacePanelSignals(v, oldName, newName, counter, binding));
  if (x && typeof x === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(x as Record<string, unknown>)) {
      if (k === 'signal' && typeof v === 'string' && binding) {
        out[k] = binding(v);
        if (out[k] !== v) counter.n++;
      } else if (k === 'signal' && v === oldName) { out[k] = newName; counter.n++; }
      else out[k] = replacePanelSignals(v, oldName, newName, counter, binding);
    }
    return out;
  }
  return x;
}

/** Result of {@link rewriteOperatorPanelConfig}. */
export type OperatorPanelRewrite =
  | { kind: 'unchanged' }
  | { kind: 'changed'; value: unknown; count: number }
  | { kind: 'error'; reason: string };

/**
 * Field-exact rewrite of a `WebOperatorPanel.Config` (plan §2.3): every
 * `signal` key holding `oldName` gets `newName`. A JSON TEXT config keeps its
 * formatting — only the string literals of those keys change — and the
 * result is verified against the structural rewrite. A config that does not
 * parse, or that cannot be rewritten in place, is an error (fail closed) —
 * but only when it mentions the old name at all.
 */
export function rewriteOperatorPanelConfig(config: unknown, oldName: string, newName: string, binding?: (name: string) => string): OperatorPanelRewrite {
  if (config && typeof config === 'object' && !Array.isArray(config)) {
    const counter = { n: 0 };
    const value = replacePanelSignals(config, oldName, newName, counter, binding);
    return counter.n > 0 ? { kind: 'changed', value, count: counter.n } : { kind: 'unchanged' };
  }
  if (typeof config !== 'string' || config.trim() === '') return { kind: 'unchanged' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(config);
  } catch {
    return binding || config.includes(oldName)
      ? { kind: 'error', reason: 'the operator panel config is not valid JSON' }
      : { kind: 'unchanged' };
  }
  const counter = { n: 0 };
  const expected = replacePanelSignals(parsed, oldName, newName, counter, binding);
  if (counter.n === 0) return { kind: 'unchanged' };
  const re = new RegExp(`("signal"\\s*:\\s*)${escapeRegExp(JSON.stringify(oldName))}`, 'g');
  const text = binding
    ? config.replace(/("signal"\s*:\s*)("(?:\\.|[^"\\])*")/g, (m, prefix: string, literal: string) => {
      const old: string = JSON.parse(literal), next = binding(old);
      return next === old ? m : `${prefix}${JSON.stringify(next)}`;
    })
    : config.replace(re, (_m, prefix: string) => `${prefix}${JSON.stringify(newName)}`);
  let check: unknown;
  try { check = JSON.parse(text); } catch { check = undefined; }
  if (JSON.stringify(check) !== JSON.stringify(expected)) {
    return { kind: 'error', reason: 'the operator panel config cannot be rewritten in place (unusual escaping)' };
  }
  return { kind: 'changed', value: text, count: counter.n };
}

/**
 * Rewrite every `<signal>oldName</signal>` of a metadata content string
 * (white space inside the tag and the tag spelling are kept). Returns the new
 * content and the number of replaced tags.
 */
export function rewriteMetadataContent(content: string, oldName: string, newName: string): { value: string; count: number } {
  let count = 0;
  const value = content.replace(/(<signal>)(\s*)([^<]*?)(\s*)(<\/signal>)/gi,
    (m: string, open: string, a: string, name: string, b: string, close: string) => {
      if (name !== oldName) return m;
      count++;
      return `${open}${a}${newName}${b}${close}`;
    });
  return { value, count };
}

/**
 * Rewrite the mappings of one carrier: `signal` when it names the old signal
 * (an `internal` mapping always; a `connect` mapping only when CONNECT renames
 * too), `carrierSignalName` always. Returns null when nothing changes.
 */
export function rewriteSignalMappings(
  mappings: readonly SignalRenameMapping[], oldName: string, newName: string, connectRenames: boolean,
): SignalRenameMapping[] | null {
  let changed = false;
  const next = mappings.map((m) => {
    let out = m;
    const kind = m.sourceKind ?? 'connect';
    if (m.signal === oldName && (kind === 'internal' || connectRenames)) {
      out = { ...out, signal: newName };
      changed = true;
    }
    if (m.carrierSignalName === oldName) {
      out = { ...out, carrierSignalName: newName };
      changed = true;
    }
    return out;
  });
  return changed ? next : null;
}

/** Rewrite a historian selection; null when the old name is not selected. */
export function rewriteHistorianSelection(selected: readonly string[], oldName: string, newName: string): string[] | null {
  if (!selected.includes(oldName)) return null;
  const out: string[] = [];
  for (const s of selected) {
    const v = s === oldName ? newName : s;
    if (!out.includes(v)) out.push(v);
  }
  return out;
}

/** True when the local CONNECT interface cache names `name` (signals or topic signals). */
/**
 * Plan the rename of the PLC signal at `path` to `newName` (plan-590 F5).
 * Side-effect free: the only call out is CONNECT's DRY RUN (`preview: true`).
 */
export async function planSignalRename(
  viewer: SignalRenameViewerLike, path: string, newName: string,
  env: SignalRenamePlanEnvironment = {}, options?: { keepLocal: boolean },
): Promise<SignalRenamePlan> {
  const body = await import('../../features/signal-rename-plan.body');
  return body.planSignalRename(viewer, path, newName, env, options);
}
