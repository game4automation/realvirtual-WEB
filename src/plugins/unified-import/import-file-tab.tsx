// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Alert, Box, Button, Typography } from '@mui/material';
import type { RVViewer } from '../../core/rv-viewer';
import { importProviderRegistry, type CadImportProvider, type ImportProviderInput } from '../../core/import/rv-import-provider';
import { detectImportFile, resolveDetection } from '../../core/import/rv-import-detect';
import { dismissImportOutcome, startImportBatch, useImportJob, type StartImportOptions } from './import-job-store';
import { ImportSupportedList } from './import-supported-list';
import { captureImportDrop } from './import-file-drop';
import { expandImportContainers, zipImportMessage } from './import-file-options';
import { useImportFileSettings, type DetectedImportJob } from './use-import-file-settings';
import type { ImportNotice } from '../../core/import/rv-import-format-types';
import { getProjectStore } from '../../core/project/project-store';
import { connectImportProject } from '../../core/project/connect/connect-import-files';
import ImportProjectFolderPicker from './import-project-folder-picker';
import { dropIsSessionDocument, loadDroppedSessionDocument } from './session-drop-rule';

export { captureImportDrop } from './import-file-drop';
export { zipImportMessage } from './import-file-options';

type Row = { file: File; message: string; formatId?: string; provider?: CadImportProvider };
type DisplayRow = { row: Row; jobIndex: number; groupEnd: boolean; dependency: boolean };
export default function ImportFileTab({ viewer, options }: {
  viewer: RVViewer; options: StartImportOptions; hasXtTab?: boolean;
}) {
  const projectStore = getProjectStore();
  useSyncExternalStore(projectStore.subscribe, projectStore.getSnapshot, projectStore.getSnapshot);
  const project = connectImportProject(projectStore.getBackend());
  const [pickerProject, setPickerProject] = useState<typeof project>(null);
  const [rows, setRows] = useState<Row[]>([]);
  const [jobs, setJobs] = useState<DetectedImportJob[]>([]);
  const [error, setError] = useState('');
  const [groupNotices, setGroupNotices] = useState<ImportNotice[]>([]);
  const [scrollTop, setScrollTop] = useState(0);
  const [rowHeights, setRowHeights] = useState<Record<number, number>>({});
  const [detecting, setDetecting] = useState(false);
  const sequence = useRef(0);
  const filesRef = useRef<HTMLInputElement>(null);
  const folderRef = useRef<HTMLInputElement>(null);
  const job = useImportJob();
  const busy = job.status === 'running';
  const settings = useImportFileSettings(jobs, options.isEditor ? 'editor' : 'planner', options.closeMeshes ?? true, busy);
  useEffect(() => () => { sequence.current++; }, []);
  async function select(files: File[]) {
    const version = ++sequence.current;
    setDetecting(true); setError(''); setRows([]); setJobs([]); setGroupNotices([]); setRowHeights({}); dismissImportOutcome();
    try {
      files = await expandImportContainers(files, async owner => {
        if (!owner.startsWith('provider:')) await viewer.features.ensure(owner, 'command:import.open');
      });
      const next: Row[] = [];
      for (const file of files) {
        if (/\.zip$/i.test(file.name)) {
          const supported = importProviderRegistry.list().some(p => p.containers?.includes('zip'));
          next.push({ file, message: supported ? 'Archive could not be expanded' : zipImportMessage() }); continue;
        }
        const detection = await resolveDetection(viewer, await detectImportFile(file), file);
        if (detection.kind !== 'format') {
          next.push({ file, message: detection.kind === 'refused' ? detection.refusal : detection.kind === 'unknown' ? detection.reason ?? 'Not supported' : 'Format is ambiguous' });
          continue;
        }
        if (!detection.owner.startsWith('provider:')) await viewer.features.ensure(detection.owner, 'command:import.open');
        const provider = importProviderRegistry.list().find(p => (p.formats ?? p.importFormats?.map(f => f.id))?.includes(detection.formatId));
        next.push({ file, provider, formatId: detection.formatId, message: !provider ? 'Import provider unavailable' : provider.availability() === 'ready' ? 'Ready' : provider.setupHint ?? 'Import provider needs setup' });
      }
      const queued: DetectedImportJob[] = [];
      const consumed = new Set<File>();
      const primary = new Set<File>();
      const notices: ImportNotice[] = [];
      const ignored = new Set<File>();
      for (const provider of new Set(next.flatMap(r => r.provider ? [r.provider] : []))) {
        const owned = next.filter(r => r.provider === provider).map(r => r.file);
        // Expansion also prepares content-based classification before synchronous grouping.
        const prepared = provider.expand ? await provider.expand(files) : files;
        const result = await (provider.group?.(prepared) ?? owned.map(file => ({ files: [file], dependencies: [] })));
        if (version !== sequence.current) return;
        const groups = Array.isArray(result) ? result : result.groups;
        if (!Array.isArray(result)) {
          result.ignored?.forEach(file => ignored.add(file));
          notices.push(...(result.notices ?? []));
        }
        for (const group of groups) {
          if (!group.files.some(f => owned.includes(f))) continue;
          for (const main of group.files) {
            if (primary.has(main)) throw new Error(`Duplicate import job: ${main.name}`);
            primary.add(main);
          }
          const all = [...group.files, ...group.dependencies];
          all.forEach(f => consumed.add(f));
          const formatId = next.find(r => group.files.includes(r.file) && r.formatId)?.formatId;
          if (!formatId) continue;
          queued.push({ viewer, provider, formatId, group, input: { kind: 'files', files: all }, opts: options, useCommand: true });
        }
      }
      for (const row of next) if (!row.provider && consumed.has(row.file)) row.message = 'Dependency';
      for (const row of next) if (ignored.has(row.file) && !consumed.has(row.file)) row.message = 'ignored';
      if (version === sequence.current) { setRows(next); setJobs(queued); setGroupNotices(notices); }
    } catch (e) { if (version === sequence.current) setError(String(e)); }
    finally { if (version === sequence.current) setDetecting(false); }
  }
  async function run() {
    if (busy || detecting || settings.blocked || groupNotices.some(n => n.blocks) || !jobs.length) return;
    try {
      const prepared: DetectedImportJob[] = [];
      for (const queued of jobs) {
        const files = queued.input.kind === 'files' ? queued.input.files : [];
        const formatId = queued.formatId;
        const data = formatId && queued.provider.options?.[formatId]?.length ? settings.values[formatId] : null;
        let input: ImportProviderInput = data ? { kind: 'custom', data: { ...data, files } } : queued.input;
        const xml = files.find(f => /\.plmxml$/i.test(f.name));
        if (xml && data) input = { kind: 'custom', data: { ...data, files: files.filter(f => f !== xml), kinematics: { xml: await xml.text(), unitScale: data.unitScale } } };
        const locked = Boolean((data?.options as { lockedReference?: boolean } | undefined)?.lockedReference);
        const closeMeshes = queued.provider.options?.[formatId]?.some(field => field.key === 'closeMeshes') && data?.closeMeshes === true;
        prepared.push({ ...queued, input, ...(data ? { optionsToPersist: JSON.stringify(data) } : {}),
          opts: { ...options, closeMeshes: Boolean(closeMeshes), locked: !options.isEditor && locked } });
      }
      startImportBatch(prepared);
    } catch (e) { setError(String(e)); }
  }
  const grouped = new Set<File>();
  const rowByFile = new Map(rows.map(row => [row.file, row]));
  const displayRows: DisplayRow[] = jobs.flatMap((queued, jobIndex) => {
    const files = [...queued.group.files, ...queued.group.dependencies];
    return files.map((file, i) => {
      grouped.add(file);
      return { row: rowByFile.get(file) ?? { file, message: 'Dependency' }, jobIndex,
        groupEnd: i === files.length - 1, dependency: !queued.group.files.includes(file) };
    });
  });
  displayRows.push(...rows.filter(r => !grouped.has(r.file)).map(row => ({ row, jobIndex: -1, groupEnd: false, dependency: false })));
  const virtual = displayRows.length > 200;
  const offsets = [0];
  displayRows.forEach((_, i) => offsets.push(offsets[i] + (rowHeights[i] ?? 32)));
  const rowAt = (top: number) => {
    const next = offsets.findIndex(offset => offset > top);
    return next < 0 ? displayRows.length : Math.max(0, next - 1);
  };
  const first = virtual ? Math.max(0, rowAt(scrollTop) - 4) : 0;
  const last = virtual ? Math.min(displayRows.length, rowAt(scrollTop + 320) + 5) : displayRows.length;
  return <Box sx={{ display: 'grid', gap: 1, py: 1 }}>
    <Box onDragOver={e => e.preventDefault()} onDrop={e => {
      e.preventDefault(); if (busy) return;
      const pending = captureImportDrop(e.dataTransfer);
      // plan-2852 P1b B: on a session-only page one realvirtual document GLB replaces the model (session.loadGlb); a plain GLB stays Add CAD.
      void pending.then(async files => (await dropIsSessionDocument(files) ? loadDroppedSessionDocument(files[0]) : select(files))).catch(e => setError(String(e)));
    }}>
      <Typography>Drop files or folders here</Typography>
      <Button disabled={busy || detecting} onClick={() => filesRef.current?.click()}>Choose files...</Button>
      <Button disabled={busy || detecting} onClick={() => folderRef.current?.click()}>Choose folder...</Button>
    </Box>
    {project && <Button disabled={busy || detecting} onClick={() => setPickerProject(project)}>From project folder…</Button>}
    {pickerProject && <ImportProjectFolderPicker project={pickerProject} onSelect={files => { void select(files); }} onClose={() => setPickerProject(null)} />}
    <input hidden ref={filesRef} type="file" multiple onChange={e => { void select(Array.from(e.target.files ?? [])); e.target.value = ''; }} />
    <input hidden ref={el => { folderRef.current = el; el?.setAttribute('webkitdirectory', ''); }} type="file" multiple onChange={e => { void select(Array.from(e.target.files ?? [])); e.target.value = ''; }} />
    {detecting && <Typography>Detecting formats...</Typography>}
    <Box sx={{ maxHeight: 320, overflowY: 'auto' }} onScroll={e => setScrollTop(e.currentTarget.scrollTop)}>
    {virtual && <Box sx={{ height: offsets[first] }} />}
    {displayRows.slice(first, last).map(({ row: r, jobIndex: index, groupEnd, dependency }, i) => <Box key={`${index}:${first + i}`} ref={(element: HTMLDivElement | null) => {
      const height = element?.getBoundingClientRect().height;
      if (virtual && height && rowHeights[first + i] !== height) setRowHeights(prev => ({ ...prev, [first + i]: height }));
    }}>
      <Typography sx={{ height: virtual ? 32 : undefined }} noWrap>
        {r.file.webkitRelativePath || r.file.name}: {(() => {
          const result = index >= 0 ? job.batch?.results[index] : null;
          return result?.kind ?? (busy && job.batch?.index === index + 1 ? 'Importing' : dependency ? 'Dependency' : r.message);
        })()}
      </Typography>
      {groupEnd && settings.notices[index]}
    </Box>)}
    {virtual && <Box sx={{ height: offsets[displayRows.length] - offsets[last] }} />}
    </Box>
    {groupNotices.map((notice, i) => <Alert key={i} severity={notice.severity}>{notice.text}</Alert>)}
    {settings.forms}
    {error && <Alert severity="error">{error}</Alert>}
    <Button disabled={busy || detecting || settings.blocked || groupNotices.some(n => n.blocks) || !jobs.length} onClick={() => { void run(); }}>Import files</Button>
    <ImportSupportedList />
  </Box>;
}
