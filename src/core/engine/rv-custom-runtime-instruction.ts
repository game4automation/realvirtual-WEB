// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * RVCustomRuntimeInstruction — TypeScript counterpart of Unity
 * `CustomRuntimeInstruction.cs`.
 *
 * The richer sibling of WebError: a structured runtime instruction with five
 * types (Info/Maintenance/Warning/Error/Success), an ordered list of steps (each
 * with an instruction text, an optional camera target and an optional document
 * URL), an optional dismiss button, and a signal that pushes the card on a rising
 * edge and removes it on a falling edge.
 *
 * Web responsibilities:
 *  - register/remove the entry in the central InstructionRuntimeStore (drives the
 *    instruction panel) on signal edges,
 *  - keep a type-colored 3D highlight gizmo on the OWNING node lit while active,
 *  - highlight the CURRENT step's targets (highlightStep) as a type-colored fill
 *    overlay + silhouette edges (the same visual as the metadata object
 *    highlight) plus the pulsing OutlinePass status outline in the same color
 *    (rv-status-outline.ts — the CAD-import showcase model-style silhouette pulse).
 *
 * The per-step camera focus is driven by the panel plugin (View button →
 * viewer.fitToNodes / isolateNodes), not here.
 *
 * Gotchas handled (plan §2.5 / §5.1):
 *  - `steps` is read RAW from node.userData (NOT from an instance field): the
 *    schema has no field type for a nested object list, and resolveComponentRefs()
 *    would mutate any object reference inside it.
 *  - `ErrorColor` is read RAW via parseColorToHex (Unity Color has no FieldType),
 *    and only when UseCustomErrorColor is truthy; otherwise the type color is used.
 *  - target paths are resolved + the gizmo is created in onSceneReady (AABB correct
 *    after kinematic re-parenting). init() and onSceneReady() never throw.
 */

import { type Object3D } from 'three';
import type { ComponentContext, ComponentSchema, RVComponent } from './rv-component-registry';
import { registerComponent, setComponentInstance, loadSchemaFromSpec } from './rv-component-registry';
import type { GizmoHandle } from './rv-gizmo-manager';
import { NodeRegistry } from './rv-node-registry';
import {
  ERROR_BLINK_HZ,
  parseColorToHex,
  createErrorHighlightGizmo,
  createStatusHighlightGizmos,
} from './rv-error-visual';
import { showStatusOutline, hideStatusOutline } from './rv-status-outline';
import { wireDisplaySignal } from './rv-signal-wiring';
import { reportProblem, UNRESOLVED_INSTRUCTION_TARGET_CODE } from '../hmi/problems-store';
import type { InstructionEntry, InstructionStep } from './rv-instruction-runtime-store';
import { storedRefString } from './rv-stored-ref-label';

// ─── Types ────────────────────────────────────────────────────────────────

export type InstructionType = 'info' | 'maintenance' | 'warning' | 'error' | 'success';

/** Built-in default per-type 3D-highlight colors (0xRRGGBB). Drives the
 *  owning-node blink gizmo AND the per-step target gizmos. Authoritative
 *  mapping (per product spec, kept in sync with CustomRuntimeInstruction.cs
 *  GetTypeVisuals): info=blue, maintenance=purple, warning=orange-yellow,
 *  error=red, success=green. */
const DEFAULT_TYPE_COLOR: Record<InstructionType, number> = {
  info: 0x3399ff,       // blue
  maintenance: 0x9c27b0, // purple
  warning: 0xffb300,    // orange-yellow
  error: 0xe53935,      // red
  success: 0x43a047,    // green
};

/** Live per-type highlight palette. Mutable so a model/customer loader can
 *  recolor the instruction highlights via {@link setInstructionTypeColors}.
 *  Read lazily at gizmo-creation time; model plugins register BEFORE the GLB is
 *  parsed (ModelPluginManager.onModelLoading runs ahead of loadGLB), so an
 *  override set in registerModelPlugins() is already active for every marker. */
const TYPE_COLOR: Record<InstructionType, number> = { ...DEFAULT_TYPE_COLOR };

