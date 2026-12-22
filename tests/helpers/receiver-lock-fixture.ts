// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { Object3D } from 'three';
import { vi } from 'vitest';
import { ModeManager, type ModeHost } from '../../src/core/rv-mode-manager';
import { RECEIVER_MODES } from '../../src/core/share/rv-receiver-lock';
import { ModelLoadController } from '../../src/core/viewer/rv-viewer-model-load';
import type { RVViewer } from '../../src/core/rv-viewer';
import type { LoadResult } from '../../src/core/engine/rv-scene-loader';

export function receiverModes(overrides: Partial<ModeHost> = {}): ModeManager {
  const host: ModeHost = {
    viewer: {} as RVViewer,
    pluginsForMode: () => ({ enable: [], disable: [], activateHooks: [], deactivateHooks: [] }),
    enablePlugin() {}, disablePlugin() {}, callPlugin() {}, setContext() {}, emit() {}, ...overrides,
  };
  const modes = new ModeManager(host);
  for (const id of [...RECEIVER_MODES, 'editor']) modes.register({ id, label: id });
  return modes;
}

/** Isolate the post-load controller from rendering; parser/bake I/O is the seam. */
export function receiverLoadFixture(root = new Object3D()) {
  const modes = receiverModes();
  const result = { root } as LoadResult;
  const viewer = {
    modes, _loadGeneration: 0, _loadTrust: { trusted: true }, emit() {},
    placements: { endKeptWindow() {} },
    _loadModelInner: vi.fn(async (_url: string, _options: unknown, ticket: { generation: number }) => {
      ticket.generation = ++viewer._loadGeneration;
      return result;
    }),
  };
  const controller = new ModelLoadController(viewer as unknown as RVViewer);
  return { modes, result, viewer, controller };
}
