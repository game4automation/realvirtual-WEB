// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Object3D, Scene } from 'three';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { auditReferences } from '../src/core/engine/rv-reference-audit';
import { getProblems, reportReferenceAudit, resetProblemsForTests } from '../src/core/hmi/problems-store';

const PATH = 'Retired/Axis'; // Neither an exact path nor a suffix of either candidate.
const reference = (componentType: string) => ({ type: 'ComponentReference', path: PATH, componentType });

function fixture(count: number, reverse = false, typedCount = count) {
  const scene = new Scene(), root = new Object3D(), registry = new NodeRegistry();
  root.name = 'Cell'; scene.add(root);
  const owner = new Object3D(); owner.name = 'Owner'; root.add(owner);
  const targets: Object3D[] = [];
  const instances: object[] = [];
  for (let i = 0; i < count; i++) {
    const branch = new Object3D(); branch.name = `Branch${i}`; root.add(branch);
    const target = new Object3D(); target.name = 'Axis'; branch.add(target); targets.push(target);
  }
  if (reverse) root.children.reverse();
  const otherScope = new Object3D(); otherScope.name = 'Other'; scene.add(otherScope);
  const outside = new Object3D(); outside.name = 'Axis'; otherScope.add(outside);
  scene.traverse(n => { if (n !== scene) registry.registerNode(NodeRegistry.computeNodePath(n), n); });
  registry.registerScopeNames(root, ['Cell']); registry.registerScopeNames(otherScope, ['Other']);
  targets.forEach((n, i) => {
    const instance = { node: n, index: i }; instances.push(instance);
    if (i < typedCount) registry.register('Drive', NodeRegistry.computeNodePath(n), instance);
    else registry.register('Sensor', NodeRegistry.computeNodePath(n), instance);
  });
  registry.register('Drive', 'Other/Axis', { node: outside });
  return { registry, root, owner, targets, instances };
}

afterEach(() => { vi.restoreAllMocks(); resetProblemsForTests(); });

describe('plan-2648 P3 — unique name in the existing scope', () => {
  for (const ct of ['realvirtual.Drive', '', 'UnityEngine.Transform', 'realvirtual.PLCOutputBool']) {
    for (const reverse of [false, true]) {
      it(`${ct || 'plain'} refuses two candidates, independent of traversal order (${reverse})`, () => {
        const { registry, owner } = fixture(2, reverse);
        const value = reference(ct);
        owner.userData.realvirtual = { Holder: { Target: value } };
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        expect.soft(registry.resolveWithStage({ path: PATH }, ct, owner)).toBeNull();
        const live = registry.resolve(value, owner, owner);
        if (ct.includes('Drive')) expect.soft(live.drive).toBeNull();
        else if (ct.includes('PLC')) expect.soft(live.signalAddress ?? null).toBeNull();
        else expect.soft(live.node).toBeNull();
        const audit = auditReferences(registry);
        expect.soft(audit.findings).toEqual([expect.objectContaining({ kind: 'unresolved', writtenPath: PATH })]);
        expect.soft(audit.counts).toMatchObject({ unresolved: 1, rescued: 0 });
        reportReferenceAudit(audit.findings);
        const problems = getProblems().filter(p => p.code.startsWith('reference-'));
        expect.soft(problems).toHaveLength(1);
        expect(problems[0]).toMatchObject({ code: 'reference-unresolved', nodePath: 'Cell/Owner' });
        expect(problems[0]?.detail).toMatch(/ambig|more than one|multiple/i);
      });
    }
    it(`${ct || 'plain'} keeps a unique runtime name hit and ignores the other scope`, () => {
      const { registry, owner, targets, instances } = fixture(1);
      expect(registry.resolveWithStage({ path: PATH }, ct, owner))
        .toMatchObject({ node: targets[0], stage: 'name-in-scope', scopeRootPath: 'Cell' });
      const live = registry.resolve(reference(ct), owner, owner);
      if (ct.includes('Drive')) expect(live.drive).toBe(instances[0]);
      else if (ct.includes('PLC')) expect(live.signalAddress).toBe('Cell/Branch0/Axis');
      else expect(live.node).toBe(targets[0]);
    });
    it(`${ct || 'plain'} keeps zero candidates unresolved`, () => {
      const { registry, owner } = fixture(0);
      expect(registry.resolveWithStage({ path: PATH }, ct, owner)).toBeNull();
    });
  }

  it('counts matching component instances, rather than all equal node names', () => {
    const { registry, owner, targets, instances } = fixture(2, true, 1);
    expect(registry.resolveWithStage({ path: PATH }, 'realvirtual.Drive', owner))
      .toMatchObject({ node: targets[0], stage: 'name-in-scope' });
    expect(registry.resolve(reference('realvirtual.Drive'), owner, owner).drive).toBe(instances[0]);
    expect(registry.resolveWithStage({ path: PATH }, '', owner)).toBeNull();
  });

  it('does not count unregistered descendants, or a component of the wrong type', () => {
    const { registry, root, owner, targets } = fixture(1);
    const unregistered = new Object3D(); unregistered.name = 'Axis'; root.add(unregistered);
    expect(registry.resolveWithStage({ path: PATH }, '', owner)).toMatchObject({ node: targets[0], stage: 'name-in-scope' });
    const wrongType = fixture(2, false, 0);
    expect(wrongType.registry.resolveWithStage({ path: PATH }, 'realvirtual.Drive', wrongType.owner)).toBeNull();
  });

  it('does not retry a final typed ambiguity as an untyped audit hit', () => {
    const { registry, owner } = fixture(2);
    owner.userData.realvirtual = { Holder: { Target: reference('realvirtual.Drive') } };
    const resolve = vi.spyOn(registry, 'resolveWithStage');
    const findings = auditReferences(registry).findings;
    expect.soft(findings).toEqual([expect.objectContaining({ kind: 'unresolved', writtenPath: PATH })]);
    // Exact-only writer probes are allowed; the legacy, name-enabled retry is not.
    expect(resolve.mock.calls.filter(([q, ct, , opts]) => q != null && q.path === PATH && ct === '' && !opts?.skipNameStages)).toEqual([]);
  });

  it.each([false, true])('signal cross-reference uses the same plain uniqueness rule (%s)', reverse => {
    const ambiguous = fixture(2, reverse);
    expect(ambiguous.registry.resolveSignalReference(PATH, ambiguous.owner))
      .toEqual({ path: PATH, resolved: false, byName: false });
    const unique = fixture(1, reverse);
    expect(unique.registry.resolveSignalReference(PATH, unique.owner))
      .toEqual({ path: 'Cell/Branch0/Axis', resolved: true, byName: true });
    const missing = fixture(0);
    expect(missing.registry.resolveSignalReference(PATH, missing.owner).resolved).toBe(false);
  });
});
