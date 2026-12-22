// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { compileProjectDir, scriptRefsOf, outputRefOf } from './compile-project-scripts.mjs';

/** Dev only: manifests own the source list; compiler owns freshness and output. */
export function projectScriptsPlugin({ projectRoots = [], compile = compileProjectDir, debounceMs = 200 } = {}) {
  let server;
  let closed = false;
  const sources = new Map();
  const outputs = new Set();
  const states = new Map();
  const realPath = (file) => existsSync(file) ? realpathSync(file) : resolve(file);
  const canonical = (file) => {
    const path = realPath(file);
    return process.platform === 'win32' ? path.toLowerCase() : path;
  };
  function report(project, file, error) {
    const message = `[project-scripts] ${project} (${file}): ${error instanceof Error ? error.message : error}`;
    server.config.logger.error(message);
    server.ws.send({ type: 'error', err: { message, stack: '', plugin: 'rv-project-scripts', id: file } });
  }
  function discover() {
    sources.clear();
    outputs.clear();
    const dirs = new Map();
    const watchPaths = new Map();
    const addDir = (dir) => dirs.set(canonical(dir), realPath(dir));
    for (const root of projectRoots) {
      if (!existsSync(root)) continue;
      if (existsSync(join(root, 'project.json'))) addDir(root);
      else for (const entry of readdirSync(root)) {
        const dir = join(root, entry);
        // stat follows linked project directories (junctions / symbolic links).
        try {
          if (statSync(dir).isDirectory() && existsSync(join(dir, 'project.json'))) addDir(dir);
        } catch (error) { report(dir, join(dir, 'project.json'), error); }
      }
    }
    for (const dir of dirs.values()) {
      try {
        const refs = scriptRefsOf(JSON.parse(readFileSync(join(dir, 'project.json'), 'utf8')));
        for (const ref of refs) {
          const out = outputRefOf(ref);
          if (!out || out === ref) continue;
          const source = canonical(join(dir, ref));
          const sourcePath = realPath(join(dir, ref));
          watchPaths.set(source, sourcePath);
          // Keep in sync with the explicit watcher exclusions in vite.config.ts.
          if (/(?:^|\/)public\/(?:models\/)?library\//i.test(sourcePath.replace(/\\/g, '/')) ||
              /(?:^|\/)(?:dist(?:-[^/]*)?|\.runtime|\.smoke)\//i.test(sourcePath.replace(/\\/g, '/'))) {
            server.config.logger.warn(`[project-scripts] ${dir} (${ref}): source matches watcher ignored patterns; saves will not compile automatically`);
          }
          const projects = sources.get(source) ?? new Set();
          projects.add(dir);
          sources.set(source, projects);
          outputs.add(canonical(join(dir, out)));
        }
      } catch (error) { report(dir, join(dir, 'project.json'), error); }
    }
    server.watcher.add([...watchPaths.values()]);
  }
  async function run(project, state) {
    if (closed || state.running || !state.dirty) return;
    state.running = true;
    state.dirty = false;
    const force = state.force;
    state.force = false;
    const file = state.file;
    try {
      const result = await compile(project, { force });
      if (closed) return;
      const failures = result.results.filter((entry) => entry.status === 'failed' || entry.status === 'stale');
      if (result.status !== 'ok' || failures.length) {
        state.reloadPending = false;
        if (failures.length) for (const entry of failures) report(project, join(project, entry.ref), `reload blocked by ${entry.ref}: ${entry.reason ?? entry.status}`);
        else report(project, file, result.reason ?? result.status);
      } else {
        state.reloadPending ||= result.results.some((entry) => entry.status === 'built');
        if (!state.dirty && state.reloadPending) {
          server.ws.send({ type: 'full-reload' });
          state.reloadPending = false;
        }
      }
    } catch (error) {
      state.reloadPending = false;
      // Logging or the websocket itself may have failed; never reject void run().
      try { if (!closed) report(project, file, error); } catch { /* reporting unavailable */ }
    }
    finally {
      state.running = false;
      if (state.dirty && !closed) arm(project, state);
    }
  }
  function arm(project, state) {
    clearTimeout(state.timer);
    state.timer = setTimeout(() => { void run(project, state); }, debounceMs);
  }
  function changed(file) {
    if (closed) return;
    const key = canonical(file);
    if (outputs.has(key)) return;
    for (const project of sources.get(key) ?? []) {
      const projectKey = canonical(project);
      const state = states.get(projectKey) ?? { running: false, dirty: false, force: false, reloadPending: false };
      states.set(projectKey, state);
      state.file = realPath(file);
      if (state.running) state.force = true;
      state.dirty = true;
      if (!state.running) arm(project, state);
    }
  }
  function dispose() {
    closed = true;
    for (const state of states.values()) clearTimeout(state.timer);
    server.watcher.off('change', changed);
    server.watcher.off('add', changed);
    server.watcher.off('unlink', changed);
  }
  return {
    name: 'rv-project-scripts',
    apply: 'serve',
    enforce: 'pre',
    configureServer(devServer) {
      server = devServer;
      discover();
      server.watcher.on('change', changed);
      server.watcher.on('add', changed);
      server.watcher.on('unlink', changed);
      server.httpServer?.once('close', dispose);
    },
    handleHotUpdate(ctx) {
      const file = canonical(ctx.file);
      // Prevent Vite's default HMR from reloading before compilation, or on
      // compiler output events. Only a successful settled compile reloads.
      if (sources.has(file) || outputs.has(file)) return [];
    },
    closeBundle() { if (server) dispose(); },
  };
}
