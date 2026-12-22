// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { Vector3 } from 'three';
import odt from '../schema/v1/rv-odt.json';
import { loadSchemaFromSpec } from '../src/core/engine/rv-component-registry';
import { describeComponentType } from '../src/core/engine/rv-component-schema-info';
import { readSizeExtents, sizeExtentsFromGltf } from '../src/core/engine/rv-coordinate-utils';

// Before implementation: schema/guard assertions fail and the shared reader is absent.
// The round-trip cases pin existing behaviour; no stored file changes meaning.
describe('length-width-height size semantic (plan-2477)', () => {
  it.each([{ x: 400, y: 595, z: 255 }, { x: 400, y: 300, z: 250 }])(
    'maps %j to glTF extents and back without a handedness flip or unit change', stored => {
      const before = JSON.stringify(stored);
      const size = readSizeExtents(stored, 'length-width-height');
      expect(size).toMatchObject({ length: stored.x, width: stored.y, height: stored.z });
      expect(size.local.toArray()).toEqual([stored.x, stored.z, stored.y]);
      const restored = sizeExtentsFromGltf(size.local, 'length-width-height');
      expect(restored).toEqual(new Vector3(stored.x, stored.y, stored.z));
      expect(JSON.stringify({ x: restored.x, y: restored.y, z: restored.z })).toBe(before);
      expect(JSON.stringify(stored)).toBe(before);
    },
  );

  it('requires the declared size semantic', () => {
    expect(() => readSizeExtents({ x: 400, y: 595, z: 255 }, undefined)).toThrow(/sizeExtents/);
  });

  it('declares CartonSize as extents and leaves Offset as a Unity position', () => {
    const properties = odt.$defs.LoadStack.properties;
    expect(properties.CartonSize).toMatchObject({
      $ref: '#/$defs/Vector3', sizeExtents: 'length-width-height', unit: 'mm',
      default: { x: 400, y: 300, z: 250 },
    });
    expect(properties.CartonSize).not.toHaveProperty('unityCoords');
    expect(properties.Offset).toMatchObject({ unityCoords: true, unit: 'mm' });
    const schema = loadSchemaFromSpec('LoadStack');
    expect(schema.CartonSize).toMatchObject({ type: 'vector3', sizeExtents: 'length-width-height' });
    expect(schema.Offset).toMatchObject({ type: 'vector3', unityCoords: true });
    expect(describeComponentType('LoadStack', null)?.fields.find(field => field.name === 'CartonSize'))
      .toMatchObject({ sizeExtents: 'length-width-height', unit: 'mm' });
  });
});

/** Follow aliases as well as direct reads so moving the old permutation behind
 * `const size = config.CartonSize` cannot bypass the source guard. */
function componentReads(source: string, file: string): string[] {
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const aliases = new Set<string>();
  const reads: string[] = [];
  const isSize = (node: ts.Node): boolean => {
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)) return isSize(node.expression);
    if (ts.isIdentifier(node)) return aliases.has(node.text);
    return (ts.isPropertyAccessExpression(node) && node.name.text === 'CartonSize'
      && !node.expression.getText(ast).endsWith('.schema'))
      || (ts.isElementAccessExpression(node) && node.argumentExpression?.getText(ast) === "'CartonSize'");
  };
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && node.initializer && isSize(node.initializer)) {
      if (ts.isIdentifier(node.name)) aliases.add(node.name.text);
      else reads.push(node.getText(ast));
    }
    if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) && isSize(node.expression)) {
      reads.push(node.getText(ast));
    }
    ts.forEachChild(node, visit);
  };
  visit(ast);
  return reads;
}

describe('LoadStack delegates size decoding to the shared semantic reader', () => {
  it('guards direct reads, aliases, indexing and destructuring', () => {
    for (const source of ['config.CartonSize.z', 'config.CartonSize[2]',
      'const size = config.CartonSize; size.z', 'const { x, z, y } = config.CartonSize']) {
      expect(componentReads(source, 'example.ts'), source).not.toEqual([]);
    }
    expect(componentReads('readSizeExtents(config.CartonSize, RVLoadStack.schema.CartonSize.sizeExtents)', 'example.ts'))
      .toEqual([]);
  });

  it('finds no CartonSize component reads in the component, layout or runtime', () => {
    const engine = resolve(__dirname, '../src/core/engine');
    const files = readdirSync(engine).filter(file => /^rv-load-stack.*\.ts$/.test(file))
      .map(file => resolve(engine, file));
    files.push(resolve(__dirname, '../src/features/load-stack.body.ts'));
    for (const file of files) expect(componentReads(readFileSync(file, 'utf8'), file), file).toEqual([]);
  });
});