/** Override one or more instruction-type highlight colors (0xRRGGBB). Accepts a
 *  partial map, so a loader can recolor just 'maintenance' and leave the rest.
 *  Call from a model plugin's registerModelPlugins(); pair it with
 *  {@link resetInstructionTypeColors} in unregisterModelPlugins() so the palette
 *  does not leak into the next model. Non-finite values are ignored. */
export function setInstructionTypeColors(
  overrides: Partial<Record<InstructionType, number>>,
): void {
  for (const key of Object.keys(overrides) as InstructionType[]) {
    const v = overrides[key];
    if (typeof v === 'number' && Number.isFinite(v)) TYPE_COLOR[key] = v;
  }
}

/** Restore the built-in default instruction highlight palette. */
export function resetInstructionTypeColors(): void {
  Object.assign(TYPE_COLOR, DEFAULT_TYPE_COLOR);
}

/** Current highlight color for an instruction type (test/inspection helper). */
export function getInstructionTypeColor(type: InstructionType): number {
  return TYPE_COLOR[type] ?? DEFAULT_TYPE_COLOR.info;
}

// The enum-tolerant `type` map (C# enum string 'Error' OR int index '3' →
// lowercase internal value) now lives in the rv-ODT spec (schema/v1/rv-odt.json,
// CustomRuntimeInstruction.type.enumMap) and is loaded via loadSchemaFromSpec.

/** Default blink rate for the dauer-highlight when BlinkSpeed is absent from the
 *  GLB (matches the CustomRuntimeInstruction.cs field default). */
const DEFAULT_BLINK_HZ = 2;

/** Target paths already warned about (once per path per session — a stale
 *  reference would otherwise spam the console on every step navigation). */
const warnedTargetPaths = new Set<string>();

// ─── Step parsing (raw rv_extras → InstructionStep[]) ───────────────────────

/** Coerce ONE raw target reference (string path or `{path}` object) to a node
 *  path, or null when empty/invalid. */
function parseTargetRef(t: unknown, owner?: Object3D | null): string | null {
  // plan-769 Phase 3: a path, a `{ path }` record, or a web-saved `{ address }` /
  // `{ unresolvedPath }` — kept as a label the owner's `readStoredRef` reads back.
  return storedRefString(owner, t);
}

/** Coerce a raw rv_extras step entry to an InstructionStep (defensive).
 *  Reads BOTH the new `targetObjects` list (multi-target, highlighted in
 *  parallel) and the legacy single `targetObject` field, de-duplicated. */
function parseStep(raw: unknown, owner?: Object3D | null): InstructionStep | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const instruction = typeof r.instruction === 'string' ? r.instruction : '';

  const targetPaths: string[] = [];
  // New multi-target field: array of relative node-path strings (or `{path}`).
  const arr = r.targetObjects;
  if (Array.isArray(arr)) {
    for (const item of arr) {
      const p = parseTargetRef(item, owner);
      if (p && !targetPaths.includes(p)) targetPaths.push(p);
    }
  }
  // Legacy single-target field, appended for backward compatibility.
  const legacy = parseTargetRef(r.targetObject, owner);
  if (legacy && !targetPaths.includes(legacy)) targetPaths.push(legacy);

  const targetPath = targetPaths.length > 0 ? targetPaths[0] : null;
  const url = typeof r.url === 'string' && r.url.length > 0 ? r.url : null;
  return { instruction, targetPath, targetPaths, url };
}

/** Parse the raw `steps` value. Tolerant of BOTH a JSON array and the legacy
 *  numeric-keyed JObject (`{"0":…,"1":…}`) that pre-export-fix GLBs carry. */
export function parseSteps(raw: unknown, owner?: Object3D | null): InstructionStep[] {
  if (raw == null) return [];
  const list = Array.isArray(raw) ? raw : (typeof raw === 'object' ? Object.values(raw as object) : []);
  const out: InstructionStep[] = [];
  for (const item of list) {
    const step = parseStep(item, owner);
    if (step) out.push(step);
  }
  return out;
}

// ─── RVCustomRuntimeInstruction ─────────────────────────────────────────────

