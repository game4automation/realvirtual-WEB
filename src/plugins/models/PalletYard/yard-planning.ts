// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Root component state and structural transactions for the yard. */
import type { Object3D } from 'three';
import { getActiveEditTarget } from '@rv/core/hmi/rv-edit-target';
import type { RvDocument } from '@rv/core/ops/rv-document';
import type { PlantParameters, PlantParameterContext } from '@rv/core/fleet/define-plant-plugin';
import type { StructuralResetContext } from '@rv/core/planning/rv-planning-params';
import { clearProblem, reportProblem } from '@rv/core/hmi/problems-store';
import { DEFAULT_SIZE, DEFAULT_VEHICLES, DEFAULT_YARD, NO_AGV_DOWNTIME, SIZE_MAX, SIZE_MIN, composeYardWithVehicles, defaultVehiclesFor, maxVehiclesFor, withDowntimes, type AgvDowntime, type YardComposition } from './yard-compose';
import { palletYardKpis, yardMeanOrderSec } from './yard-order-kpis';
import { derivePalletYardConfig } from './parameters';
import { learnYardTemplates, materializeYard, findYardNode, type YardTemplates, type MaterializeReport } from './yard-materialize';
import type { PalletYardConfig } from './layout';
import { scheduleYardFieldChange, SIZE_RECONCILE_PAUSE_REASON } from './yard-runtime';
import { registerPalletYardSchema, readAgvDowntime, readVehicleCount, activeYardPlugin, setActiveYardPlanning } from './yard-schema';
import { yardFieldEntries, yardFieldOf, readYardFields, readYardStationFields } from './yard-fields';

const sameDowntime = (a: AgvDowntime, b: AgvDowntime): boolean =>
  a.mtbf === b.mtbf && (a.mtbf === 0 || (a.mttr === b.mttr && a.stochastic === b.stochastic));

export class YardPlanning implements PlantParameters {
  private context: PlantParameterContext | null = null;
  private root: Object3D | null = null;
  private offStats: (() => void) | null = null;
  private offField: (() => void) | null = null;
  private get viewer() { return this.context?.viewer ?? null; }
  get runtime() { return this.context?.runtime ?? null; }
  /** The yard as it stands in the scene right now (`composeYard(n)`; the document's size after a load). */
  yard: YardComposition = DEFAULT_YARD;
  /** `PalletYard.Size` of the loaded document (the source the save keeps). */
  docSize = DEFAULT_SIZE;
  /**
   * `PalletYard.VehicleCount` of the loaded document, or null when the document
   * does not carry the field — then the size's own default applies and a size
   * change still scales the fleet (plan-2015). A value the user, a variant or an
   * experiment set is kept across size changes; a count that no longer fits
   * uses the new size's default until a size where it fits is selected again.
   */
  docVehicles: number | null = null;
  /**
   * AGV breakdowns in effect (`PalletYard.AgvMtbf` / `AgvMttr` /
   * `AgvDowntimeStochastic`): the document's, or what a variant / experiment /
   * hand edit set since. Every composition of this session carries them, so a
   * changed AGV count keeps one `Downtime` per vehicle.
   */
  docDowntime: AgvDowntime = NO_AGV_DOWNTIME;
  /** Pose compensation per asset, learned from the loaded document (yard-materialize.ts). */
  private templates: YardTemplates | null = null;
  /** A materialisation failed half-way: the next structural reset rebuilds even at the same size. */
  private structureDirty = false;
  private handEdits = new AbortController();
  private rebuildFields = new Set<string>();
  private offRebuild: (() => void) | null = null;
  private fieldWork: Promise<void> | null = null;
  private boundResetFields: Record<string, number | boolean> = {};
  /** Authored structure and the last complete layout differ after a failed rebuild. */
  failedRebuild: { wanted: YardComposition; built: YardComposition; fields: Record<string, unknown>; complete: boolean } | null = null;
  /** Joins local event work for callers that need the resulting geometry. */
  fieldRebuild: Promise<void> = Promise.resolve();
  /** What the last materialisation changed (diagnostics, tests). */
  lastMaterialize: MaterializeReport | null = null;

