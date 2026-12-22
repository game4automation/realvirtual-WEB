// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

// Plans 2786 F3 / 2791 D15. Run on a quiet GPU machine, one checkout at a time.
// node scripts/perf-adaptive-quality.mjs --blocks baseline --out out/main
// node scripts/perf-adaptive-quality.mjs --blocks levels,cap,gputimer,negative --out out/adaptive
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { cpus, hostname } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs, stripVTControlCharacters } from 'node:util';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const VIEWPORT = { width: 1440, height: 900 };
const VARIANTS = {
  baseline: [{ name: 'baseline' }],
  levels: [0, 1, 2].map(level => ({ name: 'level-' + level, level })),
  cap: [0, 3].map(level => ({ name: 'level-' + level, level })),
  gputimer: [{ name: 'off', enabled: false }, { name: 'on', enabled: true }],
  negative: [{ name: 'off', enabled: false }, { name: 'on', enabled: true }],
};

function options() {
  const { values } = parseArgs({ options: {
    blocks: { type: 'string', default: Object.keys(VARIANTS).join(',') },
    out: { type: 'string' }, port: { type: 'string', default: '5791' },
    runs: { type: 'string', default: '3' }, duration: { type: 'string', default: '60' },
    warmup: { type: 'string', default: '20' },
  } });
  if (!values.out?.trim()) throw new Error('Specify --out <directory>');
  const blocks = values.blocks.split(',').map(s => s.trim());
  if (blocks.some(b => !Object.hasOwn(VARIANTS, b)) || new Set(blocks).size !== blocks.length) {
    throw new Error('Choose unique --blocks from ' + Object.keys(VARIANTS).join(','));
  }
  const integer = (key, min, max) => {
    const n = Number(values[key]);
    if (!values[key].trim() || !Number.isSafeInteger(n) || n < min || n > max) {
      throw new Error(`--${key} must be an integer in [${min}, ${max}]`);
    }
    return n;
  };
  const port = integer('port', 1, 65535);
  if (port === 9333 || port === 5173) throw new Error('Choose a dedicated Vite port (default 5791)');
  return { blocks, out: values.out, port, runs: integer('runs', 1, Number.MAX_SAFE_INTEGER),
    duration: integer('duration', 10, 120), warmup: integer('warmup', 0, 2147483) };
}

async function target(origin) {
  const path = join(ROOT, '../realvirtual-WebViewer-Private~/projects/Development/project.json');
  const manifest = JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
  const rows = manifest?.documents?.filter(d => d?.path === 'pallet-unload/loaded-pallets-source.glb');
  if (manifest?.kind !== 'internal' || rows?.length !== 1 ||
      ![manifest.id, rows[0].id].every(id => typeof id === 'string' && id.trim())) {
    throw new Error(`Expected one loaded-pallets-source document and stable IDs in ${path}`);
  }
  const project = manifest.id, doc = rows[0].id;
  // An isolated browser has no linked folders. Use Vite's read-only project root.
  const query = new URLSearchParams({ project, doc, projectUrl: '/private-assets/Development/', consent: 'decline' });
  return { project, doc, path: rows[0].path, url: `${origin}/?${query}` };
}