export class RVCustomRuntimeInstruction implements RVComponent {
  // Loaded from the rv-ODT specification (schema/v1/rv-odt.json, plan-187).
  // `type` stays enum-tolerant: the spec's enumMap maps the C# enum string
  // ('Error') AND the legacy int index ('3') to the lowercase internal value.
  // ErrorColor: NOT in the schema — Unity Color {r,g,b,a} has no FieldType.
  //   Read raw via parseColorToHex in init() (only when UseCustomErrorColor).
  // steps: NOT in the schema — no nested-object-list FieldType; read raw in init().
  // highlight (AbstractSelectionManager): irrelevant in the web — omitted.
  static readonly schema: ComponentSchema = loadSchemaFromSpec('CustomRuntimeInstruction');

  readonly node: Object3D;
  isOwner = true;

  // Schema-populated (exact C# Inspector field names)
  type: InstructionType = 'info';
  dismissible = true;
  /** When true, clicking the message also isolates the step's targets (web only). */
  Isolate = false;
  signal: string | null = null;
  BlinkSpeed = DEFAULT_BLINK_HZ;

  /** Node path — the InstructionRuntimeStore key. Cached once at construction. */
  readonly path: string;

  /** Parsed steps (read RAW from userData in init — never from a mutated field). */
  steps: InstructionStep[] = [];

  private _highlightHex = TYPE_COLOR.info;
  private _blinkHz = DEFAULT_BLINK_HZ;
  private _highlightGizmo?: GizmoHandle;
  /** Type-colored highlight gizmos for the CURRENT step's targets (parallel). */
  private _stepGizmos: GizmoHandle[] = [];
  /** Whether this instruction currently owns the OutlinePass status outline. */
  private _statusOutlineShown = false;
  private _unsubscribe?: () => void;
  private _ctx?: ComponentContext;
  /** Last raw signal level (for rising/falling edge detection). */
  private _signalHigh = false;
  /** Whether an entry is currently active (store has it / highlight shown). */
  private _active = false;
  /** Static (no-signal) mode → show once in onSceneReady, never re-show (F7). */
  private _static = false;
  /** Step index of the highlight currently shown (-1 = none). Kept so the
   *  highlight can be rebuilt once the load has finished - see _onModelLoaded. */
  private _highlightedStep = -1;
  /** Unsubscribe from the one-shot 'model-loaded' rebuild. */
  private _unsubscribeModelLoaded?: () => void;

  constructor(node: Object3D) {
    this.node = node;
    this.path = NodeRegistry.computeNodePath(node);
  }

