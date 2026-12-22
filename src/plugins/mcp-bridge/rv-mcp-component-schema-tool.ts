// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-mcp-component-schema-tool — `web_component_schema(type?)` (plan-517).
 *
 * Lets an agent without repository access learn what it may author: without an
 * argument the list of component types (authorable ones plus the special types
 * created by other tools), with `type` every field and the usage rules.
 *
 * Fields come from rv-odt.json (bundled anyway); rules come from the annotation
 * blocks in `schema/v1/specification.md`, which is ~180 kB and therefore loaded
 * through a dynamic `import()` on the first DETAIL call only — a list call never
 * touches it. The optional viewer accessor supplies pending feature declarations
 * for list and detail queries; neither activates a feature.
 */

import { McpTool, McpParam } from '../../core/engine/rv-mcp-tools';
import type { RVViewer } from '../../core/rv-viewer';
import {
  describeComponentType,
  ensureDescriptions,
  listComponentTypes,
} from '../../core/engine/rv-component-schema-info';

import { getRegisteredSchema } from '../../core/engine/rv-component-registry';

import { hasCodeVisibility, withFieldConstraints } from '../../core/engine/rv-component-schema-fields';

import { ensureUiMeta, uiTypeMetaOf, uiMetaDiagnostics } from '../../core/engine/rv-ui-meta';

/** Loads the specification text (lazy chunk). Injectable for tests. */
export type SpecTextLoader = () => Promise<string>;

/** Production loader: Vite emits the spec as its own dynamic chunk. */
export const loadSpecificationText: SpecTextLoader = () =>
  import('../../../schema/v1/specification.md?raw').then((m) => m.default);

export class McpComponentSchemaTool {
  private _spec: Promise<string> | null = null;
  private readonly loadSpec: SpecTextLoader;

  constructor(
    loadSpec: SpecTextLoader = loadSpecificationText,
    private readonly getViewer: () => RVViewer | undefined = () => undefined,
    private readonly loadUiMeta: () => Promise<void> = ensureUiMeta,
    private readonly loadDescriptions: () => Promise<void> = ensureDescriptions,
  ) {
    this.loadSpec = loadSpec;
  }

  private specText(): Promise<string> {
    if (!this._spec) {
      this._spec = this.loadSpec().catch((err: unknown) => {
        this._spec = null; // a failed chunk load may succeed on the next call
        throw err;
      });
    }
    return this._spec;
  }

  @McpTool('List authorable component types, or with type get its fields (type, default, unit, enum, refType, group, advanced) and authoring rules. Read before editor.addComponent.', { readOnly: true })
  async webComponentSchema(
    @McpParam('type', 'Component type, e.g. Drive_Cylinder (omit to list all types).', 'string', false) type: string,
  ): Promise<string> {
    const key = (type ?? '').trim();
    if (!key || key === 'IntegratedReference') {
      const { ensureDeferredComponentSchema } = await import('../../core/engine/rv-deferred-component-schema');
      ensureDeferredComponentSchema();
    }
    // Descriptions are a lazy chunk; a failed load degrades to empty descriptions (like the spec).
    const warnings: string[] = [];
    await this.loadDescriptions().catch(() => {
      warnings.push('descriptions unavailable: rv-odt.descriptions.json could not be loaded');
    });
    const features = this.getViewer()?.features;
    if (!key) return JSON.stringify({ types: listComponentTypes(features) });
    await this.loadUiMeta().catch(() => {
      warnings.push('UI metadata unavailable: rv-odt.ui.json could not be loaded');
    });
    warnings.push(...uiMetaDiagnostics().filter(diagnostic => diagnostic.component === key)
      .map(diagnostic => diagnostic.message));
    // This tool is read-only: a detail query never activates a lazy feature. A pending type that
    // the specification describes (e.g. MUData) answers from there and keeps its `feature` marker;
    // a pending type with an inline schema (e.g. Primitive) answers without fields until its
    // feature is active, and says so.
    if (getRegisteredSchema(key) === undefined && !describeComponentType(key, null, features)?.fields.length) {
      warnings.push(features?.pendingFeatureForComponentType?.(key) != null
        ? `fields unavailable: component type "${key}" is not loaded yet`
        : `activation unavailable: component type "${key}" is not available in this tier`);
    }
    let spec: string | null = null;
    try {
      spec = await this.specText();
    } catch {
      spec = null; // fields still answer; rules need the spec chunk
    }
    const info = describeComponentType(key, spec, features);
    if (!info) {
      return JSON.stringify({
        error: `Unknown component type "${key}"`,
        availableTypes: listComponentTypes(features).map((t) => t.type),
        ...(warnings.length ? { warning: warnings.join('; ') } : {}),
      });
    }
    info.fields = withFieldConstraints(key, info.fields);
    const fieldRules = uiTypeMetaOf(key)?.rules;
    if (fieldRules !== undefined) info.fieldRules = fieldRules;
    if (hasCodeVisibility(key)) info.visibility = 'code';
    if (spec === null) warnings.push('rules unavailable: specification could not be loaded');
    return JSON.stringify(warnings.length ? { ...info, warning: warnings.join('; ') } : info);
  }
}
