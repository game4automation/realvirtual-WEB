// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * search-shortcut.test.ts — `/` and Ctrl/Cmd+K route to the global search
 * (plan-283 review H7). The critical contract is the guard: the shortcut must
 * NEVER fire while the user types in an input context.
 */

import { describe, it, expect, afterEach } from 'vitest';
import { isSearchShortcut, isEditableTarget, isEditableEvent } from '../src/core/hmi/search-shortcut';

function ev(key: string, target: EventTarget | null, mods: Partial<{ ctrlKey: boolean; metaKey: boolean; altKey: boolean }> = {}) {
  return { key, ctrlKey: false, metaKey: false, altKey: false, target, ...mods };
}

afterEach(() => {
  document.body.innerHTML = '';
});

describe('isSearchShortcut', () => {
  it('fires for "/" on a non-editable target (happy path)', () => {
    expect(isSearchShortcut(ev('/', document.body))).toBe(true);
  });

  it('fires for Ctrl+K and Cmd+K', () => {
    expect(isSearchShortcut(ev('k', document.body, { ctrlKey: true }))).toBe(true);
    expect(isSearchShortcut(ev('K', document.body, { metaKey: true }))).toBe(true);
  });

  it('does NOT fire for "/" when focus is in an input', () => {
    const input = document.createElement('input');
    document.body.appendChild(input);
    expect(isSearchShortcut(ev('/', input))).toBe(false);
  });

  it('does NOT fire when focus is in a textarea or contenteditable', () => {
    const textarea = document.createElement('textarea');
    document.body.appendChild(textarea);
    expect(isSearchShortcut(ev('/', textarea))).toBe(false);

    const editable = document.createElement('div');
    editable.setAttribute('contenteditable', 'true');
    const span = document.createElement('span');
    editable.appendChild(span);
    document.body.appendChild(editable);
    // Nested target inside a contenteditable is also guarded (closest()).
    expect(isSearchShortcut(ev('/', span))).toBe(false);
  });

  it('does NOT fire for unrelated keys or modified "/"', () => {
    expect(isSearchShortcut(ev('a', document.body))).toBe(false);
    expect(isSearchShortcut(ev('/', document.body, { ctrlKey: true }))).toBe(false);
    expect(isSearchShortcut(ev('k', document.body))).toBe(false);          // bare k
    expect(isSearchShortcut(ev('k', document.body, { ctrlKey: true, altKey: true }))).toBe(false);
  });

  it('Ctrl+K is also guarded in inputs', () => {
    const input = document.createElement('input');
    document.body.appendChild(input);
    expect(isSearchShortcut(ev('k', input, { ctrlKey: true }))).toBe(false);
  });
});

describe('isEditableTarget', () => {
  it.each(['input', 'textarea', 'select'])('guards %s controls', (tag) => {
    const target = document.createElement(tag);
    expect(isEditableTarget(target)).toBe(true);
    expect(isEditableEvent({ target })).toBe(true);
  });

  it.each(['true', '', 'plaintext-only'])('guards contenteditable="%s" and descendants', (value) => {
    const editor = document.createElement('div');
    editor.setAttribute('contenteditable', value);
    const child = editor.appendChild(document.createElement('span'));
    expect(isEditableTarget(editor)).toBe(true);
    expect(isEditableTarget(child)).toBe(true);
    expect(isEditableEvent({ target: child })).toBe(true);
  });

  it.each(['textbox', 'searchbox', 'combobox'])('guards role=%s and descendants', (role) => {
    const editor = document.createElement('div');
    editor.setAttribute('role', role);
    const child = editor.appendChild(document.createElement('span'));
    expect(isEditableTarget(editor)).toBe(true);
    expect(isEditableTarget(child)).toBe(true);
    expect(isEditableEvent({ target: child })).toBe(true);
  });

  it('guards a Monaco-style EditContext host and its child without a native EditContext', () => {
    const editor = document.createElement('div');
    editor.className = 'native-edit-context';
    Object.defineProperty(editor, 'editContext', { value: {}, configurable: true });
    const child = editor.appendChild(document.createElement('span'));
    expect(isEditableTarget(editor)).toBe(true);
    expect(isEditableTarget(child)).toBe(true);
    expect(isEditableEvent({ target: editor })).toBe(true);
    expect(isEditableEvent({ target: child })).toBe(true);
    expect(isSearchShortcut(ev('/', child))).toBe(false);
    Object.defineProperty(editor, 'editContext', { value: null });
    expect(isEditableTarget(child)).toBe(false);
  });

  it.each(['div', 'canvas', 'body'])('leaves plain %s targets to app shortcuts', (tag) => {
    const target = document.createElement(tag);
    expect(isEditableTarget(target)).toBe(false);
    expect(isEditableEvent({ target })).toBe(false);
  });

  it('null / non-element targets are not editable', () => {
    expect(isEditableTarget(null)).toBe(false);
    expect(isEditableTarget({} as EventTarget)).toBe(false);
    expect(isEditableTarget(document)).toBe(false);
    expect(isEditableTarget(window)).toBe(false);
    expect(isEditableTarget(document.createTextNode('text'))).toBe(false);
  });
});

describe('isEditableEvent', () => {
  it('falls back to target when the path is absent or empty', () => {
    const target = document.createElement('textarea');
    expect(isEditableEvent({ target })).toBe(true);
    expect(isEditableEvent({ target, composedPath: () => [] })).toBe(true);
    expect(isEditableEvent({ target: null })).toBe(false);
    expect(isEditableEvent({ target: document.body })).toBe(false);
  });

  it('uses the original editor when a shadow root retargets the event to a plain host', () => {
    const host = document.createElement('div');
    const editor = host.attachShadow({ mode: 'open' }).appendChild(document.createElement('div'));
    Object.defineProperty(editor, 'editContext', { value: {} });
    document.body.appendChild(host);
    const events: boolean[] = [];
    const listener = (event: KeyboardEvent) => {
      expect(event.target).toBe(host);
      expect(isEditableTarget(event.target)).toBe(false);
      expect(event.composedPath()[0]).toBe(editor);
      events.push(isEditableEvent(event));
      expect(isSearchShortcut(event)).toBe(false);
    };
    document.addEventListener('keydown', listener);
    try {
      editor.dispatchEvent(new KeyboardEvent('keydown', { key: '/', bubbles: true, composed: true }));
      expect(events).toEqual([true]);
    } finally {
      document.removeEventListener('keydown', listener);
    }
  });
});