function startVite(port, origin) {
  // dev-internal.mjs sets RV_AUDIENCE but does not forward port arguments.
  const child = spawn(process.execPath, [join(ROOT, 'node_modules/vite/bin/vite.js'),
    '--host', '127.0.0.1', '--port', String(port), '--strictPort'], {
    cwd: ROOT, env: { ...process.env, RV_AUDIENCE: 'dev', RV_VITE_OPEN: '0', HTTPS: '' },
    windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '', error, stopping = false;
  const append = data => { log = (log + data).slice(-8000); };
  child.stdout.on('data', append);
  child.stderr.on('data', append);
  child.on('error', e => { error = e; });
  const alive = () => child.pid && child.exitCode === null && child.signalCode === null;
  function stop() {
    if (stopping || !alive()) return;
    stopping = true;
    if (process.platform === 'win32') {
      const result = spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
      if (result.status === 0) return;
      console.error('Could not stop the Vite tree:', result.error ?? result.stderr?.toString());
      process.exitCode = 1;
    }
    child.kill('SIGTERM');
  }
  async function ready() {
    const limit = Date.now() + 120_000;
    while (Date.now() < limit && alive() && !error) {
      // Wait for this child's URL before probing, even if another server owns the port.
      if (stripVTControlCharacters(log).includes(origin + '/')) {
        const response = await fetch(origin, { signal: AbortSignal.timeout(5000) });
        await response.body?.cancel();
        if (response.ok && alive()) return;
      }
      await sleep(250);
    }
    throw error ?? new Error(`Vite failed to start at ${origin}\n${log}`);
  }
  return { ready, stop };
}

async function launch() {
  if (!process.env.PLAYWRIGHT_BROWSERS_PATH && existsSync('C:\\ms-playwright')) {
    process.env.PLAYWRIGHT_BROWSERS_PATH = 'C:\\ms-playwright';
  }
  const { chromium } = await import('playwright');
  const args = ['--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding'];
  try {
    return { browser: await chromium.launch({ headless: false, args }), headless: false };
  } catch (error) {
    console.error('Headed Chromium unavailable, trying full headless Chromium.', error.message.split('\n')[0]);
    const browser = await chromium.launch({ headless: true, channel: 'chromium',
      args: [...args, '--use-angle=d3d11', '--enable-gpu', '--ignore-gpu-blocklist'] });
    return { browser, headless: true };
  }
}

// This handle stays in the page for one variant. Only the internal test hook is global.
async function prepare({ model, camera, block, variant, warmup }) {
  const viewer = window.viewer;
  await viewer.whenSceneReady();
  await viewer.whenDocumentOpened();
  const identity = viewer.currentDocumentIdentity;
  if (identity?.projectId !== model.project || identity.documentId !== model.doc) {
    throw new Error('Unexpected document ' + JSON.stringify(identity));
  }
  const gl = viewer.isWebGPU ? null : viewer.renderer.getContext();
  const debug = gl?.getExtension('WEBGL_debug_renderer_info');
  const gpu = debug ? gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) : viewer.getGPUInfo()?.active.renderer;
  if (!gpu || /swiftshader|llvmpipe|softpipe|software|basic render|\bwarp\b|^unknown$|^WebKit WebGL$/i.test(gpu)
      || viewer.getGPUAnalysis()?.tier === 'software') {
    throw new Error(`Hardware GPU required, software or unidentified renderer: ${gpu ?? 'unknown'}`);
  }
  const { commandRegistry } = await import('/src/core/hmi/rv-command-registry.ts');
  async function command(id, args = {}) {
    const result = await commandRegistry.execute(id, args, { viewer, origin: 'ui' });
    if (!result.ok) throw new Error(`${id} (${result.kind}): ${result.reason}`);
    return result.value;
  }
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  const storage = () => localStorage.getItem('rv-visual-settings');
  const setId = 'visual.adaptiveQuality.set';
  const adaptive = !!commandRegistry.get(setId);
  if (!adaptive && block !== 'baseline') throw new Error('Missing ' + setId);
  const setEnabled = enabled => command(setId, { enabled });
  const status = () => adaptive ? command('visual.adaptiveQuality.status') : null;
  const benchmark = block === 'baseline' || block === 'levels' || block === 'cap';
  if (benchmark) await commandRegistry.preload(['sim.renderBenchmark'], viewer);
  await command('sim.playPause', { paused: true });
  const preset = await command('view.visualPreset', { name: 'Default', source: 'shipped' });
  const before = storage();
  if (before === null) throw new Error('Default preset did not persist rv-visual-settings');
  if (adaptive) await setEnabled(false);
  while (viewer.isCameraAnimating) await delay(50);
  const pose = camera ?? await command('camera.getPose');
  await command('camera.setPose', { ...pose, duration: 0 });
  if (variant.level !== undefined) {
    globalThis.__rvAdaptiveQualityTest = { holdLevel: variant.level };
  }
  const play = await command('sim.playPause', { paused: false });
  if (play.paused) throw new Error('Simulation still paused: ' + JSON.stringify(play.reasons));
  if (block === 'gputimer' && variant.enabled) {
    globalThis.__rvAdaptiveQualityTest = { loadMs: 0 };
    await setEnabled(true);
  }
  await delay(warmup * 1000);
  if (block === 'gputimer') {
    // Let the boot-time 10 s lease expire, or wait for the ladder's first read.
    const limit = performance.now() + 12_000;
    while (!!viewer.loop.renderTiming !== variant.enabled && performance.now() < limit) await delay(100);
    if (!!viewer.loop.renderTiming !== variant.enabled) throw new Error('Unexpected render timing lease');
  }
  const info = { identity, gpu, backend: viewer.rendererKind, dpr: viewer.renderer.getPixelRatio(),
    canvas: [viewer.renderer.domElement.width, viewer.renderer.domElement.height],
    preset, camera: pose, adaptive, status: await status() };
  if (variant.level > 0 && info.status?.level !== variant.level) {
    throw new Error(`Expected adaptive quality level ${variant.level} after warm-up, got ${info.status?.level ?? 'unknown'}`);
  }
  async function finish() {
    const measured = storage();
    if (block !== 'baseline') {
      delete globalThis.__rvAdaptiveQualityTest;
      await setEnabled(false);
      await command('sim.playPause', { paused: true });
    }
    const after = storage();
    return { before, measured, after, byteEqual: before === measured && before === after, status: await status() };
  }
  return { viewer, command, status, setEnabled, delay, info, finish, benchmark, block, variant };
}

// The benchmark owns the time window. Read its recorder synchronously after preloaded dispatch,
// then drain the ring before it wraps. The deadline can exclude a final late frame.
async function measure(session, durationS) {
  const { viewer, command, status, setEnabled, delay, benchmark, block, variant } = session;
  const { loop } = viewer;
  const control = block === 'negative';
  const timer = block === 'gputimer';
  const cameraBefore = await command('camera.getPose');
  const statusBefore = await status();
  const getPasses = () => {
    const { reflection, ao } = viewer.getRendererInfo().frame;
    return { reflectionEnabled: viewer.reflectionEnabled, aoMode: viewer.aoMode,
      mirrorCalls: reflection.calls, aoCalls: ao.calls };
  };
  const passesBefore = getPasses();
  const running = () => !document.hidden && loop.isRunning && !loop.isPaused && loop.integrationEnabled;
  if (!running()) throw new Error('Expected a visible page with a running simulation');
  const samples = [];
  let timing, cursor, overrun = false;
  function drain() {
    const { seq, cpu } = timing.readRing();
    if (seq < cursor || seq - cursor > cpu.length) { overrun = true; return; }
    while (cursor < seq) samples.push(cpu[++cursor % cpu.length]);
  }
  const observations = [];
  let firstRiseMs = null;
  let frames = 0, raf, interval, interrupted = false, leaseMismatch = false;
  function frame() {
    frames++;
    if (!running()) interrupted = true;
    if (timer && (!!loop.renderTiming !== variant.enabled || loop.renderTiming?.benchmark)) leaseMismatch = true;
    raf = requestAnimationFrame(frame);
  }
  if (control) {
    if (variant.enabled) await setEnabled(true);
    globalThis.__rvAdaptiveQualityTest = { loadMs: 40 };
  }
  const simStart = viewer.simTime;
  const start = performance.now();
  raf = requestAnimationFrame(frame);
  let result = null;
  try {
    if (benchmark) {
      const pending = command('sim.renderBenchmark', { durationS });
      timing = loop.renderTiming;
      if (!timing?.benchmark) {
        await pending;
        throw new Error('Could not align render samples with benchmark start');
      }
      cursor = timing.readRing().seq;
      interval = setInterval(drain, 1000);
      result = await pending;
      drain();
    } else if (control) {
      do {
        const state = await status();
        const ms = performance.now() - start;
        observations.push({ ms, status: state, passes: getPasses() });
        if (firstRiseMs === null && state.level >= 1) firstRiseMs = ms;
        if (ms >= durationS * 1000) break;
        await delay(Math.min(firstRiseMs === null && variant.enabled ? 50 : 250, durationS * 1000 - ms));
      } while (true);
    } else {
      // No clockStatus, benchmark or sample reader here. All three would start timing.
      await delay(durationS * 1000);
    }
  } finally {
    cancelAnimationFrame(raf);
    clearInterval(interval);
    if (control) delete globalThis.__rvAdaptiveQualityTest;
  }
  const elapsedS = (performance.now() - start) / 1000;
  const realtimeFactor = viewer.simLoad.realtimeFactor;
  const simEnd = viewer.simTime;
  const passesAfter = getPasses();
  if (interrupted || !running() || !frames || !(simEnd > simStart) || !Number.isFinite(realtimeFactor)) {
    throw new Error('Invalid run: hidden page, missing frames or interrupted simulation');
  }
  if (leaseMismatch || (timer && !!loop.renderTiming !== variant.enabled)) {
    throw new Error('Render timing changed during GPU timer comparison');
  }
  let renderCpuMs = null;
  if (result) {
    if (!result.frames || result.cpuMs.samples !== result.frames || !Number.isFinite(result.cpuMs.p95) ||
        !result.env.simRunning || result.env.preset !== 'Default') {
      throw new Error('Invalid benchmark: ' + JSON.stringify(result));
    }
    if (overrun || samples.length < result.frames) throw new Error('Lost render CPU samples');
    renderCpuMs = 0;
    for (let i = 0; i < result.frames; i++) renderCpuMs += samples[i];
  }
  const statusAfter = await status();
  const cameraAfter = await command('camera.getPose');
  const pose = session.info.camera;
  // Camera commands report Unity millimetres. Allow sub-millimetre roundoff.
  const cameraStable = [cameraBefore, cameraAfter].every(c => c.projection === pose.projection &&
    Math.abs(c.fov - pose.fov) < 0.001 && Math.abs((c.orthoHeight ?? 0) - (pose.orthoHeight ?? 0)) < 0.1 &&
    ['position', 'target'].every(key => pose[key].every((v, i) => Math.abs(v - c[key][i]) < 0.1)));
  const row = { durationS, elapsedS, simStart, simEnd, realtimeFactor, rafFrames: frames, fps: frames / elapsedS,
    cameraBefore, cameraAfter, cameraStable, statusBefore, statusAfter, passesBefore, passesAfter, benchmark: result,
    cpuP95Ms: result?.cpuMs.p95 ?? null, gpuP95Ms: result?.gpuMs.p95 ?? null,
    renderCpuMs, renderMsPerSecond: result ? renderCpuMs / durationS : null };
  if (timer) {
    row.timingActive = !!loop.renderTiming;
    row.gpuTimer = variant.enabled ? loop.renderTiming?.readRing().gpuTimer : 'off';
  }
  if (control) {
    const passesActive = passesBefore.mirrorCalls > 0 && passesBefore.aoCalls > 0;
    const unchanged = passesActive && observations.every(({ status: s, passes: p }) =>
      !s.enabled && s.level === 0 && !s.levers.length &&
      p.reflectionEnabled === passesBefore.reflectionEnabled && p.aoMode === passesBefore.aoMode &&
      (p.mirrorCalls > 0) === (passesBefore.mirrorCalls > 0) && (p.aoCalls > 0) === (passesBefore.aoCalls > 0));
    row.control = { loadMs: 40, firstRiseMs, observations, passesActive, ...(variant.enabled
      ? { within2500ms: firstRiseMs !== null && firstRiseMs <= 2500 } : { unchanged }) };
  }
  return row;
}

async function bounded(promise, seconds, label) {
  let timeout;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timeout = setTimeout(() => reject(new Error(label + ' timed out')), seconds * 1000);
    })]);
  } finally {
    clearTimeout(timeout);
  }
}

