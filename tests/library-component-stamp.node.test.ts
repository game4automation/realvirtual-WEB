// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it } from 'vitest';
import { Object3D, Scene } from 'three';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { readGlb, writeGlb } from '../scripts/lib/rv-glb.mjs';
import { LIBRARY_COMPONENT_DEFAULTS, runStampCli, stampLibraryComponent } from '../scripts/stamp-library-components.mjs';
import { seedNodeId, seedNodeIdsForFile } from '../src/core/engine/rv-node-id-seed.mjs';
import { decodeIdentity, identityIdOf } from '../src/core/engine/rv-decode-identity';
import desFixtures from './fixtures/library-component-des-stamp.json';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const temp = () => { const dir = mkdtempSync(join(tmpdir(), 'rv-2667-stamp-')); dirs.push(dir); return dir; };

describe('synthetic DES placement fixture provenance', () => {
  it.each(desFixtures)('$type browser bytes are the actual stamp-script output', fixture => {
    const before = Buffer.from(fixture.before, 'base64');
    const after = Buffer.from(fixture.after, 'base64');
    const result = stampLibraryComponent(before, { type: fixture.type, defaultsFromSchema: true });
    // The fixture roots carry an authored offset but no mesh: they keep it, nothing is wrapped.
    expect(result.summary.bodyInserted).toBe(false);
    expect(result.changed).toBe(true);
    expect(result.buffer).toEqual(after);
    expect(stampLibraryComponent(after, { type: fixture.type, defaultsFromSchema: true }).changed).toBe(false);
  });
});

function fixture() {
  return {
    asset: { version: '2.0', generator: 'UnityGLTF' }, scene: 0, scenes: [{ nodes: [0] }],
    nodes: [
      { name: 'Asset', translation: [3, 0, -2], rotation: [0, 0, 0, 1], scale: [2, 1, 1], children: [1, 2, 3],
        extras: { realvirtual: { tag: 'Untagged' } } },
      { name: 'Pin' }, { name: 'Pin' },
      // Force the FIRST Pin's seed to collide with an authored id in the original file.
      { name: 'Existing', extras: { realvirtual: { NodeId: seedNodeId('Asset/Pin') } } },
    ],
  };
}

/** Feed a synthetic loader result to THE decode pass and read THE loader accessor. */
function loadedIds(bytes: Buffer): Array<string | null> {
  const { json } = readGlb(bytes);
  const scene = new Scene();
  scene.userData = structuredClone(json.scenes[json.scene ?? 0].extras ?? {});
  const nodes: Object3D[] = json.nodes.map((raw: { name?: string; extras?: object }) => {
    const node = new Object3D(); node.name = raw.name ?? ''; node.userData = structuredClone(raw.extras ?? {}); return node;
  });
  json.nodes.forEach((raw: { children?: number[] }, i: number) => {
    for (const child of raw.children ?? []) nodes[i].add(nodes[child]);
  });
  for (const root of json.scenes[json.scene ?? 0].nodes) scene.add(nodes[root]);
  const associations = new Map(nodes.map((node, i) => [node, { nodes: i }]));
  expect(decodeIdentity({ scene, parser: { json, associations } }, { migrate: false })).not.toBeNull();
  return [identityIdOf(scene), ...nodes.map(identityIdOf)];
}

