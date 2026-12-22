// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * registry.ts — dual-discovery for material-flow definitions (Plan 194 §2.6).
 *
 * `registerMaterialFlow(def)` wires a definition into THREE discovery paths:
 *
 *  1. Continuous-matcher — keeps the definition in a registry keyed by `type`,
 *     with its `models[]` globs. `matchMaterialFlows(name)` resolves all
 *     definitions whose globs match a loaded model name (via the existing
 *     `compileGlob`/`matchesAny` from behaviors.ts). The ContinuousRunner (P1)
 *     plus the BehaviorManager shim use this.
 *
 *  2. registerComponent adapter — registers the definition's `schema` under its
 *     `type` so the GLB loader auto-maps `rv_extras[type]` → instance props,
 *     using a thin adapter component (material-flow-adapter.ts). This makes a
 *     material-flow type visible to the inspector / hierarchy like any other
 *     component, without requiring the DES runner.
 *
 *  3. Named-action namespace — for every hook present in `def.des`, the action
 *     name `<type>.<Hook>` (e.g. 'Conveyor.Arrival') is reserved. The actual
 *     int-dispatch registration into the DES named-action table happens in the
 *     private `des-hook-adapter` (P5); here we only record the names so the
 *     public side can introspect them deterministically.
 */

import type { Object3D } from 'three';
import { RV_PLACEMENT_DISABLED_KEY } from '../engine/rv-authored-keys';
import {
  registerComponentSchema,
  registerParamApply,
  getRegisteredFactories,
  type ComponentSchema,
} from '../engine/rv-component-registry';
import { matchesAny } from '../glob-match';
import type { MaterialFlowDefinition } from './define-material-flow';

// ─── Registry state ─────────────────────────────────────────────────────

interface RegisteredFlow {
  readonly type: string;
  readonly models: string[];
  readonly def: MaterialFlowDefinition;
  /** Reserved DES action names `<type>.<Hook>` (for the private runner, P5). */
  readonly desActions: string[];
}

const _flows = new Map<string, RegisteredFlow>();

/** DES hook names recognised in a `des` block (Plan 194 §2.2). */
const DES_HOOK_NAMES = [
  'canAccept', 'onAccept', 'onArrival', 'onProcessComplete', 'onRotateComplete',
  'onGenerate', 'onAutoRelease', 'onDownstreamReady', 'onSignalChanged',
] as const;

/** Hook name → DES action suffix (e.g. onArrival → Arrival, canAccept → CanAccept). */
function hookToActionSuffix(hook: string): string {
  const s = hook.startsWith('on') ? hook.slice(2) : hook;
  return s.charAt(0).toUpperCase() + s.slice(1);
}

// ─── Public API ─────────────────────────────────────────────────────────

/**
 * Register a material-flow definition for dual discovery. Idempotent-overwrite
 * per `type` (a re-`defineMaterialFlow` of the same type — e.g. HMR — replaces).
 */
export function registerMaterialFlow(def: MaterialFlowDefinition): void {
  const type = def.type;
  if (!type) {
    console.warn('[material-flow] registerMaterialFlow: definition has no type — skipped');
    return;
  }
  const models = def.models ?? [];

  // 1. Continuous-matcher entry + 3. reserved DES action names.
  const desActions: string[] = [];
  if (def.des) {
    for (const hook of DES_HOOK_NAMES) {
      if (typeof def.des[hook] === 'function') {
        desActions.push(`${type}.${hookToActionSuffix(hook)}`);
      }
    }
  }
  _flows.set(type, { type, models, def, desActions });

  // plan-630 §2.14: a type the DES runner binds re-reads its schema fields from the
  // extras on `reconfigureFromExtras` — its config fields can be planning parameters.
  // Set BEFORE the factory guard below: an engine-owned type (Source) is bound by the
  // DES runner through THIS definition all the same.
  if (desActions.length > 0) registerParamApply(type, 'des-extras');

  // 2. registerComponent schema adapter — make the type loader/inspector visible.
  //    We register only the SCHEMA (not a full create() factory) here, which is
  //    enough for GLB extras auto-mapping + inspector visibility and stays
  //    DES-runner-independent. The full adapter component (extends/implements
  //    the DES handshake) is material-flow-adapter.ts, attached by the runners.
  //
  //    GUARD: when an engine component FACTORY already owns this type (e.g.
  //    'Source' → RVSource, 'Sink' → RVSink), it has already registered the
  //    richer schema (incl. its own CONSUMED fields) and capabilities (badge
  //    colour, hoverable). Overwriting them here would clobber the
  //    engine's inspector schema/badge with the generic MaterialFlow ones — a
  //    regression. The continuous-matcher entry + reserved DES action names
  //    above are all the material-flow registry needs for such types; the engine
  //    factory remains the source of truth for loader/inspector. So we skip the
  //    schema-adapter step when a factory already owns the type.
  if (getRegisteredFactories().has(type)) return;
  try {
    registerComponentSchema(type, def.schema as ComponentSchema, {
      ui: { filter: 'MaterialFlow', category: 'material-flow', tooltip: 'des-component' },
      ...(def.bake ? { bake: def.bake } : {}),
      ...(def.pick ? { pick: def.pick } : {}),
      ...(def.desIdType !== undefined ? { desIdType: def.desIdType } : {}),
      ...(def.carriesToPlacementRoot !== undefined ? { carriesToPlacementRoot: def.carriesToPlacementRoot } : {}),
      ...(def.authorable !== undefined ? { authorable: def.authorable } : {}),
    });
  } catch (e) {
    console.warn(`[material-flow] registerComponentSchema('${type}') failed:`, e);
  }
}

