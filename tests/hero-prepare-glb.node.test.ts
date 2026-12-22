// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { prepareHeroGlb } from '../scripts/hero-prepare-glb.mjs';
import { applyHideToGlb } from '../src/embed/rv-embed-glb-hide';

function fixture(): Uint8Array<ArrayBuffer> {
  const json = new TextEncoder().encode(JSON.stringify({ asset: { version: '2.0' }, nodes: [
    { name: 'Frame', extras: { realvirtual: { NodeId: 'frame', Other: 42, WebDisplay: { Text: 'placeholder' }, WebDisplay_1: { Text: 'second' } } } },
    { name: 'Table', extras: { realvirtual: { NodeId: 'table' } } },
  ] }));
  const padded = Math.ceil(json.length / 4) * 4;
  const bytes = new Uint8Array(20 + padded + 12);
  const view = new DataView(bytes.buffer);
  [0x46546c67, 2, bytes.length, padded, 0x4e4f534a].forEach((value, i) => view.setUint32(i * 4, value, true));
  bytes.fill(32, 20, 20 + padded);
  bytes.set(json, 20);
  view.setUint32(20 + padded, 4, true);
  view.setUint32(24 + padded, 0x004e4942, true);
  bytes.set([0, 17, 128, 255], 28 + padded);
  return bytes;
}

function documentOf(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + view.getUint32(12, true))));
}

it('throws and names every missing authored id', () => {
  expect(() => prepareHeroGlb(fixture(), ['#frame', '#missing-a', 'missing-b']))
    .toThrow('Hero hide ids not found: missing-a, missing-b');
});

it('lists applied ids and changes only the Hidden markers, preserving input and binary chunks', () => {
  const input = fixture();
  const before = input.slice();
  const result = prepareHeroGlb(input, ['#table', 'frame', 'table']);
  expect(result.applied).toEqual(['table', 'frame']);
  const expected = documentOf(input);
  for (const node of expected.nodes) node.extras.realvirtual.Hidden = true;
  expect(documentOf(result.bytes)).toEqual(expected);
  expect(result.bytes.slice(-12)).toEqual(input.slice(-12));
  expect(input).toEqual(before);
  const embedded = applyHideToGlb(input.buffer, ['#table', 'frame', 'table']);
  expect(result.bytes).toEqual(new Uint8Array(embedded.bytes));
});

it('accepts a subarray/Node Buffer without reading outside its exact range', () => {
  const source = fixture();
  const backing = Buffer.alloc(source.length + 71, 0xff);
  backing.set(source, 29);
  const result = prepareHeroGlb(backing.subarray(29, 29 + source.length), ['frame']);
  expect(result).toEqual(prepareHeroGlb(source, ['frame']));
  expect(documentOf(result.bytes).nodes[1].extras.realvirtual.Hidden).toBeUndefined();
});

it('imports from plain Node ESM with no TypeScript loader and no disk output', () => {
  const moduleUrl = new URL('../scripts/hero-prepare-glb.mjs', import.meta.url).href;
  const program = `
    import { prepareHeroGlb } from ${JSON.stringify(moduleUrl)};
    const result = prepareHeroGlb(Buffer.from(process.argv[1], 'base64'), ['frame']);
    process.stdout.write(JSON.stringify({ applied: result.applied, bytes: result.bytes.length }));
  `;
  const output = execFileSync(process.execPath, ['--input-type=module', '--eval', program, Buffer.from(fixture()).toString('base64')], { encoding: 'utf8' });
  expect(JSON.parse(output)).toEqual({ applied: ['frame'], bytes: prepareHeroGlb(fixture(), ['frame']).bytes.length });
});

it('removes only the requested component key while preserving the input and binary chunk', () => {
  const input = fixture();
  const before = input.slice();
  const request = { node: '#frame', component: 'WebDisplay' };
  const result = prepareHeroGlb(input, [], { removeComponents: [request] });
  const expected = documentOf(input);
  delete expected.nodes[0].extras.realvirtual.WebDisplay;
  expect(documentOf(result.bytes)).toEqual(expected);
  expect(result.removed).toEqual([request]);
  expect(result.applied).toEqual([]);
  expect(result.bytes.slice(-12)).toEqual(input.slice(-12));
  expect(input).toEqual(before);
});

it('names a missing component node and never resolves glTF names as identities', () => {
  for (const node of ['missing', 'Frame']) {
    expect(() => prepareHeroGlb(fixture(), [], {
      removeComponents: [{ node, component: 'WebDisplay' }],
    })).toThrow(`Hero component node not found: ${node} (WebDisplay)`);
  }
});

it('names the node and component when the node does not carry it', () => {
  expect(() => prepareHeroGlb(fixture(), [], {
    removeComponents: [{ node: 'table', component: 'WebDisplay' }],
  })).toThrow('Hero node table does not carry component WebDisplay');
});

it('combines hide and component removal before baking, including an explicit suffixed key', () => {
  const input = fixture();
  const removals = [{ node: 'frame', component: 'WebDisplay_1' }];
  const result = prepareHeroGlb(input, ['#table'], { removeComponents: removals });
  const expected = documentOf(input);
  expected.nodes[1].extras.realvirtual.Hidden = true;
  delete expected.nodes[0].extras.realvirtual.WebDisplay_1;
  expect(documentOf(result.bytes)).toEqual(expected);
  expect(result.applied).toEqual(['table']);
  expect(result.removed).toEqual(removals);
  expect(result.bytes.slice(-12)).toEqual(input.slice(-12));
  expect(prepareHeroGlb(input, []).removed).toEqual([]);
});
