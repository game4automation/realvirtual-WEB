// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, expect, it, vi } from 'vitest';
import { editorRobotHomeFixture, SAVE_ROUTES, PRE_EXPORT_SOURCE } from './helpers/editor-robot-home-fixture';
import { exportAssetGlb } from '../src/core/editor/rv-asset-glb-export';
import { downloadAssetGlb } from '../src/core/editor/rv-asset-library-save';
import { scratchAssetDocument } from './helpers/scratch-asset-document';
import { savedDocumentShareBytes } from '../src/core/share/rv-share-source';
import { getProjectStore } from '../src/core/project/project-store';
import type { RVDrive } from '../src/core/engine/rv-drive';

afterEach(() => vi.restoreAllMocks());

// Exporter contract on EVERY source. Private tests exercise the provider and route wiring.
it.each(SAVE_ROUTES)('%s exports authored bases and reloads StartPosition + Offset home', async route => {
  const f = await editorRobotHomeFixture();
  try {
    const drives = f.viewer.registry!.getAll<RVDrive>('Drive').map(r => r.instance);
    const starts = drives.map(d => d.StartPosition);
    for (let i = 0; i < drives.length; i++) { drives[i].currentPosition += 40 + i; drives[i].applyToNode(); }
    f.viewer.emit('asset-editor-pre-export', { source: PRE_EXPORT_SOURCE[route] });
    await f.verify(await exportAssetGlb(f.root, f.root.name, undefined, undefined, { registry: f.viewer.registry }));
    expect(drives.map(d => d.StartPosition)).toEqual(starts);
  } finally { f.h.dispose(); }
});

it('GLB download emits its restore before serializing the live tree', async () => {
  const f = await editorRobotHomeFixture(), doc = scratchAssetDocument(f.viewer);
  let blob: Blob | undefined;
  vi.spyOn(URL, 'createObjectURL').mockImplementation(value => { blob = value as Blob; return 'blob:download-test'; });
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  const restore = vi.fn();
  const off = f.viewer.on('asset-editor-pre-export', event => { expect(event.source).toBe('glb-download'); restore(); });
  try {
    expect(await downloadAssetGlb(f.viewer, doc, doc.name)).toBe(true);
    expect(restore).toHaveBeenCalledOnce(); await f.verify(await blob!.arrayBuffer());
  } finally { off(); doc.dispose(); f.h.dispose(); }
});

it('share reads saved bytes even while the live robot is moved', async () => {
  const f = await editorRobotHomeFixture(), doc = scratchAssetDocument(f.viewer);
  try {
    const bytes = await exportAssetGlb(f.root, f.root.name, undefined, undefined, { registry: f.viewer.registry });
    vi.spyOn(getProjectStore(), 'resolveAssetSource').mockResolvedValue({ kind: 'bytes', bytes });
    for (const drive of f.robot.getAxisDrives()) { drive.currentPosition += 67; drive.applyToNode(); }
    expect(await savedDocumentShareBytes(doc.base)).toBe(bytes); await f.verify(bytes);
  } finally { doc.dispose(); f.h.dispose(); }
});
