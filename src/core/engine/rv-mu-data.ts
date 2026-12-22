// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Object3D } from 'three';
import { loadSchemaFromSpec, registerComponent } from './rv-component-registry';
import type { ComponentContext, RVComponent } from './rv-component-registry';
import type { MuLifecycleHooks } from './rv-mu-lifecycle-hooks';
import { loadMuDataDocumentConfig, MUDataDocumentStore } from './rv-mu-data-doc-store';
import { dispatchMUDataScript } from './rv-mu-data-doc-access';
import type { MUDataDocumentConfig, MUDataJson, MUDataPath } from './rv-mu-data-doc-types';
// React-free engine reporting seam, also used by RVMUSwitcher.
import { clearProblem, reportProblem } from '../hmi/problems-store';

import type { MUDataType, MUDataValue, MUDataField } from './rv-mu-data-types';
import {
  MU_DATA_FIELD_TYPE_CONFLICT,
  validateMUDataFields,
} from './rv-mu-data-types';

// Preserve the data-core API; the inspector imports only the registration-free module.
export * from './rv-mu-data-types';

export * from './rv-mu-data-doc-store';

/** One store per engine. Only logical spawn/consume/reset changes its membership. */
export class MUDataStore extends MUDataDocumentStore {
  readonly script = dispatchMUDataScript;

  /** Undefined means unset or undeclared; fields(id) distinguishes those cases. */
  get<P extends string | MUDataPath>(id: number, path: P, generation?: number): (P extends string ? MUDataValue : MUDataJson) | undefined {
    return super.get(id, path, generation) as (P extends string ? MUDataValue : MUDataJson) | undefined;
  }

  set(id: number, path: string | MUDataPath, value: unknown, writer = 'MUData', generation?: number): boolean {
    return super.set(id, path, value, writer, generation);
  }

  /** Stable immutable metadata, including defaults rather than live values. */
  fields(id: number, generation?: number): readonly Readonly<MUDataField>[] { return super.fields(id, generation); }
}

interface TemplateGroup {
  components: Set<RVMUData>;
  problems: Map<string, string>;
  key: string;
}

// Runtime registry identity scopes conflicts to one engine, never to node names.
const templateGroups = new WeakMap<ComponentContext['registry'], TemplateGroup>();

/** Cold load/edit/dispose pass: one actionable problem per conflicting name. */
function refreshTemplateConflicts(group: TemplateGroup): void {
  const types = new Map<string, MUDataType>();
  const conflicts = new Set<string>();
  for (const component of group.components) {
    if (validateMUDataFields(component.Fields)) continue;
    for (const field of component.Fields) {
      const previous = types.get(field.Name);
      if (previous && previous !== field.Type) conflicts.add(field.Name);
      else types.set(field.Name, field.Type);
    }
  }
  for (const [name, id] of group.problems) {
    if (!conflicts.has(name)) { clearProblem(id); group.problems.delete(name); }
  }
  for (const name of conflicts) {
    if (group.problems.has(name)) continue;
    const id = `${MU_DATA_FIELD_TYPE_CONFLICT}:${group.key}:${name}`;
    group.problems.set(name, id);
    reportProblem({
      id, code: MU_DATA_FIELD_TYPE_CONFLICT, severity: 'warning',
      title: `MU data field type conflict: ${name}`,
      detail: `MUData templates declare different types for field "${name}". Align their Type properties; writes use the type on the concrete MU.`,
    });
  }
}

// Presence of MU data labels = live templates with LabelPaths or a ShowOnLabel field. Fed by the
// component lifecycle (init / edit / dispose, incl. placement removal), so no scan.
let labelTemplateCount = 0;
const labelTemplateListeners = new Set<() => void>();

/** True while a live MUData template declares a field shown on the label. */
export function hasMUDataLabelTemplates(): boolean { return labelTemplateCount > 0; }

/** Notified when {@link hasMUDataLabelTemplates} may have changed. Returns unsubscribe. */
export function subscribeMUDataLabelTemplates(cb: () => void): () => void {
  labelTemplateListeners.add(cb);
  return () => { labelTemplateListeners.delete(cb); };
}

