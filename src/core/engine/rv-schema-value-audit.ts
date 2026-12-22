// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { NodeRegistry } from './rv-node-registry';
import schema from '../../../schema/v1/rv-odt.structure.json';
import { getSchemaRegistrationEpoch } from './rv-component-registry';
import { stringConstraintRejection } from './rv-string-constraints.mjs';
import { buildStringConstraintIndex, type StringConstraintField } from './rv-string-constraint-index.mjs';
import { reportProblem, getProblem, clearProblemsWhere } from '../hmi/problems-store';

let epoch = -1;
let index: ReturnType<typeof buildStringConstraintIndex>;
export function schemaValueIndex(): ReturnType<typeof buildStringConstraintIndex> {
  const next = getSchemaRegistrationEpoch();
  if (epoch !== next) { index = buildStringConstraintIndex(schema); epoch = next; }
  return index;
}
export interface SchemaValueFinding {
  id: string;
  nodePath: string;
  componentType: string;
  field: string;
  reason: string;
}
export interface SchemaValueAudit { findings: SchemaValueFinding[]; more: number }
const CAP = 200;
/** Reads effective persisted extras (placement overrides have already been applied).
 * Never reads live instances, supplies defaults, or mutates the document.
 */
export function auditSchemaValues(registry: Pick<NodeRegistry, 'forEachNode' | 'getPathForNode' | 'getAddressForNode'>,
  document: string, constraints = schemaValueIndex()): SchemaValueAudit {
  const findings: SchemaValueFinding[] = [];
  let more = 0;
  registry.forEachNode((nodePath, node) => {
    if (registry.getPathForNode(node) !== nodePath) return;
    for (const [componentType, data] of Object.entries(node.userData.realvirtual ?? {})) {
      const shape = constraints.get(componentType.replace(/_\d+$/, ''));
      if (!shape || !data || typeof data !== 'object') continue;
      const read = (record: object, field: { name: string; aliases: string[] }): unknown => {
        for (const name of [field.name, ...field.aliases]) {
          if (Object.hasOwn(record, name)) return (record as Record<string, unknown>)[name];
        }
        return undefined;
      };
      const check = (record: object, field: StringConstraintField, prefix = ''): void => {
        const value = read(record, field);
        if (typeof value !== 'string') return; // Only string constraints, never numeric/type validation.
        const reason = stringConstraintRejection(field, value);
        if (!reason) return;
        const path = prefix + field.name;
        if (findings.length === CAP) { more++; return; }
        // Address contains the complete placement chain. UUID is a rename-stable fallback for runtime fixtures.
        const identity = registry.getAddressForNode(node) ?? node.uuid;
        findings.push({ id: 'schema-value-invalid:' + JSON.stringify([document, identity, componentType, path]),
          nodePath, componentType, field: path, reason });
      };
      for (const field of shape.fields) check(data, field);
      for (const list of shape.lists) {
        const items = read(data, list);
        if (!Array.isArray(items)) continue;
        items.forEach((item, i) => {
          if (item && typeof item === 'object') for (const field of list.itemFields) check(item, field, `${list.name}[${i}].`);
        });
      }
    }
  });
  return { findings, more };
}

const SCHEMA_VALUE_INVALID_CODE = 'schema-value-invalid';
const SCHEMA_VALUE_MORE_ID = `${SCHEMA_VALUE_INVALID_CODE}:+more`;

export function reportSchemaValueAudit(result: {
  findings: readonly {
    id: string;
    nodePath: string;
    componentType: string;
    field: string;
    reason: string;
  }[];
  more: number;
}): void {
  const wanted = new Set(result.findings.map(f => f.id));
  if (result.more) {
    wanted.add(SCHEMA_VALUE_MORE_ID);
  }
  clearProblemsWhere(p => p.code === SCHEMA_VALUE_INVALID_CODE && !wanted.has(p.id));
  for (const f of result.findings) {
    if (!getProblem(f.id) || getProblem(f.id)?.code === SCHEMA_VALUE_INVALID_CODE) {
      reportProblem({
        id: f.id,
        code: SCHEMA_VALUE_INVALID_CODE,
        severity: 'warning',
        nodePath: f.nodePath,
        componentType: f.componentType,
        title: `${f.componentType}.${f.field}: ${f.reason}`,
        detail: `${f.nodePath}: ${f.componentType}.${f.field}: ${f.reason}`,
      });
    }
  }
  if (result.more) {
    reportProblem({
      id: SCHEMA_VALUE_MORE_ID,
      code: SCHEMA_VALUE_INVALID_CODE,
      severity: 'warning',
      title: `${result.more} more invalid schema values`,
      detail: `The list shows the first 200; ${result.more} further violations were found.`,
    });
  }
}
