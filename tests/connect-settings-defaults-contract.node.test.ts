// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Every `*_SETTINGS_DEFAULTS` seed of the CONNECT panel names only fields the gateway knows.
 *
 * The edit dialog seeds its form with `{ ...X_SETTINGS_DEFAULTS, ...iface.x }` and saves the whole
 * nested block; CONNECT's `interface.patch` reads it with a strict reader (unknown member = error),
 * so a key that no longer exists on the C# `*Settings` class makes every save of that interface type
 * fail with `ops-rejected invalid-patch`. That happened with TwinCAT's `routeHostIp` after CONNECT
 * dropped `RouteHostIp`.
 *
 * The C# side is parsed from `ProtocolSettings.cs` and `InterfaceConfig.cs` in the CONNECT sibling
 * of this repo in the development workspace (or `RV_CONNECT_ROOT`). In a checkout without it (the
 * community clone) the generic key comparison skips. The plan-2293 value comparison requires the
 * checkout and fails explicitly if it is missing. Names are compared case-insensitively, like Newtonsoft's member matching.
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as store from '../src/core/hmi/connect-store';
import { readConnectStoreSources } from './helpers/connect-store-sources';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// `RV_CONNECT_ROOT` points a worktree outside the workspace at a CONNECT checkout.
const CONNECT_ROOT = process.env.RV_CONNECT_ROOT || resolve(ROOT, '../realvirtual-Connect~');
const PROTOCOL_SETTINGS = resolve(CONNECT_ROOT, 'src/Connect/Config/ProtocolSettings.cs');
const INTERFACE_CONFIG = resolve(CONNECT_ROOT, 'src/Connect/Config/InterfaceConfig.cs');

/** C# class name → lower-cased public property names, for every `class XxxSettings`. */
function parseCsSettingsClasses(source: string): Map<string, Set<string>> {
  const classes = new Map<string, Set<string>>();
  const classRe = /^public\s+(?:sealed\s+)?class\s+(\w+Settings)\b[^\n]*\n\{([\s\S]*?)^\}/gm;
  for (const m of source.matchAll(classRe)) {
    const props = new Set<string>();
    const propRe = /^\s*public\s+(?!(?:sealed|static|const|class|enum)\b)[\w<>?,.[\]\s]+?\s+(\w+)\s*\{\s*(?:get|init|set)\b/gm;
    for (const p of m[2].matchAll(propRe)) props.add(p[1].toLowerCase());
    classes.set(m[1], props);
  }
  return classes;
}

/** `X_SETTINGS_DEFAULTS` → the TypeScript type it is annotated with (named after the C# class). */
function parseDefaultsTypes(source: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of source.matchAll(/export const (\w+_SETTINGS_DEFAULTS)\s*:\s*(\w+)\s*=/g)) out.set(m[1], m[2]);
  return out;
}

describe.skipIf(!existsSync(PROTOCOL_SETTINGS))('CONNECT settings defaults ↔ C# settings classes', () => {
  const csClasses = existsSync(PROTOCOL_SETTINGS)
    ? parseCsSettingsClasses([
      readFileSync(PROTOCOL_SETTINGS, 'utf8'),
      existsSync(INTERFACE_CONFIG) ? readFileSync(INTERFACE_CONFIG, 'utf8') : '',
    ].join('\n'))
    : new Map<string, Set<string>>();
  const defaultsTypes = parseDefaultsTypes(readConnectStoreSources(ROOT));
  const exported = store as unknown as Record<string, unknown>;

  it('finds the C# settings classes and every exported defaults seed', () => {
    expect(csClasses.get('TwinCatSettings')?.has('netid')).toBe(true);
    const exportedNames = Object.keys(exported).filter(k => k.endsWith('_SETTINGS_DEFAULTS'));
    expect(exportedNames.length).toBeGreaterThan(10);
    // Every exported seed is annotated with its settings type, so it can be checked below.
    expect(exportedNames.filter(n => !defaultsTypes.has(n))).toEqual([]);
  });

  it('every key of every *_SETTINGS_DEFAULTS is a property of the matching C# *Settings class', () => {
    const problems: string[] = [];
    for (const [constName, typeName] of defaultsTypes) {
      const props = csClasses.get(typeName);
      if (!props) {
        problems.push(`${constName}: no C# class '${typeName}' in ProtocolSettings.cs or InterfaceConfig.cs`);
        continue;
      }
      const seed = exported[constName];
      if (!seed || typeof seed !== 'object') {
        problems.push(`${constName}: not exported as an object`);
        continue;
      }
      for (const key of Object.keys(seed)) {
        if (!props.has(key.toLowerCase())) problems.push(`${constName}.${key}: not a property of ${typeName}`);
      }
    }
    expect(problems).toEqual([]);
  });
});

describe('plan-2293 robot defaults values (CONNECT checkout required, never skipped)', () => {
  it.each([
    ['YaskawaSettings', store.YASKAWA_SETTINGS_DEFAULTS, ['Port', 'AxisCount', 'TimeoutMs']],
    ['StaubliSettings', store.STAUBLI_SETTINGS_DEFAULTS, ['Port', 'AxisCount', 'TimeoutMs', 'RobotIndex']],
  ] as const)('%s values match the sibling C# checkout including implicit integer defaults', (className, seed, fields) => {
    expect(existsSync(PROTOCOL_SETTINGS),
      `Required CONNECT checkout missing: ${PROTOCOL_SETTINGS}. Set RV_CONNECT_ROOT to a CONNECT checkout; a skip is not evidence.`,
    ).toBe(true);
    const source = readFileSync(PROTOCOL_SETTINGS, 'utf8');
    const body = [...source.matchAll(/^public\s+(?:sealed\s+)?class\s+(\w+Settings)\b[^\n]*\n\{([\s\S]*?)^\}/gm)]
      .find(m => m[1] === className)?.[2];
    expect(body, `C# class ${className} must exist`).toBeDefined();
    const defaults = new Map<string, number>();
    for (const m of body!.matchAll(/public\s+int\s+(\w+)\s*\{\s*get;\s*set;\s*\}(?:\s*=\s*(-?\d+)\s*;)?/g)) {
      defaults.set(m[1], m[2] === undefined ? 0 : Number(m[2]));
    }
    for (const field of fields) {
      expect(defaults.has(field), `${className}.${field} must be parsed from C#`).toBe(true);
      const key = field.charAt(0).toLowerCase() + field.slice(1);
      expect((seed as unknown as Record<string, unknown>)[key], `${className}.${field}`).toBe(defaults.get(field));
    }
  });
});