function checkStatus(status, block, variant) {
  if (!status && block === 'baseline') return;
  const level = variant.level;
  const enabled = block === 'gputimer' && variant.enabled;
  const lever = [null, 'reflection:off', 'ao:off', 'fps:15'][level];
  if (!status?.available || status.enabled !== enabled || status.suspendedBy ||
      status.active !== (enabled || level !== undefined) ||
      (!enabled && status.level !== (level ?? 0)) || (lever && !status.levers.includes(lever))) {
    throw new Error(`Unexpected ${block}/${variant.name} status: ${JSON.stringify(status)}`);
  }
}

async function runVariant(browser, summary, block, variant) {
  const { config, model } = summary;
  const page = await browser.newPage({ viewport: VIEWPORT, deviceScaleFactor: 1 });
  const errors = [];
  page.on('pageerror', e => { if (errors.length < 10) errors.push(e.message); });
  try {
    await page.goto(model.url, { waitUntil: 'domcontentloaded', timeout: 120_000 });
    await page.waitForFunction(({ project, doc }) => {
      const v = window.viewer;
      const id = v?.currentDocumentIdentity;
      return id?.projectId === project && id.documentId === doc && !!v.currentModelRoot && !v.isCameraAnimating;
    }, model, { timeout: 180_000, polling: 250 });
    const handle = await bounded(page.evaluateHandle(prepare, {
      model, camera: summary.camera, block, variant, warmup: config.warmup,
    }), config.warmup + 120, 'Scene preparation');
    const info = await handle.evaluate(s => s.info);
    summary.camera ??= info.camera;
    summary.machine.gpu ??= info.gpu;
    if (info.gpu !== summary.machine.gpu) throw new Error('GPU changed between variants');
    checkStatus(info.status, block, variant);
    const runs = [];
    const count = block === 'negative' ? 1 : config.runs;
    const duration = block === 'negative' ? 30 : config.duration;
    for (let i = 0; i < count; i++) {
      console.error(`[${block}/${variant.name}] ${i + 1}/${count} (${duration}s)`);
      const row = await bounded(handle.evaluate(measure, duration), duration + 60, 'Measurement');
      checkStatus(row.statusBefore, block, variant);
      if (block !== 'negative') checkStatus(row.statusAfter, block, variant);
      runs.push({ run: i + 1, phase: i === 0 ? 'cold' : 'warm', ...row });
    }
    const visualSettings = await bounded(handle.evaluate(s => s.finish()), 15, 'Cleanup');
    await handle.dispose();
    return { variant, info, runs, visualSettings, errors };
  } catch (error) {
    throw new Error(`${block}/${variant.name} at ${model.url}: ${error.message}\n${errors.join('\n')}`, { cause: error });
  } finally {
    // Closing this isolated context also discards hooks on a timeout or failed dispatch.
    await page.close();
  }
}

