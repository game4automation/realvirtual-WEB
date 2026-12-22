// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { readMainBootSources, mainBootOrderProblems } from './helpers/main-boot-sources';
const mainBootSources = readMainBootSources();
import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  attachConnectEmbedModeManager,
  getConnectEmbedSnapshot,
  initializeConnectEmbedStore,
} from '../src/plugins/connect-embed/connect-embed-store';

const mainSource = mainBootSources.text;

describe('CONNECT embedded boot gate', () => {
  it.each(['scene', 'model', 'firebaseDemoName', 'savedModel', 'activeId', 'configModel', 'entries[0]'])(
    'keeps the %s boot path behind the central gate branch',
    (pathMarker) => {
      const gatedBranch = mainSource.indexOf("if (startDecision.entry === 'connect-embed') {");
      // plan-2250 extends the condition (`firebaseDemoName && !urlGlb`); match its start.
      const normalBranch = mainSource.indexOf('} else if (startDecision.entry', gatedBranch);
      expect(gatedBranch).toBeGreaterThan(0);
      expect(normalBranch).toBeGreaterThan(gatedBranch);
      expect(mainSource.indexOf(pathMarker, normalBranch)).toBeGreaterThan(normalBranch);
    },
  );

  it('starts empty and locks hmi without writing model or scene resume keys', () => {
    const lock = vi.fn();
    const unlock = vi.fn();
    expect(initializeConnectEmbedStore({ ui: { initialContexts: ['connect-embed'] } })).toBe(true);
    attachConnectEmbedModeManager({ lock, unlock });
    expect(getConnectEmbedSnapshot()).toEqual({ enabled: true, state: 'gated-empty', error: null });
    expect(lock).toHaveBeenCalledWith('hmi', { source: 'deployment' });
    expect(unlock).not.toHaveBeenCalled();

    const loaderBody = mainSource.slice(mainSource.indexOf('async function loadModel'), mainSource.indexOf('// Expose loadModel'));
    expect(loaderBody).toContain('if (!connectEmbedEnabled)');
    // The resume keys are written from the model IDENTITY, not the byte source:
    // `identityUrl` differs from `url` only on the stored-body resume path,
    // where `url` is a throwaway `blob:` UUID (see main.ts loadModel).
    expect(loaderBody).toContain('writeLocalStorage(LS_KEY_MODEL, identityUrl)');
    expect(loaderBody).toContain('sceneStore.markGlbActive(identityUrl, label, { transient })');
  });
});

it('awaits boot phases in main and keeps the guarded constructs in their owning phase', () => {
  expect(mainBootOrderProblems(mainBootSources, [
    ["src/boot/boot-load-model.ts","// Expose loadModel"],
    ["src/boot/boot-load-model.ts","async function loadModel"],
    ["src/boot/boot-load-model.ts","const firebaseDemoName"],
    ["src/boot/boot-load-model.ts","if (!connectEmbedEnabled)"],
    ["src/boot/boot-load-model.ts","if (connectEmbedEnabled) {"],
    ["src/boot/boot-load-model.ts","sceneStore.markGlbActive(identityUrl, label, { transient })"],
    ["src/boot/boot-load-model.ts","writeLocalStorage(LS_KEY_MODEL, identityUrl)"],
    ["src/boot/boot-start-model.ts","} else if (startDecision.entry"],
  ])).toEqual([]);
});
