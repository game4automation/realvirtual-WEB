// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { useEffect, useRef, useState } from 'react';
import { Alert, Box, CircularProgress, Typography } from '@mui/material';
import type { ImportFileGroup } from '../../core/import/rv-import-provider';
import type { ImportNotice } from '../../core/import/rv-import-format-types';
import { listImportFormats } from '../../core/import/rv-import-format-list';
import type { ImportBatchJob } from './import-job-store';
import { ImportOptionsForm, hasMissingOptions, visibleOptionFields, type OptionData } from './import-options-form';
import { applyNoticeDefaults, groupCompanions, initialOptionData } from './import-file-options';

export type DetectedImportJob = ImportBatchJob & { formatId: string; group: ImportFileGroup };
type Analysis = { checking: boolean; analyzed: boolean; notices: readonly ImportNotice[] };
export function useImportFileSettings(jobs: readonly DetectedImportJob[], mode: 'editor' | 'planner', closeMeshesDefault = true, disabled = false) {
  const [values, setValues] = useState<Record<string, OptionData>>({});
  const [capabilities, setCapabilities] = useState<Record<string, string[]>>({});
  const [analyses, setAnalyses] = useState<Analysis[]>([]);
  const [readyJobs, setReadyJobs] = useState<readonly DetectedImportJob[]>([]);
  const currentValues = useRef<Record<string, OptionData>>({});
  const touched = useRef(new Map<string, Set<string>>());
  const reanalyze = useRef<(formatId: string) => void>(() => {});
  const formats = [...new Map(jobs.map(j => [j.formatId, j.provider])).entries()];
  const labels = new Map(listImportFormats().map(format => [format.id, format.label]));

  useEffect(() => {
    touched.current.clear();
    const defaulted = new Map<string, Set<string>>();
    currentValues.current = Object.fromEntries(new Map(jobs.map(j => [j.formatId,
      initialOptionData(j.provider, j.formatId, j.formatId === 'step' ? { closeMeshes: closeMeshesDefault } : {})])));
    setValues(currentValues.current);
    setAnalyses(jobs.map(j => ({ checking: Boolean(j.provider.analyze), analyzed: !j.provider.analyze, notices: [] })));
    setCapabilities({});
    setReadyJobs(jobs);
    let cancelled = false;
    const versions = jobs.map(() => 0);
    const timers = new Map<string, ReturnType<typeof setTimeout>>();

    function analyze(index: number) {
      const job = jobs[index];
      if (!job.provider.analyze) return;
      const version = ++versions[index];
      const data = currentValues.current[job.formatId];
      setAnalyses(prev => prev.map((analysis, i) => i === index ? { ...analysis, checking: true } : analysis));
      void Promise.resolve().then(() => {
        if (cancelled || versions[index] !== version) return [];
        return job.provider.analyze!(job.group, job.formatId, data);
      }).catch((): readonly ImportNotice[] => []).then(notices => {
        if (cancelled || versions[index] !== version) return;
        setAnalyses(prev => prev.map((analysis, i) => i === index ? { checking: false, analyzed: true, notices } : analysis));
        if (!notices.some(n => n.setDefault)) return;
        const applied = defaulted.get(job.formatId) ?? new Set<string>();
        const defaults = notices.filter(n => n.setDefault && !applied.has(n.setDefault.key));
        defaults.forEach(n => applied.add(n.setDefault!.key));
        defaulted.set(job.formatId, applied);
        const latest = currentValues.current[job.formatId] ?? {};
        const next = applyNoticeDefaults(job.provider, job.formatId, latest, defaults, touched.current.get(job.formatId) ?? new Set());
        if (JSON.stringify(latest) !== JSON.stringify(next)) {
          currentValues.current = { ...currentValues.current, [job.formatId]: next };
          setValues(currentValues.current);
          schedule(job.formatId);
        }
      });
    }

    function schedule(formatId: string) {
      if (!jobs.some(job => job.formatId === formatId && job.provider.analyze)) return;
      clearTimeout(timers.get(formatId));
      // Discard older results as soon as the options change, including during the debounce.
      jobs.forEach((job, index) => { if (job.formatId === formatId) versions[index]++; });
      timers.set(formatId, setTimeout(() => {
        timers.delete(formatId);
        jobs.forEach((job, index) => { if (job.formatId === formatId) analyze(index); });
      }, 300));
    }

    reanalyze.current = schedule;
    jobs.forEach((_, index) => analyze(index));
    for (const provider of new Set(jobs.map(j => j.provider))) {
      void Promise.resolve().then(() => provider.hasCapability?.('connect-convert') ?? false)
        .catch(() => false).then(available => {
          if (!cancelled) setCapabilities(prev => ({ ...prev, [provider.id]: available ? ['connect-convert'] : [] }));
        });
    }
    return () => {
      cancelled = true;
      timers.forEach(timer => clearTimeout(timer));
      reanalyze.current = () => {};
    };
  }, [jobs, closeMeshesDefault]);

  const change = (formatId: string, data: OptionData, key: string) => {
    if (readyJobs !== jobs) return;
    const changed = touched.current.get(formatId) ?? new Set<string>();
    changed.add(key); touched.current.set(formatId, changed);
    const provider = formats.find(([id]) => id === formatId)?.[1];
    currentValues.current = { ...currentValues.current, [formatId]: provider?.prepareOptions?.(data, key) ?? data };
    setValues(currentValues.current);
    reanalyze.current(formatId);
  };
  const blocked = readyJobs !== jobs || analyses.some(a => !a.analyzed || a.notices.some(n => n.blocks)) || jobs.some(job => {
    if (job.provider.availability() !== 'ready') return true;
    const fields = visibleOptionFields(job.provider.options?.[job.formatId] ?? [], values[job.formatId] ?? {}, groupCompanions(job.group), capabilities[job.provider.id] ?? [], mode);
    return hasMissingOptions(fields, values[job.formatId] ?? {});
  });
  // Publish the form only after its values have been initialized for this selection.
  const forms = readyJobs !== jobs ? [] : formats.map(([id, provider]) => {
    const fields = provider.options?.[id];
    if (!fields?.length) return null;
    const companions = jobs.filter(j => j.formatId === id).flatMap(j => groupCompanions(j.group));
    if (!visibleOptionFields(fields, values[id] ?? {}, companions, capabilities[provider.id] ?? [], mode).length) return null;
    return <Box key={id} sx={{ border: 1, borderColor: 'divider', borderRadius: 1, p: 1.25 }}>
      <Typography variant="overline" color="text.secondary">{labels.get(id) ?? id} options</Typography>
      <ImportOptionsForm fields={fields} values={values[id] ?? {}} companions={companions}
        capabilities={capabilities[provider.id] ?? []} mode={mode} disabled={disabled} onChange={(data, key) => change(id, data, key)} />
    </Box>;
  });
  const notices = jobs.map((job, index) => {
    const analysis = analyses[index];
    if (!analysis?.checking && !analysis?.notices.length) return null;
    return <Box key={index} sx={{ display: 'grid', gap: 0.5 }}>
      <Typography variant="caption">{job.group.files.map(f => f.webkitRelativePath || f.name).join(', ')}</Typography>
      {analysis?.checking && <Typography variant="caption"><CircularProgress size={10} /> Checking…</Typography>}
      {analysis?.notices.map((notice, i) => <Alert key={i} severity={notice.severity}>{notice.text}</Alert>)}
    </Box>;
  });
  return { values, blocked, forms, notices };
}
