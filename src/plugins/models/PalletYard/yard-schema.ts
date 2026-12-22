// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { commandRegistry } from '@rv/core/hmi/rv-command-registry';
import { registerComponentSchema, registerParamApply } from '@rv/core/engine/rv-component-registry';
import { registerParamFieldResolver, registerParamRebuild, registerParamValidator, type FieldOp, type ParamFieldInfo, type ParamRebuildContext, type ParamValue } from '@rv/core/params/rv-param-field';
import { registerComponentRebuild, type ComponentParamTarget } from '@rv/core/planning/rv-planning-component-params';
import { DEFAULT_SIZE, NO_AGV_DOWNTIME, SIZE_MAX, SIZE_MIN, composeYard, defaultVehiclesFor, maxVehiclesFor, type AgvDowntime } from './yard-compose';
import type { YardPlanning } from './yard-planning';
import { AGV_DOWNTIME_STOCHASTIC_FIELD, AGV_MTBF_FIELD, AGV_MTTR_FIELD, VEHICLE_COUNT_FIELD, VEHICLE_COUNT_MAX, YARD_FIELDS, YARD_STRUCTURAL_FIELDS, yardFieldEntries, readYardFields } from './yard-fields';
import { registerYardInspector } from './yard-inspector';
export { AGV_DOWNTIME_STOCHASTIC_FIELD, AGV_MTBF_FIELD, AGV_MTTR_FIELD, VEHICLE_COUNT_FIELD, VEHICLE_COUNT_MAX, YARD_STRUCTURAL_FIELDS } from './yard-fields';

let schemaRegistered = false;
// Admission is address-free, as for VehicleCount. Candidate validation checks size.
const admittedFields = new Map(yardFieldEntries(composeYard(SIZE_MAX)));
/** Schema-driven Inspector rows and parameter admission for the yard root. */
export function registerPalletYardSchema(): void {
  if (schemaRegistered) return;
  schemaRegistered = true;
  commandRegistry.register({ id: 'palletYard.retryRebuild', label: 'Retry rebuild', scope: 'none', readOnly: false,
    available: true, unavailableReason: 'No loaded yard', argsSchema: {},
    impl: async () => ({ enabled: () => activePlugin ? true : { reason: 'No loaded yard' },
      run: async () => { if (!await activePlugin!.reconcileStoredFields()) throw new Error('The stored yard values could not be built'); } }),
  });
  registerComponentSchema('PalletYard', {
    stations: { type: 'json' },
    waitPointPathId: { type: 'string' },
    vehicles: { type: 'json' },
    production: { type: 'json' },
    shippingPauses: { type: 'json' },
    vehicle: { type: 'json' },
    battery: { type: 'json' },
    ...Object.fromEntries([...admittedFields].map(([field, def]) => [field, def.schema])),
    // Display anchors only: the registered family renderer edits the flat leaves.
    ...Object.fromEntries(Object.entries(YARD_FIELDS).filter(([, def]) => def.family)
      .map(([field]) => [field, { type: 'json' as const }])),
  });
  registerYardInspector();
  // How a written value reaches the running model: the yard rebuilds its structure.
  registerParamApply('PalletYard', 'rebuild');
  // The Inspector needs a `number` descriptor (that is the editor with min/max/step),
  // the parameter admission needs `integer` — half an AGV must be refused BEFORE a
  // rebuild is started, not by the composition throwing inside it.
  registerParamFieldResolver('PalletYard', yardParamFieldInfo);
  registerParamValidator('PalletYard', validateYardComponent);
  registerParamRebuild('PalletYard', rebuildYardComponent);
  registerComponentRebuild('PalletYard', rebuildYardFromWrittenExtras);
}

/** Integer admission and numeric bounds come from the same schema as the Inspector. */
function yardParamFieldInfo(_component: string, field: string, value?: ParamValue | null): (ParamFieldInfo & { storage?: 'flat' }) | null {
  let def = admittedFields.get(field);
  if (!def && value == null) {
    // Cleanup must also remove a dormant key outside today's composition range.
    const [family, id] = field.split('.');
    const declared = YARD_FIELDS[family];
    if (field.split('.').length === 2 && declared?.family && (declared.family === 'pick' ? /^A[1-9]\d*$/ : /^[AV][1-9]\d*$/).test(id ?? '')) def = declared;
  }
  if (!def) return null;
  // Admission is address-free: Size and VehicleCount may change together.
  // The candidate validator, rather than this descriptor, checks their relation.
  // The parameter writer must honor this opt-in before dotted variants can run.
  return { ...def.schema, effect: def.effect, type: def.schema.integer ? 'integer' : def.schema.type, ...(def.family ? { storage: 'flat' as const } : {}) };
}