  adoptDocument(root: Object3D, ctx: PlantParameterContext): void {
    this.handEdits.abort();
    this.offRebuild?.(); this.offRebuild = null; this.rebuildFields.clear();
    this.failedRebuild = null;
    this.fieldRebuild = Promise.resolve();
    this.fieldWork = null;
    this.boundResetFields = {};
    this.viewer?.setSimulationPaused(SIZE_RECONCILE_PAUSE_REASON, false);
    clearProblem('pallet-yard-load-rebuild');
    this.offField?.(); this.offField = null;
    this.offStats?.(); this.offStats = null;
    this.handEdits = new AbortController();
    this.context = ctx;
    this.root = root;
    registerPalletYardSchema();
    this.reportLegacyValues(root);
    setActiveYardPlanning(this);
    this.offField = ctx.viewer.on('component-field-changed', e => {
      if (e.componentType !== 'PalletYard') return;
      const node = ctx.viewer.registry?.getNode(e.nodePath);
      if (node !== findYardNode(root, 'PalletYardRoot')) return;
      const def = yardFieldOf(e.fieldName, this.yard);
      if (!def) return;
      this.onRootFieldEdited(e.fieldName, ctx.viewer.registry?.getAddressForNode?.(node!) ?? undefined);
    });
    const yardRoot = findYardNode(root, 'PalletYardRoot');
    const cfgNode = yardRoot ? (yardRoot.userData?.realvirtual as Record<string, unknown> | undefined)?.PalletYard as Record<string, unknown> | undefined : undefined;
    if (!yardRoot || !cfgNode) { this.yard = DEFAULT_YARD; this.templates = null; this.docVehicles = null; this.docDowntime = NO_AGV_DOWNTIME; return; }
    this.docSize = readYardFields(cfgNode).Size;
    this.docVehicles = readVehicleCount(cfgNode, this.docSize);
    this.docDowntime = readAgvDowntime(cfgNode);
    this.yard = this.composeFor(this.docSize);
    // Structural edits are transient. A saved root Size may differ from the
    // source placements, whose poses must be used to learn the asset templates.
    const references = yardRoot.children.filter(n => !!n.userData?.realvirtual?.AssetReference);
    const sourceSize = references.filter(n => /^Conveyor_A\d+$/.test(n.name)).length;
    const sourceVehicles = references.filter(n => /^Stapler_\d+$/.test(n.name)).length;
    if (sourceSize >= SIZE_MIN && sourceSize <= SIZE_MAX && sourceVehicles >= 1
      && sourceVehicles <= maxVehiclesFor(sourceSize)) {
      this.yard = this.composeFor(sourceSize, sourceVehicles);
    }
    this.templates = learnYardTemplates(root, this.yard);
    this.boundResetFields = this.resetFields();
    const kpis = palletYardKpis({ counters: () => this.runtime?.counters ?? null,
      simSeconds: () => this.runtime?.simSeconds ?? 0, meanOrderSec: () => yardMeanOrderSec(this.runtime) });
    this.offStats = ctx.viewer.stats?.register({ id: 'planning.kpis:palletYard', title: 'PalletYard', order: 30,
      rows: () => kpis.map(kpi => {
        const value = kpi.read();
        return { key: kpi.key, label: kpi.label, unit: kpi.unit,
          value: value !== null && kpi.decimals !== undefined ? Number(value.toFixed(kpi.decimals)) : value };
      }),
    }) ?? null;
    this.structureDirty = false;
    const target = this.composeFor(this.docSize, this.docVehicles);
    if (this.yard.size !== target.size || this.yard.counts.vehicles !== target.counts.vehicles) void this.reconcileStoredFields();
  }

  async reconcileStoredFields(fields: Record<string, unknown> = { Size: this.yardExtras()?.Size }): Promise<boolean> {
    const viewer = this.viewer;
    const root = this.root;
    const signal = this.handEdits.signal;
    const openId = viewer?.documentOpenId;
    const alive = () => !signal.aborted && this.root === root && viewer?.currentModelRoot === root
      && viewer?.documentOpenId === openId;
    if (!viewer || !root || !alive()) return false;
    const ctx = this.rebuildContext(signal);
    const previous = this.yard;
    const downtime = this.docDowntime;
    const vehicles = this.docVehicles;
    const wanted = this.wantedComposition();
    viewer.simulationKernel?.desControl?.()?.cancelFastForward?.();
    viewer.setSimulationPaused(SIZE_RECONCILE_PAUSE_REASON, true);
    let built = false;
    try {
      await viewer.whenSceneReady();
      if (!alive()) return false;
      // Undo back to the complete layout needs no materialization or reset.
      if (this.matchesStoredFields()) { this.clearFailedRebuild(); return true; }
      await viewer.structuralEdit(async () => {
        if (!alive()) return;
        try {
          await this.rebuildFromStoredCount(ctx);
          if (!alive()) return;
          built = true;
        } catch (error) {
          if (!alive()) return;
          console.warn('[PalletYard] the authored fields could not be built', error);
          let complete = false;
          try {
            await this.materialize(previous, ctx);
            if (!alive()) return;
            this.docVehicles = vehicles;
            this.docDowntime = downtime;
            complete = true;
          } catch (restoreError) {
            if (!alive()) return;
            console.warn('[PalletYard] the previous layout could not be restored', restoreError);
          }
          if (!alive()) return;
          this.failedRebuild = { wanted, built: previous, fields, complete };
          this.reportFailedRebuild();
        }
      });
      if (!alive()) return false;
      // A newer edit may have arrived while placements were loading.
      if (this.matchesStoredFields()) this.clearFailedRebuild();
    } catch (error) {
      if (!alive()) return false;
      console.warn('[PalletYard] the yard rebuild could not finish', error);
      this.failedRebuild = { wanted, built: previous, fields, complete: !this.structureDirty };
      this.reportFailedRebuild();
    }
    return built;
  }

