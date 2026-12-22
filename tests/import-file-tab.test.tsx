// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import ImportFileTab, { captureImportDrop, zipImportMessage } from '../src/plugins/unified-import/import-file-tab';
import { startImportBatch, _resetImportJobForTests, type StartImportOptions } from '../src/plugins/unified-import/import-job-store';
import { importProviderRegistry, type CadImportProvider } from '../src/core/import/rv-import-provider';
import { importFormatRegistry } from '../src/core/import/rv-import-formats';
import type { ImportGroupResult, ImportNotice } from '../src/core/import/rv-import-format-types';
import type { RVViewer } from '../src/core/rv-viewer';
import { getProjectStore } from '../src/core/project/project-store';
import { connectImportProject } from '../src/core/project/connect/connect-import-files';
import { FolderBackend } from '../src/core/project/backends/folder-backend';
import { connectSourceOf } from '../src/core/engine/rv-local-filesystem';
import { FakeDir } from './helpers/fake-fs-handles';
import { InMemoryConnectServer, connectHandleFor } from './helpers/in-memory-connect-server';
vi.mock('../src/plugins/unified-import/import-job-store', async importOriginal => ({
  ...await importOriginal<typeof import('../src/plugins/unified-import/import-job-store')>(), startImportBatch: vi.fn(),
}));
const viewer = { features: { ensure: vi.fn(async () => {}) } } as unknown as RVViewer;
function provider(extra: Partial<CadImportProvider> = {}): CadImportProvider {
  return { id: 'example', label: 'Example', kind: 'format', formats: ['example'],
    importFormats: [{ id: 'example', label: 'Example', extensions: ['cad'] }],
    availability: () => 'ready', onAvailabilityChange: () => () => {}, renderConfigTab: () => null,
    options: { example: [{ key: 'name', label: 'Object name', type: 'string', default: 'Default' }] },
    resolve: vi.fn(async () => ({ ok: [], failed: [] })), ...extra };
}
function file(path: string, body = 'part') {
  const f = new File([body], path.split('/').pop()!);
  Object.defineProperty(f, 'webkitRelativePath', { value: path, configurable: true }); return f;
}
function select(files: File[]) {
  fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files } });
}
function stepProvider(): CadImportProvider {
  return provider({ id: 'step', formats: ['step'],
    importFormats: [{ id: 'step', label: 'STEP', extensions: ['step'] }],
    options: { step: [{ key: 'closeMeshes', label: 'Close meshes', type: 'bool', default: true, modes: ['editor'] }] },
  });
}
function show(p = provider(), options: StartImportOptions = { isEditor: false, alignToFloor: true }) {
  importProviderRegistry.register(p);
  return render(<ImportFileTab viewer={viewer} options={options} />);
}
beforeEach(() => { _resetImportJobForTests(); vi.mocked(startImportBatch).mockClear(); localStorage.clear(); });
afterEach(() => {
  cleanup(); _resetImportJobForTests(); vi.useRealTimers(); vi.restoreAllMocks();
  for (const p of importProviderRegistry.list()) importProviderRegistry.unregister(p.id);
  for (const [owner] of importFormatRegistry.raw()) importFormatRegistry.removeOwner(owner);
});
it('shows no options before detection and uses provider data after detection', async () => {
  show(); expect(screen.queryByLabelText('Object name')).toBeNull();
  select([file('part.cad')]);
  expect(await screen.findByLabelText('Object name')).toBeTruthy();
  expect(screen.getByText('Example options')).toBeTruthy();
  expect(document.querySelector('details, summary')).toBeNull();
  expect(screen.getByLabelText('Object name').closest('fieldset')).toBeNull();
  fireEvent.change(screen.getByLabelText('Object name'), { target: { value: 'Bracket' } });
  fireEvent.click(screen.getByRole('button', { name: 'Import files' }));
  await waitFor(() => expect(startImportBatch).toHaveBeenCalledOnce());
  expect(vi.mocked(startImportBatch).mock.calls[0][0][0]).toMatchObject({
    input: { kind: 'custom', data: { name: 'Bracket' } }, optionsToPersist: JSON.stringify({ name: 'Bracket' }),
    opts: { closeMeshes: false },
  });
});
it.each([true, false])('passes declared closeMeshes %s per format from the editor File tab', async closeMeshes => {
  show(provider({ formats: ['example', 'other'],
    importFormats: [{ id: 'example', label: 'Example', extensions: ['cad'] }, { id: 'other', label: 'Other', extensions: ['other'] }],
    options: { example: [{ key: 'closeMeshes', label: 'Close meshes', type: 'bool', default: true, modes: ['editor'] }] },
  }), { isEditor: true, alignToFloor: true, closeMeshes: true });
  select([file('part.cad'), file('part.other')]);
  const checkbox = await screen.findByLabelText('Close meshes') as HTMLInputElement;
  expect(checkbox.checked).toBe(true);
  if (!closeMeshes) fireEvent.click(checkbox);
  fireEvent.click(screen.getByRole('button', { name: 'Import files' }));
  await waitFor(() => expect(startImportBatch).toHaveBeenCalledOnce());
  const jobs = vi.mocked(startImportBatch).mock.calls[0][0];
  expect(jobs).toHaveLength(2);
  expect(jobs.find(job => job.formatId === 'example')?.opts.closeMeshes).toBe(closeMeshes);
  expect(jobs.find(job => job.formatId === 'other')?.opts.closeMeshes).toBe(false);
});
it.each([true, false])('passes closeMeshes %s for STEP, SolidWorks/Parasolid/NX and IGES alike (plan-2636 F6)', async closeMeshes => {
  const field = [{ key: 'closeMeshes', label: 'Close meshes', type: 'bool' as const, default: true, modes: ['editor' as const] }];
  const formats = [['solidworks', 'sldprt'], ['parasolid', 'x_t'], ['nx', 'prt'], ['iges', 'igs']] as const;
  show(provider({ formats: formats.map(([id]) => id),
    importFormats: formats.map(([id, ext]) => ({ id, label: id, extensions: [ext] })),
    options: Object.fromEntries(formats.map(([id]) => [id, field])),
  }), { isEditor: true, alignToFloor: true, closeMeshes: true });
  select(formats.map(([, ext]) => file(`part.${ext}`)));
  await screen.findAllByLabelText('Close meshes');
  await waitFor(() => expect(screen.getAllByLabelText('Close meshes')).toHaveLength(formats.length));
  for (const box of screen.getAllByLabelText('Close meshes') as HTMLInputElement[]) {
    expect(box.checked).toBe(true);
    if (!closeMeshes) fireEvent.click(box);
  }
  fireEvent.click(screen.getByRole('button', { name: 'Import files' }));
  await waitFor(() => expect(startImportBatch).toHaveBeenCalledOnce());
  const jobs = vi.mocked(startImportBatch).mock.calls[0][0];
  expect(jobs.map(job => job.formatId).sort()).toEqual(formats.map(([id]) => id).sort());
  for (const job of jobs) expect(job.opts.closeMeshes).toBe(closeMeshes);
});
it.each([false, true])('initializes STEP from the remembered %s choice and sends the edited value per job', async remembered => {
  importProviderRegistry.register(stepProvider());
  show(provider(), { isEditor: true, alignToFloor: true, closeMeshes: remembered });
  select([file('part.step'), file('part.cad')]);
  const checkbox = await screen.findByLabelText('Close meshes') as HTMLInputElement;
  expect(checkbox.checked).toBe(remembered);
  fireEvent.click(checkbox);
  fireEvent.click(screen.getByRole('button', { name: 'Import files' }));
  await waitFor(() => expect(startImportBatch).toHaveBeenCalledOnce());
  const jobs = vi.mocked(startImportBatch).mock.calls[0][0];
  expect(jobs.find(job => job.formatId === 'step')).toMatchObject({
    input: { kind: 'custom', data: { closeMeshes: !remembered } }, opts: { closeMeshes: !remembered },
    optionsToPersist: JSON.stringify({ closeMeshes: !remembered }),
  });
  expect(jobs.find(job => job.formatId === 'example')?.opts.closeMeshes).toBe(false);
});
it.each([false, true])('restores persisted STEP closeMeshes %s before the remembered dialog default', async saved => {
  localStorage.setItem('rv.import.options.step', JSON.stringify({ closeMeshes: saved }));
  show(stepProvider(), { isEditor: true, alignToFloor: true, closeMeshes: !saved });
  select([file('part.step')]);
  expect((await screen.findByLabelText('Close meshes') as HTMLInputElement).checked).toBe(saved);
  fireEvent.click(screen.getByRole('button', { name: 'Import files' }));
  await waitFor(() => expect(startImportBatch).toHaveBeenCalledOnce());
  expect(vi.mocked(startImportBatch).mock.calls[0][0][0].opts.closeMeshes).toBe(saved);
});
it('hides the STEP mesh option and its empty section in planner mode', async () => {
  show(stepProvider()); select([file('part.step')]);
  await screen.findByText('part.step: Ready');
  await waitFor(() => expect(screen.getByRole('button', { name: 'Import files' }).hasAttribute('disabled')).toBe(false));
  expect(screen.queryByLabelText('Close meshes')).toBeNull();
  expect(screen.queryByText('STEP options')).toBeNull();
});
it('renders async notices, ignores rejected analyses, and blocks on blocking notices', async () => {
  let finish!: (notices: { severity: 'error'; text: string; blocks: boolean }[]) => void;
  const analyze = vi.fn(() => new Promise<{ severity: 'error'; text: string; blocks: boolean }[]>(resolve => { finish = resolve; }));
  show(provider({ analyze })); select([file('part.cad')]);
  await screen.findByText('Checking…');
  expect(screen.getByRole('button', { name: 'Import files' }).hasAttribute('disabled')).toBe(true);
  finish([{ severity: 'error', text: 'Too large for this route', blocks: true }]);
  await screen.findByText('Too large for this route');
  expect(screen.getByRole('button', { name: 'Import files' }).hasAttribute('disabled')).toBe(true);
  analyze.mockRejectedValueOnce(new Error('Offline')); select([file('next.cad')]);
  await waitFor(() => expect(screen.getByRole('button', { name: 'Import files' }).hasAttribute('disabled')).toBe(false));
});
it('restores persisted defaults and lets analysis override them without overwriting user edits', async () => {
  localStorage.setItem('rv.import.options.example', JSON.stringify({ name: 'Saved' }));
  const p = provider({ analyze: vi.fn(async (): Promise<readonly ImportNotice[]> => [{ severity: 'info', text: 'Detected name', setDefault: { key: 'name', value: 'Detected' } }]) });
  show(p); select([file('part.cad')]);
  await waitFor(() => expect((screen.getByLabelText('Object name') as HTMLInputElement).value).toBe('Detected'));
  fireEvent.change(screen.getByLabelText('Object name'), { target: { value: 'User choice' } });
  await waitFor(() => expect(screen.queryByText('Checking…')).toBeNull());
  expect((screen.getByLabelText('Object name') as HTMLInputElement).value).toBe('User choice');
});
it('debounces option analysis for the edited format and keeps previous notices while rechecking', async () => {
  let finish!: (notices: readonly ImportNotice[]) => void;
  const analyze = vi.fn<NonNullable<CadImportProvider['analyze']>>((_group, formatId, data): Promise<readonly ImportNotice[]> => {
    if (formatId === 'other') return Promise.resolve([{ severity: 'info', text: 'Other format notice' }]);
    if (data?.name === 'Bracket') return new Promise<readonly ImportNotice[]>(resolve => { finish = resolve; });
    return Promise.resolve([{ severity: 'warning', text: 'Previous notice' }]);
  });
  show(provider({ formats: ['example', 'other'],
    importFormats: [{ id: 'example', label: 'Example', extensions: ['cad'] }, { id: 'other', label: 'Other', extensions: ['other'] }],
    options: { example: [{ key: 'name', label: 'Object name', type: 'string', default: 'Default' }] }, analyze,
  }));
  select([file('part.cad'), file('part.other')]);
  await screen.findByText('Previous notice');
  await screen.findByText('Other format notice');
  expect(screen.getByText('Example options')).toBeTruthy();
  expect(analyze.mock.calls.filter(([, formatId]) => formatId === 'example')).toHaveLength(1);
  expect(analyze.mock.calls.filter(([, formatId]) => formatId === 'other')).toHaveLength(1);

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  fireEvent.change(screen.getByLabelText('Object name'), { target: { value: 'Bra' } });
  await act(async () => { await vi.advanceTimersByTimeAsync(200); });
  fireEvent.change(screen.getByLabelText('Object name'), { target: { value: 'Bracket' } });
  await act(async () => { await vi.advanceTimersByTimeAsync(299); });
  expect(analyze).toHaveBeenCalledTimes(2);
  expect(screen.getByText('Previous notice')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Import files' }).hasAttribute('disabled')).toBe(false);

  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(analyze.mock.calls.filter(([, formatId]) => formatId === 'example')).toHaveLength(2);
  expect(analyze.mock.calls.filter(([, formatId]) => formatId === 'other')).toHaveLength(1);
  expect(analyze).toHaveBeenLastCalledWith(expect.anything(), 'example', { name: 'Bracket' });
  expect(screen.getByText('Previous notice')).toBeTruthy();
  expect(screen.getByText('Other format notice')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Import files' }).hasAttribute('disabled')).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: 'Import files' }));
  expect(vi.mocked(startImportBatch).mock.calls[0][0][0]).toMatchObject({
    input: { kind: 'custom', data: { name: 'Bracket' } }, optionsToPersist: JSON.stringify({ name: 'Bracket' }),
  });

  await act(async () => { finish([{ severity: 'error', text: 'Updated blocking notice', blocks: true }]); });
  expect(screen.queryByText('Previous notice')).toBeNull();
  expect(screen.getByText('Updated blocking notice')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Import files' }).hasAttribute('disabled')).toBe(true);
});
it('expands declared containers before detection and replaces the ZIP in the import input', async () => {
  const part = file('pack/part.cad'); const archive = file('pack.ZIP');
  const expand = vi.fn(async () => [part]);
  show(provider({ containers: ['zip'], expand })); select([archive]);
  await screen.findByLabelText('Object name');
  await waitFor(() => expect(screen.getByRole('button', { name: 'Import files' }).hasAttribute('disabled')).toBe(false));
  fireEvent.click(screen.getByRole('button', { name: 'Import files' }));
  expect(expand).toHaveBeenCalledWith([archive]);
  const input = vi.mocked(startImportBatch).mock.calls[0][0][0].input;
  expect(input).toMatchObject({ kind: 'custom', data: { files: [part] } });
  expect(screen.queryByText(/ZIP archives are only supported/)).toBeNull();
});
it('uses neutral ZIP refusal only without a container provider', async () => {
  show(); select([file('archive.zip')]);
  await screen.findByText(`archive.zip: ${zipImportMessage()}`);
  expect(zipImportMessage()).toBe('ZIP archives are only supported for SolidWorks/Parasolid/NX packs');
});
it('requires companion units and constructs the existing kinematics custom input', async () => {
  const geometry = file('part.cad'); const xml = file('part.plmxml', '<PLMXML/>');
  show(provider({ options: { example: [{ key: 'unitScale', label: 'Joint units', type: 'enum', default: 0, required: true, unsetValue: 0,
    when: { companion: 'plmxml' }, values: [{ value: 0, label: 'Select…' }, { value: 1000, label: 'Metres' }] }] },
    group: () => [{ files: [geometry], dependencies: [xml] }] }));
  select([geometry, xml]); await screen.findByRole('combobox', { name: /Joint units/ });
  expect(screen.getByRole('button', { name: 'Import files' }).hasAttribute('disabled')).toBe(true);
  fireEvent.mouseDown(screen.getByRole('combobox', { name: /Joint units/ })); fireEvent.click(screen.getByRole('option', { name: 'Metres' }));
  fireEvent.click(screen.getByRole('button', { name: 'Import files' }));
  await waitFor(() => expect(startImportBatch).toHaveBeenCalledOnce());
  expect(vi.mocked(startImportBatch).mock.calls[0][0][0].input).toEqual({ kind: 'custom', data: { files: [geometry], unitScale: 1000, kinematics: { xml: '<PLMXML/>', unitScale: 1000 } } });
});
it('captures drop handles synchronously and preserves nested paths', async () => {
  const part = file('part.sldprt');
  const root = { name: 'assembly', kind: 'directory', values: async function* () { yield { name: 'nested', kind: 'directory', values: async function* () { yield { name: part.name, kind: 'file', getFile: async () => part }; } }; } };
  const getAsFileSystemHandle = vi.fn(async () => root);
  const pending = captureImportDrop({ files: [], items: [{ getAsFileSystemHandle }] } as unknown as DataTransfer);
  expect(getAsFileSystemHandle).toHaveBeenCalledOnce();
  expect(await pending).toEqual([part]); expect(part.webkitRelativePath).toBe('assembly/nested/part.sldprt');
});

it.each([false, true])('keeps the original array grouping contract, async=%s', async asyncGroup => {
  const root = file('root.cad'), part = file('part.cad');
  const groups = [{ files: [root], dependencies: [part] }];
  const group = vi.fn<NonNullable<CadImportProvider['group']>>(() => asyncGroup ? Promise.resolve(groups) : groups);
  show(provider({ group })); select([part, root]);
  await screen.findByText('part.cad: Dependency');
  await waitFor(() => expect(screen.getByRole('button', { name: 'Import files' }).hasAttribute('disabled')).toBe(false));
  fireEvent.click(screen.getByRole('button', { name: 'Import files' }));
  await waitFor(() => expect(startImportBatch).toHaveBeenCalledOnce());
  expect(group).toHaveBeenCalledWith([part, root]);
  const jobs = vi.mocked(startImportBatch).mock.calls[0][0];
  expect(jobs).toHaveLength(1);
  expect(jobs[0].input).toMatchObject({ kind: 'custom', data: { files: [root, part] } });
});

it('awaits grouping and shows ignored rows and grouping notices beside analysis notices', async () => {
  const root = file('root.cad'), ignored = file('backup.cad');
  let finish!: (result: ImportGroupResult) => void;
  const group = vi.fn(() => new Promise<ImportGroupResult>(resolve => { finish = resolve; }));
  show(provider({ group, analyze: async () => [{ severity: 'info', text: 'Analysis notice' }] }));
  select([root, ignored]);
  await waitFor(() => expect(group).toHaveBeenCalledOnce());
  expect(screen.getByText('Detecting formats...')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Import files' }).hasAttribute('disabled')).toBe(true);
  await act(async () => finish({ groups: [{ files: [root], dependencies: [] }], ignored: [ignored],
    notices: [{ severity: 'warning', text: 'Grouping notice' }] }));
  await screen.findByText('backup.cad: ignored');
  expect(screen.getByText('Grouping notice')).toBeTruthy();
  await screen.findByText('Analysis notice');
  fireEvent.click(screen.getByRole('button', { name: 'Import files' }));
  await waitFor(() => expect(startImportBatch).toHaveBeenCalledOnce());
  expect(vi.mocked(startImportBatch).mock.calls[0][0]).toHaveLength(1);
});

it('honours blocking grouping notices and still displays notices with no jobs', async () => {
  const root = file('root.cad');
  const group = vi.fn<NonNullable<CadImportProvider['group']>>(async () => ({ groups: [{ files: [root], dependencies: [] }],
    notices: [{ severity: 'error', text: 'Grouping blocked', blocks: true }] }));
  show(provider({ group })); select([root]);
  await screen.findByText('Grouping blocked');
  expect(screen.getByRole('button', { name: 'Import files' }).hasAttribute('disabled')).toBe(true);
  group.mockResolvedValueOnce({ groups: [], ignored: [root], notices: [{ severity: 'info', text: 'Nothing to import' }] });
  select([root]);
  await screen.findByText('Nothing to import');
  expect(screen.getByText('root.cad: ignored')).toBeTruthy();
  expect(screen.queryByText('Grouping blocked')).toBeNull();
});

it('discards stale async groups and their notices when the selection changes', async () => {
  const old = file('old.cad'), current = file('current.cad');
  let finish!: (result: ImportGroupResult) => void;
  const group = vi.fn<NonNullable<CadImportProvider['group']>>(files => files.includes(old)
    ? new Promise<ImportGroupResult>(resolve => { finish = resolve; })
    : Promise.resolve([{ files: [current], dependencies: [] }]));
  show(provider({ group })); select([old]);
  await waitFor(() => expect(group).toHaveBeenCalledOnce());
  select([current]); await screen.findByText('current.cad: Ready');
  await act(async () => finish({ groups: [{ files: [old], dependencies: [] }], notices: [{ severity: 'error', text: 'Stale notice', blocks: true }] }));
  expect(screen.queryByText('old.cad: Ready')).toBeNull();
  expect(screen.queryByText('Stale notice')).toBeNull();
});

it('shows the project-folder picker only for the open CONNECT folder project', async () => {
  const backend = vi.spyOn(getProjectStore(), 'getBackend').mockReturnValue(null);
  const view = show();
  expect(screen.queryByRole('button', { name: 'From project folder…' })).toBeNull();
  const root = new FakeDir('Project'); root.seedText('part.cad', 'part');
  backend.mockReturnValue(new FolderBackend(root as unknown as FileSystemDirectoryHandle));
  view.rerender(<ImportFileTab viewer={viewer} options={{ isEditor: false, alignToFloor: true }} />);
  expect(screen.queryByRole('button', { name: 'From project folder…' })).toBeNull();
  const server = new InMemoryConnectServer();
  server.addFolder({ id: 'lpf_cad', projectId: 'p', name: 'Project', root });
  const connected = new FolderBackend(connectHandleFor(server, 'lpf_cad'));
  expect(connectImportProject(connected, 'hosted.example')).toBeNull();
  backend.mockReturnValue(connected);
  view.rerender(<ImportFileTab viewer={viewer} options={{ isEditor: false, alignToFloor: true }} />);
  fireEvent.click(screen.getByRole('button', { name: 'From project folder…' }));
  fireEvent.click(await screen.findByLabelText('part.cad'));
  fireEvent.click(screen.getByRole('button', { name: 'Choose selected files' }));
  expect(await screen.findByLabelText('Object name')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Import files' }));
  await waitFor(() => expect(startImportBatch).toHaveBeenCalledOnce());
  const input = vi.mocked(startImportBatch).mock.calls[0][0][0].input;
  expect(input.kind).toBe('custom');
  const files = input.kind === 'custom' ? (input.data as { files: File[] }).files : [];
  expect(connectSourceOf(files[0])).toMatchObject({ folderId: 'lpf_cad', relPath: 'part.cad' });
  // Detection may read a bounded header, but selection never materializes a whole source for upload.
});