/** Validate a complete apply candidate, or a partial candidate against the current document. */
export function validateYardComponent(candidate: Readonly<Record<string, unknown>>, _address?: string, ops?: readonly FieldOp[]): Record<string, string> {
  const stored = activePlugin?.yardExtras() ?? {};
  const value = (field: string): unknown => Object.prototype.hasOwnProperty.call(candidate, field)
    ? candidate[field] ?? YARD_FIELDS[field].schema.default
    : stored[field] ?? YARD_FIELDS[field].schema.default;
  const errors: Record<string, string> = {};
  for (const [field, def] of Object.entries(YARD_FIELDS)) {
    if (def.family) continue;
    const raw = value(field);
    const d = def.schema;
    if (d.type === 'number' && (typeof raw !== 'number' || !Number.isFinite(raw)
      || (def.schema.integer && !Number.isInteger(raw)) || (d.min !== undefined && raw < d.min)
      || (d.max !== undefined && raw > d.max))) {
      errors[field] = def.schema.integer ? 'Must be a whole number in range (at least 1 for the AGV count)' : 'Must be a number in range';
    }
  }
  const size = value('Size');
  if (typeof size === 'number' && Number.isInteger(size) && size >= SIZE_MIN && size <= SIZE_MAX) {
    const candidateYard = composeYard(size);
    const stationFields = new Map(yardFieldEntries(candidateYard).filter(([, def]) => def.family));
    const stationValue = (field: string): unknown => {
      const def = stationFields.get(field)!;
      return Object.prototype.hasOwnProperty.call(candidate, field)
        ? candidate[field] ?? def.schema.default : stored[field] ?? def.schema.default;
    };
    // The optional ops are the core handoff seam: a complete candidate also
    // contains dormant authored values, which must not be mistaken for edits.
    const touched = ops?.filter(op => op.op === 'set').map(op => op.field) ?? Object.keys(candidate).filter(field => !Object.is(candidate[field], stored[field]));
    for (const field of touched) {
      if (!Object.entries(YARD_FIELDS).some(([name, def]) => def.family && field.startsWith(`${name}.`))) continue;
      if (!stationFields.has(field)) errors[field] = `Station does not exist in a yard of ${size} modules`;
    }
    for (const [field, def] of stationFields) {
      const raw = stationValue(field);
      const d = def.schema;
      if (d.type === 'boolean' ? typeof raw !== 'boolean'
        : typeof raw !== 'number' || !Number.isFinite(raw) || raw < d.min! || raw > d.max!) {
        errors[field] = d.type === 'boolean' ? 'Must be true or false' : 'Must be a number in range';
      }
    }
    for (const kind of ['pick', 'drop'] as const) {
      const stations = candidateYard.stations.filter(s => s.kind === kind);
      if (!stations.some(s => stationValue(`StationActive.${s.id}`) !== false)) {
        errors[`StationActive.${stations[0].id}`] = kind === 'pick'
          ? 'At least one output must stay active' : 'At least one input must stay active';
      }
    }
  }
  const raw = value(VEHICLE_COUNT_FIELD);
  // An absent count follows the candidate size, rather than the global schema default.
  const authoredCount = Object.prototype.hasOwnProperty.call(candidate, VEHICLE_COUNT_FIELD)
    ? candidate[VEHICLE_COUNT_FIELD] : stored[VEHICLE_COUNT_FIELD];
  // Every write candidate must fit as a whole, including an unchanged authored count.
  // Only document reads use readVehicleCount's fallback for unusable stored data.
  if (authoredCount != null && typeof raw === 'number' && Number.isInteger(raw)
    && typeof size === 'number' && Number.isInteger(size) && size >= SIZE_MIN && size <= SIZE_MAX
    && raw > maxVehiclesFor(size)) {
    errors[VEHICLE_COUNT_FIELD] = `At most ${maxVehiclesFor(size)} AGVs fit a yard of ${size} modules`;
  }
  const every = value('ShippingEverySec');
  const duration = value('ShippingDurationSec');
  if (typeof every === 'number' && every <= 0) errors.ShippingEverySec = 'Must be greater than 0 s';
  if (typeof duration === 'number' && typeof every === 'number' && duration >= every) {
    errors.ShippingDurationSec = 'A pause must be shorter than its cycle';
  }
  const threshold = value('BatteryThreshold');
  const target = value('BatteryTarget');
  if (typeof threshold === 'number' && typeof target === 'number' && threshold >= target) {
    errors.BatteryThreshold = 'The charging threshold must be below the target';
  }
  return errors;
}

/**
 * `PalletYard.VehicleCount` of an rv_extras block, or null when the block does
 * not carry a usable one (absent, not a whole number, outside what `size` can
 * take) — then the size's own default applies. Never throws: a document is data.
 */
