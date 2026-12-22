// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { devices, expect, test, type Page } from 'playwright/test';
import { waitForViewerReady } from './_viewer-ready';

// Unity-style input fixture with a visible table, optional root settings and one PLC output.
// Build in memory so the acceptance test never reads or edits a project.
function embeddedTone() {
  // 200 ms of mono PCM. Exercise Chromium's native Custom decode and output.
  const pcm = Buffer.alloc(1600);
  for (let i = 0; i < pcm.length; i++) pcm[i] = Math.round(128 + 90 * Math.sin(2 * Math.PI * 440 * i / 8000));
  const wav = Buffer.alloc(44);
  wav.write('RIFF');
  wav.writeUInt32LE(36 + pcm.length, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(8000, 28);
  wav.writeUInt16LE(1, 32);
  wav.writeUInt16LE(8, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(pcm.length, 40);
  return 'data:audio/wav;base64,' + Buffer.concat([wav, pcm]).toString('base64');
}

function fixture(authored = false, crowded = false, custom = false) {
  const extras = crowded ? ['middle-left', 'middle-right', 'bottom-right', 'bottom-right', 'bottom-right', 'bottom-right'] : [];
  const signals = ['Left', 'Right', 'Launch', 'Desktop', 'Pulse', ...extras.map((_, i) => 'Extra' + i)];
  const panel = (id: string, label: string, area?: string) => ({
    name: id + 'Panel', extras: { realvirtual: { WebOperatorPanel: {
      Placement: area ? 'Floating' : 'Window', Area: area ?? 'bottom-right', ShowOn: area ? 'Mobile' : 'Desktop',
      Config: JSON.stringify({ version: 1, id, title: label, columns: 1,
        buttons: [{ label, ...(id === 'Extra3' ? { command: 'sim.reset' } : { signal: id }),
          row: 1, col: 1, capColor: id === 'Launch' ? 'yellow' : 'blue' }],
        selectors: [], estops: [], stackLight: [], status: [] }),
    } } },
  });
  const position = Buffer.from(new Float32Array([-1, 0, -2, 1, 0, 2, 1, 0, -2, -1, 0, -2, -1, 0, 2, 1, 0, 2]).buffer);
  const scene = {
    asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0], extras: authored ? { realvirtual: {
      SceneSettings: { ViewerUi: 'Never', StartSound: 'On' }, WebStartLayout: { SpeedFactor: 1 },
    } } : undefined }],
    nodes: [
      { name: 'Cell', children: [1, 2, 3, 4, 5, 6, 7, ...extras.map((_, i) => 8 + signals.length + i)] }, { name: 'Table', mesh: 0, translation: [0, 0.18, 0] },
      panel('Left', 'Left flipper', 'bottom-left'), panel('Right', 'Right flipper', 'bottom-right'),
      panel('Launch', 'Launch', 'middle-right'), panel('Desktop', 'Station'),
      { name: 'Signals', children: signals.map((_, i) => 8 + i) },
      { name: 'Sound', extras: { realvirtual: { WebSoundEvent: {
        ...(custom ? { Sound: 'Custom', Clip: embeddedTone() } : { Sound: 'Beep', Render: 'Synth' }),
        Signal: { type: 'ComponentReference', path: 'Signals/Pulse', componentType: 'realvirtual.PLCOutputBool', componentIndex: 0 } } } } },
      ...signals.map(Name => ({ name: Name, extras: { realvirtual: {
        [Name === 'Pulse' ? 'PLCOutputBool' : 'PLCInputBool']: { Name, Status: { Value: false }, Active: 'Always' },
      } } })),
      ...extras.map((area, i) => panel('Extra' + i, 'Extra' + i, area)),
    ],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, material: 0 }] }],
    materials: [{ doubleSided: true, pbrMetallicRoughness: { baseColorFactor: [0.07, 0.26, 0.58, 1], metallicFactor: 0 } }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 6, type: 'VEC3', min: [-1, 0, -2], max: [1, 0, 2] }],
    bufferViews: [{ buffer: 0, byteLength: position.length }], buffers: [{ byteLength: position.length }],
  };
  const raw = JSON.stringify(scene);
  const json = Buffer.from(raw.padEnd(Math.ceil(raw.length / 4) * 4));
  const size = 28 + json.length + position.length;
  return Buffer.concat([Buffer.from(new Uint32Array([0x46546c67, 2, size, json.length, 0x4e4f534a]).buffer),
    json, Buffer.from(new Uint32Array([position.length, 0x004e4942]).buffer), position]);
}

