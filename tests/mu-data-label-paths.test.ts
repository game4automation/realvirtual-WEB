// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, expect, it, vi } from 'vitest';
import { Group, Object3D, PerspectiveCamera, Vector3, type Sprite } from 'three';
import { hasMUDataLabelTemplates, MUDataStore, RVMUData } from '../src/core/engine/rv-mu-data';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import type { ComponentContext } from '../src/core/engine/rv-component-registry';
import { MUDataLabelPool } from '../src/core/engine/rv-mu-data-label-pool';
import { RVMovingUnit } from '../src/core/engine/rv-mu';
import { muDataPathsTouch } from '../src/core/engine/rv-mu-data-display';
import { measureMUDataHotPath } from './helpers/rv-mu-data-allocation-guard';

const releases: (() => void)[] = [];
afterEach(() => { releases.splice(0).reverse().forEach(off => off()); vi.restoreAllMocks(); });

function fixture(paths: string[], fields = false) {
  const store = new MUDataStore();
  const mu = new RVMovingUnit(new Object3D(), '', new Vector3(.05, .05, .05));
  const root = new Group();
  store.initialize(mu.id, { Data: JSON.stringify({ order: { id: 'A-1007', items: [1, 2, 3, 4, 5], status: true },
    note: 'abcdefghijklmnopqrstuvwxyz', extra: 0 }), LabelPaths: paths, Fields: fields ? [
    { Name: 'Legacy', Type: 'Text', Default: 'abcdefghijklmnopqrstuvwxyz', ShowOnLabel: true },
    { Name: 'Hidden', Type: 'Int', Default: 1, ShowOnLabel: false },
  ] : [] });
  const dirty = vi.fn();
  const pool = new MUDataLabelPool(store, root, dirty, true);
  const camera = new PerspectiveCamera(50, 1, .01, 1000); camera.position.set(0, 0, 2);
  const update = () => pool.update(visit => visit(mu), camera, 600);
  releases.push(() => { pool.dispose(); store.clear(); });
  return { store, mu, root, pool, dirty, update, sprite: () => root.children[0] as Sprite };
}

it('advertises LabelPaths-only templates to the existing label overlay control', () => {
  const component = new RVMUData(new Object3D());
  component.Data = '{"id":1}'; component.LabelPaths = ['id'];
  component.init({ registry: new NodeRegistry() } as ComponentContext);
  try {
    expect(hasMUDataLabelTemplates()).toBe(true);
    component.LabelPaths = []; component.reapplyConfig();
    expect(hasMUDataLabelTemplates()).toBe(false);
  } finally { component.dispose(); }
});

it('draws at most six LabelPaths lines, using the last segment and compact summaries', () => {
  const draw = vi.spyOn(CanvasRenderingContext2D.prototype, 'fillText');
  const f = fixture(['order.id', 'order', 'order.items', 'order.status', 'extra', 'note']);
  f.update();
  expect(draw.mock.calls.map(call => call[0])).toEqual([
    'id: A-1007', 'order: {3 keys}', 'items: [5]', 'status: true', 'extra: 0', 'note: abcdefghijklmnopqrstuvwx…',
  ]);
  const invalid = fixture(['order', 'order', 'order', 'order', 'order', 'order', 'order']);
  invalid.update();
  expect(invalid.pool.size).toBe(0);
});

it('keeps legacy ShowOnLabel output unchanged alongside path labels', () => {
  const draw = vi.spyOn(CanvasRenderingContext2D.prototype, 'fillText');
  const f = fixture(['order.id'], true); f.update();
  expect(draw.mock.calls.map(call => call[0])).toEqual(['Legacy: abcdefghijklmnopqrstuvwxyz', 'id: A-1007']);
  draw.mockClear(); f.dirty.mockClear();
  f.store.set(f.mu.id, 'Hidden', 2); f.update();
  expect(draw).not.toHaveBeenCalled(); expect(f.dirty).not.toHaveBeenCalled();
  f.store.set(f.mu.id, 'Legacy', 'changed'); f.update();
  expect(draw.mock.calls.map(call => call[0])).toContain('Legacy: changed');
});

it('redraws only changed paths on, above or below a displayed path and releases its subscription', () => {
  const f = fixture(['order']); f.update(); f.dirty.mockClear();
  const texture = () => f.sprite().material.map;
  const initial = texture();
  f.store.set(f.mu.id, 'extra', 2); f.update();
  expect(texture()).toBe(initial); expect(f.dirty).not.toHaveBeenCalled();
  f.store.set(f.mu.id, 'order.id', 'B'); f.update();
  expect(texture()).not.toBe(initial); expect(f.dirty).toHaveBeenCalledTimes(1);
  const child = texture();
  f.store.set(f.mu.id, 'order.id', 'B'); f.update();
  expect(texture()).toBe(child); expect(f.dirty).toHaveBeenCalledTimes(1);
  f.store.set(f.mu.id, '', { order: { id: 'C' } }); f.update();
  expect(texture()).not.toBe(child); expect(f.dirty).toHaveBeenCalledTimes(2);
  f.pool.dispose(); f.dirty.mockClear();
  f.store.set(f.mu.id, 'order.id', 'D'); expect(f.dirty).not.toHaveBeenCalled();
});

it('invalidates indexed labels on list deletion and distinguishes quoted segments', () => {
  const f = fixture(['order.items[1]']); f.update();
  const initial = f.sprite().material.map;
  expect(f.store.delete(f.mu.id, 'order.items[0]')).toBe(true); f.update();
  expect(f.sprite().material.map).not.toBe(initial);
  expect(muDataPathsTouch(['a.b'], ['a', 'b'])).toBe(false);
  expect(muDataPathsTouch(['items', 1], ['items', 10])).toBe(false);
  expect(muDataPathsTouch(['order', 'id'], ['order'])).toBe(true);
  expect(muDataPathsTouch(['order', 'id'], ['order', 'id'])).toBe(true);
});

it('does no document reads, formatting, collection allocation or canvas work on stable frames', () => {
  const f = fixture(['order']); f.update();
  const get = vi.spyOn(f.store, 'get');
  const draw = vi.spyOn(CanvasRenderingContext2D.prototype, 'fillText');
  const measured = measureMUDataHotPath(() => { for (let i = 0; i < 20; i++) f.update(); });
  expect(measured).toEqual({ control: 1, allocations: 0, splits: 0, joins: 0 });
  expect(get).not.toHaveBeenCalled(); expect(draw).not.toHaveBeenCalled();
});
