// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { getProjectStore } from '../../project/project-store';
import type { GallerySource } from './welcome-gallery-collect';

export async function readGallerySources(): Promise<GallerySource[]> {
  const store = getProjectStore();
  const registry = store.getBundledRegistry();
  await registry.ready;
  const sources: GallerySource[] = [];
  for (const entry of registry.list()) {
    const project = await entry.backend.readManifest();
    if (!project || project.kind !== 'demo') continue;
    sources.push({ project, backend: entry.backend, route: { kind: 'bundled', code: entry.code, isDemo: entry.isDemo } });
  }
  const project = store.getProject();
  const backend = store.getBackend();
  if (project && project.kind !== 'examples' && backend && !registry.list().some(entry => entry.projectId === project.id)) {
    const hosted = new URL(location.href).searchParams.get('projectUrl');
    sources.push({ project, backend, route: hosted ? { kind: 'hosted', url: hosted } : { kind: 'local' } });
  }
  return sources;
}
