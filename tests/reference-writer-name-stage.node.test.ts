// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Object3D, Scene } from 'three';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { getNodeId, setNodeId } from '../src/core/engine/rv-node-id';
import { setAssetReference } from '../src/core/engine/rv-asset-reference';
import { RV_ORIG_NAME_KEY } from '../src/core/engine/rv-authored-keys';
import { decodeIdentity, getDecodeIdentity } from '../src/core/engine/rv-decode-identity';
import { registryFromGlbJson } from './helpers/glb-json-registry';
import {
  referenceTargetForWrite, storedFormFor, writeStoredReferences, type ReferenceWriteReport, type WriteTarget,
} from '../src/core/engine/rv-reference-writer';

it('typed-input pending diagnostics are opt-in (node-identity rule 8)', () => {
  const registry = new NodeRegistry(), root = new Object3D(), fallback = new Object3D();
  root.name = 'Cell'; fallback.name = 'Target'; root.add(fallback);
  registry.registerNode('Cell', root); registry.registerNode('Cell/Other/Target', fallback);
  // Model a file identity whose authored target has not materialised yet.
  const identity = { migratePath: () => ({ address: '#late', via: 'authored' }) };
  registry.registerDocument(root, '', identity as never);
  const blocker = vi.spyOn(registry as never as { _pendingBlocker(occ: string): Object3D | null }, '_pendingBlocker').mockReturnValue(root);
  const unresolved = vi.fn();
  expect(registry.findNodeForUser('Target', unresolved)).toBeNull();
  expect(unresolved).toHaveBeenCalledWith('pending'); expect(blocker).toHaveBeenCalled();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  expect(registry.findNodeForUser('Target')?.node).toBe(fallback);
});

afterEach(() => vi.restoreAllMocks());

function child(parent: Object3D, name: string, id: string): Object3D {
  const node = new Object3D();
  node.name = name;
  setNodeId(node, id);
  parent.add(node);
  return node;
}

function fixture() {
  const registry = new NodeRegistry();
  const root = new Object3D();
  root.name = 'Machine';
  new Scene().add(root);
  const target = child(child(root, 'Branch', 'branch'), 'Target', 'target');
  const typedTarget = child(child(root, 'Other', 'other'), 'Target', 'typed-target');
  child(root, 'Spaced_Target', 'spaced');
  const owner = child(root, 'Owner', 'owner');
  root.traverse((node) => registry.registerNode(NodeRegistry.computeNodePath(node), node));
  registry.registerScopeNames(root, [root.name]);
  registry.registerDocument(root);
  registry.register('Drive', NodeRegistry.computeNodePath(typedTarget), {});
  registry.registerAlias('Machine/OldTarget', target);
  return { registry, root, target, typedTarget, owner };
}

/** The pre-2297 legacy writer chain, deliberately without skipNameStages. */
function oldTarget(registry: NodeRegistry, owner: Object3D, path: string, ct: string): WriteTarget {
  const exact = registry.resolveWithStage({ path }, ct, owner)
    ?? (ct !== '' ? registry.resolveWithStage({ path }, '', owner) : null);
  if (exact && new Set(['exact', 'alias', 'space']).has(exact.stage)) {
    return { status: 'resolved', node: exact.node, via: 'exact', stage: exact.stage };
  }
  const user = registry.findNodeForUser(path);
  if (user) return user.via === 'guess'
    ? { status: 'resolved', node: user.node, via: 'guess', stage: user.stage }
    : { status: 'resolved', node: user.node, via: 'user' };
  return { status: 'unresolved', reason: 'missing', path };
}

function write(registry: NodeRegistry, owner: Object3D, value: Record<string, unknown>) {
  const extras = { RefHolder: { Target: { type: 'ComponentReference', ...value } } };
  const report: ReferenceWriteReport = { references: 0, addresses: 0, unresolved: 0, guessed: [] };
  writeStoredReferences(registry, owner, extras, report);
  return { value: extras.RefHolder.Target, report };
}

function nameSpies(registry: NodeRegistry) {
  const stages = registry as unknown as {
    findNodeInScope(path: string, scope: Object3D): Object3D | null;
    findComponentNodeInScope(type: string, path: string, scope: Object3D): unknown;
  };
  return [vi.spyOn(stages, 'findNodeInScope'), vi.spyOn(stages, 'findComponentNodeInScope')];
}