/** All definitions whose `models[]` globs match `name` (continuous-matcher). */
export function matchMaterialFlows(name: string): MaterialFlowDefinition[] {
  const out: MaterialFlowDefinition[] = [];
  for (const f of _flows.values()) {
    if (matchesAny(f.models, name)) out.push(f.def);
  }
  return out;
}

/** Lookup a single registered definition by `type`. */
export function getMaterialFlow(type: string): MaterialFlowDefinition | undefined {
  return _flows.get(type)?.def;
}

/**
 * Dual discovery for ONE node (plan-455 F7) — the single source of truth both
 * kernels bind through.
 *
 * A node resolves to a material-flow definition in two independent ways:
 *
 *  1. **Name** — `matchName` (a GLB filename or a placed LayoutObject's asset
 *     name) matches a definition's `models[]` globs. Pass `''` to skip this
 *     branch entirely: an ordinary inner node has no asset name, and a
 *     definition globbed `['*']` must not swallow every node in the scene.
 *  2. **Payload** — the node carries `userData.realvirtual[<type>]` for a
 *     registered type. This is what binds an EMBEDDED component whose name says
 *     nothing about it (Plan 194 §2.6: a self-spawning `EuropalletLoaded`
 *     carrying a `Source`; plan-455: the `AGV_1/2/3` of a saved scene).
 *
 * De-duplicated by `type`, so a node that matches BOTH ways yields exactly one
 * definition (plan-455 F3). Pure — no registry writes, no node mutation.
 *
 * Lives in the public core on purpose: the private DES scene binding imports it
 * rather than keeping the second copy that used to drift (plan-455 F7).
 */
export function resolveNodeMaterialFlows(node: Object3D, matchName: string): MaterialFlowDefinition[] {
  if (node.userData?.[RV_PLACEMENT_DISABLED_KEY] === true) return [];
  const byType = new Map<string, MaterialFlowDefinition>();
  if (matchName) {
    for (const def of matchMaterialFlows(matchName)) byType.set(def.type, def);
  }
  const rv = node.userData?.realvirtual as Record<string, unknown> | undefined;
  if (rv) {
    for (const key of Object.keys(rv)) {
      const def = getMaterialFlow(key);
      if (def) byType.set(def.type, def);
    }
  }
  return [...byType.values()];
}

/**
 * The material-flow types a node carries as `rv_extras` payload — the
 * payload-only half of {@link resolveNodeMaterialFlows}, for callers that
 * dispatch by type rather than by definition (the continuous BehaviorManager).
 *
 * Returns `[]` for the overwhelming majority of nodes (no `realvirtual` extras
 * at all), which keeps the load-time traverse cheap.
 */
export function extrasMaterialFlowTypes(node: Object3D): string[] {
  if (node.userData?.[RV_PLACEMENT_DISABLED_KEY] === true) return [];
  const rv = node.userData?.realvirtual as Record<string, unknown> | undefined;
  if (!rv) return [];
  let out: string[] | null = null;
  for (const key of Object.keys(rv)) {
    if (_flows.has(key)) (out ??= []).push(key);
  }
  return out ?? [];
}

/**
 * True when an ENGINE component factory owns `type` (e.g. `Source` → `RVSource`,
 * `Sink` → `RVSink`), i.e. the scene loader already constructs a real driver for
 * every `rv_extras[type]` it finds.
 *
 * The continuous extras dispatch consults this and steps aside for such types —
 * see the ownership note in `behaviors.ts`. Same guard, same reason as the
 * schema-adapter skip in {@link registerMaterialFlow} above.
 */
export function isEngineOwnedFlowType(type: string): boolean {
  return getRegisteredFactories().has(type);
}

/** All registered definitions (diagnostics / runner enumeration). */
export function allMaterialFlows(): MaterialFlowDefinition[] {
  return [..._flows.values()].map(f => f.def);
}

/** Reserved DES action names `<type>.<Hook>` for a type (private runner, P5). */
export function getDesActionNames(type: string): string[] {
  return _flows.get(type)?.desActions.slice() ?? [];
}

/** Test-only: clear the registry. */
export function _resetMaterialFlowRegistry(): void {
  _flows.clear();
}