  /** Capture the document at the event, then reconcile its final state once the
   * transaction or replay finishes. History is only a completion signal.
   */
  private onRootFieldEdited(field: string, address?: string): void {
    const viewer = this.viewer;
    const root = this.root;
    if (!viewer || !root) return;
    const target = getActiveEditTarget();
    const key = target.documentKey as { document?: RvDocument; onHistoryChange?: unknown } | undefined;
    const doc = target.assetDocument?.document ?? key?.document ?? (key?.onHistoryChange ? key as RvDocument : undefined);
    const openId = viewer.documentOpenId;
    const signal = this.handEdits.signal;
    const alive = () => !signal.aborted && this.root === root && viewer.currentModelRoot === root
      && viewer.documentOpenId === openId;
    if (!alive()) return;
    // Idle writes must reach the simulation clock synchronously, including writes
    // made from a model event. A known document only controls transaction timing.
    if (!doc?.busy && !doc?.inTransaction && !this.offRebuild && !this.fieldWork
      && yardFieldOf(field, this.yard)?.effect === 'live') {
      this.applyRootLive(field, address);
      return;
    }
    // Live fields also use the final candidate: a valid pair can have invalid intermediate values.
    this.rebuildFields.add(field);
    if (yardFieldOf(field, this.yard)?.effect === 'rebuild') {
      viewer.simulationKernel?.desControl?.()?.cancelFastForward?.();
      viewer.setSimulationPaused(SIZE_RECONCILE_PAUSE_REASON, true);
    }
    if (this.offRebuild) return;
    let finish!: () => void;
    this.fieldRebuild = new Promise<void>(resolve => { finish = resolve; });
    let offIdle = () => {};
    const cleanup = () => {
      offIdle();
    };
    const cancel = () => { cleanup(); this.offRebuild = null; this.rebuildFields.clear(); finish(); };
    this.offRebuild = cancel;
    const settle = () => {
      if (this.offRebuild !== cancel) return;
      if (!alive()) { cancel(); return; }
      if (!doc?.isDisposed && (doc?.busy || doc?.inTransaction)) return;
      cleanup();
      this.offRebuild = null;
      const names = [...this.rebuildFields];
      this.rebuildFields.clear();
      const apply = (): Promise<unknown> | void => {
        if (!alive()) return;
        const fields = Object.fromEntries(names.map(name => [name, this.yardExtras()?.[name]]));
        const effects = names.map(name => yardFieldOf(name, this.yard)?.effect);
        if (effects.includes('rebuild')) return this.reconcileStoredFields(fields);
        const resetFields = this.resetFields();
        if (effects.includes('reset') && names.some(name =>
          yardFieldOf(name, this.yard)?.effect === 'reset'
          && !Object.is(resetFields[name], this.boundResetFields[name]))) {
          this.context?.prepareUnbind();
          viewer.resetSimulation();
        } else for (const name of names) this.applyRootLive(name, address);
      };
      const failed = (error: unknown) => { if (alive()) console.warn('[PalletYard] the field effect could not finish', error); };
      try {
        const work = this.fieldWork ? this.fieldWork.then(apply) : apply();
        if (!work) { finish(); return; }
        const pending = work.then(() => {}, failed).finally(() => {
          if (this.fieldWork === pending) this.fieldWork = null;
          finish();
        });
        this.fieldWork = pending;
      } catch (error) { failed(error); finish(); }
    };
    if (doc) offIdle = doc.subscribe(settle);
    // A write need not produce any history notification (or use the active target).
    queueMicrotask(settle);
  }

  private resetFields(): Record<string, number | boolean> {
    const extras = this.yardExtras() ?? {};
    const fields: Record<string, number | boolean> = { ...readYardFields(extras), ...readYardStationFields(this.yard, extras) };
    return Object.fromEntries(yardFieldEntries(this.yard).filter(([, def]) => def.effect === 'reset')
      .map(([name]) => [name, fields[name]]));
  }

