// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** F6 FILE non-regression, not evidence for the session search policy (D4/D10/D13).
 * Read the disposable private file in place. The existing JSON registry harness
 * supplies the node tree; actual decode identity, logic construction, audit and
 * GLB exporter judge the references. Geometry/rendering is outside this Node test.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { readGlbJson, analyseGlb } from '../scripts/rv-reference-baseline.mjs';
import { readGlbJson as exportedJson } from '../src/core/engine/rv-binary-resources';
import { getDecodeIdentity } from '../src/core/engine/rv-decode-identity';
import { RVDrive } from '../src/core/engine/rv-drive';
import { RVDriveTo } from '../src/core/engine/rv-logic-step';
import { RVLogicEngine } from '../src/core/engine/rv-logic-engine';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { auditReferences, forEachStoredReference } from '../src/core/engine/rv-reference-audit';
import { exportAssetGlb, type ExportIdentityReport } from '../src/core/editor/rv-asset-glb-export';
import { getProblems, referenceUnresolvedProblemId, reportReferenceAudit, resetProblemsForTests } from '../src/core/hmi/problems-store';
import { registryFromGlbJson, type GltfJson } from './helpers/glb-json-registry';
import { storedPositionsOf, type WrittenGltfJson } from './helpers/stored-ref-walker';

const sibling = fileURLToPath(new URL('../../realvirtual-WebViewer-Private~/projects/Development/interfaces/connect-config-tests/hhh.glb', import.meta.url));
const fixturePath = process.env.RV_HHH_GLB ? resolve(process.env.RV_HHH_GLB) : sibling;

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); resetProblemsForTests(); });

function build(json: GltfJson) {
  const f = registryFromGlbJson(structuredClone(json), 'hhh', { identity: true });
  // The helper deliberately defaults to legacy reads; F6 must use the FILE verdict.
  f.registry.registerDocument(f.root, '', getDecodeIdentity(f.root));
  f.root.traverse(n => {
    if (n.userData.realvirtual?.Drive) f.registry.register('Drive', f.registry.getPathForNode(n)!, new RVDrive(n));
  });
  return f;
}

function verifyUnbound(f: ReturnType<typeof build>) {
  const engine = RVLogicEngine.build(f.root, f.registry, new SignalStore());
  const slots: Array<{ path: string; written: string; problem: string }> = [];
  f.root.traverse(owner => {
    forEachStoredReference(owner.userData.realvirtual ?? {}, ref => {
      if (ref.componentType !== 'LogicStep_DriveTo' || ref.field !== 'drive') return;
      const path = f.registry.getPathForNode(owner)!;
      const step = engine.stepByPath.get(path);
      expect(step, path).toBeInstanceOf(RVDriveTo);
      expect((step as RVDriveTo).drive, path).toBeNull();
      slots.push({ path, written: ref.writtenPath, problem: referenceUnresolvedProblemId(path, ref.componentType, ref.field) });
    });
  });
  expect(slots).toHaveLength(22);
  const audit = auditReferences(f.registry);
  expect(audit.counts).toMatchObject({ references: 22, unresolved: 22, rescued: 0 });
  reportReferenceAudit(audit.findings);
  const rows = getProblems().filter(p => p.code === 'reference-unresolved');
  expect(rows).toHaveLength(22);
  for (const slot of slots) {
    expect(rows.find(p => p.id === slot.problem), slot.path).toBeDefined();
    expect(audit.findings.find(finding => finding.referrerPath === slot.path)?.writtenPath).toBe(slot.written);
  }
  expect(getProblems().filter(p => p.code === 'reference-saved-from-guess')).toEqual([]);
  return slots;
}

describe('plan-2648 F6 — hhh.glb file non-regression', () => {
  it('keeps all 22 slots unbound/reported; save/reload writes 22 literal unresolvedPath values and zero guessed addresses', async () => {
    // Missing fixture is an OPEN acceptance failure, never a green skip.
    expect(existsSync(fixturePath), `F6 fixture missing: ${fixturePath}. Set RV_HHH_GLB to the private disposable hhh.glb; F6 remains open.`).toBe(true);
    const { json } = readGlbJson(fixturePath);
    const baseline = analyseGlb(json, { entries: 'all' });
    expect(baseline.refs).toMatchObject({ total: 22, guessOnly: 22, disagree: 0 });
    expect(baseline.entries).toHaveLength(22);
    expect(baseline.entries.every((e: { via: string; reason?: string }) => e.via === 'unresolved' && e.reason === 'missing')).toBe(true);
    // The file has no placements: 22 null Drive bindings above/below imply 0 foreign hits.
    expect((json.nodes ?? []).filter((n: { extras?: { realvirtual?: Record<string, unknown> } }) => n.extras?.realvirtual?.AssetReference)).toHaveLength(0);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    class NodeFileReader {
      result: ArrayBuffer | null = null;
      onloadend?: () => void;
      onerror?: (error: unknown) => void;
      readAsArrayBuffer(blob: Blob): void {
        void blob.arrayBuffer().then(bytes => { this.result = bytes; this.onloadend?.(); }).catch(error => this.onerror?.(error));
      }
    }
    vi.stubGlobal('FileReader', NodeFileReader);
    const first = build(json);
    const slots = verifyUnbound(first);
    const before = JSON.stringify(first.root.toJSON());
    let report: ExportIdentityReport | undefined;
    const bytes = await exportAssetGlb(first.root, first.root.name, undefined, undefined, {
      registry: first.registry, onIdentityReport: r => { report = r; },
    });
    expect(JSON.stringify(first.root.toJSON())).toBe(before);
    expect(report?.references).toMatchObject({ references: 22, unresolved: 22, addresses: 0, guessed: [] });
    const saved = exportedJson(bytes) as WrittenGltfJson;
    const positions = storedPositionsOf(saved);
    expect(positions).toHaveLength(22);
    expect(positions.filter(p => p.form === 'address')).toEqual([]);
    expect(positions.every(p => p.form === 'unresolved')).toBe(true);
    expect(positions.map(p => p.path).sort()).toEqual(slots.map(s => s.written).sort());
    for (const p of positions) expect(p.value).toMatchObject({ unresolvedPath: p.path, reason: 'missing' });
    resetProblemsForTests();
    verifyUnbound(build(saved));
  });
});
