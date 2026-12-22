// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolve } from 'node:path';
import { socketLeafBytes, socketLeafFixture } from './helpers/socket-leaf-fixture';
import { prepareAndBake } from '../src/core/engine/rv-prepare-and-bake';
import { createPickBuildPort } from '../src/core/engine/rv-pick-build-port';
import { parseGlbCollectingResources } from '../src/core/engine/rv-binary-resources';
import { gltfLoader } from '../src/core/engine/rv-glb-parse';
import { clearNestedReferenceProblems, getProblems, resetProblemsForTests } from '../src/core/hmi/problems-store';
import { socketContentRoot, socketContentRevision } from '../src/core/engine/rv-asset-socket';
import { eagerGraphPaths, REPO_ROOT } from './helpers/static-import-graph';

let fixture: Awaited<ReturnType<typeof socketLeafFixture>> | undefined;
afterEach(() => { fixture?.dispose(); fixture = undefined; vi.restoreAllMocks(); resetProblemsForTests(); });
const findings = () => getProblems().filter(p => p.code === 'socket-not-empty');

describe('decoded socket diagnostics preserve main materialisation', () => {
  it.each([false, true])('an authored child and a value materialise exactly as on main (placed=%s)', async placed => {
    fixture = await socketLeafFixture({ filled: true, carrier: true, placed });
    const f = fixture;
    const child = f.registry.getNodeByAddress('carrier-tcp', f.toolOccurrence);
    const tcp = f.registry.getNodeByAddress('tool-tcp', f.toolOccurrence)!;
    if (placed) {
      // Main treats the authored child as content of the socket's TOOL occurrence.
      // Both it and the tool TCP exist below the same socket; the child is no longer
      // registered as a node of the containing robot document.
      expect(child?.name).toBe('AuthoredChild'); expect(child!.parent).toBe(f.socket);
      expect(f.loaded.root.getObjectByName('AuthoredChild')).toBe(child);
      expect(f.registry.docOccurrenceOf(child!)).toBe(f.toolOccurrence);
    } else {
      // Main's top-level loader discards stored content of deferred references
      // before baking; ModelCache's placed-asset recipe retains the claimed child.
      expect(child).toBeNull();
      expect(f.loaded.root.getObjectByName('AuthoredChild')).toBeUndefined();
    }
    expect(tcp?.name).toBe('Snap-ZP-robottcp-tool'); expect(tcp.parent).toBe(f.socket);
    expect(f.registry.docOccurrenceOf(tcp)).toBe(f.toolOccurrence);
    expect(f.registry.getNodeByAddress('carrier-tcp', f.occurrence)).toBeNull();
    expect(f.placements.instanceOf(f.socket)).not.toBeNull();
    expect(socketContentRoot(f.socket)).toBe(f.socket); expect(socketContentRevision(f.socket)).toBe(1);
    expect(findings()).toHaveLength(1);
    const diagnostic = findings()[0];
    expect(diagnostic).toMatchObject({ severity: 'error', code: 'socket-not-empty', title: 'Socket is not empty',
      nodePath: 'Socket', detail: 'Socket "Socket" must be a leaf (no children, no mesh); found child "AuthoredChild". '
        + 'These authored children are treated as tool content and are lost on save, so they must be moved out of the socket.' });
    await f.placements.reconcile(placed ? f.registry.getNodeByAddress('robot')! : f.socket);
    expect(findings()).toEqual([diagnostic]); // no runtime re-report, no instance-carried facts
  });

  it('a socket with its own mesh still materialises its tool and reports once', async () => {
    fixture = await socketLeafFixture({ filled: true, mesh: true });
    expect(socketContentRoot(fixture.socket)).toBe(fixture.socket);
    expect(fixture.registry.getNodeByAddress('tool-tcp', fixture.toolOccurrence)).not.toBeNull();
    expect(findings()).toMatchObject([{ severity: 'error', detail: expect.stringContaining('own mesh') }]);
  });

  it('also diagnoses non-leaf declarations without a value; the next load clears the entry', async () => {
    fixture = await socketLeafFixture({ carrier: true });
    expect(findings()).toHaveLength(1);
    fixture.dispose(); fixture = undefined;
    clearNestedReferenceProblems(); // the same per-load clearing group as counter-snap-offset
    fixture = await socketLeafFixture({ filled: true });
    expect(findings()).toEqual([]);
    expect(socketContentRoot(fixture.socket)).toBe(fixture.socket);
  });

  it('one decoded document reports each invalid socket once even when it is baked later', async () => {
    const data = await socketLeafBytes('robot', true, true);
    const decoded = await parseGlbCollectingResources(data, 'decode-once', gltfLoader, true);
    const socket = decoded.scene.getObjectByName('Socket')!;
    expect(findings()).toMatchObject([{ id: `socket-not-empty:${socket.uuid}` }]);
    expect(findings()).toHaveLength(1);
    const pickPort = createPickBuildPort({ createWorker: () => null });
    try {
      const baked = await prepareAndBake(decoded.scene, { assetId: 'decode-once', renamedNodes: new Map(),
        signatureState: 'none', uber: null, isWebGPU: false, pickPort });
      try { expect(findings()).toHaveLength(1); }
      finally { baked.dispose(); }
    } finally { pickPort.dispose(); }
    // A second parse is a second document. Clearing is owned by the load, never
    // by prepare, bake, registration or the runtime tool value.
    clearNestedReferenceProblems();
    await parseGlbCollectingResources(await socketLeafBytes('tool'), 'clean-document', gltfLoader, true);
    expect(findings()).toEqual([]);
  });

  it('the detection body stays outside the decode and startup static graphs', () => {
    for (const entry of ['src/main.ts', 'src/core/engine/rv-binary-resources.ts']) {
      const graph = eagerGraphPaths(resolve(REPO_ROOT, entry));
      expect(graph.some(path => path.endsWith('/rv-socket-problems.ts'))).toBe(false);
    }
  });
});