  private wantedComposition(): YardComposition {
    const extras = this.yardExtras() ?? {};
    const size = readYardFields(extras).Size;
    return this.composeFor(size, readVehicleCount(extras, size), readAgvDowntime(extras));
  }

  private matchesStoredFields(): boolean {
    const wanted = this.wantedComposition();
    return !this.structureDirty && wanted.size === this.yard.size
      && wanted.counts.vehicles === this.yard.counts.vehicles
      && sameDowntime(readAgvDowntime(this.yardExtras() ?? {}), this.docDowntime);
  }

  /** A successful apply also reaches this check when its final fields are bound. */
  reconcileBuiltFields(): void {
    this.boundResetFields = this.resetFields();
    if (this.failedRebuild && this.matchesStoredFields()) this.clearFailedRebuild();
  }

  private clearFailedRebuild(): void {
    this.failedRebuild = null;
    clearProblem('pallet-yard-load-rebuild');
    this.viewer?.setSimulationPaused(SIZE_RECONCILE_PAUSE_REASON, false);
  }

  private reportFailedRebuild(): void {
    const failure = this.failedRebuild!;
    this.viewer?.setSimulationPaused(SIZE_RECONCILE_PAUSE_REASON, true);
    const fields = Object.entries(failure.fields).map(([field, value]) => `${field} ${String(value ?? 'default')}`).join(', ');
    reportProblem({ id: 'pallet-yard-load-rebuild', code: 'pallet-yard-load-rebuild', severity: 'error',
      title: `The pallet yard could not be rebuilt for ${fields}`,
      detail: failure.complete
        ? `It still shows the previous layout (Size ${failure.built.size}, VehicleCount ${failure.built.counts.vehicles}). Undo the change (Ctrl+Z) or change the value again to retry.`
        : 'The layout is incomplete. Reopen this document before running it.',
      action: { label: 'Retry rebuild', commandId: 'palletYard.retryRebuild', args: {} } });
  }

  private applyRootLive(field: string, address?: string): void {
    const def = yardFieldOf(field, this.yard);
    const runtime = this.runtime;
    if (!runtime || def?.effect !== 'live') return;
    const extras = this.yardExtras() ?? {};
    const fields = { ...readYardFields(extras), ...readYardStationFields(this.yard, extras) };
    const value = fields[field as keyof typeof fields];
    if (address) scheduleYardFieldChange(runtime, field, value, { address, component: 'PalletYard', field });
    else scheduleYardFieldChange(runtime, field, value);
  }

  /** Root fields are authoritative, including the stations of the current composition. */
  currentConfig(): PalletYardConfig {
    return derivePalletYardConfig(this.yard, this.yardExtras() ?? {});
  }

  composeFor(size: number, vehicles: number | null = this.docVehicles, downtime: AgvDowntime = this.docDowntime): YardComposition {
    const want = vehicles === null || vehicles > maxVehiclesFor(size) ? defaultVehiclesFor(size) : Math.max(1, vehicles);
    if (size === DEFAULT_SIZE && want === DEFAULT_VEHICLES) return withDowntimes(DEFAULT_YARD, downtime);
    return composeYardWithVehicles(size, want, downtime);
  }

  /** Materialize the requested composition and remember what stands there. */
  private async materialize(next: YardComposition, ctx: Pick<StructuralResetContext, 'awaitPlacements' | 'signal'>): Promise<void> {
    const viewer = this.viewer;
    const root = this.root;
    if (!viewer || !root) throw new Error('palletYard: no scene to rebuild');
    if (!this.templates) throw new Error('palletYard: the loaded document is not a PalletYard (no templates)');
    const openId = viewer.documentOpenId;
    if (ctx.signal.aborted || viewer.currentModelRoot !== root) throw new Error('palletYard: document changed');
    this.structureDirty = true;
    const report = await materializeYard(viewer as unknown as Parameters<typeof materializeYard>[0], root, next, this.templates, ctx);
    if (ctx.signal.aborted || this.root !== root || this.viewer !== viewer || viewer.documentOpenId !== openId || viewer.currentModelRoot !== root) throw new Error('palletYard: document changed');
    this.lastMaterialize = report;
    this.structureDirty = false;
    this.yard = next;
  }

