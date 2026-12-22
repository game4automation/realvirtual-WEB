// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { RVViewer } from '../rv-viewer';
import { clearProblemsOfCode } from './problems-store';

const SCHEMA_VALUE_INVALID_CODE = 'schema-value-invalid';

/** String-only load findings; retire only entries owned by this audit. */
export function clearSchemaValueAuditProblems(): void {
  clearProblemsOfCode(SCHEMA_VALUE_INVALID_CODE);
}

/** Small eager lifecycle shell; all schema traversal stays behind import(). */
export class SchemaValueAuditController {
  private generation = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private findingTypes = new Set<string>();
  private pendingTypes = new Set<string>();
  private full = false;
  constructor(private readonly viewer: RVViewer,
    private readonly load = () => import('../engine/rv-schema-value-audit')) {}
  schedule(componentType?: string): void {
    if (componentType) this.pendingTypes.add(componentType);
    else this.full = true;
    const generation = ++this.generation;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.run(generation);
    }, 0);
  }
  clear(): void {
    ++this.generation;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.findingTypes.clear();
    this.pendingTypes.clear();
    this.full = false;
    clearSchemaValueAuditProblems();
  }
  private async run(generation: number): Promise<void> {
    const v = this.viewer;
    if (!v.registry || !v.currentModelRoot) { this.clear(); return; }
    try {
      const module = await this.load();
      if (generation !== this.generation) return;
      if (!v.registry || !v.currentModelRoot) { this.clear(); return; }
      const relevant = this.full || [...this.pendingTypes].some(type => {
        const baseType = type.replace(/_\d+$/, '');
        return module.schemaValueIndex().has(baseType) || this.findingTypes.has(baseType);
      });
      this.pendingTypes.clear();
      this.full = false;
      if (!relevant) return;
      const result = module.auditSchemaValues(v.registry, v.mainDocumentKey ?? '');
      if (generation !== this.generation) return;
      this.findingTypes = new Set(result.findings.map(f => f.componentType.replace(/_\d+$/, '')));
      module.reportSchemaValueAudit(result);
    } catch (error) {
      if (generation !== this.generation) return;
      this.findingTypes.clear();
      clearSchemaValueAuditProblems();
      console.warn('[viewer] schema value audit failed:', error);
    }
  }
}