describe('reference writer skips scoped name stages (plan-2297)', () => {
  for (const [label, path, ct] of [
    ['exact', 'Branch/Target', ''],
    ['name only with duplicate names', 'Gone/Target', ''],
    ['missing', 'Gone/Absent', ''],
    ['component filtered exact', 'Other/Target', 'Drive'],
    ['component filtered name only', 'Gone/Target', 'Drive'],
    ['alias', 'OldTarget', ''],
    ['space', 'Spaced Target', ''],
    ['untyped exact retry', 'Branch/Target', 'Drive'],
  ]) {
    it(`preserves the saved address/unresolved status: ${label}`, () => {
      const { registry, owner } = fixture();
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      expect(registry.readStoredRef(owner, path).status).toBe('legacy');
      const before = oldTarget(registry, owner, path, ct);
      const after = referenceTargetForWrite(registry, owner, path, { componentType: ct });
      const saved = write(registry, owner, { path, componentType: ct });
      expect(after.status).toBe(before.status);
      if (before.status === 'resolved') {
        expect(after).toMatchObject({ status: 'resolved', node: before.node });
        expect(saved.value).toEqual({
          type: 'ComponentReference', address: registry.getAddressForNode(before.node), componentType: ct,
        });
        expect(saved.report).toMatchObject({ references: 1, addresses: 1, unresolved: 0 });
      } else {
        expect(after).toEqual(before);
        expect(saved.value).toEqual({ type: 'ComponentReference', unresolvedPath: path, reason: 'missing', componentType: ct });
        expect(saved.report).toMatchObject({ references: 1, addresses: 0, unresolved: 1 });
      }
      if (label === 'untyped exact retry') {
        // Accepted decision (2026-11-08): the old typed name hit suppressed an
        // untyped exact retry. The saved address stays equal; exact now wins
        // without a guess warning (contract-node-identity rule 4).
        expect(before).toMatchObject({ via: 'guess', stage: 'suffix' });
        expect(after).toMatchObject({ via: 'exact', stage: 'exact' });
        expect(saved.report.guessed).toEqual([]);
      } else {
        expect(after).toEqual(before);
        expect(saved.report.guessed).toEqual(before.status === 'resolved' && before.via === 'guess'
          ? [{ referrer: owner, componentType: 'RefHolder', field: 'Target', path, target: before.node, stage: before.stage }]
          : []);
      }
    });
  }

  it('keeps default name resolution/user input unchanged; skips both writer attempts', () => {
    const { registry, owner, typedTarget } = fixture();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(registry.resolveWithStage({ path: 'Gone/Target' }, 'Drive', owner)).toMatchObject({ node: typedTarget, stage: 'name-in-scope' });
    // P3: the typed name is unique; the two plain names are ambiguous.
    expect(registry.resolveWithStage({ path: 'Gone/Target' }, '', owner)).toBeNull();
    const user = registry.findNodeForUser('Branch/Target');
    const spies = nameSpies(registry);
    expect(registry.resolveWithStage({ path: 'Gone/Target' }, 'Drive', owner, { skipNameStages: true })).toBeNull();
    expect(registry.resolveWithStage({ path: 'Gone/Target' }, '', owner, { skipNameStages: true })).toBeNull();
    write(registry, owner, { path: 'Gone/Absent', componentType: 'Drive' });
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    expect(registry.findNodeForUser('Branch/Target')).toEqual(user);
  });

  it('never guesses final file verdicts, including typed misses and pending placements', () => {
    const { registry, root, owner, target } = fixture();
    const placement = child(root, 'Placement', 'placement');
    setAssetReference(placement, { assetId: 'test-asset' });
    const refs = [
      { path: 'Branch/Target' }, { path: 'Gone/Target' },
      { address: '#target' }, { address: '#absent' }, { address: 'placement#late' },
      { unresolvedPath: 'Gone/Target', reason: 'missing' as const },
    ];
    owner.userData.realvirtual = { RefHolder: { Targets: refs.map((r) => ({ type: 'ComponentReference', ...r })) } };
    const nodes: Object3D[] = [];
    root.traverse((n) => { if (n !== root) nodes.push(n); });
    const index = new Map(nodes.map((n, i) => [n, i]));
    const json = {
      scene: 0, scenes: [{ name: root.name, nodes: root.children.map((n) => index.get(n)!) }],
      nodes: nodes.map((n) => ({ name: n.name, extras: n.userData, children: n.children.map((c) => index.get(c)!) })),
    };
    const identity = decodeIdentity({ scene: root, parser: { json, associations: new Map(nodes.map((n, i) => [n, { nodes: i }])) } } as never)!;
    registry.registerDocument(root, '', identity);
    expect(refs.map((r) => registry.readStoredRef(owner, r).status)).toEqual([
      'resolved', 'unresolved', 'resolved', 'unresolved', 'pending', 'unresolved',
    ]);
    const spies = nameSpies(registry);
    const user = vi.spyOn(registry, 'findNodeForUser');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const ref of refs) {
      const verdict = registry.readStoredRef(owner, ref);
      expect(referenceTargetForWrite(registry, owner, ref).status).toBe(verdict.status);
      const saved = write(registry, owner, { ...ref, componentType: 'Drive' });
      expect(saved.report.guessed).toEqual([]);
      if (verdict.status === 'resolved' || verdict.status === 'pending') {
        expect(saved.value).toEqual({ type: 'ComponentReference', address: verdict.address, componentType: 'Drive' });
      } else if (verdict.status === 'unresolved') {
        expect(saved.value).toEqual('address' in ref
          ? { type: 'ComponentReference', address: ref.address, componentType: 'Drive' }
          : { type: 'ComponentReference', unresolvedPath: 'path' in ref ? ref.path : ref.unresolvedPath, reason: 'missing', componentType: 'Drive' });
      }
      // _resolveChain must not fall through from a file target with no Drive
      // to the other same-named node's Drive, either.
      expect(registry.resolve({ type: 'ComponentReference', ...ref, componentType: 'Drive' }, owner, owner).drive ?? null).toBeNull();
    }
    expect(registry.readStoredRef(owner, refs[0]!)).toMatchObject({ node: target });
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    expect(user).not.toHaveBeenCalled();
  });

  it('writes 500 legacy references in a 20k-node tree within two seconds', () => {
    const { registry, root, owner } = fixture();
    for (let i = 0; i < 20_000; i++) {
      const node = child(root, `Part${i}`, `part-${i}`);
      registry.registerNode(NodeRegistry.computeNodePath(node), node);
      registry.registerNodeId(node, '');
    }
    const extras = { RefHolder: { Targets: Array.from({ length: 500 }, (_, i) => ({
      type: 'ComponentReference', path: `Part${i}`, componentType: 'Drive',
    })) } };
    const report: ReferenceWriteReport = { references: 0, addresses: 0, unresolved: 0, guessed: [] };
    const spies = nameSpies(registry);
    referenceTargetForWrite(registry, owner, 'Part0', { componentType: 'Drive' });
    const start = performance.now();
    writeStoredReferences(registry, owner, extras, report);
    const elapsed = performance.now() - start;
    expect(report).toMatchObject({ references: 500, addresses: 500, unresolved: 0, guessed: [] });
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    expect(elapsed).toBeLessThan(2000);
  });
});