export class RVMUData implements RVComponent, MUDataDocumentConfig {
  static readonly schema = loadSchemaFromSpec('MUData');
  readonly node: Object3D;
  isOwner = true;
  Fields: MUDataField[] = [];
  Data = '{}';
  LabelPaths: string[] = [];
  private context: ComponentContext | null = null;
  private group: TemplateGroup | null = null;
  private validationProblem: string | null = null;
  private readonly documentProblems: string[] = [];
  private countedForLabels = false;

  constructor(node: Object3D) { this.node = node; }

  /** applySchema has already read rv_extras.MUData before this lifecycle call. */
  init(context: ComponentContext): void {
    this.context = context;
    let group = templateGroups.get(context.registry);
    if (!group) {
      group = { components: new Set(), problems: new Map(), key: this.node.uuid };
      templateGroups.set(context.registry, group);
    }
    this.group = group;
    group.components.add(this);
    this.reapplyConfig();
  }

  /** Invalid authored values remain visible and unchanged, with a load problem. */
  reapplyConfig(): void {
    for (const id of this.documentProblems) clearProblem(id);
    this.documentProblems.length = 0;
    if (this.validationProblem) clearProblem(this.validationProblem);
    this.validationProblem = null;
    const issue = validateMUDataFields(this.Fields);
    if (issue) {
      this.validationProblem = `${issue.code}:${this.node.uuid}:MUData`;
      reportProblem({
        id: this.validationProblem, code: issue.code, severity: 'warning',
        title: 'Invalid MUData start values', detail: issue.detail,
      });
    }
    if (!issue) {
      const loaded = loadMuDataDocumentConfig(this);
      for (const [index, problem] of loaded.issues.entries()) {
        const { code, detail } = problem;
        const id = `${problem.code}:${this.node.uuid}:MUData:document:${index}`;
        this.documentProblems.push(id);
        reportProblem({ id, code, severity: 'warning', title: 'Invalid MUData configuration', detail });
      }
    }
    if (this.group) refreshTemplateConflicts(this.group);
    this.syncLabelPresence(!issue && (this.Fields.some((f) => f.ShowOnLabel === true)
      || (Array.isArray(this.LabelPaths) && this.LabelPaths.length > 0 && this.LabelPaths.length <= 6)));
  }

  private syncLabelPresence(wanted: boolean): void {
    if (wanted === this.countedForLabels) return;
    this.countedForLabels = wanted;
    labelTemplateCount += wanted ? 1 : -1;
    for (const cb of [...labelTemplateListeners]) cb();
  }

  dispose(): void {
    this.syncLabelPresence(false);
    if (this.validationProblem) clearProblem(this.validationProblem);
    for (const id of this.documentProblems) clearProblem(id);
    this.documentProblems.length = 0;
    if (this.group) {
      this.group.components.delete(this);
      refreshTemplateConflicts(this.group);
      if (this.group.components.size === 0 && this.context) templateGroups.delete(this.context.registry);
    }
    this.validationProblem = null;
    this.group = null;
    this.context = null;
  }
}

export type MUDataTemplateResolver = (templateNode: Object3D) => MUDataDocumentConfig | null | undefined;

/** Installed by the lazy feature body. A visual promotion invokes none of these. */
export function createMUDataHooks(store: MUDataStore, resolveTemplate: MUDataTemplateResolver): MuLifecycleHooks {
  return {
    onLogicalSpawn(mu, templateNode) {
      const template = resolveTemplate(templateNode);
      if (template) store.initialize(mu.id, template);
      else if (!store.initializeRuntime(mu.id)) store.delete(mu.id);
    },
    onLogicalConsume(mu) { store.delete(mu.id); },
    onSimReset() { store.clear(); },
  };
}

// Import this module from the MU-data feature body only, never from startup code.
registerComponent({
  type: 'MUData', schema: RVMUData.schema,
  capabilities: { authorable: true, pick: 'none', ui: { category: 'material-flow', badge: '#66bb6a' } },
  create: node => new RVMUData(node),
});
