// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { expect, it, vi } from 'vitest';
import * as editableTarget from '../src/core/rv-editable-target';

it('a failed chunk load only warns and preserves both Shift gestures without buffering', async () => {
  const listeners = new Map<string, Set<(event: { key: string }) => void>>();
  const window = {
    addEventListener: vi.fn((type: string, listener: (event: { key: string }) => void) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(listener);
    }),
    removeEventListener: vi.fn((type: string, listener: (event: { key: string }) => void) => { listeners.get(type)?.delete(listener); }),
  };
  let reject!: (error: Error) => void;
  const chunk = new Promise((_, no) => { reject = no; });
  const loadChunk = vi.fn(() => chunk), warn = vi.fn(), stopPropagation = vi.fn();
  // Execute the actual entry, replacing only the chunk transport. A browser mock
  // factory that throws fails Vitest's routing server before import() can reject.
  const source = readFileSync(new URL('../src/core/hmi/reference-drag-entry.ts', import.meta.url), 'utf8')
    .replace("import('./reference-drag').then", 'loadChunk().then');
  const exports: Record<string, (...args: unknown[]) => unknown> = {};
  runInNewContext(ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
  } }).outputText, { exports, window, loadChunk, console: { warn }, require: (id: string) => {
    expect(id).toBe('../rv-editable-target');
    return editableTarget;
  } });
  const down = { shiftKey: true, button: 0, clientX: 0, clientY: 0, stopPropagation };
  // Shift may already have been held when the page loaded: pointerdown starts loading.
  expect(exports.startReferenceDrag(down, { path: 'Cell/Drive' })).toBe(false);
  expect(loadChunk).toHaveBeenCalledTimes(1);
  expect(exports.referenceDragPending()).toBe(false);
  expect(exports.consumeReferenceDragClick({ path: 'Cell/Drive' })).toBe(false);
  reject(new Error('chunk unavailable'));
  await exports.loadReferenceDrag();
  expect(warn).toHaveBeenCalledExactlyOnceWith('Could not load reference drag', expect.any(Error));
  for (const listener of listeners.get('keydown')!) listener({ key: 'Shift' });
  expect(listeners.get('keydown')?.size).toBe(0);
  expect(exports.startReferenceDrag(down, { path: 'Cell/Drive' })).toBe(false);
  expect(exports.consumeReferenceDragClick({ path: 'Cell/Drive' })).toBe(false);
  expect(exports.referenceDragPending()).toBe(false);
  expect(stopPropagation).not.toHaveBeenCalled();
  expect(window.addEventListener).toHaveBeenCalledTimes(1);
  expect(loadChunk).toHaveBeenCalledTimes(1); expect(warn).toHaveBeenCalledTimes(1);
});
