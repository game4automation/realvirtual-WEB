// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it, vi } from 'vitest';
import mainSource from '../src/main.ts?raw';
import { collectMainBootSources, mainBootOrderProblems } from './helpers/main-boot-contract';

const modules = import.meta.glob<string>('../src/boot/*.ts', { query: '?raw', import: 'default', eager: true });
const sources = collectMainBootSources(mainSource, modules);
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
};

// Execute main's orchestration with phase fakes; renderer/project I/O is outside this test.
const first = mainSource.indexOf('async function init()');
const last = mainSource.indexOf('await bootDev(ctx);', first) + 'await bootDev(ctx);'.length;
// plan-2335: init() reads the module-level URL params (service / rendering); the harness has none.
// plan-789: init() latches the follower decision (isFollowerBoot) before viewer creation; it is a phase fake here.
const orchestration = 'const params = new URLSearchParams();' + '\n' + mainSource.slice(first, last)
  .replace('isFollowerBoot();', 'followerDecision();')
  .replace(' as BootContext', '')
  .replace("await import('./core/rv-extension-loader')", 'extensionModule')
  .replace("() => import('@rv-ext')", 'loadExtension') + '\n}\nreturn init();';

describe('main boot call order with delayed phase fakes (Gate R1 #6)', () => {
  it('pins real phase ownership and main call order', () => {
    expect(mainBootOrderProblems(sources, [
      ['src/boot/boot-viewer.ts', 'const viewer = await RVViewer.create('],
      ['src/boot/boot-viewer.ts', 'viewer.applyVisualSettings(initialSettings);'],
      ['src/boot/boot-core-plugins.ts', ".use(new LayoutPlannerPlugin(), 'core')"],
      ['src/boot/boot-start-model.ts', 'decideStartModel({ connectEmbedEnabled, firebaseDemoName, urlGlb })'],
      ['src/boot/boot-start-model.ts', "await sceneStore.openModelUrl(finalUrl, label, { openContext, intent: urlModel ? 'explicit' : 'resume' });"],
      ['src/boot/boot-load-model.ts', 'async function loadModel('],
    ])).toEqual([]);
  });

  it.each(['URL model', 'share', 'CONNECT embed', 'hosted served project', 'saved scene/resume', 'default'])
  ('%s waits for extension activation and the smooth-motion gate', async path => {
    const events: string[] = [];
    const viewerGate = deferred(), coreGate = deferred(), privateGate = deferred();
    const extensionGate = deferred(), motionGate = deferred();
    const started = Object.fromEntries(['viewer', 'core', 'private', 'extension', 'motion'].map(name => [name, deferred()]));
    const delayed = async (name: string, gate: ReturnType<typeof deferred>) => {
      events.push(`${name}:start`);
      started[name].resolve();
      await gate.promise;
      events.push(`${name}:done`);
    };
    const load = vi.fn(() => events.push(`first-load:${path}`));
    const phases = {
      followerDecision: () => { events.push('follower-decision'); },
      createBootRuntime: () => ({}),
      bootViewer: async (ctx: Record<string, unknown>) => {
        await delayed('viewer', viewerGate);
        events.push('settings');
        ctx.viewer = { resolvePendingRenderMode: () => events.push('render-gate') };
        return true;
      },
      bootCorePlugins: () => delayed('core', coreGate),
      registerPrivatePlugins: () => delayed('private', privateGate),
      extensionModule: { loadCustomerExtensions: async (_viewer: unknown, loader: () => Promise<void>) => {
        await loader();
        events.push('extension:active');
      } },
      loadExtension: () => delayed('extension', extensionGate),
      smoothMotionRegistry: { whenReady: () => delayed('motion', motionGate) },
      bootStartModelCatalog: async () => { events.push('catalog'); },
      bootLoadModel: async () => { events.push('loader-wired'); },
      applyStartModel: async () => {
        events.push(`decide:${path}`);
        if (path !== 'CONNECT embed') load();
      },
      scheduleConnectProjectRestore: () => { events.push('connect-restore:scheduled'); },
      bootDev: async () => { events.push('dev'); },
    };
    const run = new Function(...Object.keys(phases), orchestration);
    const boot = run(...Object.values(phases)) as Promise<void>;
    for (const [name, gate] of [['viewer', viewerGate], ['core', coreGate], ['private', privateGate],
      ['extension', extensionGate], ['motion', motionGate]] as const) {
      await started[name].promise;
      expect(load).not.toHaveBeenCalled();
      expect(events).not.toContain(`decide:${path}`);
      gate.resolve();
    }
    await boot;
    expect(events.indexOf('follower-decision')).toBeGreaterThanOrEqual(0);
    expect(events.indexOf('follower-decision')).toBeLessThan(events.indexOf('viewer:start'));
    expect(events.indexOf('extension:active')).toBeLessThan(events.indexOf('motion:start'));
    expect(events.indexOf('motion:done')).toBeLessThan(events.indexOf(`decide:${path}`));
    expect(events.indexOf('extension:active')).toBeLessThan(events.indexOf('connect-restore:scheduled'));
    expect(events.indexOf('motion:done')).toBeLessThan(events.indexOf('connect-restore:scheduled'));
    expect(events.slice(events.indexOf(`decide:${path}`))).toEqual([
      `decide:${path}`,
      ...(path === 'CONNECT embed' ? [] : [`first-load:${path}`]),
      'connect-restore:scheduled', 'dev',
    ]);
    expect(load).toHaveBeenCalledTimes(path === 'CONNECT embed' ? 0 : 1);
  });

  it('stops before registration when viewer creation cannot finish', async () => {
    const core = vi.fn();
    const run = new Function('createBootRuntime', 'bootViewer', 'bootCorePlugins', 'followerDecision', orchestration);
    await run(() => ({}), async () => false, core, () => {});
    expect(core).not.toHaveBeenCalled();
  });
});
