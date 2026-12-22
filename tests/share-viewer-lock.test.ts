// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { collectMainBootSources, mainBootOrderProblems } from './helpers/main-boot-contract';
import { afterEach, describe, expect, it } from 'vitest';
import { effectiveShareBootParams } from '../src/core/share/rv-share-viewer-lock';
import { ModeManager, type ModeHost } from '../src/core/rv-mode-manager';
import { resolveBootMode } from '../src/core/rv-boot-mode';
import { WebComponentPlugin } from '../src/plugins/web-component-plugin';
import { Group, Object3D } from 'three';
import { createTestViewer } from './helpers/create-test-viewer';
import { objectToGlb } from '../src/core/import/rv-import-object';
import mainBootEntrySource from '../src/main.ts?raw';
const mainBootModules = import.meta.glob<string>('../src/boot/*.ts', { query: '?raw', import: 'default', eager: true });
const mainBootSources = collectMainBootSources(mainBootEntrySource, mainBootModules);
const mainSource = mainBootSources.text;

const host: ModeHost = {
  viewer: {} as never,
  pluginsForMode: () => ({ enable: [], disable: [], activateHooks: [], deactivateHooks: [] }),
  enablePlugin() {}, disablePlugin() {}, callPlugin() {}, setContext() {}, emit() {},
};

afterEach(() => localStorage.removeItem('rv-active-mode'));

describe('plan-2250 9.4: share boot routing and the viewer lock', () => {
  for (const glb of ['s:shared-cell', 'https://models.example.org/cell.glb']) {
    for (const mode of ['commissioning', 'planner', 'editor']) {
      for (const doc of ['doc_existing', 'new']) {
        it(`${glb}, mode=${mode}, doc=${doc}, scene=empty stays on the shared model`, () => {
          const params = new URLSearchParams({ glb, mode, doc, scene: 'empty', scripts: '', model: 'other.glb' });
          const original = params.toString();
          const effective = effectiveShareBootParams(params);
          expect(params.toString()).toBe(original);
          expect(effective.get('glb')).toBe(glb);
          expect(effective.get('mode')).toBe('viewer');
          expect(effective.has('doc')).toBe(false);
          expect(effective.has('scene')).toBe(false);
          expect(effective.has('scripts')).toBe(false);
          const plugin = new WebComponentPlugin({ allowScripts: params.has('scripts') && !params.get('glb') });
          expect(plugin.scriptsAllowed).toBe(false);

          const modes = new ModeManager(host);
          for (const id of ['hmi', 'viewer', 'planner', 'editor', 'commissioning']) modes.register({ id, label: id });
          modes.lock('viewer', { source: 'deployment' });
          expect(resolveBootMode({
            locked: modes.lockedMode, url: effective.get('mode'), hostedStart: 'planner',
            published: 'editor', resume: 'commissioning',
          }, modes)).toEqual({ mode: 'viewer', source: 'locked' });
          modes.setMode(mode);
          expect(modes.lockedMode).toBe('viewer');
          expect(modes.activeMode).toBe('viewer');
        });
      }
    }
  }

  it('keeps ordinary URL routing and scripts unchanged without a GLB', () => {
    const params = new URLSearchParams('mode=editor&doc=new&scene=empty&scripts');
    expect(effectiveShareBootParams(params).toString()).toBe(params.toString());
    expect(new WebComponentPlugin({ allowScripts: params.has('scripts') && !params.get('glb') }).scriptsAllowed).toBe(true);
    const modes = new ModeManager(host).register({ id: 'editor', label: 'Editor' });
    expect(resolveBootMode({ locked: null, url: 'editor', hostedStart: null, published: null, resume: null }, modes))
      .toEqual({ mode: 'editor', source: 'url' });
  });

  it('plan-2327 F6: with scriptsAllowed===false a share-main load still runs its main document', async () => {
    const params = new URLSearchParams('glb=s:shared-cell&scripts');
    const plugin = new WebComponentPlugin({ allowScripts: params.has('scripts') && !params.get('glb') });
    expect(plugin.scriptsAllowed).toBe(false);
    const handle = await createTestViewer('webgl', { desRunner: false });
    try {
      handle.viewer.use(plugin);
      const root = new Group(); root.name = 'LockCell';
      const node = new Object3D(); node.name = 'Monitor';
      node.userData.realvirtual = { WebComponent: {
        Active: true, ApiVersion: 1, Language: 'js', TypeId: 'LockTest',
        Code: "function setup(self) { self.statValue('Lock', 1); return {}; }",
      } };
      root.add(node);
      await handle.viewer.loadModel('https://files.example.org/lock-cell.glb', {
        data: await objectToGlb(root), selfContained: true, trust: { trusted: false }, scriptTrust: 'share-main',
      });
      await plugin.whenWired();
      expect(plugin.scriptsAllowed).toBe(false);
      expect(plugin.instances.map(i => i.node.name)).toEqual(['Monitor']);
    } finally {
      handle.dispose();
    }
  }, 90_000);

  it('leaves the manager unchanged when viewer is not registered', () => {
    const modes = new ModeManager(host).register({ id: 'hmi', label: 'HMI' });
    const effective = effectiveShareBootParams(new URLSearchParams('glb=s:cell&mode=hmi'), undefined, modes.has('viewer'));
    expect(effective.get('mode')).toBe('hmi');
    if (modes.has('viewer')) modes.lock('viewer', { source: 'deployment' });
    expect(modes.lockedMode).toBeNull();
    expect(modes.activeMode).toBeNull();
  });

  it('main applies effective parameters and locks before document routing and boot mode selection', () => {
    const decision = mainSource.indexOf('const shareBootParams = effectiveShareBootParams(');
    const lock = mainSource.indexOf("viewer.modes.lock('viewer', { source: 'demo'");
    const documentRoute = mainSource.indexOf("const rawUrlDoc = shareBootParams.get('doc')");
    expect(decision).toBeGreaterThan(-1);
    expect(lock).toBeGreaterThan(decision);
    expect(documentRoute).toBeGreaterThan(lock);
    expect(mainSource.indexOf('const bootTarget = resolveBootMode(')).toBeGreaterThan(documentRoute);
    expect(mainSource).toContain("shareTierPolicy(shareTier).viewerLock && viewer.modes.has('viewer')");
    expect(mainSource).toContain("allowScripts: params.has('scripts') && !params.get('glb')");
    expect(mainSource).toContain("const urlMode = shareBootParams.get('mode')");
    expect(mainSource).toContain("shareBootParams.get('doc') === 'new'");
  });
});

it('awaits boot phases in main and keeps the guarded constructs in their owning phase', () => {
  expect(mainBootOrderProblems(mainBootSources, [
    ["src/boot/boot-core-plugins.ts","allowScripts: params.has('scripts') && !params.get('glb')"],
    ["src/boot/boot-start-model.ts","const bootTarget = resolveBootMode("],
    ["src/boot/boot-start-model.ts","const rawUrlDoc = shareBootParams.get('doc')"],
    ["src/boot/boot-load-model.ts","const shareBootParams = effectiveShareBootParams("],
    ["src/boot/boot-start-model.ts","const urlMode = shareBootParams.get('mode')"],
    ["src/boot/boot-start-model.ts","shareBootParams.get('doc') === 'new'"],
    ["src/boot/boot-load-model.ts","shareTierPolicy(shareTier).viewerLock && viewer.modes.has('viewer')"],
    ["src/boot/boot-load-model.ts","viewer.modes.lock('viewer', { source: 'demo'"],
  ])).toEqual([]);
});
