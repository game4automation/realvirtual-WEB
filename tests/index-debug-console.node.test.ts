// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const html = readFileSync(resolve(__dirname, '..', 'index.html'), 'utf8');
const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
  .map((match) => match[1]).find((source) => source.includes('eruda'));

describe('on-screen debug console opt-in', () => {
  it.each(['', '?debug=1', '?debug=all', '?debug=loader,perf', '?eruda=0', '?eruda=', '?eruda=true'])
    ('loads no external console for %s', (search) => {
      const appendChild = vi.fn();
      expect(script).toBeDefined();
      runInNewContext(script!, { location: { search }, URLSearchParams, document: { head: { appendChild } } });
      expect(appendChild).not.toHaveBeenCalled();
    });

  it.each(['?eruda=1', '?debug=loader,perf&eruda=1'])('loads and initializes pinned eruda for %s', (search) => {
    const node: { src?: string; onload?: () => void } = {};
    const init = vi.fn();
    const appendChild = vi.fn();
    runInNewContext(script!, {
      location: { search }, URLSearchParams, window: { eruda: { init } },
      document: { createElement: () => node, head: { appendChild } },
    });
    expect(appendChild).toHaveBeenCalledExactlyOnceWith(node);
    expect(node.src).toBe('https://cdn.jsdelivr.net/npm/eruda@3.4.1/eruda.min.js');
    expect(init).not.toHaveBeenCalled();
    node.onload!();
    expect(init).toHaveBeenCalledOnce();
  });
});