  /**
   * Rebuild the yard to `vehicles` AGVs (plan-2015) — the body both the
   * `paramApply: 'rebuild'` handler and the Inspector edit run. Out-of-range
   * values throw here, not silently compose something else; the apply then
   * rolls the value back and calls the handler again with the previous one.
   */
  async rebuildYard(
    size: number, vehicles: number, ctx: Pick<StructuralResetContext, 'awaitPlacements' | 'signal'>,
    downtime: AgvDowntime = this.docDowntime,
  ): Promise<void> {
    if (ctx.signal.aborted) throw new Error('palletYard: document changed');
    const next = composeYardWithVehicles(size, vehicles, downtime);
    if (!this.structureDirty && size === this.yard.size && vehicles === this.yard.counts.vehicles
      && sameDowntime(downtime, this.docDowntime)) {
      this.docVehicles = vehicles;
      this.docDowntime = downtime;
      return;
    }
    this.context?.prepareUnbind();
    this.docVehicles = vehicles;
    this.docDowntime = downtime;
    await this.materialize(next, ctx);
  }

  /** A rebuild context of this session: wait for the instancer, abort with `signal`. */
  rebuildContext(signal: AbortSignal): Pick<StructuralResetContext, 'awaitPlacements' | 'signal'> {
    const viewer = this.viewer;
    const root = this.root;
    const openId = viewer?.documentOpenId;
    return { signal, awaitPlacements: async () => {
      if (signal.aborted || viewer?.documentOpenId !== openId || viewer?.currentModelRoot !== root) throw new Error('palletYard: document changed');
      await viewer?.placements.whenMaterialized();
      if (signal.aborted || viewer?.documentOpenId !== openId || viewer?.currentModelRoot !== root) throw new Error('palletYard: document changed');
    } };
  }

  /** The `PalletYard` rv_extras block of the loaded scene, or null. */
  yardExtras(): Record<string, unknown> | null {
    const root = this.root;
    const yardRoot = root ? findYardNode(root, 'PalletYardRoot') : null;
    const rv = yardRoot ? yardRoot.userData?.realvirtual as Record<string, unknown> | undefined : undefined;
    return (rv?.PalletYard as Record<string, unknown> | undefined) ?? null;
  }

  /**
   * Rebuild to the AGV count that STANDS IN rv_extras right now (plan-2015) —
   * the component rebuild path, which writes the value first and asks the type to re-read
   * it. Nothing to do when the structure already matches.
   */
  async rebuildFromStoredCount(ctx: Pick<StructuralResetContext, 'awaitPlacements' | 'signal'>): Promise<void> {
    const cfg = this.yardExtras();
    if (!cfg) throw new Error('palletYard: the loaded document is not a PalletYard');
    const size = readYardFields(cfg).Size;
    const want = readVehicleCount(cfg, size) ?? defaultVehiclesFor(size);
    const downtime = readAgvDowntime(cfg);
    if (this.matchesStoredFields()) { this.docVehicles = want; this.clearFailedRebuild(); return; }
    await this.rebuildYard(size, want, ctx, downtime);
    if (!ctx.signal.aborted && this.matchesStoredFields()) this.clearFailedRebuild();
  }

  private reportLegacyValues(root: Object3D): void {
    clearProblem('pallet-yard-legacy-planning');
    const block = root.userData?.realvirtual?.PlanningScenarios;
    const scenarios = block && typeof block === 'object' ? block.scenarios : undefined;
    if (!scenarios || typeof scenarios !== 'object') return;
    const keys = new Set(Object.values(scenarios).flatMap(values =>
      values && typeof values === 'object' ? Object.keys(values).filter(key => key.startsWith('palletYard.')) : []));
    if (!keys.size) return;
    reportProblem({ id: 'pallet-yard-legacy-planning', code: 'pallet-yard-legacy-planning', severity: 'info',
      title: 'Saved PalletYard planning values are not applied',
      detail: `${keys.size} saved planning values are retained in this document. Edit the PalletYardRoot component fields in the Inspector or use variants.`,
    });
  }

  dispose(): void {
    this.handEdits.abort();
    this.offRebuild?.(); this.offRebuild = null; this.rebuildFields.clear();
    this.failedRebuild = null;
    this.fieldRebuild = Promise.resolve();
    this.fieldWork = null;
    this.boundResetFields = {};
    this.viewer?.setSimulationPaused(SIZE_RECONCILE_PAUSE_REASON, false);
    clearProblem('pallet-yard-load-rebuild');
    this.offField?.(); this.offField = null;
    this.offStats?.(); this.offStats = null;
    if (activeYardPlugin() === this) setActiveYardPlanning(null);
    clearProblem('pallet-yard-legacy-planning');
    this.context = null;
    this.root = null; this.templates = null;
    this.yard = DEFAULT_YARD; this.docSize = DEFAULT_SIZE; this.docVehicles = null; this.docDowntime = NO_AGV_DOWNTIME;
    this.structureDirty = false;
  }
}
