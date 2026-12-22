// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { commandRegistry, type CommandRegistry } from '../hmi/rv-command-registry';
import type { RVViewer } from '../rv-viewer';
import { ensureTestCommandsRegistered } from './test-commands-bootstrap';
import { loadTestCase } from './rv-test-case';
import { testRunClassOf } from './test-run-class';

const SERVICE_CEILING = 'signal';
const classes = ['read', 'edit', 'sim', 'signal', 'file', 'save', 'destructive'];
type State = 'running' | 'done' | 'failed' | 'cancelled';
interface Job { jobId: string; state: State; controller: AbortController; pages?: string[]; error?: string; startedAt: number }
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const invalid = (reason: string): never => { throw new Error(`invalid-args: ${reason}`); };

/** One store per installed service channel; seams keep protocol tests independent of a viewer. */
export function createServiceTests(viewer: RVViewer, options: {
  registry?: CommandRegistry; now?: () => number; pageSize?: number;
} = {}) {
  const registry = options.registry ?? commandRegistry;
  const now = options.now ?? Date.now;
  const pageSize = options.pageSize ?? 200_000;
  if (!Number.isInteger(pageSize) || pageSize < 2 || pageSize > 200_000) throw new Error('invalid-page-size');
  const jobs = new Map<string, Job>();
  const executed = new Set<string>();
  let active: Job | undefined;
  let disposed = false;
  const status = (id: string) => {
    const job = jobs.get(id);
    return job
      ? { jobId: id, state: job.state, ...(job.pages ? { pages: job.pages.length } : {}), ...(job.error ? { error: job.error } : {}) }
      : { jobId: id, state: 'unknown' };
  };
  const finish = (current: Job) => {
    if (active === current) active = undefined;
    let finished = [...jobs.values()].filter(job => job.state !== 'running').length;
    for (const [id, job] of jobs) {
      if (finished <= 8) break;
      if (job.state !== 'running') { jobs.delete(id); finished--; }
    }
  };
  return {
    async handle(input: unknown): Promise<unknown> {
      if (!object(input)) invalid('object required');
      const args = input as Record<string, unknown>;
      const action = args.action;
      if (!['start', 'status', 'report', 'cancel'].includes(action as string)) invalid('action');
      const allowed = action === 'start' ? ['action', 'runId', 'cases', 'filter', 'seed', 'resetBetween']
        : action === 'report' ? ['action', 'jobId', 'page'] : ['action', 'jobId'];
      if (Object.keys(args).some(key => !allowed.includes(key))) invalid('unknown key');
      const id = action === 'start' ? args.runId : args.jobId;
      if (typeof id !== 'string' || !/^[A-Za-z0-9-]{8,64}$/.test(id)) invalid('id');
      const jobId = id as string;
      if (disposed) throw new Error('service-disposed');
      if (action === 'start') {
        if (!Array.isArray(args.cases) || args.cases.length > 500 || !args.cases.every(object)) invalid('cases');
        if ('filter' in args && (typeof args.filter !== 'string' || args.filter.length > 200)) invalid('filter');
        if ('seed' in args && (typeof args.seed !== 'number' || !Number.isFinite(args.seed) || !Number.isInteger(args.seed))) invalid('seed');
        if ('resetBetween' in args && typeof args.resetBetween !== 'boolean') invalid('resetBetween');
        if (jobs.has(jobId)) return status(jobId);
        if (executed.has(jobId)) throw new Error('run-id-used');
        if (active?.state === 'running') throw new Error('run-active');
        // Reserve before importing: simultaneous starts cannot both pass the active check.
        const current: Job = { jobId, state: 'running', controller: new AbortController(), startedAt: now() };
        active = current;
        jobs.set(jobId, current);
        try {
          ensureTestCommandsRegistered(registry);
          const cases = (args.cases as unknown[]).map((value, index) => {
            const loaded = loadTestCase(value);
            if (!loaded.ok) return invalid(`case ${index}: ${loaded.errors[0].message}`);
            return loaded.testCase;
          });
          const { commandClassOf } = await import('../../plugins/mcp-bridge/rv-mcp-tool-class');
          const cls = testRunClassOf({ cases, resetBetween: args.resetBetween }, id => {
            const descriptor = registry.get(id);
            return descriptor ? commandClassOf(descriptor) : undefined;
          }, 'destructive');
          if (classes.indexOf(cls) > classes.indexOf(SERVICE_CEILING)) throw new Error(`class-above-service-ceiling: ${cls}`);
          if (disposed || current.controller.signal.aborted) {
            current.state = 'cancelled'; finish(current); return status(jobId);
          }
          void (async () => {
            try {
              executed.add(jobId);
              if (executed.size > 1000) executed.delete(executed.values().next().value!);
              const result = await registry.execute('test.run', {
                cases: args.cases, filter: args.filter, seed: args.seed, resetBetween: args.resetBetween,
              }, { viewer, origin: 'ui', signal: current.controller.signal });
              if (!result.ok) throw new Error(result.reason);
              const json = JSON.stringify(JSON.parse(JSON.stringify(result.value)));
              current.pages = [];
              for (let offset = 0; offset < json.length;) {
                let end = Math.min(offset + pageSize, json.length);
                const before = json.charCodeAt(end - 1), after = json.charCodeAt(end);
                if (before >= 0xD800 && before <= 0xDBFF && after >= 0xDC00 && after <= 0xDFFF) end--;
                current.pages.push(json.slice(offset, end));
                offset = end;
              }
              current.state = current.controller.signal.aborted ? 'cancelled' : 'done';
            } catch (error) {
              current.state = current.controller.signal.aborted ? 'cancelled' : 'failed';
              current.error = error instanceof Error ? error.message : String(error);
            } finally {
              finish(current);
            }
          })();
          return { jobId, state: 'running' };
        } catch (error) {
          jobs.delete(jobId);
          if (active === current) active = undefined;
          throw error;
        }
      }
      const job = jobs.get(jobId);
      if (action === 'report') {
        if (!Number.isInteger(args.page) || (args.page as number) < 0 || (args.page as number) > 100000) invalid('page');
        if (!job?.pages || (job.state !== 'done' && job.state !== 'cancelled')) throw new Error('report-not-ready');
        const page = args.page as number;
        if (!job.pages || page >= job.pages.length) invalid('page');
        return { jobId, page, pages: job.pages!.length, data: job.pages![page] };
      }
      if (action === 'cancel' && job?.jobId === jobId && job.state === 'running') job.controller.abort();
      return status(jobId);
    },
    dispose() { disposed = true; if (active?.state === 'running') active.controller.abort(); active = undefined; jobs.clear(); executed.clear(); },
  };
}