  init(ctx: ComponentContext): void {
    this._ctx = ctx;

    // Read steps RAW from rv_extras (resolveComponentRefs would null targetObject).
    const rv = this.node.userData?.realvirtual as Record<string, Record<string, unknown>> | undefined;
    const block = rv?.['CustomRuntimeInstruction'];
    this.steps = parseSteps(block?.['steps'], this.node);

    // Highlight color: type color by default; custom only when UseCustomErrorColor.
    this._highlightHex = TYPE_COLOR[this.type] ?? TYPE_COLOR.info;
    if (block && block['UseCustomErrorColor']) {
      this._highlightHex = parseColorToHex(block['ErrorColor'], this._highlightHex);
    }
    // BlinkSpeed 0 is a valid, explicit setting: "no blinking, only highlight"
    // (the gizmo treats blinkHz <= 0 as a static highlight). Only a missing/NaN or
    // negative value falls back to the default blink rate.
    this._blinkHz = Number.isFinite(this.BlinkSpeed) && this.BlinkSpeed >= 0 ? this.BlinkSpeed : ERROR_BLINK_HZ;

    this.node.userData._rvType = 'CustomRuntimeInstruction';
    Object.defineProperty(this.node.userData, '_rvComponentInstance', {
      value: this, writable: true, configurable: true, enumerable: false,
    });

    // The step highlight and the owning-node gizmo copy SOURCE GEOMETRY and
    // WORLD TRANSFORMS at creation time. This component activates in
    // onSceneReady (scene-loader Phase 8d), which runs BEFORE the uber-material
    // bake and the motion-blob batching (Phases 10b-10d) dispose and re-bake
    // that geometry, and before the home pose is restored (Phase 10e). A
    // highlight built there therefore references freed geometry at a stale
    // pose: the card comes up with NO visible highlight until the operator
    // navigates a step, which rebuilds it against the finished scene.
    // Rebuild once when the load completes - 'model-loaded' is emitted after
    // all geometry phases.
    this._unsubscribeModelLoaded = ctx.events?.once('model-loaded', () => {
      this._unsubscribeModelLoaded = undefined;
      this._onModelLoaded();
    });

    // Subscribe only when a signal is bound. Read the initial level here but apply
    // it in onSceneReady (once the gizmo exists) — no flicker.
    if (this.signal) {
      // plan-427: via the helper, so the level is re-applied after reset /
      // reconnect. `_onSignal` is its own edge detector (`_signalHigh` compare),
      // which makes a replay of an unchanged level a no-op — and lets a level
      // that went high while the link was down still raise the instruction.
      // The FIRST call is special-cased: at init() the gizmo does not exist
      // yet, so the level is only recorded and `onSceneReady()` applies it (the
      // no-flicker contract the hand-written initial read had).
      let deferInitial = true;
      this._unsubscribe = wireDisplaySignal(ctx.signalStore, this.signal, (v) => {
        if (deferInitial) { deferInitial = false; this._signalHigh = !!v; return; }
        this._onSignal(!!v);
      }, undefined, ctx.reapply).unsubscribe;
      deferInitial = false;
    } else {
      // No signal → static display (F7): shown once, never re-shown after dismiss.
      this._static = true;
    }
  }

  /** Gizmo creation + initial-state application deferred to onSceneReady so the
   *  subtree AABB is correct AFTER kinematic re-parenting (matches RVWebError).
   *  Never throws (runOnSceneReady isolates per component, but be defensive). */
  onSceneReady(ctx: ComponentContext): void {
    this._ctx = ctx;
    // Resolve the step targets HERE and nowhere earlier (plan-734 F6/F7). This
    // is the first point at which the registry is final: node aliases are
    // registered (Phase 6) and kinematic re-parenting has already recomputed
    // the paths it moves (Phase 8b/8c). Both load paths — `loadGLB` and
    // `processExtras` for placed assets — run onSceneReady after those phases.
    //
    // Doing it lazily in `highlightStep()` (the old behaviour) meant a dead
    // target produced a console warning at most, on the step the operator
    // happened to navigate to, and nothing at all in the UI.
    this._resolveTargets(ctx);

    if (ctx.gizmoManager) {
      // Type-colored highlight on the owning node, hidden until active.
      this._highlightGizmo = createErrorHighlightGizmo(
        ctx.gizmoManager, this.node, 'Auto', this._highlightHex, this._blinkHz,
      );
    }

    if (this._static) {
      // Static display: activate once.
      this._setActive(true);
    } else if (this._signalHigh) {
      // Signal already high at load → active after onSceneReady (no rising edge fires).
      this._setActive(true);
    }
  }

  /**
   * Mark every step target that does not exist in the loaded model, and report
   * each one to the Problems panel.
   *
   * `reportProblem` is called UNCONDITIONALLY, deliberately not gated on the
   * module-level `warnedTargetPaths` set: that set is never cleared (not even
   * by `dispose()`), so a path warned about during an earlier model would
   * silently suppress the panel entry for the model actually on screen. The
   * problems store has its own, correct retire mechanism.
   */
  private _resolveTargets(ctx: ComponentContext): void {
    const registry = ctx.registry;
    for (const step of this.steps) {
      const unresolved = step.targetPaths.filter((p) => this._targetNode(registry, p) === null);
      step.unresolvedTargetPaths = unresolved;
      for (const path of unresolved) {
        reportProblem({
          id: `${UNRESOLVED_INSTRUCTION_TARGET_CODE}:${this.path}:${path}`,
          severity: 'warning',
          code: UNRESOLVED_INSTRUCTION_TARGET_CODE,
          title: 'Instruction target not found',
          // F16: a problem must always name what was looked for, or the user is
          // sent hunting through the hierarchy by eye.
          detail: `No node at "${path}" — the highlight and camera focus for this step do nothing.`,
          nodePath: this.path,
        });
      }
    }
  }

