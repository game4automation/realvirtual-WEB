// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// @vitest-environment node
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { expect, it } from 'vitest';
import { IK_PATH_INTERNAL_KEYS } from '../src/core/engine/rv-ik-path-blend';
import { buildRig, RAIL, SIX } from './helpers/external-axis-rig';

it('R4 every declared controller internals key exists on a real initialized RVIKPath', () => {
  const rig = buildRig(SIX(), RAIL, [{ axisPos: [0, 0, 0, 0, 0, 0], railMm: 0 }], false);
  try {
    const source = readFileSync(new URL('../src/core/engine/rv-ik-path-blend.ts', import.meta.url), 'utf8');
    const ast = ts.createSourceFile('blend.ts', source, ts.ScriptTarget.Latest, true);
    const view = ast.statements.find(s => ts.isInterfaceDeclaration(s) && s.name.text === 'IKPathInternals');
    expect(view).toBeDefined();
    expect(IK_PATH_INTERNAL_KEYS.length).toBeGreaterThan(0);
    expect(new Set(IK_PATH_INTERNAL_KEYS).size).toBe(IK_PATH_INTERNAL_KEYS.length);
    // Also catches adding a cast field while forgetting to update the exported key list.
    if (view && ts.isInterfaceDeclaration(view)) {
      const names = view.members.map(m => m.name?.getText(ast).replace(/['"]/g, ''));
      expect([...IK_PATH_INTERNAL_KEYS].sort()).toEqual(names.sort());
      for (const member of view.members) if (ts.isMethodSignature(member)) {
        expect(Reflect.get(rig.path, member.name.getText(ast))).toBeTypeOf('function');
      }
    }
    for (const key of IK_PATH_INTERNAL_KEYS) expect(key in rig.path, key).toBe(true);
    for (const key of ['emitRun', 'drivePtpToTarget', 'setSignal']) {
      expect(IK_PATH_INTERNAL_KEYS).toContain(key);
      expect(Reflect.get(rig.path, key), key).toBeTypeOf('function');
    }
  } finally { rig.path.dispose(); }
});
