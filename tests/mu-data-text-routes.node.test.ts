// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it, vi } from 'vitest';
import { MUDataTextRoutes } from '../src/core/engine/rv-mu-data-text-routes';
import type { SignalBindingReader, TextBindingVisitor } from '../src/core/engine/rv-signal-binding-reader';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

describe('MU data transport route cache', () => {
  it('isolates the retained closures from constructor state and SlotBinding', () => {
    const source = ts.createSourceFile('manager.ts', readFileSync(new URL(
      '../src/core/engine/rv-signal-binding-manager.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
    const factory = source.statements.find(statement => ts.isFunctionDeclaration(statement)
      && statement.name?.text === 'readerView') as ts.FunctionDeclaration;
    expect(factory.parameters.map(parameter => parameter.name.getText(source))).toEqual(['manager']);
    const detachments: ts.BinaryExpression[] = [];
    const collect = (node: ts.Node): void => {
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
        && node.left.getText(source) === 'manager' && node.right.kind === ts.SyntaxKind.NullKeyword) {
        detachments.push(node);
      }
      ts.forEachChild(node, collect);
    };
    collect(factory);
    expect(detachments).toHaveLength(1);
    const declaration = source.statements.filter(ts.isVariableStatement)
      .flatMap(statement => [...statement.declarationList.declarations])
      .find(item => item.name.getText(source) === 'enabled')!;
    const queryFactory = declaration.initializer as ts.ArrowFunction;
    expect(queryFactory.parameters.map(parameter => parameter.name.getText(source))).toEqual(['mapping']);
    const query = queryFactory.body as ts.ArrowFunction;
    const identifiers: string[] = [];
    const inspect = (node: ts.Node): void => {
      if (ts.isIdentifier(node)) identifiers.push(node.text);
      ts.forEachChild(node, inspect);
    };
    inspect(query);
    expect(identifiers).toEqual(['mapping', 'enabled']);
  });

  it('drops old topology on manager replacement, detachment and absent readers; roots use weak keys', () => {
    const store = new SignalStore(), routes = new MUDataTextRoutes(), owner = {};
    const cache = routes as unknown as { reader?: WeakRef<SignalBindingReader>; topology?: {
      outgoing: Map<string, unknown>; incoming: Map<string, unknown>; roots: WeakMap<object, unknown>;
    } };
    store.register('Local', 'Signals/Local', '', 'PLCInputText'); store.setTextLimit('Local', 8);
    store.register('Tight', 'Signals/Tight', '', 'PLCInputText'); store.setTextLimit('Tight', 3);
    const station = { DataText: 'Signals/Local' };
    let version = 0;
    const oldReader = { version: 0, forEachTextBinding: (visit: TextBindingVisitor) => {
      visit(owner, 'DataText', 'Tight', 'Local', 'feedback');
    } };
    expect(routes.limit(oldReader, store, station, 'DataText')).toBe(3);
    const oldTopology = cache.topology!;
    expect(oldTopology.roots).toBeInstanceOf(WeakMap); expect(oldTopology.roots.has(owner)).toBe(true);
    const replacement = { get version() { return version; }, forEachTextBinding: vi.fn() };
    expect(routes.limit(replacement, store, station, 'DataText')).toBe(8);
    expect(cache.reader).toBeInstanceOf(WeakRef); expect(cache.reader!.deref()).toBe(replacement);
    expect(cache.topology).not.toBe(oldTopology);
    expect(cache.topology!.outgoing.size).toBe(0); expect(cache.topology!.incoming.size).toBe(0);
    expect(cache.topology!.roots.has(owner)).toBe(false);
    version = -1;
    expect(routes.limit(replacement, store, station, 'DataText')).toBeUndefined();
    expect(cache.topology).toBeUndefined(); expect(replacement.forEachTextBinding).toHaveBeenCalledTimes(1);
    expect(routes.limit(oldReader, store, station, 'DataText')).toBe(3);
    expect(routes.limit(null, store, station, 'DataText')).toBeUndefined();
    expect(cache.topology).toBeUndefined(); expect(cache.reader).toBeUndefined();
    store.clear();
  });

  it('scans bindings once per topology version and reads current limits on every query', () => {
    const store = new SignalStore(), routes = new MUDataTextRoutes();
    const station = { DataText: 'Signals/Local' };
    for (const [name, limit] of [['Local', 20], ['Middle', 3], ['End', 10]] as const) {
      store.register(name, `Signals/${name}`, '', 'PLCInputText'); store.setTextLimit(name, limit);
    }
    let version = 0;
    const scan = vi.fn((visit: TextBindingVisitor) => {
      visit(null, 'Value', 'Middle', 'Local', 'feedback');
      visit(null, 'Value', 'End', 'Middle', 'feedback');
      visit(null, 'Value', 'Local', 'End', 'feedback');
    });
    const reader: SignalBindingReader = { get version() { return version; }, forEachTextBinding: scan };
    expect(routes.limit(reader, store, station, 'DataText')).toBe(3);
    expect(routes.limit(reader, store, station, 'DataText')).toBe(3);
    expect(scan).toHaveBeenCalledTimes(1);
    store.setTextLimit('Middle', 8);
    expect(routes.limit(reader, store, station, 'DataText')).toBe(8);
    expect(scan).toHaveBeenCalledTimes(1);
    version++;
    scan.mockImplementation(() => {});
    expect(routes.limit(reader, store, station, 'DataText')).toBe(20);
    expect(scan).toHaveBeenCalledTimes(2);
    store.clear();
  });

  it('walks only in the text transport direction and caches separately by instance and slot', () => {
    const store = new SignalStore(), routes = new MUDataTextRoutes();
    const readerStation = { DataText: 'Signals/Local' }, writerStation = { ValueText: 'Signals/Local' };
    for (const [name, limit] of [['Local', 20], ['Upstream', 3], ['Downstream', 9]] as const) {
      store.register(name, `Signals/${name}`, '', 'PLCOutputText'); store.setTextLimit(name, limit);
    }
    const scan = vi.fn((visit: TextBindingVisitor) => {
      visit(null, 'Value', 'Upstream', 'Local', 'control');
      visit(null, 'Value', 'Local', 'Downstream', 'control');
    });
    const reader = { version: 0, forEachTextBinding: scan };
    expect(routes.limit(reader, store, readerStation, 'DataText')).toBe(9);
    expect(routes.limit(reader, store, writerStation, 'ValueText')).toBe(3);
    expect(routes.limit(reader, store, writerStation, 'Other')).toBeUndefined();
    expect(scan).toHaveBeenCalledTimes(1);
    writerStation.ValueText = 'Signals/Downstream';
    expect(routes.limit(reader, store, writerStation, 'ValueText')).toBe(3);
    const replacement = { version: 0, forEachTextBinding: vi.fn() };
    expect(routes.limit(replacement, store, writerStation, 'ValueText')).toBe(9);
    expect(replacement.forEachTextBinding).toHaveBeenCalledTimes(1);
    expect(routes.limit(null, store, writerStation, 'ValueText')).toBeUndefined();
    store.clear();
  });

  it('reads activation only along reachable relays and can cache while a relay is disabled', () => {
    const store = new SignalStore(), routes = new MUDataTextRoutes();
    const station = { DataText: 'Signals/Local' };
    for (const [name, limit] of [['Local', 8], ['Middle', 8], ['Tight', 3], ['Branch', 5]] as const) {
      store.register(name, `Signals/${name}`, '', 'PLCInputText'); store.setTextLimit(name, limit);
    }
    let tight = false, branch = true;
    const unrelated = vi.fn(() => true);
    const scan = vi.fn((visit: TextBindingVisitor) => {
      visit(null, 'Value', 'Middle', 'Local', 'feedback', () => true);
      visit(null, 'Value', 'Tight', 'Middle', 'feedback', () => tight);
      visit(null, 'Value', 'Branch', 'Local', 'feedback', () => branch);
      visit(null, 'Value', 'Elsewhere', 'Unrelated', 'feedback', unrelated);
    });
    const reader = { version: 0, forEachTextBinding: scan };
    expect(routes.limit(reader, store, station, 'DataText')).toBe(5);
    tight = true;
    expect(routes.limit(reader, store, station, 'DataText')).toBe(3);
    tight = false; branch = false;
    expect(routes.limit(reader, store, station, 'DataText')).toBe(8);
    expect(scan).toHaveBeenCalledExactlyOnceWith(expect.any(Function), true);
    expect(unrelated).not.toHaveBeenCalled();
    // Direct station-slot roots use the same activation check, without a configured signal path.
    const direct = {};
    const directReader = { version: 0, forEachTextBinding: (visit: TextBindingVisitor) => {
      visit(direct, 'ValueText', 'Tight', undefined, 'control', () => tight);
    } };
    expect(routes.limit(directReader, store, direct, 'ValueText')).toBeUndefined();
    tight = true;
    expect(routes.limit(directReader, store, direct, 'ValueText')).toBe(3);
    store.clear();
  });
});