  /**
   * The node one step target names. plan-769 Phase 1b: a target is a STORED path
   * of this node's file — read by the file's verdict (its migration, by address),
   * never by a guessing stage; only a path the file does not carry (written this
   * session, or a document without an identity record) goes through `getNode`.
   */
  private _targetNode(registry: ComponentContext['registry'], path: string): Object3D | null {
    return registry.storedNode(this.node, path);
  }

  /** Build the store entry from the current parsed config. */
  private _buildEntry(): InstructionEntry {
    return {
      path: this.path,
      type: this.type,
      dismissible: this.dismissible,
      isolate: this.Isolate,
      dismissed: false,
      steps: this._effectiveSteps(),
      since: performance.now(),
      at: Date.now(),
    };
  }

  /** Keep the P0 technical fallback local to instruction text. It must
   * never become an authored model comment or enter the PLC projection. */
  private _signalComment(): string | null {
    if (!this.signal || !this._ctx) return null;
    const store = this._ctx.signalStore;
    const name = store.nameForPath(this.signal);
    if (!name) return null;
    // The facade explicitly prefers nonblank model text (including legacy
    // generated placeholders), then the selected PLC comment.
    const comment = store.getSignalMeta(name)?.comment;
    if (comment?.trim()) return comment;
    const source = store.sourceMeta?.(name);
    if (!source?.causality || source.valueReference === undefined) return null;
    return [source.description, source.unit ? `[${source.unit}]` : '',
      `${source.causality} · vr ${source.valueReference}`].filter(Boolean).join(' ');
  }

  /** Steps to display, with the bound signal's comment used as a fallback where
   *  no instruction text was authored: any step with empty text inherits it, and
   *  a signal-only instruction (no steps) yields a single comment-only step. */
  private _effectiveSteps(): InstructionStep[] {
    const comment = this._signalComment();
    if (!comment) return this.steps;
    if (this.steps.length === 0) {
      return [{
        instruction: comment, targetPath: null, targetPaths: [], url: null,
        unresolvedTargetPaths: [],
      }];
    }
    // The spread carries `unresolvedTargetPaths` along — this path builds a NEW
    // step literal, so a field the card reads has to survive it explicitly or
    // it is simply `undefined` whenever a bound signal has a comment.
    return this.steps.map((s) =>
      s.instruction.trim().length === 0 ? { ...s, instruction: comment } : s,
    );
  }

  private _onSignal(high: boolean): void {
    if (high === this._signalHigh) return;
    this._signalHigh = high;
    if (high) {
      // Rising edge → (re)show, clears any prior dismissed state via setActive.
      this._setActive(true);
    } else {
      // Falling edge → remove + reset dismissed state for the next rising edge.
      this._setActive(false);
    }
  }

  private _setActive(active: boolean): void {
    this._active = active;
    this._highlightGizmo?.setVisible(active);
    if (!active) this.clearStepHighlight();
    const store = this._ctx?.instructionStore;
    if (!store) return;
    if (active) store.setActive(this.path, this._buildEntry());
    else store.remove(this.path);
  }

