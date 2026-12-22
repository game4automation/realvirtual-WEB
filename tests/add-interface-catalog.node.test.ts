// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GROUP_ORDER,
  OTHER_GROUP,
  buildSections,
  flattenRows,
  interfaceCatalogKey,
  matchesQuery,
  pushRecentKey,
  readRecentKeys,
} from '../src/core/hmi/add-interface-catalog';
import { CONNECT_INTERFACE_TYPES, type ConnectInterfaceTypeDef } from '../src/core/hmi/connect-store';

const STORAGE_KEY = 'rv-connect-recent-interface-types';
const keys = (rows: ConnectInterfaceTypeDef[]) => rows.map(interfaceCatalogKey);
const row = (overrides: Partial<ConnectInterfaceTypeDef> = {}): ConnectInterfaceTypeDef => ({
  type: 'S7', label: 'Controller', description: 'Not searched', defaults: {}, ...overrides,
});

describe('add-interface catalog search', () => {
  it('finds S7 and PLCSIM Advanced for siemens', () => {
    expect(keys(CONNECT_INTERFACE_TYPES.filter(def => matchesQuery(def, '  SIEMENS  '))))
      .toEqual(expect.arrayContaining(['S7', 'PlcSimAdvanced']));
  });

  it('finds every Robotics row for robot, including names without robot', () => {
    const robots = CONNECT_INTERFACE_TYPES.filter(def => def.group === 'Robotics');
    expect(robots.length).toBeGreaterThan(0);
    expect(keys(CONNECT_INTERFACE_TYPES.filter(def => matchesQuery(def, 'robot'))))
      .toEqual(expect.arrayContaining(keys(robots)));
    for (const def of robots) {
      expect(def.keywords, def.type).toContain('robot');
      expect(matchesQuery(def, 'robot'), def.type).toBe(true);
    }
  });

  it('requires every whitespace-separated term and searches label, type and keywords', () => {
    const def = row({ type: 'TwinCat', label: 'Beckhoff controller', keywords: ['ads'] });
    expect(matchesQuery(def, '  BECKHOFF\tads\nTwinCat  ')).toBe(true);
    expect(matchesQuery(def, 'beckhoff missing')).toBe(false);
    expect(matchesQuery(def, 'Not searched')).toBe(false);
    expect(matchesQuery(def, ' \t ')).toBe(true);
    expect(matchesQuery(def, 'beck')).toBe(true);
  });

  it('searches only the label of an old catalog without metadata', () => {
    const legacy = row({ label: 'Legacy controller', description: 'siemens' });
    expect(matchesQuery(legacy, 'legacy CONTROLLER')).toBe(true);
    expect(matchesQuery(legacy, 'S7')).toBe(false);
    expect(matchesQuery(legacy, 'siemens')).toBe(false);
    expect(buildSections([legacy], '', [])[0].title).toBe(OTHER_GROUP);
    expect(matchesQuery({ ...legacy, keywords: [] }, 'S7')).toBe(true);
  });
});

