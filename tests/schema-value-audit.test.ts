// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Object3D, Scene } from 'three';
import type { RVViewer } from '../src/core/rv-viewer';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { auditSchemaValues, schemaValueIndex, reportSchemaValueAudit } from '../src/core/engine/rv-schema-value-audit';
import { buildStringConstraintIndex } from '../src/core/engine/rv-string-constraint-index.mjs';
import { SchemaValueAuditController } from '../src/core/hmi/schema-value-audit-controller';
import { getProblems, reportProblem, resetProblemsForTests } from '../src/core/hmi/problems-store';
import { scratchAssetDocument } from './helpers/scratch-asset-document';

const constraints = buildStringConstraintIndex({ components: { AuditTest: {} }, $defs: { AuditTest: {
  aliases: { Name: ['OldName'], Fields: ['OldFields'] }, properties: {
    Name: { type: 'string', minLength: 1 },
    Fields: { type: 'array', items: { type: 'object', properties: { Name: { type: 'string', minLength: 1 } } } },
  },
} } });
const problems = () => getProblems().filter(p => p.code === 'schema-value-invalid');
function fixture() {
  const scene = new Scene(); scene.name = 'Asset';
  const node = new Object3D(); node.name = 'Part'; scene.add(node);
  node.userData.realvirtual = { AuditTest: { Name: '', Fields: [{ Name: '' }] } };
  const registry = new NodeRegistry(); registry.registerNode('Asset/Part', node);
  const viewer = { registry, scene, currentModelRoot: scene, mainDocumentKey: 'doc',
    emit() {}, on: () => () => {}, markRenderDirty() {}, markShadowsDirty() {},
    modes: { activeMode: 'editor' }, getPlugin() {},
    selectionManager: { getSnapshot: () => ({ selectedPaths: [] }), selectPaths() {}, clear() {} },
    rebuildGroupedBvh() {}, refitRaycastSubtrees() {},
  } as unknown as RVViewer;
  return { node, registry, viewer };
}
const moduleForFixture = {
  reportSchemaValueAudit,
  schemaValueIndex: () => constraints,
  auditSchemaValues: (registry: Parameters<typeof auditSchemaValues>[0], doc: string) => auditSchemaValues(registry, doc, constraints),
};
async function flush() { await vi.runAllTimersAsync(); }
beforeEach(() => { resetProblemsForTests(); vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('schema value load audit', () => {
  it('reports scalar and item independently without changing extras bytes', () => {
    const { registry, node } = fixture();
    const bytes = new TextEncoder().encode(JSON.stringify(node.userData));
    const audit = () => reportSchemaValueAudit(auditSchemaValues(registry, 'doc', constraints));
    reportProblem({ id: 'other', code: 'other', severity: 'warning', title: 'Other', detail: 'Other diagnostic' });
    audit(); expect(problems()).toHaveLength(2);
    expect(new TextEncoder().encode(JSON.stringify(node.userData))).toEqual(bytes);
    node.userData.realvirtual.AuditTest.Name = 'valid'; audit();
    expect(problems()).toHaveLength(1);
    node.userData.realvirtual.AuditTest.Fields[0].Name = 'valid'; audit();
    expect(problems()).toHaveLength(0); expect(getProblems().some(p => p.id === 'other')).toBe(true);
  });
  it('uses aliases in order, primary precedence, instance suffix and optional/null values', () => {
    const { registry, node } = fixture();
    node.userData.realvirtual = { AuditTest_2: { OldName: '', OldFields: [{ Name: '' }] } };
    expect(auditSchemaValues(registry, 'doc', constraints).findings.map(f => f.field)).toEqual(['Name', 'Fields[0].Name']);
    node.userData.realvirtual = { AuditTest_2: { Name: 'ok', OldName: '', Fields: null } };
    expect(auditSchemaValues(registry, 'doc', constraints).findings).toEqual([]);
    node.userData.realvirtual = { AuditTest: {} };
    expect(auditSchemaValues(registry, 'doc', constraints).findings).toEqual([]);
  });
  it('caps at 200 and counts all remaining violations', () => {
    const { registry, node } = fixture();
    node.userData.realvirtual.AuditTest.Fields = Array.from({ length: 205 }, () => ({ Name: '' }));
    const result = auditSchemaValues(registry, 'doc', constraints);
    expect(result.findings).toHaveLength(200); expect(result.more).toBe(6);
    reportSchemaValueAudit(result); expect(problems()).toHaveLength(201);
  });
  it('keys occurrences and documents independently and survives rename', () => {
    const { registry, node } = fixture();
    const other = node.clone(); registry.registerNode('Asset/Other', other);
    const addresses = new Map([[node, 'placement-a#id'], [other, 'placement-b#id']]);
    const view = { forEachNode: registry.forEachNode.bind(registry), getPathForNode: registry.getPathForNode.bind(registry),
      getAddressForNode: (n: Object3D) => addresses.get(n) ?? null };
    const before = auditSchemaValues(view, 'doc', constraints).findings;
    expect(new Set(before.map(f => f.id)).size).toBe(4);
    node.name = 'Renamed';
    expect(auditSchemaValues(view, 'doc', constraints).findings.map(f => f.id)).toEqual(before.map(f => f.id));
    expect(auditSchemaValues(view, 'different-doc', constraints).findings[0].id).not.toBe(before[0].id);
  });
  it('reads effective extras after overrides, never a runtime instance', () => {
    const { registry, node } = fixture();
    node.userData.realvirtual.AuditTest = { Name: 'override', Fields: [{ Name: 'override' }] };
    expect(auditSchemaValues(registry, 'doc', constraints).findings).toEqual([]);
    expect(schemaValueIndex().has('MUData')).toBe(true);
  });
  it('correction, real document undo and redo schedule the audit through shared writers', async () => {
    const { viewer, node } = fixture();
    const controller = new SchemaValueAuditController(viewer, async () => moduleForFixture);
    viewer._scheduleSchemaValueAudit = type => controller.schedule(type);
    const doc = scratchAssetDocument(viewer);
    try {
      controller.schedule(); await flush(); expect(problems()).toHaveLength(2);
      await doc.setField('Asset/Part', 'AuditTest', 'Name', 'valid', '');
      await flush(); expect(problems()).toHaveLength(1);
      await doc.undo(); await flush(); expect(problems()).toHaveLength(2);
      expect(node.userData.realvirtual.AuditTest.Name).toBe('');
      await doc.redo(); await flush(); expect(problems()).toHaveLength(1);
    } finally { doc.dispose(); controller.clear(); }
  });
  it('coalesces edits during delayed imports and reports only the final state', async () => {
    const { viewer, node } = fixture();
    let release!: (m: typeof moduleForFixture) => void;
    const load = vi.fn(() => new Promise<typeof moduleForFixture>(resolve => { release = resolve; }));
    const controller = new SchemaValueAuditController(viewer, load);
    controller.schedule(); controller.schedule(); await flush(); expect(load).toHaveBeenCalledTimes(1);
    const first = release;
    node.userData.realvirtual.AuditTest.Name = 'valid'; controller.schedule('AuditTest');
    controller.schedule('Unrelated'); await flush();
    first(moduleForFixture); release(moduleForFixture); await Promise.resolve(); await Promise.resolve();
    expect(problems()).toHaveLength(1); controller.clear();
  });
  it('filters unrelated writes while retaining finding types and clearing them on reset', async () => {
    const { viewer, node } = fixture();
    node.userData.realvirtual = { AuditTest_2: { Name: '' } };
    const audit = vi.fn(moduleForFixture.auditSchemaValues);
    const index = vi.fn(() => constraints);
    const load = vi.fn(async () => ({ schemaValueIndex: index, auditSchemaValues: audit, reportSchemaValueAudit }));
    const controller = new SchemaValueAuditController(viewer, load);
    try {
      controller.schedule(); await flush();
      expect(problems()).toHaveLength(1);
      expect(audit).toHaveBeenCalledTimes(1);
      // A stored finding stays relevant even if its type leaves the current index.
      index.mockReturnValue(new Map());
      controller.schedule('Drive'); await flush();
      expect(audit).toHaveBeenCalledTimes(1);
      controller.schedule('AuditTest_3'); await flush();
      expect(audit).toHaveBeenCalledTimes(2);
      controller.clear();
      controller.schedule('AuditTest'); await flush();
      expect(audit).toHaveBeenCalledTimes(2);
      controller.schedule(); await flush();
      expect(audit).toHaveBeenCalledTimes(3);
    } finally { controller.clear(); }
  });
  it('discards imports from cleared or switched models and clears published findings', async () => {
    const { viewer } = fixture();
    let release!: (m: typeof moduleForFixture) => void;
    const controller = new SchemaValueAuditController(viewer, () => new Promise(resolve => { release = resolve; }));
    controller.schedule(); await flush();
    controller.clear(); release(moduleForFixture); await Promise.resolve(); await Promise.resolve();
    expect(problems()).toHaveLength(0);
    reportSchemaValueAudit({ findings: [{ id: 'schema-value-invalid:old', nodePath: 'old', componentType: 'AuditTest', field: 'Name', reason: 'Invalid' }], more: 0 });
    controller.clear(); expect(problems()).toHaveLength(0);
  });
  it('a document switch during import publishes only the new document', async () => {
    const { viewer, node } = fixture();
    const pending: Array<(module: typeof moduleForFixture) => void> = [];
    const controller = new SchemaValueAuditController(viewer, () => new Promise(resolve => pending.push(resolve)));
    controller.schedule(); await flush();
    controller.clear();
    Object.defineProperty(viewer, 'mainDocumentKey', { value: 'next-doc', configurable: true });
    node.userData.realvirtual.AuditTest.Name = 'valid';
    controller.schedule(); await flush();
    pending[0](moduleForFixture); await Promise.resolve(); await Promise.resolve();
    expect(problems()).toHaveLength(0);
    pending[1](moduleForFixture); await Promise.resolve(); await Promise.resolve();
    expect(problems()).toHaveLength(1); expect(problems()[0].id).toContain('next-doc');
    controller.clear();
  });
  it('contains import failures and clears this audit only', async () => {
    const { viewer } = fixture();
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const controller = new SchemaValueAuditController(viewer, async () => { throw new Error('import failed'); });
    controller.schedule(); await flush();
    expect(warning).toHaveBeenCalledTimes(1); expect(problems()).toHaveLength(0);
  });
});