async function start(page: Page, mobile: boolean, authored = false, crowded = false) {
  page.on('pageerror', e => console.error(e.message));
  const client = await page.context().newCDPSession(page);
  if (mobile) {
    await client.send('Emulation.setUserAgentOverride', {
      userAgent: devices['Pixel 7'].userAgent,
      userAgentMetadata: { mobile: true, platform: 'Android', platformVersion: '13', architecture: 'arm', model: 'Pixel 7' },
    });
  }
  await page.addInitScript(() => {
    localStorage.setItem('rv-welcome-dismissed', 'true');
    localStorage.setItem('rv-auto-quality-applied', 'true');
    localStorage.removeItem('rv-sound-enabled');
  });
  await page.route(/\/DemoRealvirtualWeb\.glb(?:\?.*)?$/i, route => route.fulfill({ contentType: 'model/gltf-binary', body: fixture(authored, crowded, mobile && page.viewportSize()!.width > 800) }));
  await page.goto('/?model=DemoRealvirtualWeb.glb', { waitUntil: 'domcontentloaded' });
  await waitForViewerReady(page, { noticeTimeoutMs: 250 });
  await expect.poll(() => page.evaluate(() => (window as any).viewer.signalStore.get('Launch'))).toBe(false);
  if (authored) await expect(page.locator('[data-rv-game-shell]')).toHaveCount(1);
  const initial = await page.evaluate(async () => {
    const load = new Function('m', 'return import(m)');
    const v = (window as any).viewer;
    return { mobile: (await load('/src/hooks/use-mobile-layout.ts')).isMobileDevice(),
      present: !!v.currentModelRoot.userData.realvirtual?.SceneSettings, active: v.features.isActive('game-view'),
      touch: navigator.maxTouchPoints > 0 };
  });
  expect(initial).toMatchObject({ mobile, present: authored, active: authored });
  if (mobile) expect(initial.touch).toBe(true);
  return client;
}

async function executePatch(page: Page, ViewerUi: string) {
  return page.evaluate(async ui => {
    const load = new Function('m', 'return import(m)');
    const { commandRegistry } = await load('/src/core/hmi/rv-command-registry.ts');
    const commands = await load('/src/core/hmi/scene-settings-commands.ts');
    commands.ensureSceneSettingsCommandsRegistered(commandRegistry);
    return commandRegistry.execute('sceneSettings.patch', { fields: { ViewerUi: ui, StartSound: 'On' } },
      { viewer: (window as any).viewer, origin: 'mcp' });
  }, ViewerUi);
}

async function patch(page: Page, ViewerUi: string, minimal: boolean) {
  const result = await executePatch(page, ViewerUi);
  if (!result.ok) console.error(result);
  expect(result).toMatchObject({ ok: true, value: { message: expect.stringMatching(/immediate/i) } });
  await expect(page.locator('[data-rv-game-shell]')).toHaveCount(minimal ? 1 : 0);
  await expect(page.locator('[data-rv-recording-shell]')).toHaveCount(0);
  await expect(page.getByTestId('view-cluster')).toHaveCount(minimal ? 0 : 1);
  if (minimal) {
    await expect(page.locator('#rv-viewport')).toHaveCSS('left', '0px');
    await expect(page.locator('[data-rv-game-shell] button')).toHaveCount(
      await page.locator('[data-rv-game-shell] [role=group] button, [data-rv-game-shell] [role=region] button').count());
  }
}

test('real plugin host suspends presentation edits until reactivation', async ({ page }) => {
  test.setTimeout(150000);
  await start(page, false);
  await patch(page, 'Never', true);
  await page.evaluate(() => (window as any).viewer.setPluginUserEnabled('game-view', false));
  await expect(page.locator('[data-rv-game-shell]')).toHaveCount(0);
  expect(await executePatch(page, 'Always')).toMatchObject({ ok: false, reason: expect.stringMatching(/inactive/i) });
  await page.evaluate(() => (window as any).viewer.setPluginUserEnabled('game-view', true));
  await expect(page.locator('[data-rv-game-shell]')).toHaveCount(1);
  await patch(page, 'Always', false);
});

