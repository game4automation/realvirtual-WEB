// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Object3D } from 'three';
import type { MuArrival, MuIdentity, MuSpawn } from '../../core/sim-mu-lifecycle';
import type { MaterialFlowDefinition } from '../../core/material-flow/define-material-flow';
import { isDesRestoring } from '../../core/material-flow/des-restore-guard';
import { reportProblem, clearProblem } from '../../core/hmi/problems-store';
import { rethrowReleased } from './rv-des-run-guard';

export const DES_LIFECYCLE_PROBLEM_CODES = {
  listener: 'des-plugin-lifecycle-listener',
  component: 'des-component-key-ambiguous',
} as const;

type Entry<T> = { owner: string; cb: (event: T) => void; live: boolean };

/** Sorted on registration, never on a material-flow hot path. */
class Listeners<T> {
  private entries: Entry<T>[] = [];
  get size(): number { return this.entries.length; }

  add(owner: string, cb: (event: T) => void): () => void {
    if (!owner) throw new Error('DES lifecycle listener needs an owner');
    const entry = { owner, cb, live: true };
    this.entries = [...this.entries, entry].sort((a, b) => a.owner < b.owner ? -1 : a.owner > b.owner ? 1 : 0);
    return () => {
      if (!entry.live) return;
      entry.live = false;
      this.entries = this.entries.filter(candidate => candidate !== entry);
    };
  }

  emit(event: T, problem: (owner: string, error: unknown) => void): void {
    // Replacement arrays keep reentrant registration out of the current delivery.
    for (const entry of this.entries) {
      if (!entry.live) continue;
      try { entry.cb(event); }
      catch (error) { rethrowReleased(error); problem(entry.owner, error); }
    }
  }

  clear(): void {
    for (const entry of this.entries) entry.live = false;
    this.entries = [];
  }
}

type Component = { adapter: { node: Object3D }; def: Pick<MaterialFlowDefinition, 'type' | 'des'>; desId?: string | null };

/** Manager-local subscriptions and template metadata, loaded only with DES. */
export class DesPluginLifecycle {
  private readonly spawned = new Listeners<MuSpawn>();
  private readonly retired = new Listeners<MuIdentity>();
  private readonly arrived = new Listeners<MuArrival>();
  private readonly departed = new Listeners<MuArrival>();
  private readonly templates = new Map<string, Object3D | null>();
  private readonly problems = new Set<string>();
  private silence = 0;

  readonly onMuSpawned = (owner: string, cb: (event: MuSpawn) => void): (() => void) => this.spawned.add(owner, cb);
  readonly onMuRetired = (owner: string, cb: (event: MuIdentity) => void): (() => void) => this.retired.add(owner, cb);

  readonly onMuArrived = (owner: string, cb: (event: MuArrival) => void): (() => void) => this.arrived.add(owner, cb);
  readonly onMuDeparted = (owner: string, cb: (event: MuArrival) => void): (() => void) => this.departed.add(owner, cb);

  registerTemplate(id: string, node: Object3D | null): void { this.templates.set(id, node); }
  beginSilence(): void { this.silence++; }
  endSilence(): void { this.silence--; }

  spawn(mu: MuIdentity, templateId?: string): void {
    if (!this.spawned.size || this.silence || isDesRestoring()) return;
    const templateNode = templateId ? this.templates.get(templateId) ?? null : null;
    this.spawned.emit({ id: mu.id, generation: mu.generation, templateNode,
      templateExtras: templateNode?.userData.realvirtual ?? null }, this.listenerProblem);
  }

  retire(mu: MuIdentity): void {
    if (!this.retired.size || this.silence || isDesRestoring()) return;
    this.retired.emit({ id: mu.id, generation: mu.generation }, this.listenerProblem);
  }

  /** Silent during restore, reset and disposal like spawn and retire; a listener only appends, it never evaluates. */
  arrive(mu: MuIdentity, componentKey: string | null, t: number): void {
    if (!this.arrived.size || this.silence || isDesRestoring()) return;
    this.arrived.emit({ id: mu.id, generation: mu.generation, componentKey, t }, this.listenerProblem);
  }

  depart(mu: MuIdentity, componentKey: string | null, t: number): void {
    if (!this.departed.size || this.silence || isDesRestoring()) return;
    this.departed.emit({ id: mu.id, generation: mu.generation, componentKey, t }, this.listenerProblem);
  }

  componentKeyFor(node: Object3D, components: readonly Component[]): string | null {
    return this.componentFor(node, components)?.desId ?? null;
  }

  arrivalComponentKeyFor(node: Object3D, components: readonly Component[]): string | null {
    const component = this.componentFor(node, components);
    return component?.def.des?.arrivalAt === 'none' ? null : component?.desId ?? null;
  }

  private componentFor(node: Object3D, components: readonly Component[]): Component | null {
    for (let current: Object3D | null = node; current; current = current.parent) {
      const matches = components.filter(component => component.adapter.node === current);
      if (!matches.length) continue;
      if (matches.length === 1 && matches[0].desId) return matches[0];
      this.problem(DES_LIFECYCLE_PROBLEM_CODES.component, current.uuid,
        `Cannot identify one DES component on this node: ${matches.map(component => component.def.type).join(', ')}`);
      return null;
    }
    return null;
  }

  private readonly listenerProblem = (owner: string, error: unknown): void => {
    this.problem(DES_LIFECYCLE_PROBLEM_CODES.listener, owner, `Listener '${owner}' failed: ${String(error)}`);
  };

  private problem(code: string, owner: string, detail: string): void {
    const id = `${code}:${owner}`;
    this.problems.add(id);
    reportProblem({ id, code, severity: 'error', title: 'DES lifecycle problem', detail });
  }

  dispose(): void {
    this.spawned.clear(); this.retired.clear(); this.arrived.clear(); this.departed.clear(); this.templates.clear();
    for (const id of this.problems) clearProblem(id);
    this.problems.clear();
  }
}