describe('add-interface catalog sections', () => {
  it('orders known groups, combines missing and unknown groups into Other and preserves row order', () => {
    const unknown = row({ type: 'Udp', group: 'Custom' });
    const missing = row({ type: 'MQTT' });
    const tracking = row({ type: 'DTrack', group: 'Tracking & simulation' });
    const robotics = row({ type: 'Kuka', group: 'Robotics' });
    const fieldbus = row({ type: 'OpcUa', group: 'Fieldbus & IT' });
    const plc = row({ group: 'PLCs' });
    const defs = [unknown, tracking, missing, robotics, fieldbus, plc];
    const sections = buildSections(defs, '', []);
    expect(sections.map(section => section.title)).toEqual([...GROUP_ORDER, OTHER_GROUP]);
    expect(sections.every(section => section.kind === 'group')).toBe(true);
    expect(new Set(sections.map(section => section.id)).size).toBe(sections.length);
    expect(sections.at(-1)?.rows).toEqual([unknown, missing]);
    expect(flattenRows(sections)).toEqual([plc, fieldbus, robotics, tracking, unknown, missing]);
  });

  it('omits empty groups and returns no sections for no matches', () => {
    const defs = [row({ group: 'PLCs' })];
    expect(buildSections(defs, '', []).map(section => section.title)).toEqual(['PLCs']);
    expect(buildSections(defs, 'missing', [])).toEqual([]);
    expect(buildSections([], '', ['S7'])).toEqual([]);
    expect(flattenRows([])).toEqual([]);
  });

  it('uses type and optional preset as the shared catalog identity', () => {
    expect(interfaceCatalogKey(row())).toBe('S7');
    expect(interfaceCatalogKey(row({ type: 'Udp', preset: 'SEW-UDP' }))).toBe('Udp:SEW-UDP');
    expect(interfaceCatalogKey(row({ preset: '' }))).toBe('S7');
  });

  it('shows up to three known recent rows once each, newest first, also in their groups', () => {
    const recent = ['removed', 'Udp:SEW-UDP', 'Udp:SEW-UDP', 'S7', 'MQTT', 'TwinCat'];
    const sections = buildSections(CONNECT_INTERFACE_TYPES, '', recent);
    expect(sections[0]).toMatchObject({ id: 'recent', kind: 'recent', title: 'Recently used' });
    expect(keys(sections[0].rows)).toEqual(['Udp:SEW-UDP', 'S7', 'MQTT']);
    expect(keys(flattenRows(sections)).filter(key => key === 'Udp:SEW-UDP')).toHaveLength(2);
    expect(keys(flattenRows(sections.slice(1)))).toHaveLength(CONNECT_INTERFACE_TYPES.length);
  });

  it('hides recent rows during search and treats whitespace as no search', () => {
    expect(buildSections(CONNECT_INTERFACE_TYPES, 'siemens', ['S7'])
      .some(section => section.kind === 'recent')).toBe(false);
    expect(buildSections(CONNECT_INTERFACE_TYPES, ' \t ', ['S7'])[0].kind).toBe('recent');
    expect(buildSections(CONNECT_INTERFACE_TYPES, '', ['removed'])
      .some(section => section.kind === 'recent')).toBe(false);
  });
});

describe('add-interface recent storage', () => {
  let storage: Map<string, string>;
  beforeEach(() => {
    storage = new Map();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => { storage.set(key, value); },
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('stores at most three deduplicated keys, most recently used first', () => {
    for (const key of ['S7', 'TwinCat', 'MQTT', 'Udp:SEW-UDP']) pushRecentKey(key);
    expect(readRecentKeys()).toEqual(['Udp:SEW-UDP', 'MQTT', 'TwinCat']);
    pushRecentKey('MQTT');
    pushRecentKey('');
    expect(readRecentKeys()).toEqual(['MQTT', 'Udp:SEW-UDP', 'TwinCat']);
    expect(JSON.parse(storage.get(STORAGE_KEY)!)).toEqual(readRecentKeys());
  });

  it('deduplicates and validates stored keys before applying the maximum', () => {
    storage.set(STORAGE_KEY, JSON.stringify(['S7', 'S7', null, 42, '', ' ', 'MQTT', 'TwinCat', 'Udp']));
    expect(readRecentKeys()).toEqual(['S7', 'MQTT', 'TwinCat']);
  });

  it('returns an empty list for missing storage, broken JSON or a non-array value', () => {
    expect(readRecentKeys()).toEqual([]);
    for (const value of ['', '{broken', 'null', '{}', '42', '"S7"']) {
      storage.set(STORAGE_KEY, value);
      expect(readRecentKeys()).toEqual([]);
    }
    pushRecentKey('S7');
    expect(readRecentKeys()).toEqual(['S7']);
  });

  it('tolerates unavailable or refusing localStorage', () => {
    vi.stubGlobal('localStorage', undefined);
    expect(readRecentKeys()).toEqual([]);
    expect(() => pushRecentKey('S7')).not.toThrow();
    vi.stubGlobal('localStorage', {
      getItem: () => { throw new Error('blocked'); },
      setItem: () => { throw new Error('full'); },
    });
    expect(readRecentKeys()).toEqual([]);
    expect(() => pushRecentKey('S7')).not.toThrow();
  });
});