for (const refusal of ['mayInstall', 'ensure']) {
  test('real plugin host refuses a first patch after ' + refusal + ' failure', async ({ page }) => {
    test.setTimeout(150000);
    await start(page, false);
    await page.evaluate(method => {
      const loader = (window as any).viewer.features;
      const original = loader[method].bind(loader);
      loader[method] = (id: string, ...args: unknown[]) => id !== 'game-view' ? original(id, ...args)
        : method === 'ensure' ? Promise.reject(new Error('Activation refused')) : false;
    }, refusal);
    expect(await executePatch(page, 'Never')).toMatchObject({ ok: false });
    expect(await page.evaluate(() => {
      const v = (window as any).viewer;
      return [!!v.getPlugin('game-view'), !!v.currentModelRoot.userData.realvirtual?.SceneSettings];
    })).toEqual([false, false]);
    await expect(page.locator('[data-rv-game-shell]')).toHaveCount(0);
  });
}

test('opens authored settings beside WebStartLayout without a patch', async ({ page }) => {
  test.setTimeout(150000);
  await start(page, false, true);
  await expect(page.getByRole('region', { name: 'Station' })).toBeVisible();
  expect(await page.evaluate(() => {
    const v = (window as any).viewer;
    return { legacy: v.currentModelRoot.userData.realvirtual.WebStartLayout, armed: v.getPlugin('sound-system').gestureArmed };
  })).toEqual({ legacy: { SpeedFactor: 1 }, armed: true });
  await patch(page, 'Always', false);
});

test('desktop keeps its station until Never', async ({ page }) => {
  test.setTimeout(150000);
  await start(page, false);
  await patch(page, 'DesktopOnly', false);
  await expect(page.getByRole('region', { name: 'Station' })).toBeVisible();
  await expect(page.locator('[data-rv-panel-area]')).toHaveCount(0);
  await page.screenshot({ path: '../work/game-desktop.png' });
  await patch(page, 'Never', true);
  await expect(page.getByRole('region', { name: 'Station' })).toBeVisible();
  await patch(page, 'Always', false);
});

