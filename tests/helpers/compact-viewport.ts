// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, beforeEach } from 'vitest';

/** Forces the compact-layout media query (the one useMobileLayout / FloatingPanel / the start layout use). */
export function forceCompactViewport(compact: boolean, short = false): () => void {
  const original = window.matchMedia;
  window.matchMedia = (q: string) => new Proxy(original.call(window, q), {
    get(target, key) {
      if (key === 'matches') return /max-width/.test(q) ? compact : /max-height/.test(q) ? short : false;
      // Native accessors and methods require the original MediaQueryList receiver.
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
    set(target, key, value) { return Reflect.set(target, key, value, target); },
  });
  return () => { window.matchMedia = original; };
}

/** The vitest browser iframe is phone-sized (414 px); tests that expect start-layout windows to open need a desktop viewport. */
export function useDesktopViewport(): void {
  let restore = () => {};
  beforeEach(() => { restore = forceCompactViewport(false); });
  afterEach(() => restore());
}
