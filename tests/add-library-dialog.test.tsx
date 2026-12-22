// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * AddLibraryDialog — the shared "subscribe to a library" dialog
 * (plan-372 Phase 8).
 *
 * Two contracts matter beyond the happy path. The Asset Manager tab is
 * *injected*: a public build must not import the private extension, so the tab
 * only exists when a caller supplies the connect callback. And a failed add is
 * shown, never swallowed — a library that silently fails to appear is
 * indistinguishable from one the user mistyped.
 */

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { act, render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import type { LibraryProjectCandidate } from '../src/core/library/library-project-candidates';
import { listHostedLibraryCandidates, HOSTED_INDEX_TIMEOUT_MS } from '../src/core/library/hosted-library-index';

const h = vi.hoisted(() => ({
  addCatalog: vi.fn(async (_url: string, _origin?: string) => {}),
  removeCatalog: vi.fn((_url: string) => {}),
  // `addCatalog` RESOLVES on a failed fetch and records the reason here, so
  // the double has to offer the same channel — a store that only ever
  // rejects would keep the dialog passing while the real one fails silently.
  catalogErrors: new Map<string, string>(),
  catalogUrls: [] as string[],
}));

vi.mock('../src/core/library/library-store-singleton', () => ({
  getLibraryStore: () => ({
    addCatalog: h.addCatalog,
    removeCatalog: h.removeCatalog,
    get catalogErrors() { return h.catalogErrors; },
    get catalogUrls() { return h.catalogUrls; },
  }),
}));

import { AddLibraryDialog, type AddLibraryProjectsOptions } from '../src/core/library/AddLibraryDialog';

beforeEach(() => {
  h.addCatalog.mockReset();
  h.addCatalog.mockResolvedValue(undefined);
  h.removeCatalog.mockReset();
  h.catalogErrors.clear();
  h.catalogUrls.length = 0;
});
afterEach(() => cleanup());

describe('tabs on offer', () => {
  it('hides the Asset Manager tab when no connect callback is supplied', () => {
    render(<AddLibraryDialog open onClose={() => {}} />);
    expect(screen.queryByRole('tab', { name: /asset manager/i })).toBeNull();
  });

  it('shows it once a caller injects the private extension', () => {
    render(<AddLibraryDialog open onClose={() => {}} onConnectAssetManager={() => 'id'} />);
    expect(screen.getByRole('tab', { name: /asset manager/i })).toBeTruthy();
  });

  // The Local Folder tab went with the working folder (plan-709 §2.6): a
  // library on this machine is a PROJECT now, opened from Projects.
  it('offers no Local Folder tab any more', () => {
    render(<AddLibraryDialog open onClose={() => {}} onConnectAssetManager={() => 'id'} />);
    expect(screen.queryByRole('tab', { name: /local folder/i })).toBeNull();
  });
});

describe('adding by URL', () => {
  it('records the subscription as user origin — the only one persisted globally', async () => {
    const onClose = vi.fn();
    const onAdded = vi.fn();
    render(<AddLibraryDialog open onClose={onClose} onAdded={onAdded} />);

    fireEvent.change(screen.getByLabelText('Catalog URL'), { target: { value: ' https://x/catalog.json ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));

    await waitFor(() => expect(h.addCatalog).toHaveBeenCalledWith('https://x/catalog.json', 'user'));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(onAdded).toHaveBeenCalledWith('https://x/catalog.json');
  });

  it('keeps Add disabled until something is typed', () => {
    render(<AddLibraryDialog open onClose={() => {}} />);
    expect((screen.getByRole('button', { name: 'Add' }) as HTMLButtonElement).disabled).toBe(true);
  });

  // The case the dialog actually meets in the field. `addCatalog` resolves;
  // the reason is in `catalogErrors`. Before this was read, a 404, a
  // rate-limited GitHub API or a repo without .glb files closed the dialog
  // as if the add had worked and left an empty root in the tree.
  it('shows a RECORDED failure and leaves no phantom subscription', async () => {
    h.addCatalog.mockImplementation(async (url: string) => {
      h.catalogUrls.push(url);
      h.catalogErrors.set(url, 'GitHub API rate limit reached — try again later');
    });
    const onClose = vi.fn();
    render(<AddLibraryDialog open onClose={onClose} />);

    fireEvent.change(screen.getByLabelText('Catalog URL'), { target: { value: 'https://x/rate-limited.json' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));

    await waitFor(() => expect(screen.getByText(/rate limit reached/)).toBeTruthy());
    expect(onClose).not.toHaveBeenCalled();
    expect(h.removeCatalog).toHaveBeenCalledWith('https://x/rate-limited.json');
  });

  // Re-adding a catalog that is already attached must not detach it just
  // because this attempt could not reach the network.
  it('keeps an already-attached catalog when a re-add fails', async () => {
    h.catalogUrls.push('https://x/known.json');
    h.addCatalog.mockImplementation(async (url: string) => {
      h.catalogErrors.set(url, 'HTTP 503');
    });
    render(<AddLibraryDialog open onClose={() => {}} />);

    fireEvent.change(screen.getByLabelText('Catalog URL'), { target: { value: 'https://x/known.json' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));

    await waitFor(() => expect(screen.getByText('HTTP 503')).toBeTruthy());
    expect(h.removeCatalog).not.toHaveBeenCalled();
  });

  it('shows a THROWN failure instead of closing on it', async () => {
    h.addCatalog.mockRejectedValue(new Error('404 Not Found'));
    const onClose = vi.fn();
    render(<AddLibraryDialog open onClose={onClose} />);

    fireEvent.change(screen.getByLabelText('Catalog URL'), { target: { value: 'https://x/bad.json' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));

    await waitFor(() => expect(screen.getByText('404 Not Found')).toBeTruthy());
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('adding from GitHub', () => {
  it('goes through the same addCatalog path — it auto-detects a repo URL', async () => {
    render(<AddLibraryDialog open onClose={() => {}} />);
    fireEvent.click(screen.getByRole('tab', { name: /github/i }));
    fireEvent.change(screen.getByLabelText('GitHub URL'), { target: { value: 'https://github.com/a/b' } });
    fireEvent.click(screen.getByRole('button', { name: /scan & add/i }));
    await waitFor(() => expect(h.addCatalog).toHaveBeenCalledWith('https://github.com/a/b', 'user'));
  });
});

// The Projects dashboard lands a library in the OPEN PROJECT, never in the
// browser-global list: the URL goes into `project.json.libraries[]` so it
// travels with the project. The dialog itself only has to honour the seam.
describe('attaching somewhere other than the global list', () => {
  it('routes a typed URL through onAttach and never touches the store', async () => {
    const onAttach = vi.fn(async () => null);
    const onClose = vi.fn();
    const onAdded = vi.fn();
    render(<AddLibraryDialog open onClose={onClose} onAdded={onAdded} onAttach={onAttach} />);

    fireEvent.change(screen.getByLabelText('Catalog URL'), { target: { value: ' https://x/catalog.json ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));

    await waitFor(() => expect(onAttach).toHaveBeenCalledWith('https://x/catalog.json'));
    expect(h.addCatalog).not.toHaveBeenCalled();
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(onAdded).toHaveBeenCalledWith('https://x/catalog.json');
  });

  it('takes the GitHub tab down the same seam', async () => {
    const onAttach = vi.fn(async () => null);
    render(<AddLibraryDialog open onClose={() => {}} onAttach={onAttach} />);

    fireEvent.click(screen.getByRole('tab', { name: /github/i }));
    fireEvent.change(screen.getByLabelText('GitHub URL'), { target: { value: 'https://github.com/a/b' } });
    fireEvent.click(screen.getByRole('button', { name: /scan & add/i }));

    await waitFor(() => expect(onAttach).toHaveBeenCalledWith('https://github.com/a/b'));
    expect(h.addCatalog).not.toHaveBeenCalled();
  });

  // A read-only project, a 404, a rate-limited scan: the attach returns why,
  // and the dialog stays open with it rather than closing on a no-op.
  it('stays open and shows the reason the attach refused', async () => {
    const onAttach = vi.fn(async () => 'This project is read-only, so a library cannot be added to it.');
    const onClose = vi.fn();
    render(<AddLibraryDialog open onClose={onClose} onAttach={onAttach} />);

    fireEvent.change(screen.getByLabelText('Catalog URL'), { target: { value: 'https://x/catalog.json' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));

    await waitFor(() => expect(screen.getByText(/read-only/)).toBeTruthy());
    expect(onClose).not.toHaveBeenCalled();
  });

  it('says where the library will land when the caller supplies a hint', () => {
    render(<AddLibraryDialog open onClose={() => {}} attachHint="Added to this project." />);
    expect(screen.getByText('Added to this project.')).toBeTruthy();
  });
});

describe('Asset Manager', () => {
  it('passes the typed credentials to the injected callback', async () => {
    const connect = vi.fn(() => 'conn-1');
    const onAdded = vi.fn();
    render(<AddLibraryDialog open onClose={() => {}} onAdded={onAdded} onConnectAssetManager={connect} />);

    fireEvent.click(screen.getByRole('tab', { name: /asset manager/i }));
    fireEvent.change(screen.getByLabelText(/Project ID/), { target: { value: 'proj' } });
    fireEvent.change(screen.getByLabelText(/Service Account Key ID/), { target: { value: 'key' } });
    fireEvent.change(screen.getByLabelText(/Secret Key/), { target: { value: 'sec' } });
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));

    expect(connect).toHaveBeenCalledWith(expect.objectContaining({
      projectId: 'proj', keyId: 'key', secretKey: 'sec',
    }));
    expect(onAdded).toHaveBeenCalledWith('conn-1');
  });

  it('stays disabled until every required credential is present', () => {
    render(<AddLibraryDialog open onClose={() => {}} onConnectAssetManager={() => 'x'} />);
    fireEvent.click(screen.getByRole('tab', { name: /asset manager/i }));
    const connect = screen.getByRole('button', { name: 'Connect' }) as HTMLButtonElement;
    expect(connect.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText(/Project ID/), { target: { value: 'proj' } });
    expect(connect.disabled).toBe(true);
  });
});

// ─── plan-778 9.8 — the Projects tab: another project as a library, by id ───

describe('plan-778 — Projects tab', () => {
  const CANDIDATES = [
    { id: 'prj_realvirtual_library', name: 'realvirtual Library', location: 'bundled' as const },
    { id: 'prj_a', name: 'Open Project', location: 'folder' as const, hint: 'A' },
    { id: 'prj_shared', name: 'SharedConveyors', location: 'folder' as const, hint: 'SharedConveyors' },
    { id: 'prj_cx', name: 'CustomerX Machines', location: 'browser' as const },
  ];
  function opts(over: Partial<AddLibraryProjectsOptions> = {}): AddLibraryProjectsOptions {
    return {
      openProjectId: 'prj_a',
      attachedIds: ['prj_realvirtual_library'],
      attach: vi.fn(async () => null),
      listCandidates: async () => CANDIDATES,
      listHostedCandidates: async () => [],
      directoryPicker: null,
      ...over,
    };
  }

  it('is absent without a project target, and the first (default) tab with one', () => {
    const { unmount } = render(<AddLibraryDialog open onClose={() => {}} />);
    expect(screen.queryByRole('tab', { name: /projects/i })).toBeNull();
    unmount();
    render(<AddLibraryDialog open onClose={() => {}} projects={opts()} />);
    const tabs = screen.getAllByRole('tab');
    expect(tabs[0].textContent).toMatch(/projects/i);
    expect(tabs[0].getAttribute('aria-selected')).toBe('true');
  });

  it('lists the known projects, excludes the open one, greys the attached ones', async () => {
    render(<AddLibraryDialog open onClose={() => {}} projects={opts()} />);
    await waitFor(() => expect(document.querySelector('[data-project-id="prj_shared"]')).toBeTruthy());
    const ids = [...document.querySelectorAll('[data-project-id]')].map((n) => n.getAttribute('data-project-id'));
    expect(ids).toEqual(['prj_realvirtual_library', 'prj_shared', 'prj_cx']);
    const attached = document.querySelector('[data-project-id="prj_realvirtual_library"]')!;
    expect(attached.getAttribute('aria-disabled')).toBe('true');
    expect(attached.textContent).toContain('(attached)');
    // Clicking an attached row selects nothing — Add stays disabled.
    fireEvent.click(attached);
    expect((screen.getByRole('button', { name: 'Add' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('Add attaches the picked project by id, with its name as label and its folder as hint', async () => {
    const attach = vi.fn(async () => null);
    const onAdded = vi.fn();
    render(<AddLibraryDialog open onClose={() => {}} onAdded={onAdded} projects={opts({ attach })} />);
    await waitFor(() => expect(document.querySelector('[data-project-id="prj_shared"]')).toBeTruthy());
    fireEvent.click(document.querySelector('[data-project-id="prj_shared"]')!);
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(attach).toHaveBeenCalledWith({ projectId: 'prj_shared', label: 'SharedConveyors', hint: 'SharedConveyors' }));
    await waitFor(() => expect(onAdded).toHaveBeenCalledWith('prj_shared'));
    expect(h.addCatalog).not.toHaveBeenCalled();
  });

  it('From URL… reads the hosted project.json and attaches by its id with the URL as hint', async () => {
    const attach = vi.fn(async () => null);
    const readUrl = vi.fn(async (url: string) => ({ ok: true as const, id: 'prj_hosted', name: 'Hosted Lib', hint: url }));
    render(<AddLibraryDialog open onClose={() => {}} projects={opts({ attach, readUrl })} />);
    fireEvent.click(screen.getByRole('button', { name: /from url/i }));
    fireEvent.change(screen.getByLabelText('Project URL'), { target: { value: ' https://cdn/libs/hosted/project.json ' } });
    fireEvent.click(screen.getByRole('button', { name: /add from url/i }));
    await waitFor(() => expect(readUrl).toHaveBeenCalledWith('https://cdn/libs/hosted/project.json'));
    await waitFor(() => expect(attach).toHaveBeenCalledWith({
      projectId: 'prj_hosted', label: 'Hosted Lib', hint: 'https://cdn/libs/hosted/project.json',
    }));
  });

  it('From URL… of the open project itself is refused', async () => {
    const attach = vi.fn(async () => null);
    const readUrl = vi.fn(async (url: string) => ({ ok: true as const, id: 'prj_a', name: 'Open Project', hint: url }));
    render(<AddLibraryDialog open onClose={() => {}} projects={opts({ attach, readUrl })} />);
    fireEvent.click(screen.getByRole('button', { name: /from url/i }));
    fireEvent.change(screen.getByLabelText('Project URL'), { target: { value: 'https://cdn/a/project.json' } });
    fireEvent.click(screen.getByRole('button', { name: /add from url/i }));
    await waitFor(() => expect(screen.getByText(/cannot be a library of itself/)).toBeTruthy());
    expect(attach).not.toHaveBeenCalled();
  });

  it('Link folder… is hidden without showDirectoryPicker, and opens the picker inside the click with it', async () => {
    const { unmount } = render(<AddLibraryDialog open onClose={() => {}} projects={opts({ directoryPicker: null })} />);
    expect(screen.queryByRole('button', { name: /link folder/i })).toBeNull();
    unmount();

    const attach = vi.fn(async () => null);
    let picks = 0;
    const dir = { name: 'SharedConveyors' } as unknown as FileSystemDirectoryHandle;
    const linkFolder = vi.fn(async () => ({ ok: true as const, id: 'prj_shared', name: 'SharedConveyors', hint: 'SharedConveyors' }));
    render(<AddLibraryDialog open onClose={() => {}} projects={opts({
      attach, linkFolder, directoryPicker: () => { picks++; return Promise.resolve(dir); },
    })} />);
    fireEvent.click(screen.getByRole('button', { name: /link folder/i }));
    expect(picks).toBe(1);   // synchronous — inside the click's user activation
    await waitFor(() => expect(linkFolder).toHaveBeenCalledWith(dir));
    await waitFor(() => expect(attach).toHaveBeenCalledWith({ projectId: 'prj_shared', label: 'SharedConveyors', hint: 'SharedConveyors' }));
  });
});

describe('hosted library discovery', () => {
  const local: LibraryProjectCandidate = { id: 'prj_local', name: 'Local Library', location: 'folder', hint: 'Local' };
  const hosted: LibraryProjectCandidate = {
    id: 'prj_hosted', name: 'Hosted Library', location: 'hosted', hint: 'https://example.test/shared/project.json',
  };
  function opts(over: Partial<AddLibraryProjectsOptions> = {}): AddLibraryProjectsOptions {
    return {
      openProjectId: 'prj_open', attachedIds: [], attach: vi.fn(async () => null),
      listCandidates: async () => [local], listHostedCandidates: async () => [hosted],
      directoryPicker: null, ...over,
    };
  }
  const rows = () => [...document.querySelectorAll('[data-project-id]')];
  const ids = () => rows().map((row) => row.getAttribute('data-project-id'));

  it('appends a hosted row and attaches its project id, name and manifest hint', async () => {
    const attach = vi.fn(async () => null);
    render(<AddLibraryDialog open onClose={() => {}} projects={opts({ attach })} />);
    await waitFor(() => expect(ids()).toEqual(['prj_local', 'prj_hosted']));
    expect(rows()[1].textContent).toBe('Hosted Library');
    fireEvent.click(rows()[1]);
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(attach).toHaveBeenCalledWith({
      projectId: hosted.id, label: hosted.name, hint: hosted.hint,
    }));
  });

  it('rows show the name only; Built-in/Online and the id are in the row tooltip', async () => {
    const bundled = { id: 'prj_realvirtual_library', name: 'realvirtual Library', location: 'bundled' as const };
    render(<AddLibraryDialog open onClose={() => {}} projects={opts({ listCandidates: async () => [bundled] })} />);
    await waitFor(() => expect(ids()).toEqual([bundled.id, hosted.id]));
    const [builtinRow, onlineRow] = rows();
    expect(builtinRow.textContent).toBe('realvirtual Library (built-in)');
    expect(onlineRow.textContent).toBe('Hosted Library');
    expect(builtinRow.querySelector('[data-testid="Inventory2Icon"]')).toBeNull();
    expect(onlineRow.querySelector('[data-testid="CloudIcon"]')).toBeNull();

    fireEvent.mouseOver(builtinRow);
    const builtinTip = await screen.findByTestId('library-source-tooltip');
    expect(builtinTip.textContent).toContain('Built-in');
    expect(builtinTip.textContent).toContain('works offline');
    expect(builtinTip.textContent).toContain(bundled.id);
    expect(builtinTip.querySelector('[data-testid="Inventory2Icon"]')).toBeTruthy();
    fireEvent.mouseLeave(builtinRow);
    await waitFor(() => expect(screen.queryByTestId('library-source-tooltip')).toBeNull());

    fireEvent.mouseOver(onlineRow);
    const onlineTip = await screen.findByTestId('library-source-tooltip');
    expect(onlineTip.textContent).toContain('Online · Beta');
    expect(onlineTip.textContent).toContain('Needs a network connection');
    expect(onlineTip.querySelector('[data-testid="CloudIcon"]')).toBeTruthy();
  });

  it('keeps local selection and attach usable while the hosted fetch hangs, before its timeout', async () => {
    vi.useFakeTimers();
    try {
      const attach = vi.fn(async () => null);
      const fetchImpl = vi.fn<typeof fetch>(() => new Promise(() => {}));
      const onClose = vi.fn();
      render(<AddLibraryDialog open onClose={onClose} projects={opts({
        attach, listHostedCandidates: () => listHostedLibraryCandidates({ fetchImpl }),
      })} />);
      await act(async () => { await Promise.resolve(); });
      expect(ids()).toEqual(['prj_local']);
      await act(async () => { await vi.advanceTimersByTimeAsync(100); });
      expect(fetchImpl.mock.calls[0][1]?.signal?.aborted).toBe(false);
      fireEvent.click(rows()[0]);
      expect((screen.getByRole('button', { name: 'Add' }) as HTMLButtonElement).disabled).toBe(false);
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Add' })); });
      expect(attach).toHaveBeenCalledWith({ projectId: local.id, label: local.name, hint: local.hint });
      expect(onClose).toHaveBeenCalledOnce();
      await act(async () => { await vi.advanceTimersByTimeAsync(HOSTED_INDEX_TIMEOUT_MS); });
      expect(ids()).toEqual(['prj_local']);
      expect(screen.queryByRole('alert')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['offline', 'http', 'json', 'schema', 'rejected'])('silently keeps local rows on %s failure', async (failure) => {
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      if (failure === 'offline') throw new Error('offline-discovery');
      if (failure === 'http') return new Response('', { status: 404 });
      return new Response(failure === 'json' ? '{broken' : '{"schemaVersion":2,"libraries":[]}');
    });
    const listHostedCandidates = vi.fn(async () => {
      if (failure === 'rejected') throw new Error('offline-discovery');
      return listHostedLibraryCandidates({ fetchImpl });
    });
    const onClose = vi.fn();
    render(<AddLibraryDialog open onClose={onClose} projects={opts({ listHostedCandidates })} />);
    await act(async () => { await listHostedCandidates.mock.results[0].value.catch(() => []); });
    expect(ids()).toEqual(['prj_local']);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText(/offline-discovery|404|broken/)).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('pins Browser project before other eligible library projects', async () => {
    const browser = { id: 'workspace-default', name: 'Browser project', location: 'browser' as const };
    render(<AddLibraryDialog open onClose={() => {}} projects={opts({
      listCandidates: async () => [local, browser], listHostedCandidates: async () => [hosted],
    })} />);
    await waitFor(() => expect(ids()).toEqual([browser.id, local.id, hosted.id]));
  });

  it('filters hidden index entries before offering rows', async () => {
    const value = {
      schemaVersion: 1, updatedAt: '2026-11-08T12:00:00.000Z',
      libraries: [false, true].map((hidden) => ({
        slug: hidden ? 'hidden-lib' : 'shared-lib', projectId: hidden ? 'prj_hidden' : hosted.id,
        name: hidden ? 'Hidden Library' : hosted.name, updatedAt: '2026-11-08T12:00:00.000Z', documents: [], hidden,
      })),
    };
    render(<AddLibraryDialog open onClose={() => {}} projects={opts({
      listHostedCandidates: () => listHostedLibraryCandidates({ fetchImpl: async () => new Response(JSON.stringify(value)) }),
    })} />);
    await waitFor(() => expect(ids()).toEqual(['prj_local', 'prj_hosted']));
    expect(screen.queryByText('Hidden Library')).toBeNull();
  });

  it('keeps bundled, folder and browser entries on id collisions even when hosted responds first', async () => {
    const locals: LibraryProjectCandidate[] = ['bundled', 'folder', 'browser'].map((location) => ({
      id: `prj_${location}`, name: `Local ${location}`, location: location as LibraryProjectCandidate['location'],
    }));
    let resolve!: (rows: LibraryProjectCandidate[]) => void;
    render(<AddLibraryDialog open onClose={() => {}} projects={opts({
      listCandidates: () => new Promise((r) => { resolve = r; }),
      listHostedCandidates: async () => [...locals.map((c) => ({ ...hosted, id: c.id })), hosted, hosted],
    })} />);
    await act(async () => { await Promise.resolve(); });
    await act(async () => { resolve(locals); });
    expect(ids()).toEqual([...locals.map((c) => c.id), hosted.id]);
    locals.forEach((c, i) => expect(rows()[i].textContent).toContain(c.name));
  });

  it('excludes the open project and greys attached hosted rows', async () => {
    render(<AddLibraryDialog open onClose={() => {}} projects={opts({
      attachedIds: [hosted.id], listHostedCandidates: async () => [hosted, { ...hosted, id: 'prj_open' }],
    })} />);
    await waitFor(() => expect(ids()).toEqual(['prj_local', hosted.id]));
    expect(rows()[1].getAttribute('aria-disabled')).toBe('true');
  });

  it('ignores an old response after close and reopen', async () => {
    let resolve!: (rows: LibraryProjectCandidate[]) => void;
    const listHostedCandidates = vi.fn<NonNullable<AddLibraryProjectsOptions['listHostedCandidates']>>()
      .mockImplementationOnce(() => new Promise((r) => { resolve = r; }))
      .mockResolvedValueOnce([]);
    const projects = opts({ listHostedCandidates });
    const { rerender } = render(<AddLibraryDialog open onClose={() => {}} projects={projects} />);
    rerender(<AddLibraryDialog open={false} onClose={() => {}} projects={projects} />);
    rerender(<AddLibraryDialog open onClose={() => {}} projects={projects} />);
    await act(async () => { resolve([hosted]); });
    expect(ids()).toEqual(['prj_local']);
  });

  it('ignores a late response after unmount', async () => {
    let resolve!: (rows: LibraryProjectCandidate[]) => void;
    const onAdded = vi.fn();
    const attach = vi.fn(async () => null);
    const { unmount } = render(<AddLibraryDialog open onClose={() => {}} onAdded={onAdded} projects={opts({
      attach, listHostedCandidates: () => new Promise((r) => { resolve = r; }),
    })} />);
    unmount();
    await act(async () => { resolve([hosted]); });
    expect(ids()).toEqual([]);
    expect(attach).not.toHaveBeenCalled();
    expect(onAdded).not.toHaveBeenCalled();
  });
});

describe('plan-778 review U3 / U7', () => {
  it('U7: a fresh listCandidates function per render does not re-list (no render loop)', async () => {
    let calls = 0;
    const make = (): AddLibraryProjectsOptions => ({
      openProjectId: 'prj_a',
      attachedIds: [],
      attach: async () => null,
      listCandidates: async () => { calls++; return []; },
      listHostedCandidates: async () => [],
      directoryPicker: null,
    });
    const { rerender } = render(<AddLibraryDialog open onClose={() => {}} projects={make()} />);
    await waitFor(() => expect(calls).toBe(1));
    for (let i = 0; i < 3; i++) rerender(<AddLibraryDialog open onClose={() => {}} projects={make()} />);
    await new Promise((r) => setTimeout(r, 20));
    expect(calls).toBe(1);
  });

  it('U3: Link folder of the OPEN project is refused before anything is stored; another folder links through Locate\'s sequence (invalidate)', async () => {
    const { linkLibraryFolder } = await import('../src/core/library/library-project-candidates');
    const { setLibraryAvailabilityDepsForTests, resetLibraryAvailabilityForTests } = await import('../src/core/library/library-availability');
    const { FakeDir, asDirHandle } = await import('./helpers/fake-fs-handles');
    const folder = (id: string): FileSystemDirectoryHandle => {
      const d = new FakeDir(id);
      d.seedText('project.json', JSON.stringify({ schemaVersion: 2, id, name: id, canonicalName: id, documents: [] }));
      return asDirHandle(d);
    };
    const stored: string[] = [];
    const invalidated: string[] = [];
    setLibraryAvailabilityDepsForTests({
      putHandle: async (_dir, key) => { stored.push(key); },
      recordLinkedProject: () => {},
      loader: () => ({ getNode: () => null, invalidate: (id: string) => { invalidated.push(id); } }) as never,
    });
    try {
      const self = await linkLibraryFolder(folder('prj_a'), 'prj_a');
      expect(self.ok).toBe(false);
      if (!self.ok) expect(self.reason).toMatch(/cannot be a library of itself/);
      expect(stored).toEqual([]);

      const other = await linkLibraryFolder(folder('prj_b'), 'prj_a');
      expect(other.ok).toBe(true);
      expect(stored).toEqual(['projectfolder:prj_b']);
      expect(invalidated).toEqual(['prj_b']);
    } finally {
      resetLibraryAvailabilityForTests();
    }
  });
});
