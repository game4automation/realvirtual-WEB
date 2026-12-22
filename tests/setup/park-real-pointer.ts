// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// Browser test files in one worker share a page, so the real pointer survives file changes.
// A previous file's hover or click can leave it over a later file's MUI Tooltip trigger,
// opening an unrequested tooltip through native mouseover (LOP #361 and LOP #433).
// Park once before each file; preserve pointer state between tests within that file.
import { beforeAll } from 'vitest';
import { userEvent } from 'vitest/browser';

export async function parkRealPointer(): Promise<void> {
  // Playwright offsets are relative to the padding box. A fixed, borderless target
  // keeps (0, 0) at the viewport corner regardless of scrolling or body margins.
  const corner = document.createElement('div');
  corner.style.cssText = 'all: initial; position: fixed; left: 0; top: 0; width: 1px; height: 1px;';
  document.documentElement.append(corner);
  try {
    await userEvent.hover(corner, { position: { x: 0, y: 0 }, force: true });
  } finally {
    corner.remove();
  }
}

beforeAll(parkRealPointer);
