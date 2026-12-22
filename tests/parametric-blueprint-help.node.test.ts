// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { resolve } from 'node:path';
import ts from 'typescript';
import { MeshStandardMaterial } from 'three';
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import markdown from '../src/plugins/mcp-bridge/help/parametric.md?raw';
import specification from '../schema/v1/specification.md?raw';
import { McpHelpTool } from '../src/plugins/mcp-bridge/rv-mcp-help-tool';
import { DEFAULT_BLUEPRINT_LIMITS } from '../src/core/engine/rv-parametric-blueprint';
import { PARAMETRIC_GENERATION_PROBLEM_CODES } from '../src/core/engine/rv-parametric-problems';
import { canonicalJSON, sha256Hex } from '../src/core/engine/rv-parametric-hash';
import { blueprintHelpRecipes } from './helpers/blueprint-help-recipes';
import { eagerGraph, REPO_ROOT } from './helpers/static-import-graph';

const recipes = blueprintHelpRecipes(markdown);

it('resolves every registered help topic, including aliases, without Private', async () => {
  const help = new McpHelpTool();
  const { topics } = JSON.parse(await help.webHelp(''));
  expect(Object.keys(topics)).toContain('parametric');
  expect(Object.keys(topics)).toContain('geometry-loop');
  expect(Object.keys(topics)).toContain('testing');
  for (const topic of Object.keys(topics)) {
    const result = JSON.parse(await help.webHelp(topic));
    expect(result.error, topic).toBeUndefined();
    expect(result.topic).toBe(topic);
    expect(result.guide.trim().length, topic).toBeGreaterThan(100);
  }
  expect(JSON.parse(await help.webHelp('parametric')).guide).toBe(markdown);
  expect(JSON.parse(await help.webHelp('geometry-loop')).guide).toContain('web_help("parametric")');
  expect(JSON.parse(await help.webHelp('geometry-loop')).guide).toContain('Runtime: "Sandbox"');
});

it('distinguishes omitted and explicit Frenet frames in help and the v1 specification', () => {
  for (const doc of [markdown,specification]) {
    const text = doc.replace(/\s+/g,' ');
    expect(text).toMatch(/Omit `frame`[^.]*byte-identical Frenet[^.]*closing station/);
    expect(text).toMatch(/Explicit `frame: 'frenet'`[^.]*`parametric\.shapeOps`[^.]*closing duplicate within 1e-6 mm/);
  }
});

it('documents the exact complete limits table and all generation problem codes', () => {
  const table = Object.fromEntries([...markdown.matchAll(/^\| (\w+) \| (\d+) \|$/gm)]
    .map(match => [match[1], Number(match[2])]));
  expect(table).toEqual(DEFAULT_BLUEPRINT_LIMITS);
  for (const word of ['parametric.shapeOps','holeBulges','cornerRadiusMm','offset','joinType','endType','scaleTop',
    'revolveDegrees','circularSegments','frenet','ManifoldCAD']) expect(markdown).toContain(word);
  for (const code of Object.values(PARAMETRIC_GENERATION_PROBLEM_CODES)) expect(markdown).toContain(`\`${code}\``);
  for (const word of ['frame', 'family-local', 'mm', 'Y up', 'intrinsic XYZ degrees', 'pivot', 'floor y = 0',
    'version: 1', 'Materials', 'ContentHash', 'same values', 'Math.random', 'Date', 'fetch',
    'editor.createPrimitive', 'plan-650', 'plan-2362', '20,000', 'Never upload customer CAD',
    'public catalogue parts or with customer consent', 'Foreign families are untrusted',
    'editor.parametric.define', 'editor.parametric.inspect', 'editor.parametric.set']) expect(markdown).toContain(word);
  for (const recipe of recipes) {
    expect(recipe.definition.Runtime).toBe('Sandbox');
    expect(recipe.definition.Materials!.length).toBeGreaterThan(0);
    expect(recipe.definition.Params.length).toBeGreaterThan(0);
  }
});