  /** Highlight all target objects of the given step in parallel, in the
   *  instruction's type color — a fill overlay + silhouette edges (the same
   *  visual as the metadata object highlight) plus the pulsing OutlinePass
   *  status outline (rv-status-outline.ts; pulse rate follows BlinkSpeed,
   *  0 = static outline).
   *  Replaces any prior step highlight. The panel calls this on activation and
   *  on every step navigation. No-op / graceful when the gizmo manager is
   *  absent or a target path cannot be resolved. */
  highlightStep(index: number): void {
    this.clearStepHighlight();
    this._highlightedStep = index;
    const gm = this._ctx?.gizmoManager;
    const registry = this._ctx?.registry;
    if (!gm || !registry) return;
    const steps = this._effectiveSteps();
    const step = steps[index];
    if (!step) return;
    const targetNodes: Object3D[] = [];
    for (const path of step.targetPaths) {
      const node = this._targetNode(registry, path);
      if (!node) {
        if (!warnedTargetPaths.has(path)) {
          warnedTargetPaths.add(path);
          console.warn(
            `[RVCustomRuntimeInstruction] "${this.path}" step ${index + 1}: target "${path}" not found — highlight skipped`,
          );
        }
        continue;
      }
      targetNodes.push(node);
      this._stepGizmos.push(...createStatusHighlightGizmos(gm, node, this._highlightHex));
    }
    // Blinking outline via the OutlinePass status channel (the same visual as
    // the CAD-import showcase model severity pulse). Batched targets get invisible proxies.
    const om = this._ctx?.outlineManager;
    const scene = this._ctx?.scene;
    if (om && scene && targetNodes.length > 0) {
      showStatusOutline({ scene, outlineManager: om }, targetNodes, this._highlightHex, {
        ownerKey: this.path,
        pulsePeriod: this._blinkHz > 0 ? 1 / this._blinkHz : 0,
      });
      this._statusOutlineShown = true;
    }
  }

  /** Dispose the current step's target highlight gizmos + status outline. */
  clearStepHighlight(): void {
    this._highlightedStep = -1;
    for (const g of this._stepGizmos) g.dispose();
    this._stepGizmos = [];
    if (this._statusOutlineShown) {
      this._statusOutlineShown = false;
      const om = this._ctx?.outlineManager;
      const scene = this._ctx?.scene;
      if (om && scene) hideStatusOutline({ scene, outlineManager: om }, this.path);
    }
  }

  /** Rebuild every visual this component owns against the FINISHED scene.
   *  Runs once, on 'model-loaded'. A highlight created during the load points
   *  at geometry the batching phases have since disposed, so it draws nothing;
   *  recreating it here is what makes the very first step of an instruction
   *  that was already active at load time highlight like every later one. */
  private _onModelLoaded(): void {
    const ctx = this._ctx;
    if (!ctx) return;
    // Owning-node blink gizmo - same staleness, same remedy.
    if (this._highlightGizmo && ctx.gizmoManager) {
      this._highlightGizmo.dispose();
      this._highlightGizmo = createErrorHighlightGizmo(
        ctx.gizmoManager, this.node, 'Auto', this._highlightHex, this._blinkHz,
      );
      this._highlightGizmo.setVisible(this._active);
    }
    // Step highlight - only when one is actually shown right now.
    const step = this._highlightedStep;
    if (step >= 0) this.highlightStep(step);
  }

  /** Resolve the target nodes of a step (for camera framing by the panel). */
  stepTargetPaths(index: number): string[] {
    return this._effectiveSteps()[index]?.targetPaths ?? [];
  }

  /** Current active state (test/inspection helper). */
  isActive(): boolean {
    return this._active;
  }

  dispose(): void {
    this._unsubscribe?.();
    this._unsubscribe = undefined;
    this._unsubscribeModelLoaded?.();
    this._unsubscribeModelLoaded = undefined;
    this._highlightGizmo?.dispose();
    this._highlightGizmo = undefined;
    this.clearStepHighlight();
    this._ctx?.instructionStore?.remove(this.path);
    this._active = false;
    this._signalHigh = false;
  }
}

// ─── Self-register ──────────────────────────────────────────────────────

registerComponent({
  type: 'CustomRuntimeInstruction',
  displayName: 'Instruction',
  schema: RVCustomRuntimeInstruction.schema,
  capabilities: {
    pick: 'none',
    ui: { filter: 'Instructions', category: 'logic', badge: '#ab47bc' },
  },
  create: (node) => new RVCustomRuntimeInstruction(node),
  afterCreate: (inst, node) => {
    node.userData._rvType = 'CustomRuntimeInstruction';
    Object.defineProperty(node.userData, '_rvComponentInstance', {
      value: inst, writable: true, configurable: true, enumerable: false,
    });
    setComponentInstance(node, inst);
  },
});