const METRICS = ['cpuP95Ms', 'gpuP95Ms', 'renderMsPerSecond', 'realtimeFactor', 'fps'];

function stats(runs) {
  const result = { runs: runs.length };
  for (const key of METRICS) {
    const sorted = runs.map(r => r[key]).filter(Number.isFinite).sort((a, b) => a - b);
    const n = sorted.length, mid = Math.floor(n / 2);
    result[key] = n ? { median: n % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2,
      min: sorted[0], max: sorted[n - 1] } : null;
  }
  return result;
}

function summarize(block, cases) {
  const runs = cases.flatMap(c => c.runs);
  const variants = Object.fromEntries(cases.map(c => [c.variant.name, stats(c.runs)]));
  const result = { ...stats(runs), variants, cameraStable: runs.every(r => r.cameraStable),
    visualSettingsByteEqual: cases.every(c => c.visualSettings.byteEqual) };
  if (block === 'baseline') {
    const { min, max } = result.cpuP95Ms;
    result.cold = stats(runs.slice(0, 1));
    result.warm = stats(runs.slice(1));
    result.cpuP95SpreadPctOfMin = runs.length > 1 && min > 0 ? (max - min) * 100 / min : null;
  } else if (block === 'levels') {
    result.lowerMedianCpuP95 = Object.fromEntries(['level-1', 'level-2'].map(name =>
      [name, variants[name].cpuP95Ms.median < variants['level-0'].cpuP95Ms.median]));
  } else if (block === 'cap') {
    const delta = key => variants['level-3'][key].median - variants['level-0'][key].median;
    result.level3Minus0 = { renderMsPerSecond: delta('renderMsPerSecond'), realtimeFactor: delta('realtimeFactor') };
  } else if (block === 'gputimer') {
    result.gpuTimers = [...new Set(cases[1].runs.map(r => r.gpuTimer))];
    result.levels = cases[1].runs.map(r => [r.statusBefore.level, r.statusAfter.level]);
  } else if (block === 'negative') {
    const [off, on] = runs.map(r => r.control);
    result.control = { passesActive: off.passesActive, offUnchanged: off.unchanged,
      firstRiseMs: on.firstRiseMs, within2500ms: on.within2500ms };
  }
  return result;
}

