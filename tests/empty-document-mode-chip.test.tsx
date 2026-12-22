// SPDX-License-Identifier: AGPL-3.0-only

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { DocumentModeChip } from '../src/core/hmi/projects/DocumentModeChip';
import { useEmptyDocumentModes } from '../src/core/hmi/projects/use-empty-document-modes';
import { effectiveOpenMode } from '../src/core/project/rv-document-mode';
import type { ProjectStore } from '../src/core/project/project-store';
import type { OpenRecentModes } from '../src/core/hmi/projects/open-recent-entry';

const { inspect, draft } = vi.hoisted(() => ({ inspect: vi.fn(), draft: vi.fn(() => false) }));
vi.mock('../src/core/project/rv-document-empty-store', () => ({
  isProjectDocumentEmpty: inspect, documentHasDraft: draft,
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function setup() {
  const row = { id: 'd', path: 'd.glb', name: 'D', sizeBytes: 112, modifiedAt: 'one' };
  const backend = { writable: true };
  const snapshot = { project: { id: 'p' }, backendKind: 'folder', documents: [row] };
  const store = { getSnapshot: () => snapshot, getBackend: () => backend } as unknown as ProjectStore;
  const modes = { lockedMode: null, has: () => true } as unknown as OpenRecentModes;
  function Row() {
    const { emptyForMode } = useEmptyDocumentModes(store, modes, true);
    const input = { backend: 'folder', projectId: 'p', documentId: 'd',
      lastMode: 'hmi', declaredMode: undefined, isDemo: false, isAllowed: () => true };
    const mode = effectiveOpenMode({ ...input, has: m => modes.has(m), emptyDocument: emptyForMode(input) });
    return <div data-card-path="d.glb"><DocumentModeChip mode={mode} modeLabel={m => m} testId="chip" /></div>;
  }
  return { Row, row, backend };
}

beforeEach(() => {
  inspect.mockReset();
  draft.mockReturnValue(false);
  vi.stubGlobal('IntersectionObserver', undefined);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('empty document mode chip', () => {
  it('keeps the previous answer until known, then shows editor without repeated reads', async () => {
    const started = deferred<void>();
    const answer = deferred<boolean>();
    inspect.mockImplementation(() => { started.resolve(); return answer.promise; });
    const { Row } = setup();
    const view = render(<Row />);
    expect(screen.getByTestId('chip').textContent).toBe('hmi');
    await act(async () => { await started.promise; });
    await act(async () => { answer.resolve(true); await answer.promise; });
    expect(screen.getByTestId('chip').textContent).toBe('editor');
    view.rerender(<Row />);
    expect(inspect).toHaveBeenCalledTimes(1);
  });

  it('invalidates a row when its size or modification time changes', async () => {
    const started = deferred<void>();
    inspect.mockImplementation(async () => { started.resolve(); return true; });
    const { Row, row } = setup();
    const view = render(<Row />);
    await act(async () => { await started.promise; });
    expect(screen.getByTestId('chip').textContent).toBe('editor');
    const changed = deferred<void>();
    inspect.mockImplementation(async () => { changed.resolve(); return false; });
    row.modifiedAt = 'two';
    row.sizeBytes = 120;
    view.rerender(<Row />);
    expect(screen.getByTestId('chip').textContent).toBe('hmi');
    await act(async () => { await changed.promise; });
    expect(screen.getByTestId('chip').textContent).toBe('hmi');
    expect(inspect).toHaveBeenCalledTimes(2);
  });

  it('does not inspect large or read-only rows', () => {
    const { Row, row, backend } = setup();
    row.sizeBytes = 70_000;
    const view = render(<Row />);
    expect(inspect).not.toHaveBeenCalled();
    row.sizeBytes = 112;
    backend.writable = false;
    view.rerender(<Row />);
    expect(screen.getByTestId('chip').textContent).toBe('hmi');
    expect(inspect).not.toHaveBeenCalled();
  });

  it('waits for the row to intersect before reading', async () => {
    let observerCallback!: IntersectionObserverCallback;
    let target!: Element;
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback: IntersectionObserverCallback) { observerCallback = callback; }
      observe(element: Element) { target = element; }
      disconnect() {}
    });
    const started = deferred<void>();
    inspect.mockImplementation(async () => { started.resolve(); return true; });
    const { Row } = setup();
    render(<Row />);
    expect(inspect).not.toHaveBeenCalled();
    await act(async () => {
      observerCallback([{ isIntersecting: true, target } as IntersectionObserverEntry], {} as IntersectionObserver);
      await started.promise;
    });
    expect(screen.getByTestId('chip').textContent).toBe('editor');
  });
});
