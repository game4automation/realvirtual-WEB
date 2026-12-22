// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// Resolver-only cases run in Node; command/inspector/MCP integration is in
// user-path-ambiguity.test.ts because its choreography needs the browser.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Object3D } from 'three';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { decodeIdentity } from '../src/core/engine/rv-decode-identity';
import { resolveComponentForUser } from '../src/core/engine/rv-drive-lookup';

afterEach(() => vi.restoreAllMocks());

function fixture() {
  const registry = new NodeRegistry();
  function add(path: string, occurrence: string, type = 'Drive', id = 'axis') {
    const node = new Object3D(); node.name = path.split('/').at(-1)!;
    setNodeId(node, id);
    registry.registerNode(path, node);
    registry.registerNodeId(node, occurrence);
    const instance = { node };
    registry.register(type, path, instance);
    return instance;
  }
  return { registry, add, resolve: (input: string, type = 'Drive') => resolveComponentForUser({ registry }, input, type) };
}

describe('typed component addressing (plan-2317 B15)', () => {
  it('refuses duplicate names and partial paths, with sorted occurrence-qualified candidates', () => {
    const f = fixture();
    f.add('Cell/Right/Robot/A1', 'right');
    f.add('Cell/Left/Robot/A1', 'left');
    const expected = { kind: 'ambiguous', candidates: [
      { path: 'Cell/Left/Robot/A1', address: 'left#axis' },
      { path: 'Cell/Right/Robot/A1', address: 'right#axis' },
    ] };
    expect(f.resolve('A1')).toEqual(expected);
    expect(f.resolve('Robot/A1')).toEqual(expected);
  });

  it('an exact registry path wins over a competing suffix', () => {
    const f = fixture();
    const exact = f.add('Robot/A1', 'first');
    f.add('Cell/Robot/A1', 'second');
    expect(f.resolve('/Robot/A1')).toEqual({ kind: 'hit', component: exact, path: 'Robot/A1', address: 'first#axis' });
  });

  it.each(['', 'placement', 'outer/inner'])('accepts an address in occurrence "%s" without conflating shared ids', occurrence => {
    const f = fixture();
    const wanted = f.add('Cell/Left/A1', occurrence);
    f.add('Cell/Right/A1', 'other');
    expect(f.resolve(`${occurrence}#axis`)).toMatchObject({ kind: 'hit', component: wanted, path: 'Cell/Left/A1' });
    expect(f.resolve('missing#axis')).toEqual({ kind: 'not-found' });
  });

  it('resolves the authored spelling through the file identity, before scanning runtime names', () => {
    const registry = new NodeRegistry();
    const root = new Object3D(); root.name = 'Cell';
    const node = new Object3D(); node.name = 'A1501_1'; root.add(node);
    const json = { scene: 0, scenes: [{ name: 'Cell', nodes: [0] }], nodes: [{ name: 'A1:501' }] };
    const identity = decodeIdentity({ scene: root, parser: { json, associations: new Map([[node, { nodes: 0 }]]) } } as never)!;
    registry.registerDocument(root, '', identity);
    registry.registerNode('Cell/A1501_1', node);
    const instance = { node };
    registry.register('Drive', 'Cell/A1501_1', instance);
    expect(registry.findNodeForUser('A1:501')?.via).toBe('authored');
    expect(resolveComponentForUser({ registry }, 'A1:501', 'Drive')).toEqual({
      kind: 'hit', component: instance, path: 'Cell/A1501_1', address: registry.getAddressForNode(node),
    });
  });

  it('counts only the requested component type, even when a non-drive has the same name', () => {
    const f = fixture();
    const drive = f.add('Cell/Robot/A1', 'drive');
    f.add('Cell/Decoration/A1', 'decoration', 'Marker');
    expect(f.resolve('A1')).toMatchObject({ kind: 'hit', component: drive });
  });

  it('matches the live node name when the registry path has a different leaf spelling', () => {
    const f = fixture();
    const drive = f.add('Cell/Robot/A1_1', 'one'); drive.node.name = 'A1';
    expect(f.resolve('A1')).toMatchObject({ kind: 'hit', component: drive, path: 'Cell/Robot/A1_1' });
  });

  it('deduplicates aliases by component instance, while equal ids in different instances compete', () => {
    const f = fixture();
    const drive = f.add('Cell/Robot/A1', 'one');
    f.registry.registerAlias('Alias/A1', drive.node);
    f.registry.register('Drive', 'Alias/A1', drive);
    expect(f.resolve('A1')).toMatchObject({ kind: 'hit', component: drive, path: 'Cell/Robot/A1' });
    f.add('Cell/Other/A1', 'two');
    const result = f.resolve('A1');
    expect(result.kind).toBe('ambiguous');
    if (result.kind === 'ambiguous') expect(result.candidates).toHaveLength(2);
  });

  it('caps candidates at ten after sorting by path', () => {
    const f = fixture();
    for (let i = 11; i >= 0; i--) f.add(`Cell/R${String(i).padStart(2, '0')}/A1`, `p${i}`);
    const result = f.resolve('A1');
    expect(result.kind).toBe('ambiguous');
    if (result.kind === 'ambiguous') {
      expect(result.candidates).toHaveLength(10);
      expect(result.candidates.map(c => c.path)).toEqual(Array.from({ length: 10 }, (_, i) => `Cell/R0${i}/A1`));
    }
  });

  it('supports RobotIK through the same component-neutral interface', () => {
    const f = fixture();
    const robot = f.add('Cell/Left/Robot', 'one', 'RobotIK', 'robot');
    f.add('Cell/Right/Robot', 'two', 'RobotIK', 'robot');
    expect(f.resolve('Robot', 'RobotIK').kind).toBe('ambiguous');
    expect(f.resolve('one#robot', 'RobotIK')).toMatchObject({ kind: 'hit', component: robot });
    expect(f.resolve('one#robot', 'Drive')).toEqual({ kind: 'not-found' });
  });

  it('rejects a registry guess that does not satisfy the candidate scan', () => {
    const f = fixture();
    const drive = f.add('Cell/Robot/A1', 'one');
    vi.spyOn(f.registry, 'findNodeForUser').mockReturnValue({ node: drive.node, via: 'guess', stage: 'suffix' });
    expect(f.resolve('Different/A1')).toEqual({ kind: 'not-found' });
  });

  it('never throws on an absent registry, malformed input or lookup failure', () => {
    const f = fixture();
    expect(resolveComponentForUser({}, 'A1', 'Drive')).toEqual({ kind: 'not-found' });
    expect(f.resolve(null as never)).toEqual({ kind: 'not-found' });
    vi.spyOn(f.registry, 'getNodeExact').mockImplementation(() => { throw new Error('unavailable'); });
    expect(f.resolve('A1')).toEqual({ kind: 'not-found' });
  });
});