export function readVehicleCount(cfg: Readonly<Record<string, unknown>>, size: number): number | null {
  const raw = cfg[VEHICLE_COUNT_FIELD];
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1) return null;
  const max = size >= SIZE_MIN && size <= SIZE_MAX ? maxVehiclesFor(size) : VEHICLE_COUNT_MAX;
  return raw > max ? null : raw;
}

/**
 * The AGV breakdown parameters of an rv_extras block: every field that is
 * absent or unusable falls back to its default (MTBF 0 = no breakdowns). Never
 * throws: a document is data.
 */
export function readAgvDowntime(cfg: Readonly<Record<string, unknown>>): AgvDowntime {
  const mtbf = cfg[AGV_MTBF_FIELD];
  const mttr = cfg[AGV_MTTR_FIELD];
  const stochastic = cfg[AGV_DOWNTIME_STOCHASTIC_FIELD];
  return {
    mtbf: typeof mtbf === 'number' && Number.isFinite(mtbf) && mtbf >= 0 ? mtbf : NO_AGV_DOWNTIME.mtbf,
    mttr: typeof mttr === 'number' && Number.isFinite(mttr) && mttr > 0 ? mttr : NO_AGV_DOWNTIME.mttr,
    stochastic: typeof stochastic === 'boolean' ? stochastic : NO_AGV_DOWNTIME.stochastic,
  };
}

/**
 * The plugin instance of the loaded document — the rebuild handlers are
 * registered per TYPE (module level) but the rebuild needs the session: the
 * learned asset templates, the scene root and the current composition. Set in
 * `init`, cleared in `dispose`.
 */
let activePlugin: YardPlanning | null = null;

/** The plugin serving the loaded yard, or null (tests, diagnostics). */
export function activeYardPlugin(): YardPlanning | null { return activePlugin; }

/**
 * `paramApply: 'rebuild'` of `PalletYard` (plan-2015): the AGV count of the ops
 * becomes the structure of the yard. Runs INSIDE the apply's transaction, at a
 * standstill — an `unset` goes back to the size's own default
 * ({@link defaultVehiclesFor}), which is what "the field is absent" means.
 */
async function rebuildYardComponent(ops: readonly FieldOp[], ctx: ParamRebuildContext): Promise<void> {
  if (!ops.some((o) => YARD_STRUCTURAL_FIELDS.includes(o.field))) return;
  const plugin = activePlugin;
  if (!plugin) throw new Error('palletYard: no loaded yard to rebuild');
  // The apply rebuilds BEFORE it writes the fields: a field the ops do not name
  // keeps the value in effect (rv_extras), an `unset` goes back to its default
  // (for the AGV count: the size's own default).
  const cfg = plugin.yardExtras() ?? {};
  const effective = (field: string, unsetValue: unknown): unknown => {
    const op = ops.find((o) => o.field === field);
    if (!op) return cfg[field];
    return op.op === 'set' ? op.value : unsetValue;
  };
  const size = readYardFields({ Size: effective('Size', DEFAULT_SIZE) }).Size;
  const count = effective(VEHICLE_COUNT_FIELD, defaultVehiclesFor(size));
  const vehicles = readVehicleCount({ [VEHICLE_COUNT_FIELD]: count }, size) ?? defaultVehiclesFor(size);
  const downtime = readAgvDowntime({
    [AGV_MTBF_FIELD]: effective(AGV_MTBF_FIELD, NO_AGV_DOWNTIME.mtbf),
    [AGV_MTTR_FIELD]: effective(AGV_MTTR_FIELD, NO_AGV_DOWNTIME.mttr),
    [AGV_DOWNTIME_STOCHASTIC_FIELD]: effective(AGV_DOWNTIME_STOCHASTIC_FIELD, NO_AGV_DOWNTIME.stochastic),
  });
  await plugin.rebuildYard(size, vehicles, ctx, downtime);
}

/**
 * `registerComponentRebuild` of `PalletYard` (plan-2015) — the planning window's
 * COMPONENT parameters take the other shape: the owner has already written the
 * value into rv_extras and asks the type to re-read it. Same rebuild, read from
 * the field instead of from the op.
 */
async function rebuildYardFromWrittenExtras(
  targets: readonly ComponentParamTarget[],
  signal: AbortSignal,
): Promise<void> {
  if (!targets.some(t => YARD_FIELDS[t.field]?.effect === 'rebuild')) return;
  const plugin = activePlugin;
  if (!plugin) throw new Error('palletYard: no loaded yard to rebuild');
  await plugin.rebuildFromStoredCount(plugin.rebuildContext(signal));
}

export function setActiveYardPlanning(planning: YardPlanning | null): void { activePlugin = planning; }
