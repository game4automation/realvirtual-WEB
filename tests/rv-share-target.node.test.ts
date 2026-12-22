// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SHARE_PUBLIC_VIEWER_BASE,
  buildOwnUrlShareLink,
  buildShareViewerLink,
} from '../src/core/share/rv-share-target';

beforeEach(() => {
  vi.stubGlobal('location', new URL('http://localhost:5100/'));
});
afterEach(() => vi.unstubAllGlobals());

describe('Public share viewer defaults from localhost:5100', () => {
  it('builds opaque share links at the public demo from localhost', () => {
    expect(SHARE_PUBLIC_VIEWER_BASE).toBe('https://web.realvirtual.io/demo/');
    expect(buildShareViewerLink('abc')).toBe('https://web.realvirtual.io/demo/?glb=s:abc');
  });

  it('builds own-URL share links at the public demo from localhost', () => {
    const source = 'https://models.example.org/cell.glb?v=2&name=cell';
    const link = new URL(buildOwnUrlShareLink(source));
    expect(link.origin + link.pathname).toBe('https://web.realvirtual.io/demo/');
    expect([...link.searchParams.keys()]).toEqual(['glb']);
    expect(link.searchParams.get('glb')).toBe(source);
  });

  it('uses the public demo when location is unavailable', () => {
    vi.stubGlobal('location', undefined);
    expect(buildShareViewerLink('abc')).toBe('https://web.realvirtual.io/demo/?glb=s:abc');
    expect(new URL(buildOwnUrlShareLink('https://models.example.org/cell.glb')).pathname).toBe('/demo/');
  });

  it('keeps explicit bases as a test seam and encodes share ids', () => {
    const base = 'https://viewer.example.test/session/';
    const opaque = new URL(buildShareViewerLink('a+b/c=d', { base }));
    expect(opaque.origin + opaque.pathname).toBe(base);
    expect(opaque.searchParams.get('glb')).toBe('s:a+b/c=d');
    const own = new URL(buildOwnUrlShareLink('https://models.example.org/cell.glb', { base }));
    expect(own.origin + own.pathname).toBe(base);
    expect(own.searchParams.get('glb')).toBe('https://models.example.org/cell.glb');
  });
});
