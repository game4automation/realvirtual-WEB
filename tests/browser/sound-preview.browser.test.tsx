// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { cleanup, render, screen } from '@testing-library/react';
import { Object3D, PerspectiveCamera, Scene } from 'three';
import type { RVViewer } from '../../src/core/rv-viewer';
import type { ComponentContext } from '../../src/core/engine/rv-component-registry';
import { NodeRegistry } from '../../src/core/engine/rv-node-registry';
import { SignalStore } from '../../src/core/engine/rv-signal-store';
import { SignalReapplyRegistry } from '../../src/core/engine/rv-signal-reapply-registry';
import { RVWebSoundEvent } from '../../src/core/engine/rv-web-sound-event';
import { FeatureLoader } from '../../src/core/rv-feature-loader';
import { SoundSystemPlugin } from '../../src/plugins/sound-system-plugin';
import { commandRegistry, type ExecuteResult } from '../../src/core/hmi/rv-command-registry';
import { setSoundEnabled } from '../../src/core/hmi/sound-settings-store';
import { useSoundSegment } from '../../src/core/hmi/SoundSegment';
import { RVViewerProvider } from '../../src/hooks/use-viewer';
import { getSharedAudioContext, setAudioContextFactory } from '../../src/core/rv-audio-context';
import { clearAllProblems } from '../../src/core/hmi/problems-store';

const plugins: SoundSystemPlugin[] = [];
beforeEach(() => { setSoundEnabled(false); setAudioContextFactory(null); });
afterEach(() => {
  cleanup();
  commandRegistry.attachViewer(undefined);
  for (const plugin of plugins.splice(0)) plugin.dispose();
  setAudioContextFactory(null);
  vi.restoreAllMocks();
  setSoundEnabled(false);
  clearAllProblems();
});
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
function setup() {
  const scene = new Scene();
  const registry = new NodeRegistry();
  const signalStore = new SignalStore();
  signalStore.register('Pulse', 'Cell/Pulse', false, 'PLCOutputBool');
  const node = new Object3D(); node.name = 'Event'; scene.add(node);
  node.userData.realvirtual = { WebSoundEvent: { Render: 'Synth' } };
  registry.registerNode('Cell/Event', node);
  const plugin = new SoundSystemPlugin(); plugins.push(plugin);
  const viewer = {
    scene, registry, signalStore, signalReapply: new SignalReapplyRegistry(), simTime: 0,
    camera: new PerspectiveCamera(), renderer: {}, isSimulationPaused: false,
    on: () => () => {}, getPlugin: (id: string) => id === plugin.id ? plugin : undefined,
  } as unknown as RVViewer;
  const features = new FeatureLoader(viewer);
  Object.assign(viewer, { features });
  commandRegistry.attachViewer(viewer);
  plugin.init(viewer);
  const component = new RVWebSoundEvent(node);
  component.Signal = 'Cell/Pulse'; component.Render = 'Synth';
  const init = () => component.init({ registry, signalStore, scene, expectSceneReady: false } as ComponentContext);
  return { viewer, features, plugin, component, init };
}
function Segment() { return <>{useSoundSegment()}</>; }

describe('sound preview in a real browser', () => {
  it('shows the sound segment for a scene containing only WebSoundEvent', async () => {
    const r = setup();
    const body = await import('../../src/features/web-sound-event.body');
    body.activate(r.viewer); r.init();
    render(<RVViewerProvider value={r.viewer}><Segment /></RVViewerProvider>);
    expect(r.plugin.sounds).toEqual([]);
    const button = await screen.findByRole('button', { name: /sound/i }, { timeout: 5000 });
    expect(button).toBeVisible();
    expect(button).toBeEnabled();
    expect(commandRegistry.enabled('view.sound', { on: true }, r.viewer)).toBe(true);
    await userEvent.hover(button);
    // Hover may preload the module (plan-2019) but never creates the AudioContext.
    expect(getSharedAudioContext()).toBeNull();
  });

  it('first trusted Preview click resumes the real AudioContext before delayed feature/engine loads and plays once', async () => {
    const r = setup();
    const featureGate = deferred(); const engineGate = deferred();
    r.features.define({
      id: 'web-sound-event', label: 'Signal event sounds', origin: 'core',
      activation: ['component:WebSoundEvent'],
      load: async () => {
        await featureGate.promise;
        const body = await import('../../src/features/web-sound-event.body');
        return { activate: () => { body.activate(r.viewer); r.init(); } };
      },
    });
    const pendingFeature = r.features.ensure('web-sound-event', 'component:WebSoundEvent');
    let before = -1;
    const prefetch = r.plugin.prefetch.bind(r.plugin);
    vi.spyOn(r.plugin, 'prefetch').mockImplementation(async () => {
      await engineGate.promise;
      const loaded = await prefetch();
      before = loaded.audioStats.oneShots;
      return loaded;
    });
    const resume = AudioContext.prototype.resume;
    const gestureStates: boolean[] = [];
    const creationStates: boolean[] = [];
    setAudioContextFactory(() => {
      creationStates.push(navigator.userActivation.isActive);
      return new AudioContext();
    });
    vi.spyOn(AudioContext.prototype, 'resume').mockImplementation(function (this: AudioContext) {
      gestureStates.push(navigator.userActivation.isActive);
      return resume.call(this);
    });
    let completion: Promise<ExecuteResult> | undefined;
    let contextInClick: AudioContext | null = null;
    render(<button onClick={() => {
      completion = commandRegistry.execute('sound.preview', { path: 'Cell/Event', componentType: 'WebSoundEvent' },
        { viewer: r.viewer, origin: 'ui' });
      contextInClick = getSharedAudioContext();
    }}>Preview</button>);
    await userEvent.click(screen.getByRole('button', { name: 'Preview' }));
    expect(contextInClick).toBeInstanceOf(AudioContext);
    expect(creationStates).toEqual([true]);
    // Chromium may create it running inside the gesture, requiring no resume.
    if (gestureStates.length) expect(gestureStates[0]).toBe(true);
    expect(r.plugin.engine).toBeNull();
    await vi.waitFor(() => expect(getSharedAudioContext()?.state).toBe('running'));
    featureGate.resolve(); await pendingFeature;
    expect(r.plugin.engine).toBeNull();
    engineGate.resolve();
    expect((await completion!).ok).toBe(true);
    const module = await import('../../src/core/audio/rv-audio-engine');
    expect(module.audioStats.oneShots).toBe(before + 1);
    // Frames cannot replay a command whose delayed activation just completed.
    for (let i = 0; i < 3; i++) r.plugin.onRender(1 / 60);
    expect(module.audioStats.oneShots).toBe(before + 1);
    expect(r.plugin.engine?.enabled).toBe(false);
    await vi.waitFor(() => expect(r.plugin.engine?.previewing).toBe(false));
  });
});
