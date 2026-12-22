// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * LOP #450, half 1 - `workspace.setMode` out of the editor must not lose the
 * editor's document. The editor answers through the leave handler seam; the
 * command either switches plainly (nothing at stake), refuses with the reason
 * (it could not save) or opens the saved document in the target mode.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RVViewer } from '../src/core/rv-viewer';
import type { CommandContext } from '../src/core/hmi/rv-command-registry';
import { workspaceSetMode } from '../src/core/hmi/session-overlay-commands';
import { setEditorLeaveHandler, type EditorLeaveVerdict } from '../src/core/editor/rv-editor-leave-handler';

const openProjectDocument = vi.fn(async (..._a: unknown[]) => 'opened' as string);
let sceneDirty = false;
const projectOpen = true;

vi.mock('../src/core/hmi/projects/open-recent-entry', () => ({
  openProjectDocument: (...a: unknown[]) => openProjectDocument(...a),
}));
vi.mock('../src/core/hmi/document-nav', () => ({ chainDeps: () => ({ marker: 'deps' }) }));
vi.mock('../src/core/hmi/document-nav-host', () => ({
  createDocumentNavHost: () => ({
    project: () => (projectOpen ? { id: 'p1', backend: 'folder', name: 'Proj' } : null),
  }),
}));
vi.mock('../src/core/hmi/scene/scene-store-singleton', () => ({
  getSceneStore: () => ({ getSnapshot: () => ({ dirty: sceneDirty }) }),
}));

function fixture(active: string) {
  const modes = {
    activeMode: active,
    has: (m: string) => ['hmi', 'des', 'editor'].includes(m),
    available: () => [{ id: 'hmi' }, { id: 'des' }, { id: 'editor' }],
    refusalReason: () => null,
    setModeAsync: vi.fn(async (m: string) => { modes.activeMode = m; return true; }),
  };
  return { modes, viewer: { modes } as unknown as RVViewer };
}
const run = (viewer: RVViewer, mode: string) =>
  workspaceSetMode.run({ viewer } as unknown as CommandContext, { mode }) as Promise<Record<string, unknown>>;
const handler = (v: EditorLeaveVerdict) => setEditorLeaveHandler(async () => v);

let release: (() => void) | null = null;
beforeEach(() => { openProjectDocument.mockClear(); sceneDirty = false; });
afterEach(() => { release?.(); release = null; setEditorLeaveHandler(null); });

describe('workspace.setMode leaving the editor (LOP #450)', () => {
  it('without an editor handler it switches plainly, as before', async () => {
    const { viewer, modes } = fixture('editor');
    const r = await run(viewer, 'des');
    expect(modes.setModeAsync).toHaveBeenCalledWith('des');
    expect(r.mode).toBe('des');
    expect(openProjectDocument).not.toHaveBeenCalled();
  });

  it('a clean editor document (nothing saved) switches plainly', async () => {
    release = handler({ ok: true });
    const { viewer, modes } = fixture('editor');
    expect((await run(viewer, 'des')).mode).toBe('des');
    expect(modes.setModeAsync).toHaveBeenCalledWith('des');
    expect(openProjectDocument).not.toHaveBeenCalled();
  });

  it('asks the handler only when the editor is the active mode', async () => {
    const spy = vi.fn(async (): Promise<EditorLeaveVerdict> => ({ ok: false, error: 'x', remedy: 'y' }));
    release = setEditorLeaveHandler(spy);
    const { viewer, modes } = fixture('hmi');
    expect((await run(viewer, 'des')).mode).toBe('des');
    expect(spy).not.toHaveBeenCalled();
    expect(modes.setModeAsync).toHaveBeenCalledWith('des');
  });

  it('a document that could not be saved REFUSES the switch with the reason and loses nothing', async () => {
    release = handler({ ok: false, error: 'Unsaved changes in "A" cannot be saved automatically (read-only).', remedy: 'Save with web_editor_save.' });
    const { viewer, modes } = fixture('editor');
    const r = await run(viewer, 'des');
    expect(r.error).toMatch(/cannot be saved automatically/);
    expect(r.remedy).toMatch(/web_editor_save/);
    expect(r.saved).toBe(false);
    expect(modes.activeMode).toBe('editor');
    expect(modes.setModeAsync).not.toHaveBeenCalled();
    expect(openProjectDocument).not.toHaveBeenCalled();
  });

  it('a saved document is OPENED in the target mode through the open chain', async () => {
    release = handler({ ok: true, saved: { name: 'Untitled', documentId: 'doc_a', path: 'Untitled.glb' } });
    const { viewer, modes } = fixture('editor');
    const r = await run(viewer, 'des');
    expect(openProjectDocument).toHaveBeenCalledTimes(1);
    expect(openProjectDocument.mock.calls[0][0]).toMatchObject({
      projectId: 'p1', backend: 'folder', documentId: 'doc_a', targetMode: 'des',
    });
    expect(modes.setModeAsync).not.toHaveBeenCalled();
    expect(r).toMatchObject({ opened: true, savedDocument: { documentId: 'doc_a', path: 'Untitled.glb' } });
  });

  it('a failed open after the save says the document is saved and keeps the mode', async () => {
    release = handler({ ok: true, saved: { name: 'Untitled', documentId: 'doc_a', path: 'Untitled.glb' } });
    openProjectDocument.mockResolvedValueOnce('vetoed');
    const { viewer, modes } = fixture('editor');
    const r = await run(viewer, 'des');
    expect(r.saved).toBe(true);
    expect(String(r.error)).toMatch(/was saved, but it could not be opened/);
    expect(modes.setModeAsync).not.toHaveBeenCalled();
  });

  it('a dirty scene is never replaced: plain switch, the saved document is reported', async () => {
    sceneDirty = true;
    release = handler({ ok: true, saved: { name: 'Untitled', documentId: 'doc_a', path: 'Untitled.glb' } });
    const { viewer, modes } = fixture('editor');
    const r = await run(viewer, 'des');
    expect(openProjectDocument).not.toHaveBeenCalled();
    expect(modes.setModeAsync).toHaveBeenCalledWith('des');
    expect(r.savedDocument).toMatchObject({ documentId: 'doc_a' });
  });
});