function table(blocks) {
  console.log('| Block | Variant | Runs | CPU p95 ms | GPU p95 ms | Render ms/s | Realtime factor | rAF fps |');
  console.log('|---|---|---:|---:|---:|---:|---:|---:|');
  for (const [block, result] of Object.entries(blocks)) {
    const groups = block === 'baseline' ? { cold: result.cold, warm: result.warm } : result.variants;
    for (const [name, group] of Object.entries(groups)) {
      if (!group.runs) continue;
      const cells = METRICS.map(key => block === 'cap' && key.endsWith('P95Ms')
        ? '-' : group[key]?.median.toFixed(3) ?? '-');
      console.log(`| ${block} | ${name} | ${group.runs} | ${cells.join(' | ')} |`);
    }
  }
}

async function main() {
  const config = options();
  const origin = 'http://127.0.0.1:' + config.port;
  const model = await target(origin);
  const machine = { hostname: hostname(), cpu: cpus()[0]?.model, date: new Date().toISOString(),
    commit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim() };
  await mkdir(config.out, { recursive: true });
  const save = (name, data) => writeFile(join(config.out, name + '.json'), JSON.stringify(data, null, 2) + '\n');
  const summary = { machine, config, model, viewport: VIEWPORT, deviceScaleFactor: 1, blocks: {} };
  const vite = startVite(config.port, origin);
  let browser;
  process.once('exit', vite.stop);
  const interrupt = () => {
    process.exitCode = 1;
    vite.stop();
    void browser?.close().catch(() => {});
  };
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  try {
    await vite.ready();
    const launched = await launch();
    browser = launched.browser;
    machine.headless = launched.headless;
    machine.chromium = browser.version();
    for (const block of config.blocks) {
      const cases = [];
      for (const variant of VARIANTS[block]) {
        cases.push(await runVariant(browser, summary, block, variant));
      }
      const result = summarize(block, cases);
      summary.blocks[block] = result;
      await save(block, { block, machine, config, model, cases, summary: result });
      await save('summary', summary);
      if (!result.cameraStable || !result.visualSettingsByteEqual || result.control?.offUnchanged === false ||
          result.control?.firstRiseMs === null || result.gpuTimers?.includes('unavailable')) {
        console.error(`[${block}] Failed control or unavailable GPU timer. See ${block}.json`);
        process.exitCode = 1;
      }
    }
    table(summary.blocks);
  } finally {
    process.removeListener('SIGINT', interrupt);
    process.removeListener('SIGTERM', interrupt);
    process.removeListener('exit', vite.stop);
    vite.stop();
    await browser?.close();
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
