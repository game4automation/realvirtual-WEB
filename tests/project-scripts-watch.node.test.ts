// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, realpathSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CompileProjectResult } from '../scripts/compile-project-scripts.mjs';
import { projectScriptsPlugin } from '../scripts/vite-plugin-project-scripts.mjs';

describe('project script dev watcher', () => {
  let root: string;
  let watcher: EventEmitter & { add: ReturnType<typeof vi.fn> };
  let close: EventEmitter;
  const built: CompileProjectResult = { status: 'ok', results: [{ ref: 'logic.ts', out: 'logic.js', status: 'built' }] };
  beforeEach(() => {
    vi.useFakeTimers();
    root = mkdtempSync(join(tmpdir(), 'rv-script-watch-'));
    watcher = Object.assign(new EventEmitter(), { add: vi.fn() });
    close = new EventEmitter();
    for (const name of ['a', 'b']) {
      mkdirSync(join(root, name));
      writeFileSync(join(root, name, 'project.json'), JSON.stringify({ documents: [{ scriptRef: 'logic.ts' }] }));
      writeFileSync(join(root, name, 'logic.ts'), 'export const value = 1;');
    }
  });
  afterEach(() => {
    close.emit('close');
    vi.useRealTimers();
    rmSync(root, { recursive: true, force: true });
  });
  function setup(compile = vi.fn<(dir: string, options?: { force?: boolean }) => Promise<CompileProjectResult>>().mockResolvedValue(built), projectRoots = [root]) {
    const send = vi.fn();
    const error = vi.fn();
    const warn = vi.fn();
    const plugin = projectScriptsPlugin({ projectRoots, compile });
    // Exercise Vite hooks directly without constructing a real server.
    (plugin.configureServer as Function)({ watcher, ws: { send }, config: { logger: { error, warn } }, httpServer: close });
    return { compile, send, error, warn, plugin };
  }
  it('debounces quick saves and compiles only the changed project', async () => {
    const { compile, send } = setup();
    watcher.emit('change', join(root, 'a/logic.ts'));
    await vi.advanceTimersByTimeAsync(100);
    watcher.emit('change', join(root, 'a/logic.ts'));
    await vi.advanceTimersByTimeAsync(199);
    expect(compile).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(compile).toHaveBeenCalledTimes(1);
    expect(compile.mock.calls[0][0]).toBe(realpathSync(join(root, 'a')));
    expect(watcher.add).toHaveBeenCalledWith(expect.arrayContaining([realpathSync(join(root, 'a/logic.ts'))]));
    expect(send).toHaveBeenCalledExactlyOnceWith({ type: 'full-reload' });
  });
  it('serializes saves during compilation into exactly one additional run', async () => {
    let finish!: (value: CompileProjectResult) => void;
    const compile = vi.fn<(dir: string) => Promise<CompileProjectResult>>()
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockResolvedValue(built);
    const { send } = setup(compile);
    watcher.emit('change', join(root, 'a/logic.ts'));
    await vi.advanceTimersByTimeAsync(200);
    watcher.emit('change', join(root, 'a/logic.ts'));
    watcher.emit('change', join(root, 'a/logic.ts'));
    await vi.advanceTimersByTimeAsync(1000);
    expect(compile).toHaveBeenCalledTimes(1);
    finish(built);
    await vi.advanceTimersByTimeAsync(0);
    expect(send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(compile).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledExactlyOnceWith({ type: 'full-reload' });
  });
  it('ignores outputs and files absent from scriptRef and suppresses premature HMR', async () => {
    const { compile, plugin } = setup();
    for (const file of ['logic.js', 'helper.ts', 'model.glb']) watcher.emit('change', join(root, 'a', file));
    await vi.advanceTimersByTimeAsync(500);
    expect(compile).not.toHaveBeenCalled();
    expect((plugin.handleHotUpdate as Function)({ file: join(root, 'a/logic.ts') })).toEqual([]);
    expect((plugin.handleHotUpdate as Function)({ file: join(root, 'a/logic.js') })).toEqual([]);
    expect((plugin.handleHotUpdate as Function)({ file: join(root, 'a/helper.ts') })).toBeUndefined();
  });
  it.each(['failed', 'stale', 'skipped', 'throw'] as const)('reports %s without reloading', async status => {
    const compile = vi.fn<(dir: string) => Promise<CompileProjectResult>>();
    if (status === 'throw') compile.mockRejectedValue(new Error('invalid syntax'));
    else compile.mockResolvedValue({ status, reason: 'invalid syntax', results: status === 'skipped' ? [] : [{ ref: 'logic.ts', status, reason: 'invalid syntax' }] });
    const { send, error } = setup(compile);
    watcher.emit('change', join(root, 'a/logic.ts'));
    await vi.advanceTimersByTimeAsync(200);
    expect(error).toHaveBeenCalledWith(expect.stringContaining('invalid syntax'));
    expect(error.mock.calls[0][0]).toContain('logic.ts');
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', err: expect.objectContaining({ plugin: 'rv-project-scripts' }) }));
    expect(send).not.toHaveBeenCalledWith({ type: 'full-reload' });
  });
  it('does not reload current output and cancels pending work on shutdown', async () => {
    const compile = vi.fn<(dir: string) => Promise<CompileProjectResult>>().mockResolvedValue({ status: 'ok', results: [{ ref: 'logic.ts', status: 'current' }] });
    const { send } = setup(compile);
    watcher.emit('change', join(root, 'a/logic.ts'));
    await vi.advanceTimersByTimeAsync(200);
    expect(send).not.toHaveBeenCalled();
    watcher.emit('change', join(root, 'a/logic.ts'));
    close.emit('close');
    await vi.advanceTimersByTimeAsync(500);
    expect(compile).toHaveBeenCalledTimes(1);
  });
  it('names the blocking ref even when another source triggered compilation', async () => {
    const compile = vi.fn<(dir: string) => Promise<CompileProjectResult>>().mockResolvedValue({
      status: 'failed', results: [{ ref: 'other.ts', status: 'failed', reason: 'syntax error' }],
    });
    const { send } = setup(compile);
    watcher.emit('change', join(root, 'a/logic.ts'));
    await vi.advanceTimersByTimeAsync(200);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', err: expect.objectContaining({
      message: expect.stringContaining('reload blocked by other.ts'), id: join(realpathSync(join(root, 'a')), 'other.ts'),
    }) }));
  });
  it('does not queue another run when the compiler writes its output', async () => {
    const compile = vi.fn<(dir: string) => Promise<CompileProjectResult>>().mockImplementation(async dir => {
      writeFileSync(join(dir, 'logic.js'), 'export const value = 1;');
      watcher.emit('change', join(dir, 'logic.js'));
      return built;
    });
    const { send } = setup(compile);
    watcher.emit('change', join(root, 'a/logic.ts'));
    await vi.advanceTimersByTimeAsync(1000);
    expect(compile).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledExactlyOnceWith({ type: 'full-reload' });
  });
  it('forces a queued rebuild when the first output appears newer than the saved source', async () => {
    let finish!: (value: CompileProjectResult) => void;
    const current: CompileProjectResult = { status: 'ok', results: [{ ref: 'logic.ts', status: 'current' }] };
    const compile = vi.fn<(dir: string, options?: { force?: boolean }) => Promise<CompileProjectResult>>()
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      // Models the stale mtime decision: without force the second run skips work.
      .mockImplementation(async (_dir, options) => options?.force ? built : current);
    const { send } = setup(compile);
    watcher.emit('change', join(root, 'a/logic.ts'));
    await vi.advanceTimersByTimeAsync(200);
    watcher.emit('change', join(root, 'a/logic.ts'));
    finish(built);
    await vi.advanceTimersByTimeAsync(0);
    expect(send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(compile.mock.calls[1][1]).toEqual({ force: true });
    expect(send).toHaveBeenCalledExactlyOnceWith({ type: 'full-reload' });
  });
  it('retains a pending reload when a settled follow-up reports current', async () => {
    let finish!: (value: CompileProjectResult) => void;
    const compile = vi.fn<(dir: string) => Promise<CompileProjectResult>>()
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockResolvedValue({ status: 'ok', results: [{ ref: 'logic.ts', status: 'current' }] });
    const { send } = setup(compile);
    watcher.emit('change', join(root, 'a/logic.ts'));
    await vi.advanceTimersByTimeAsync(200);
    watcher.emit('change', join(root, 'a/logic.ts'));
    finish(built);
    await vi.advanceTimersByTimeAsync(200);
    expect(send).toHaveBeenCalledExactlyOnceWith({ type: 'full-reload' });
  });
  it('discovers a root containing its own manifest', async () => {
    const { compile } = setup(undefined, [join(root, 'a')]);
    watcher.emit('change', join(root, 'a/logic.ts'));
    await vi.advanceTimersByTimeAsync(200);
    expect(compile).toHaveBeenCalledExactlyOnceWith(realpathSync(join(root, 'a')), { force: false });
  });
  it('discovers directory links and deduplicates their real project', async () => {
    symlinkSync(join(root, 'a'), join(root, 'linked-a'), process.platform === 'win32' ? 'junction' : 'dir');
    const { compile } = setup();
    watcher.emit('change', join(root, 'linked-a/logic.ts'));
    await vi.advanceTimersByTimeAsync(200);
    expect(compile).toHaveBeenCalledExactlyOnceWith(realpathSync(join(root, 'a')), { force: false });
  });
  it('drops queued work and reloads when closed during a compile', async () => {
    let finish!: (value: CompileProjectResult) => void;
    const compile = vi.fn<(dir: string) => Promise<CompileProjectResult>>()
      .mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const { send } = setup(compile);
    watcher.emit('change', join(root, 'a/logic.ts'));
    await vi.advanceTimersByTimeAsync(200);
    watcher.emit('change', join(root, 'a/logic.ts'));
    close.emit('close');
    finish(built);
    await vi.advanceTimersByTimeAsync(1000);
    expect(compile).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
  });
  it('warns about a scriptRef source under watcher exclusions', () => {
    const project = join(root, 'public/library/example');
    mkdirSync(project, { recursive: true });
    writeFileSync(join(project, 'project.json'), JSON.stringify({ documents: [{ scriptRef: 'logic.ts' }] }));
    writeFileSync(join(project, 'logic.ts'), 'export {};');
    const { warn } = setup(undefined, [project]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('logic.ts'));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('watcher ignored patterns'));
  });
  it('contains reporting failures from a rejected compiler', async () => {
    const compile = vi.fn<(dir: string) => Promise<CompileProjectResult>>().mockRejectedValue(new Error('compile failed'));
    const { error, send } = setup(compile);
    error.mockImplementation(() => { throw new Error('logger failed'); });
    watcher.emit('change', join(root, 'a/logic.ts'));
    await vi.advanceTimersByTimeAsync(500);
    expect(error).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
  });
});
