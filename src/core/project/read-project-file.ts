// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { byteOriginOf } from '../engine/rv-script-trust';
import { arrayBufferOf } from './rv-scene-record';
import type { ProjectBackend } from './backends/project-backend';

/** Read a project-relative file through the captured backend, without creating an object URL. */
export async function readProjectFile(relPath: string, capturedBackend?: ProjectBackend):
  Promise<{ bytes: ArrayBuffer; name: string; origin: import('../engine/rv-script-trust').ByteOrigin } | { error: string }> {
  const trimmed = relPath?.trim().replace(/\\/g, '/').replace(/^\/+/, '') ?? '';
  if (!trimmed) return { error: 'relPath is required' };
  const { getProjectStore } = await import('./project-store');
  const backend = capturedBackend ?? getProjectStore().getBackend();
  if (!backend) return { error: 'No project is open (open one in Projects)' };
  const read = (await backend.readDocument(trimmed))?.bytes ?? null;
  if (!read) return { error: `File not found in the open project: ${trimmed}` };
  // plan-2429: a folder or browser-store read is local input; any other backend (a
  // bundled/deployed project) keeps the origin its fetch recorded — the import boundary
  // turns a `Three` family of such bytes into fixed geometry.
  const origin = backend.kind === 'folder' || backend.kind === 'browser'
    ? { originClass: 'local-input' as const, sourceUrl: null } : byteOriginOf(read.buffer);
  return { bytes: arrayBufferOf(read), name: trimmed.split('/').pop() || trimmed, origin };
}