describe('plan-2648 P1 — no stored address from a guess (node-identity rules 1/4)', () => {
  for (const [path, stage] of [
    ['Branch/Target', 'suffix'],
    ['Machine/Foreign/Branch/Tar.get', 'sanitized'],
  ] as const) {
    it(`refuses ${stage}, preserves the literal input and never mints a target id`, () => {
      const registry = new NodeRegistry();
      const root = new Object3D(); root.name = 'Machine'; new Scene().add(root);
      const foreign = new Object3D(); foreign.name = 'Foreign'; root.add(foreign);
      const branch = new Object3D(); branch.name = 'Branch'; foreign.add(branch);
      const target = new Object3D(); target.name = 'Target'; branch.add(target);
      const owner = child(root, 'Owner', 'owner');
      root.traverse(n => registry.registerNode(NodeRegistry.computeNodePath(n), n));
      registry.registerScopeNames(root, ['Machine']); registry.registerDocument(root);
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      expect(registry.findNodeForUser(path)).toMatchObject({ node: target, via: 'guess', stage });
      const idOf = vi.fn(() => 'must-not-be-created');
      const onGuess = vi.fn();
      expect.soft(referenceTargetForWrite(registry, owner, path)).toMatchObject({ status: 'unresolved', path });
      expect.soft(storedFormFor(registry, owner, path, { idOf, onGuess }))
        .toMatchObject({ unresolvedPath: path, reason: expect.any(String) });
      expect.soft(idOf).not.toHaveBeenCalled();
      expect.soft(onGuess).not.toHaveBeenCalled();
      expect.soft(getNodeId(target)).toBeNull();
      const extras = {
        RefHolder: { Target: { type: 'ComponentReference', path }, Targets: [{ type: 'ComponentReference', path }] },
        Kinematic: { Parent: path }, WebPhysicsZone: { StaticColliders: [path] },
      };
      const report: ReferenceWriteReport = { references: 0, addresses: 0, unresolved: 0, guessed: [] };
      writeStoredReferences(registry, owner, extras, report, { idOf });
      const kept = { unresolvedPath: path, reason: expect.any(String) };
      expect.soft(extras.RefHolder.Target).toEqual({ type: 'ComponentReference', ...kept });
      expect.soft(extras.RefHolder.Targets).toEqual([{ type: 'ComponentReference', ...kept }]);
      expect.soft(extras.Kinematic.Parent).toEqual(kept);
      expect.soft(extras.WebPhysicsZone.StaticColliders).toEqual([kept]);
      expect.soft(report).toMatchObject({ references: 4, addresses: 0, unresolved: 4, guessed: [] });
      expect(idOf).not.toHaveBeenCalled();
    });
  }

  it.each(['Branch/Target', 'Machine/Branch/Target', 'OldTarget', 'Spaced Target'])(
    'keeps the exact/alias/space positive control: %s', path => {
      const { registry, owner, target, root } = fixture();
      const expected = path === 'Spaced Target' ? root.getObjectByName('Spaced_Target')! : target;
      expect(storedFormFor(registry, owner, path)).toEqual({ address: registry.getAddressForNode(expected) });
    },
  );

  it('keeps declared NAME fields: a unique template name and the empty self spelling', () => {
    const { registry, owner, root } = fixture();
    const template = child(root, 'Template', 'template');
    registry.registerNode('Machine/Template', template); registry.registerNodeId(template, '');
    const extras = { Source: { ThisObjectAsMU: 'Template' }, Source_1: { ThisObjectAsMU: '' } };
    const report: ReferenceWriteReport = { references: 0, addresses: 0, unresolved: 0, guessed: [] };
    writeStoredReferences(registry, owner, extras, report);
    expect(extras.Source.ThisObjectAsMU).toEqual({ address: '#template' });
    expect(extras.Source_1.ThisObjectAsMU).toBe('');
    expect(report.guessed).toEqual([]);
  });

  it('keeps proven authored and legacy-three input through the file identity, even after reparenting', () => {
    const f = registryFromGlbJson({
      scene: 0, scenes: [{ name: 'Machine', nodes: [0, 2, 4] }], nodes: [
        { name: 'First', children: [1] }, { name: 'Target' },
        { name: 'Branch', children: [3] }, { name: 'Target' }, { name: 'Owner' },
      ],
    }, 'synthetic-authored', { identity: true });
    const identity = getDecodeIdentity(f.root)!;
    const target = f.byIndex.get(3)!;
    const legacyLeaf = target.name;
    expect(legacyLeaf).not.toBe('Target'); // actual file-wide dedup from the shared helper
    f.byIndex.get(2)!.name = 'Relocated';
    const registry = new NodeRegistry();
    f.root.traverse(n => registry.registerNode(NodeRegistry.computeNodePath(n), n));
    registry.registerScopeNames(f.root, ['Machine']); registry.registerDocument(f.root, '', identity);
    const owner = f.byIndex.get(4)!;
    for (const [path, via] of [['Branch/Target', 'authored'], [`Branch/${legacyLeaf}`, 'legacy-three']] as const) {
      expect(registry.findNodeForUser(path)).toMatchObject({ node: target, via });
      expect(referenceTargetForWrite(registry, owner, path)).toMatchObject({ status: 'resolved', node: target });
      expect(storedFormFor(registry, owner, path)).toEqual({ address: registry.getAddressForNode(target) });
    }
  });

  it('saves the current complete authored spelling after a move without relying on stale decode paths', () => {
    const f = registryFromGlbJson({
      scene: 0, scenes: [{ name: 'Machine', nodes: [0, 2, 4, 5] }], nodes: [
        { name: 'First', children: [1] }, { name: 'Target' },
        { name: 'Branch', children: [3] }, { name: 'Target' }, { name: 'Owner' }, { name: 'Destination' },
      ],
    }, 'synthetic-current-authored', { identity: true });
    // The real loader stamps the authored names of its deduplicated nodes.
    f.renamed.forEach((name, node) => { node.userData[RV_ORIG_NAME_KEY] = name; });
    f.registry.registerDocument(f.root, '', getDecodeIdentity(f.root));
    const branch = f.byIndex.get(2)!, target = f.byIndex.get(3)!, owner = f.byIndex.get(4)!;
    const address = f.registry.getAddressForNode(target);
    expect(address).toBeTypeOf('string');
    f.byIndex.get(5)!.add(branch);
    f.registry.recomputePathsForSubtrees([branch]);
    const path = 'Destination/Branch/Target';
    expect(f.registry.readStoredRef(owner, { path })).toMatchObject({ status: 'legacy', path });
    expect(f.registry.findNodeForUser(path, undefined, { quiet: true })).toBeNull();
    const before = JSON.stringify(f.root.toJSON());
    expect(storedFormFor(f.registry, owner, { path }, { exactOnly: true })).toEqual({ address });
    expect(write(f.registry, owner, { path }).value).toEqual({ type: 'ComponentReference', address });
    expect(JSON.stringify(f.root.toJSON())).toBe(before);
    // A tail or obsolete ancestor is still no proof of the current hierarchy.
    expect(storedFormFor(f.registry, owner, { path: 'Retired/Target' }))
      .toEqual({ unresolvedPath: 'Retired/Target', reason: 'missing' });
  });

  it('refuses two current authored targets and does not search outside the referrer scope', () => {
    const { registry, root, owner, target, typedTarget } = fixture();
    // Distinct runtime paths, but identical complete authored paths.
    target.parent!.userData[RV_ORIG_NAME_KEY] = 'Twin';
    typedTarget.parent!.userData[RV_ORIG_NAME_KEY] = 'Twin';
    for (const path of ['Twin/Target', 'Foreign/Branch/Target']) {
      expect(storedFormFor(registry, owner, { path }, { exactOnly: true }))
        .toEqual({ unresolvedPath: path, reason: 'missing' });
    }
    // A complete authored spelling in a different registered scope is not local proof.
    const foreign = child(root.parent!, 'Foreign', 'foreign');
    const branch = child(foreign, 'Branch_1', 'foreign-branch');
    branch.userData[RV_ORIG_NAME_KEY] = 'Branch';
    const outside = child(branch, 'Target_1', 'outside');
    outside.userData[RV_ORIG_NAME_KEY] = 'Target';
    foreign.traverse(n => registry.registerNode(NodeRegistry.computeNodePath(n), n));
    registry.registerScopeNames(foreign, ['Foreign']); registry.registerDocument(foreign, 'foreign');
    expect(storedFormFor(registry, owner, { path: 'Branch/Target' }, { exactOnly: true }))
      .toEqual({ address: '#target' }); // The existing exact local target still wins.
    expect(storedFormFor(registry, owner, { path: 'Foreign/Branch/Target' }, { exactOnly: true }))
      .toEqual({ unresolvedPath: 'Foreign/Branch/Target', reason: 'missing' });
  });

  it('does not turn authored ambiguity into a root-stripped hit', () => {
    const { registry, root, owner, target, typedTarget } = fixture();
    target.parent!.userData[RV_ORIG_NAME_KEY] = root.name;
    typedTarget.parent!.userData[RV_ORIG_NAME_KEY] = root.name;
    const direct = child(root, 'Target_2', 'direct');
    direct.userData[RV_ORIG_NAME_KEY] = 'Target';
    registry.registerNode('Machine/Target_2', direct); registry.registerNodeId(direct, '');
    expect(storedFormFor(registry, owner, { path: 'Machine/Target' }, { exactOnly: true }))
      .toEqual({ unresolvedPath: 'Machine/Target', reason: 'missing' });
  });
});
