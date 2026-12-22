// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// @rv-requires-private: checks the published demo manifests and their GLBs.

import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { readGlbJsonFile } from '../scripts/lib/rv-library-trim.mjs';
import { collectGallery, type GallerySource } from '../src/core/hmi/welcome-gallery/welcome-gallery-collect';
import { isPublishedDemoProject } from '../src/core/project/rv-library-trim-core.mjs';
import type { RvProject } from '../src/core/project/rv-project-types';
import { normalizeShowcase, SHOWCASE_CATEGORIES } from '../src/core/project/rv-showcase';

const PRIVATE_ROOT = resolve(__dirname, '../..', 'realvirtual-WebViewer-Private~');
const LFS_HEADER = 'version https://git-lfs.github.com/spec/v1';

function isLfsPointer(path: string): boolean {
  const fd = openSync(path, 'r');
  try {
    const header = Buffer.alloc(LFS_HEADER.length);
    readSync(fd, header);
    return header.toString('ascii') === LFS_HEADER;
  } finally {
    closeSync(fd);
  }
}

it('gives every published demo a gallery card backed by the document Showcase', () => {
  const projects = join(PRIVATE_ROOT, 'projects');
  const demos = new Map<string, GallerySource>();

  function addDemo(folder: string, root: string, project: RvProject) {
    // Demo staging removes devOnly documents before the gallery sees the manifest.
    const documents = (project.documents ?? []).filter(doc => !doc.devOnly);
    expect(documents.some(doc => {
      const showcase = normalizeShowcase(doc.showcase);
      return showcase !== null && SHOWCASE_CATEGORIES.some(category => category.id === showcase.Category);
    }), `${folder}: no published document has a gallery category`).toBe(true);
    demos.set(folder, { project: { ...project, documents } } as GallerySource);

    for (const doc of documents) {
      if (!/\.glb$/i.test(doc.path)) continue;
      const path = join(root, doc.path);
      const glb = readGlbJsonFile(path);
      if (!glb && isLfsPointer(path)) continue;
      const label = `${folder}/${doc.path}`;
      if (!glb) throw new Error(`${label}: unreadable GLB`);
      const scenes = glb.scenes as Array<{ extras?: { realvirtual?: { Showcase?: unknown } } }>;
      const scene = scenes[typeof glb.scene === 'number' ? glb.scene : 0];
      expect(doc.showcase, label).toStrictEqual(scene.extras?.realvirtual?.Showcase);
    }
  }

  for (const entry of readdirSync(projects, { withFileTypes: true })) {
    const folder = entry.name;
    if (!entry.isDirectory() || folder.startsWith('.')) continue;
    const root = join(projects, folder);
    const manifest = join(root, 'project.json');
    if (!existsSync(manifest)) continue;
    const project: RvProject & { distribution?: { demo?: boolean } } = JSON.parse(readFileSync(manifest, 'utf8'));
    if (!isPublishedDemoProject(project)) continue;
    addDemo(folder, root, project);
  }
  expect(demos.size).toBeGreaterThan(0);

  const bundledRoot = resolve(__dirname, '../public/demo-realvirtual');
  const bundled: RvProject = JSON.parse(readFileSync(join(bundledRoot, 'project.json'), 'utf8'));
  expect(bundled.kind).toBe('demo');
  addDemo('public/demo-realvirtual', bundledRoot, bundled);

  const cards = collectGallery([...demos.values()]).flatMap(group => group.cards);
  for (const [folder, source] of demos) {
    expect(cards.some(card => card.source === source), `${folder}: no welcome gallery card`).toBe(true);
  }
});
