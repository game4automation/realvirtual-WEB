// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { GROUP_ORDER, interfaceCatalogKey } from '../src/core/hmi/add-interface-catalog';
import {
  CONNECT_INTERFACE_TYPES,
  _resetConnectStore,
  getAvailableInterfaceTypes,
  type ConnectInterfaceTypeDef,
} from '../src/core/hmi/connect-store';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURE_PATH = resolve(ROOT, 'tests/fixtures/connect-interface-catalog-meta.json');
// FMI is provisioned by the model. All other rows, including gatewayOnly rows, must be mirrored.
const FALLBACK_OMITTED = new Set(['FMI']);

interface CatalogMeta {
  type: string;
  preset?: string | null;
  group: string;
  keywords: string[];
  docSlug?: string | null;
  beta: boolean;
}

const keyOf = (def: CatalogMeta) => def.preset ? `${def.type}:${def.preset}` : def.type;
const metadata = (def: CatalogMeta | ConnectInterfaceTypeDef) => ({
  group: def.group,
  keywords: def.keywords,
  docSlug: def.docSlug,
  beta: def.beta,
});

// Missing fixtures must fail: the wrapper generates this from the full Windows CONNECT catalog.
function readFixture(): CatalogMeta[] {
  const fixture: CatalogMeta[] = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8'));
  expect(Array.isArray(fixture)).toBe(true);
  expect(fixture.length).toBeGreaterThan(0);
  return fixture;
}

const docsRelative = 'Documentation/web/src/content/docs/connect/interfaces/protocols';
const docsCandidates = [
  ...(process.env.RV_CONNECT_ROOT ? [resolve(process.env.RV_CONNECT_ROOT, '../..', docsRelative)] : []),
  resolve(ROOT, '../..', docsRelative),
  resolve(ROOT, docsRelative),
  resolve('E:/realvirtual6/game4automation/realvirtual', docsRelative),
];
const docsRoot = docsCandidates.find(candidate => existsSync(candidate));

describe('CONNECT catalog metadata parity', () => {
  afterEach(() => _resetConnectStore());

  it('mirrors every fixture row except FMI and has no extra fallback rows', () => {
    const fixture = readFixture();
    const fallback = new Map(CONNECT_INTERFACE_TYPES.map(def => [interfaceCatalogKey(def), def]));
    const gateway = new Map(fixture.map(def => [keyOf(def), def]));
    expect(fallback.size).toBe(CONNECT_INTERFACE_TYPES.length);
    expect(gateway.size).toBe(fixture.length);

    for (const entry of fixture) {
      if (FALLBACK_OMITTED.has(entry.type)) continue;
      const def = fallback.get(keyOf(entry));
      expect(def, keyOf(entry)).toBeDefined();
      expect(metadata(def!), keyOf(entry)).toEqual(metadata(entry));
    }
    for (const def of CONNECT_INTERFACE_TYPES) {
      const key = interfaceCatalogKey(def);
      expect(FALLBACK_OMITTED.has(def.type), key).toBe(false);
      expect(gateway.has(key), key).toBe(true);
    }
  });

  it('gives every fallback row a known group, keywords and documentation slug', () => {
    for (const def of CONNECT_INTERFACE_TYPES) {
      const key = interfaceCatalogKey(def);
      expect(GROUP_ORDER, key).toContain(def.group);
      expect(def.docSlug, key).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
      expect(def.keywords?.length, key).toBeGreaterThan(0);
      expect(def.keywords?.every(keyword => typeof keyword === 'string'), key).toBe(true);
    }
  });

  it.skipIf(!docsRoot)('resolves every fallback documentation slug in the main checkout', () => {
    for (const def of CONNECT_INTERFACE_TYPES) {
      expect(existsSync(resolve(docsRoot!, `${def.docSlug}.md`)), interfaceCatalogKey(def)).toBe(true);
    }
  });

  it('keeps gatewayOnly rows out of getAvailableInterfaceTypes fallback visibility', () => {
    _resetConnectStore();
    const gatewayOnly = CONNECT_INTERFACE_TYPES.filter(def => def.gatewayOnly);
    expect(gatewayOnly.map(def => def.type)).toEqual(expect.arrayContaining(['WinmodY200', 'Pvi']));
    const available = getAvailableInterfaceTypes();
    expect(available).toEqual(CONNECT_INTERFACE_TYPES.filter(def => !def.gatewayOnly));
    for (const def of gatewayOnly) expect(keysOf(available)).not.toContain(interfaceCatalogKey(def));
  });
});

function keysOf(defs: ConnectInterfaceTypeDef[]): string[] {
  return defs.map(interfaceCatalogKey);
}
