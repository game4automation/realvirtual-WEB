// SPDX-License-Identifier: AGPL-3.0-only
import { describe, it, expect } from 'vitest';
import { browserHasDocument, docRouteTarget } from '../src/core/project/browser-doc-lookup';
import { newProject } from '../src/core/project/rv-project-types';
describe('strict browser document lookup', () => {
  const read = (value: string | null) => ({ getItem: () => value });
  it.each([null, '{', '{}', JSON.stringify({ id: 'workspace-default', documents: [] })])('rejects missing or malformed manifests: %s', raw => {
    expect(browserHasDocument('doc-one', read(raw))).toBe(false);
  });
  it('active project wins without reading browser storage', () => {
    expect(docRouteTarget(['same'], 'same', { getItem: () => { throw new Error('must not read'); } })).toBe('active');
  });
  it('blocked storage (private mode, denied site data) reads as missing, never throws', () => {
    // The boot `?doc=` path calls both without a storage argument; a throwing `localStorage`
    // getter used to escape through the default parameter and fail every deep link.
    Object.defineProperty(window, 'localStorage', {
      configurable: true, get() { throw new DOMException('denied', 'SecurityError'); },
    });
    try {
      expect(browserHasDocument('doc-one')).toBe(false);
      expect(docRouteTarget([], 'doc-one')).toBe('missing');
    } finally {
      delete (window as { localStorage?: Storage }).localStorage;
    }
    expect(() => window.localStorage).not.toThrow();
  });
  it('requires exactly one matching id and the browser project id', () => {
    const project = newProject('Browser project');
    project.id = 'workspace-default';
    project.documents = [{ id: 'doc-one', name: 'One', path: 'one.glb' }];
    expect(browserHasDocument('doc-one', read(JSON.stringify(project)))).toBe(true);
    expect(browserHasDocument('missing', read(JSON.stringify(project)))).toBe(false);
    project.documents!.push(project.documents![0]);
    expect(browserHasDocument('doc-one', read(JSON.stringify(project)))).toBe(false);
    project.documents!.pop(); project.id = 'other';
    expect(browserHasDocument('doc-one', read(JSON.stringify(project)))).toBe(false);
  });
});