describe('library component stamp (synthetic GLBs only)', () => {
  it('secures original loader ids including collisions and keeps the root transform and children', () => {
    const json = fixture();
    const rest = Buffer.alloc(12); rest.writeUInt32LE(4, 0); rest.writeUInt32LE(0x004e4942, 4); rest.writeUInt32LE(0x12345678, 8);
    const bytes = writeGlb(json, rest);
    const seed = seedNodeIdsForFile(json);
    expect(seed.collisions.length).toBeGreaterThan(0);
    const result = stampLibraryComponent(bytes, { type: 'Conveyor', defaultsFromSchema: true });
    const after = readGlb(result.buffer);
    expect(loadedIds(result.buffer)).toEqual(loadedIds(bytes));
    expect(after.rest).toEqual(rest);
    const root = after.json.nodes[0];
    expect(root.name).toBe('Asset');
    expect(root).toMatchObject({ translation: json.nodes[0].translation, rotation: json.nodes[0].rotation,
      scale: json.nodes[0].scale, children: [1, 2, 3] });
    expect(after.json.nodes).toHaveLength(json.nodes.length);
    expect(result.summary.bodyInserted).toBe(false);
    expect(root.extras.realvirtual).toMatchObject({ NodeId: seed.ids[0], tag: 'Untagged',
      Conveyor: { _fullTypeName: 'realvirtual.Conveyor', _version: 1, PartLength: 0, PartGap: 50 } });
    const second = stampLibraryComponent(result.buffer, { type: 'Conveyor', defaultsFromSchema: true });
    expect(second.changed).toBe(false); expect(second.buffer).toEqual(result.buffer);
  });

  it.each(Object.keys(LIBRARY_COMPONENT_DEFAULTS))('writes %s defaults without overwriting authored parameters', type => {
    const bytes = writeGlb(fixture());
    const result = stampLibraryComponent(bytes, { type, defaultsFromSchema: true });
    const payload = readGlb(result.buffer).json.nodes[0].extras.realvirtual[type];
    expect(payload).toMatchObject(LIBRARY_COMPONENT_DEFAULTS[type]);
    payload.Custom = 123;
    const json = readGlb(result.buffer).json;
    json.nodes[0].extras.realvirtual[type] = payload;
    expect(readGlb(stampLibraryComponent(writeGlb(json), { type, defaultsFromSchema: true }).buffer)
      .json.nodes[0].extras.realvirtual[type].Custom).toBe(123);
  });

  it('keeps a root matrix, moves only the root mesh into an identity body, and preserves an existing Sink in root-only mode', () => {
    const json = { asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ name: 'Sink', mesh: 0,
      matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 2, 3, 4, 1], extras: { realvirtual: { Sink: { Keep: true } } } }] };
    const result = stampLibraryComponent(writeGlb(json));
    const stamped = readGlb(result.buffer).json;
    expect(stamped.nodes[0]).toMatchObject({ matrix: json.nodes[0].matrix, children: [1] });
    expect(stamped.nodes[0]).not.toHaveProperty('mesh');
    expect(stamped.nodes[1]).toEqual(expect.objectContaining({ name: 'Body', mesh: 0 }));
    for (const key of ['translation', 'rotation', 'scale', 'matrix']) expect(stamped.nodes[1]).not.toHaveProperty(key);
    expect(result.summary.bodyInserted).toBe(true);
    expect(stamped.nodes[0].extras.realvirtual.Sink).toEqual({ Keep: true });
    expect(stamped.nodes[0].extras.realvirtual).not.toHaveProperty('Conveyor');
  });

  // Orchestrator 06.12.: a placement replaces the root transform of its content, so stamping must
  // not change where any part sits relative to the root (RollConveyor-3m moved 0.89 m, ConveyorOut 1.27 m).
  describe('stamped placement = unstamped placement position', () => {
    type RawNode = { name?: string; children?: number[]; translation?: number[]; rotation?: number[]; scale?: number[]; matrix?: number[] };
    /**
     * Every node below the root with the chain of transforms between it and the root, as a placement
     * sees it (the root's own transform is discarded). Identity nodes add nothing to the chain, and an
     * inserted identity `Body` is left out, so only a real change of frame shows up.
     */
    function placementFrame(bytes: Buffer): string[] {
      const { json } = readGlb(bytes);
      const out: string[] = [];
      const walk = (i: number, path: string, chain: string[]) => {
        const node: RawNode = json.nodes[i];
        const own = [node.translation, node.rotation, node.scale, node.matrix];
        const next = own.every(v => v === undefined) ? chain : [...chain, JSON.stringify(own)];
        if (path && !path.endsWith('/Body')) out.push(`${path.replace(/\/Body(?=\/)/g, '')} = ${next.join(' > ')}`);
        for (const c of node.children ?? []) walk(c, `${path}/${json.nodes[c].name ?? ''}`, next);
      };
      walk(json.scenes[json.scene ?? 0].nodes[0], '', []);
      return out.sort();
    }
    const named = (frame: string[]) => frame;

    it('synthetic part with an authored root offset (RollConveyor case)', () => {
      const bytes = writeGlb(fixture());
      expect(named(placementFrame(stampLibraryComponent(bytes, { type: 'Conveyor', defaultsFromSchema: true }).buffer)))
        .toEqual(named(placementFrame(bytes)));
    });

    it('synthetic part with an identity root (hosted ConveyorBig/ConveyorSmall case)', () => {
      const json = fixture(); delete (json.nodes[0] as RawNode).translation; delete (json.nodes[0] as RawNode).rotation; delete (json.nodes[0] as RawNode).scale;
      const bytes = writeGlb(json);
      expect(named(placementFrame(stampLibraryComponent(bytes, { type: 'Conveyor', defaultsFromSchema: true }).buffer)))
        .toEqual(named(placementFrame(bytes)));
    });

    it('the shipped RollConveyor-3m keeps its parts directly under the root, offset on the root', () => {
      const bytes = readFileSync(resolve('public/library/PalletHandling/RollConveyor-3m.glb'));
      const { json } = readGlb(bytes);
      const root = json.nodes[json.scenes[json.scene ?? 0].nodes[0]];
      expect(root.extras.realvirtual).toHaveProperty('Conveyor');
      expect(root.translation).toEqual([-6.4, 0, 0.89]);
      expect(root.children.map((c: number) => json.nodes[c].name)).toContain('Transport-Z');
      expect(root.children.map((c: number) => json.nodes[c].name)).not.toContain('Body');
      // Re-stamping the shipped file is a no-op.
      expect(stampLibraryComponent(bytes, { type: 'Conveyor' }).changed).toBe(false);
    });
  });

  it.each([false, true])('dry run writes nothing; --write preserves field order and is idempotent (existing type: %s)', existingType => {
    const dir = temp(), file = join(dir, 'part.glb'), manifest = join(dir, 'project.json');
    const bytes = writeGlb(fixture()); writeFileSync(file, bytes);
    const row = { id: 'keep-id', ...(existingType ? { componentType: 'Sink' } : {}), path: 'part.glb', name: 'Keep name',
      thumbnail: '.thumbnails/keep.webp', sizeBytes: 0, unknown: { keep: true } };
    const text = JSON.stringify({ id: 'keep-project', documents: [row], unknown: true }); writeFileSync(manifest, text);
    const args = ['--type', 'Conveyor', '--defaults-from-schema', file, '--manifest', manifest];
    runStampCli(args, () => {});
    expect(readFileSync(file)).toEqual(bytes); expect(readFileSync(manifest, 'utf8')).toBe(text);
    runStampCli([...args, '--write'], () => {});
    const stamped = readFileSync(file), manifestBytes = readFileSync(manifest);
    expect(JSON.parse(manifestBytes.toString()).documents[0]).toMatchObject({ ...row,
      componentType: 'Conveyor', sha256: createHash('sha256').update(stamped).digest('hex'), sizeBytes: stamped.length });
    expect(Object.keys(JSON.parse(manifestBytes.toString()).documents[0])).toEqual(existingType
      ? [...Object.keys(row), 'sha256']
      : Object.keys(row).flatMap(key => key === 'sizeBytes' ? [key, 'componentType'] : [key]).concat('sha256'));
    runStampCli([...args, '--write'], () => {});
    expect(readFileSync(file)).toEqual(stamped); expect(readFileSync(manifest)).toEqual(manifestBytes);
  });

  it.each(['rv fixture generator', 'rv cad-family-build (cad-src/Belt)', 'scripts/build-belt.mjs'])('refuses generated files (%s), exiting non-zero', generator => {
    const dir = temp(), file = join(dir, 'generated.glb'); const json = fixture(); json.asset.generator = generator;
    const bytes = writeGlb(json); writeFileSync(file, bytes);
    const cli = spawnSync(process.execPath, [resolve('scripts/stamp-library-components.mjs'), '--type', 'Conveyor', file, '--write'], { encoding: 'utf8' });
    expect(cli.status).not.toBe(0); expect(cli.stderr).toMatch(/Generated GLB.*generator/);
    expect(readFileSync(file)).toEqual(bytes);
  });

  it('refuses parametric and asset-extras generation stamps and validates a batch before writing', () => {
    for (const json of [
      { ...fixture(), asset: { version: '2.0', extras: { realvirtual: { generatedBy: 'belt' } } } },
      { ...fixture(), asset: { version: '2.0', extras: { _generator: 'belt' } } },
      { ...fixture(), nodes: [{ name: 'Generated', extras: { realvirtual: { ParametricComponent: {} } } }] },
    ]) expect(() => stampLibraryComponent(writeGlb(json), { type: 'Conveyor' })).toThrow(/Generated GLB/);
    const dir = temp(), first = join(dir, 'first.glb'), second = join(dir, 'second.glb');
    const bytes = writeGlb(fixture()); writeFileSync(first, bytes);
    writeFileSync(second, writeGlb({ ...fixture(), asset: { version: '2.0', generator: 'rv generator' } }));
    expect(() => runStampCli(['--type', 'Conveyor', first, second, '--write'], () => {})).toThrow(/Generated GLB/);
    expect(readFileSync(first)).toEqual(bytes);
  });
});