it('documents a syntactically valid complete Three example returning a Group without needing a browser', () => {
  const metadata = markdown.match(/^```json three-family\r?\n([\s\S]*?)^```/m);
  const source = markdown.match(/^```js three-family\r?\n([\s\S]*?)^```/m);
  expect(metadata).toBeTruthy(); expect(source).toBeTruthy();
  const definition = JSON.parse(metadata![1]);
  expect(definition).not.toHaveProperty('Runtime');
  expect(definition.Params[0]).toMatchObject({ Name: 'Width', Unit: 'mm', Default: definition.Values.Width });
  expect(definition.Materials).toEqual([{ Name: 'Steel', ContentHash: expect.stringMatching(/^[a-f0-9]{64}$/) }]);
  // Compile the exact documented source, then check its return using real Three
  // objects and only the three RV helper surfaces it needs (no HMI or Private).
  const generate = new Function(`${source![1]}\nreturn generate;`)() as
    (values: Record<string, number>, parts: unknown[], three: typeof THREE, rv: object) => { scene: THREE.Group; components?: unknown[] };
  const materials: THREE.Material[] = [];
  const result = generate(definition.Values, [], THREE, {
    material(name: string) {
      expect(name).toBe('Steel');
      const material = new MeshStandardMaterial(); materials.push(material); return material;
    },
    snap(axis: string, flow: string, typeId: string) {
      expect([axis, flow, typeId]).toEqual(['X', 'P', 'Plate']);
      const node = new THREE.Group(); node.name = `Snap-${axis}${flow}-${typeId}`; return node;
    },
    collider(sizeMm: number[]) { expect(sizeMm).toEqual([400, 20, 200]); return new THREE.Group(); },
  });
  try {
    expect(Object.keys(result)).toEqual(['scene']);
    expect(result.scene).toBeInstanceOf(THREE.Group);
    expect(result.scene.children.map(n => n.name)).toEqual(['Body', 'Collider', 'Snap-XP-Plate']);
    expect((result.scene.getObjectByName('Body') as THREE.Mesh).geometry).toBeInstanceOf(THREE.BoxGeometry);
    for (const text of ['consent-required', 'fromStep: stoppedAtStep', 'RV.material', 'RV.snap', 'RV.collider']) expect(markdown).toContain(text);
  } finally {
    result.scene.traverse(n => { if (n instanceof THREE.Mesh) n.geometry.dispose(); });
    for (const material of materials) material.dispose();
  }
});

it('keeps help and recipe text behind the existing lazy MCP module', () => {
  const graph = eagerGraph(resolve(REPO_ROOT, 'src/main.ts'));
  expect(graph.has(resolve(REPO_ROOT, 'src/plugins/mcp-bridge/rv-mcp-help-tool.ts'))).toBe(false);
  for (const file of [
    'src/core/engine/rv-blueprint-materials.ts', 'src/core/engine/rv-parametric-family.ts',
    'src/core/engine/rv-parametric-blueprint.ts', 'src/core/engine/rv-parametric-assembly.ts',
    'src/core/engine/rv-parametric-problems.ts', 'src/core/engine/rv-parametric-variant.ts',
    'src/core/editor/rv-parametric-regenerate.ts', 'src/core/hmi/editor-command-descriptors.ts',
    '../realvirtual-WebViewer-Private~/src/features/parametric-blueprint.body.ts',
    '../realvirtual-WebViewer-Private~/src/geometry/rv-blueprint-commands.ts',
    '../realvirtual-WebViewer-Private~/src/geometry/rv-blueprint-executor.ts',
    '../realvirtual-WebViewer-Private~/src/geometry/rv-blueprint-materials.ts',
    '../realvirtual-WebViewer-Private~/src/geometry/rv-blueprint-preview-resources.ts',
  ]) expect(graph.has(resolve(REPO_ROOT, file)), `${file} must stay outside startup`).toBe(false);
  expect(markdown).toContain('refreshMaterials:true');
});

it('pins all five recipes and their neutral material content', async () => {
  expect(recipes.map(r => r.id)).toEqual(['europalette', 'karton', 'leuchttaster', 'guide', 'track']);
  const material = new MeshStandardMaterial();
  try {
    const { uuid: _uuid, name: _name, metadata: _metadata, ...content } = material.toJSON();
    const actualHash = await sha256Hex(canonicalJSON(content));
    for (const recipe of recipes) for (const binding of recipe.definition.Materials!) {
      expect(binding.ContentHash, `${recipe.id}:${binding.Name}`).toBe(actualHash);
    }
  } finally { material.dispose(); }
});

describe.each(recipes)('$id source safety and loop guidance', recipe => {
  it('contains no forbidden globals or imports (AST static check)', () => {
    const source = ts.createSourceFile('recipe.js', recipe.definition.Code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
    const forbidden = new Set(['Date', 'fetch', 'window', 'document', 'localStorage', 'sessionStorage', 'indexedDB',
      'navigator', 'globalThis', 'self', 'performance', 'crypto', 'process', 'require', 'eval', 'Function',
      'WebSocket', 'XMLHttpRequest', 'Worker', 'setTimeout', 'setInterval']);
    const violations: string[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isIdentifier(node) && forbidden.has(node.text)) violations.push(node.text);
      if (node.kind === ts.SyntaxKind.ImportKeyword || ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) violations.push('import/export');
      if (ts.isPropertyAccessExpression(node) && node.expression.getText(source) === 'Math' && node.name.text === 'random') violations.push('Math.random');
      if (ts.isElementAccessExpression(node) && node.expression.getText(source) === 'Math') violations.push('computed Math access');
      ts.forEachChild(node, visit);
    };
    visit(source);
    expect(violations).toEqual([]);
    const guidance = markdown.slice(markdown.indexOf('## Tested blueprint recipes'));
    for (const step of ['editor.parametricDraft', 'parametric.draftReport', 'web_eye({draftId})', 'editor.parametricAccept']) {
      expect(guidance).toContain(step);
    }
  });
});