for (const viewport of [{ width: 390, height: 844 }, { width: 844, height: 390 }]) {
  test.describe(`mobile ${viewport.width}`, () => {
    test.use({ userAgent: devices['Pixel 7'].userAgent, deviceScaleFactor: 2, viewport, isMobile: true, hasTouch: true });
    test('the first frame with ViewerUi Never already shows the game shell', async ({ page }) => {
      await start(page, true);
      // Start before the first patch loads the feature. Sample exactly once, before paint.
      await page.evaluate(() => {
        requestAnimationFrame(function inspect() {
          const v = (window as any).viewer;
          if (!v.features.isActive('game-view') || v.currentModelRoot.userData.realvirtual?.SceneSettings?.ViewerUi !== 'Never') {
            requestAnimationFrame(inspect);
            return;
          }
          (window as any).firstGameFrame = {
            game: !!document.querySelector('[data-rv-game-shell]'),
            chrome: !!document.querySelector('[data-testid="view-cluster"]'),
          };
        });
      });
      await patch(page, 'Never', true);
      await expect.poll(() => page.evaluate(() => (window as any).firstGameFrame)).toEqual({ game: true, chrome: false });
    });

    test('floating cap shows focus only for keyboard navigation', async ({ page }) => {
      await start(page, true, true);
      const button = page.getByRole('button', { name: 'Left flipper' });
      await button.tap();
      await expect(button).toHaveAttribute('aria-pressed', 'false');
      await expect(button).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await expect(button).toHaveCSS('outline-style', 'none');
      await expect(button).toHaveCSS('-webkit-tap-highlight-color', 'rgba(0, 0, 0, 0)');
      await button.click();
      await expect(button).toHaveCSS('outline-style', 'none');
      await expect(button).toBeFocused();
      await page.keyboard.press('Tab');
      await page.keyboard.press('Shift+Tab');
      await expect(button).toBeFocused();
      await expect(button).toHaveCSS('outline-style', 'solid');
      await expect(button).toHaveCSS('outline-width', '2px');
      await expect(button).toHaveCSS('outline-offset', '-2px');
      await expect(button).not.toHaveCSS('outline-color', 'rgba(0, 0, 0, 0)');
    });
    test('four bounded stacks scroll to every control and leave the centre free', async ({ page }) => {
      test.setTimeout(150000);
      const client = await start(page, true, true, true);
      const areas = page.locator('[data-rv-panel-area]');
      await expect(areas).toHaveCount(4);
      const area = (side: string) => page.locator('[data-rv-panel-area="' + side + '"]');
      for (const side of ['left', 'right']) {
        const mid = (await area('middle-' + side).boundingBox())!;
        const bottom = (await area('bottom-' + side).boundingBox())!;
        expect(mid.y + mid.height).toBeLessThan(bottom.y);
        expect(mid.y).toBeGreaterThanOrEqual(0);
        expect(bottom.y + bottom.height).toBeLessThanOrEqual(viewport.height);
        for (const box of [mid, bottom]) {
          if (side === 'left') expect(box.x + box.width).toBeLessThan(viewport.width * 0.42);
          else expect(box.x).toBeGreaterThan(viewport.width * 0.58);
        }
      }
      const stack = area('bottom-right');
      const bounds = (await stack.boundingBox())!;
      expect(await stack.evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true);
      const held = stack.getByRole('button', { name: 'Extra2' });
      await expect(held).toHaveCSS('touch-action', 'none');
      await expect(stack.getByRole('button', { name: 'Extra3' })).toHaveCSS('touch-action', 'none');
      await page.evaluate(async () => {
        const load = new Function('m', 'return import(m)');
        const { commandRegistry } = await load('/src/core/hmi/rv-command-registry.ts');
        const calls: unknown[] = (window as any).panelCalls = [];
        for (const name of ['Right', 'Extra2', 'Extra4', 'Extra5']) {
          (window as any).viewer.signalStore.subscribe(name, (v: boolean) => calls.push([name, v]));
        }
        const execute = commandRegistry.execute.bind(commandRegistry);
        commandRegistry.execute = (id: string, ...args: unknown[]) => {
          if (id === 'sim.reset') calls.push(id);
          return execute(id, ...args);
        };
      });
      const drag = async (x: number, y: number) => {
        await client.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y, id: 8 }] });
        for (let i = 1; i <= 5; i++) await client.send('Input.dispatchTouchEvent', {
          type: 'touchMove', touchPoints: [{ x, y: y - i * 12, id: 8 }],
        });
      };
      const target = held.locator('[data-part=cap]');
      await expect(target).toBeInViewport({ ratio: 0.99 });
      const cap = (await target.boundingBox())!;
      await drag(cap.x + cap.width / 2, cap.y + cap.height / 2);
      expect(await page.evaluate(() => (window as any).viewer.signalStore.get('Extra2'))).toBe(true);
      expect(await stack.evaluate(el => el.scrollTop)).toBe(0);
      await client.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      expect(await page.evaluate(() => (window as any).panelCalls.splice(0))).toEqual([['Extra2', true], ['Extra2', false]]);
      await expect(stack.locator('[data-rv-panel-scroll]')).toBeVisible();
      const gutter = (await stack.locator('[data-rv-panel-scroll]').boundingBox())!;
      await drag(gutter.x + gutter.width / 2, bounds.y + bounds.height - 12);
      await client.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await expect.poll(() => stack.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
      expect(await page.evaluate(() => (window as any).panelCalls)).toEqual([]);
      const caps = areas.locator('[data-part=cap]');
      await expect(caps).toHaveCount(9);
      for (const cap of await caps.all()) {
        await cap.evaluate(el => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
        await expect(cap).toBeInViewport({ ratio: 0.99 });
        const rect = (await cap.boundingBox())!;
        expect(rect.width).toBeGreaterThanOrEqual(56);
        expect(await cap.evaluate(el => {
          const b = el.getBoundingClientRect();
          return document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2)?.closest('button') === el.closest('button');
        })).toBe(true);
      }
      await page.screenshot({ path: '../work/stack-' + viewport.width + '.png' });
    });

    test('first patch, audio, two independent contacts and camera', async ({ page }) => {
      test.setTimeout(150000);
      const client = await start(page, true);
      await patch(page, 'DesktopOnly', true);
      await expect(page.locator('[data-rv-panel-area]')).toHaveCount(3);
      await expect(page.getByRole('region', { name: 'Station' })).toHaveCount(0);
      const button = async (name: string, id: number) => {
        const cap = page.getByRole('button', { name, exact: true }).locator('[data-part="cap"]');
        await expect(cap).toHaveCSS('width', '64px');
        const rect = (await cap.boundingBox())!;
        return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2, id };
      };
      const a = await button('Left flipper', 1), b = await button('Right flipper', 2);
      const launch = await button('Launch', 3);
      expect(a.x).toBeLessThan(90);
      expect(b.x).toBeGreaterThan(viewport.width - 90);
      expect(Math.abs(a.y - b.y)).toBeLessThan(2);
      expect(launch.y).toBeLessThan(b.y - 74);
      await page.screenshot({ path: `../work/game-${viewport.width}.png` });
      const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', ...touchPoints: typeof a[]) =>
        client.send('Input.dispatchTouchEvent', { type, touchPoints });
      // Observe real samples at the destination even if a slow render skips the entire sound.
      // Portrait uses the existing synth and landscape uses the embedded WAV.
      await page.evaluate(() => {
        const original = AudioNode.prototype.connect;
        AudioNode.prototype.connect = function (this: AudioNode, ...args: any[]) {
          if (args[0] === this.context.destination) {
            AudioNode.prototype.connect = original;
            const meter = this.context.createAnalyser();
            meter.fftSize = 16384;
            Reflect.apply(original, this, [meter]);
            const data = new Float32Array(meter.fftSize);
            const timer = setInterval(() => {
              meter.getFloatTimeDomainData(data);
              if (data.some(x => Math.abs(x) > 0.000001)) {
                (window as any).heardStart = true;
                clearInterval(timer);
              }
            }, 10);
          }
          return Reflect.apply(original, this, args);
        } as typeof original;
      });
      await touch('touchStart', launch);
      // The fixture PLC emits a short start pulse on down, before touch release.
      await page.evaluate(async () => {
        const load = new Function('m', 'return import(m)');
        const v = (window as any).viewer;
        if (!v.signalStore.get('Launch')) throw new Error('Launch never reached the PLC');
        const { createSignalWriter } = await load('/src/core/engine/rv-signal-store.ts');
        const writer = createSignalWriter(v.signalStore, 'test:plc', 'interface');
        writer.set('Pulse', true);
        writer.set('Pulse', false);
      });
      await touch('touchStart', launch, b);
      await expect.poll(() => page.evaluate(() => ['Launch', 'Right'].map(key => (window as any).viewer.signalStore.get(key)))).toEqual([true, true]);
      await touch('touchEnd');
      await expect.poll(() => page.evaluate(async () => {
        const load = new Function('m', 'return import(m)');
        return [(await load('/src/core/rv-audio-context.ts')).getSharedAudioContext()?.state, !!(window as any).heardStart];
      })).toEqual(['running', true]);
      const flippers = () => page.evaluate(() => ['Left', 'Right'].map(key => (window as any).viewer.signalStore.get(key)));
      await touch('touchStart', a);
      await touch('touchStart', a, b);
      await expect.poll(flippers).toEqual([true, true]);
      await touch('touchEnd', a);
      await expect.poll(flippers).toEqual([false, true]);
      await touch('touchEnd');
      await expect.poll(flippers).toEqual([false, false]);
      const camera = () => page.evaluate(() => (window as any).viewer.camera.position.toArray());
      const before = await camera();
      const point = { id: 4, x: viewport.width / 2, y: viewport.height / 2 };
      await touch('touchStart', point);
      for (let i = 1; i <= 5; i++) await touch('touchMove', { ...point, x: point.x + i * 12 });
      await touch('touchEnd');
      await expect.poll(camera).not.toEqual(before);
      await patch(page, 'Always', false);
      await patch(page, 'Never', true);
      await expect(page.locator('[data-rv-game-shell] button')).toHaveCount(3);
    });
  });
}
