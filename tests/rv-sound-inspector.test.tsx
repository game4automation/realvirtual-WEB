// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2019 §9.8 / C9 — the Sound inspector editors: the Type choice is filtered
 * by the effective kind, Auto shows its result ("Auto → Medium"), the volume is
 * bounded 0–100 %, and "Preview" reaches an actual voice of the audio engine —
 * with sound switched off globally.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { createTheme } from '@mui/material/styles';
import { Object3D, PerspectiveCamera, Scene } from 'three';
import { RVDrive } from '../src/core/engine/rv-drive';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { RVSound, type SoundKind } from '../src/core/engine/rv-sound';
import {
  SoundCoastDownRenderer, SoundVariantRenderer as LazyVariant, SoundVolumeRenderer,
  WebSoundEventEnumRenderer as LazyEventEnum, WebSoundEventMinIntervalRenderer as LazyEventInterval,
} from '../src/core/hmi/rv-sound-field-renderer';
import { SoundVariantRenderer, autoHintFor, findSoundAt, variantOptionsFor, WebSoundEventEnumRenderer, WebSoundEventMinIntervalRenderer } from '../src/core/hmi/rv-web-sound-event-field-renderer';
import { ComponentSection, loadFieldGroups } from '../src/core/hmi/rv-component-section';
import { whenDocumentSettled } from '../src/core/hmi/rv-bind-queue';
import { getActiveEditTarget } from '../src/core/hmi/rv-edit-target';
import { commandRegistry, type ExecuteResult } from '../src/core/hmi/rv-command-registry';
import { ensureComponentCommandsRegistered } from '../src/core/hmi/component-commands';
import { reapplySchemaForComponent } from '../src/core/hmi/scene/rv-scene-executors';
import { RvExtrasEditorPlugin } from '../src/core/hmi/rv-extras-editor';
import { RVWebSoundEvent } from '../src/core/engine/rv-web-sound-event';
import { SignalStore, createSignalWriter } from '../src/core/engine/rv-signal-store';
import { SignalReapplyRegistry } from '../src/core/engine/rv-signal-reapply-registry';
import { SignalBindingManager } from '../src/core/engine/rv-signal-binding-manager';
import { FeatureLoader } from '../src/core/rv-feature-loader';
import { clearSignalDropCandidates, markSignalDropCandidates } from '../src/core/hmi/signal-drop-target';
import { fieldRendererRegistry } from '../src/core/hmi/rv-field-renderer-registry';
import { SoundSystemPlugin } from '../src/plugins/sound-system-plugin';
import { getSharedAudioContext, setAudioContextFactory } from '../src/core/audio/rv-audio-engine';
import { getSoundSettings, setSoundEnabled } from '../src/core/hmi/sound-settings-store';
import { clearAllProblems, getProblems, WEB_SOUND_EVENT_NO_SIGNAL_CODE } from '../src/core/hmi/problems-store';
import type { ComponentContext } from '../src/core/engine/rv-component-registry';
import type { RVViewer } from '../src/core/rv-viewer';
import { FakeAudioContext, fakeAudioFactory } from './helpers/fake-audio';
import { warmInspectorRuleModules } from './helpers/inspector-rule-setup';
import { finishMuiGrow } from './helpers/mui-transition-clock';

// Warm lazy chunks before the per-case clock starts.
const [audio, eventBody] = await Promise.all([
  import('../src/core/audio/rv-audio-engine'),
  import('../src/features/web-sound-event.body'),
  import('../src/core/hmi/sound-preview-runtime'),
  import('../src/core/hmi/rv-web-sound-event-field-renderer'),
  warmInspectorRuleModules(),
]);
await loadFieldGroups();
const muiTheme = createTheme();

const sounds: RVSound[] = [];
const plugins: SoundSystemPlugin[] = [];
const events: RVWebSoundEvent[] = [];
const managers: SignalBindingManager[] = [];
const optionObservers = new Set<MutationObserver>();

beforeEach(() => setSoundEnabled(false));

afterEach(() => {
  try {
    for (const observer of optionObservers) observer.disconnect();
    optionObservers.clear();
    clearSignalDropCandidates();
    cleanup();
    for (const event of events.splice(0)) event.dispose();
    for (const manager of managers.splice(0)) manager.dispose();
    for (const s of sounds) s.dispose();
    sounds.length = 0;
    for (const p of plugins) p.dispose();
    plugins.length = 0;
    setAudioContextFactory(null);
    FakeAudioContext.reset();
    clearAllProblems();
    commandRegistry.attachViewer(undefined);
    vi.restoreAllMocks();
    setSoundEnabled(false);
  } finally {
    if (vi.isFakeTimers()) vi.clearAllTimers();
    vi.useRealTimers();
  }
});

async function prepareEventEditors() {
  // React.lazy still needs its retry committed after the mount.
  await act(async () => { await import('../src/core/hmi/rv-web-sound-event-field-renderer'); });
}

async function editBinding(action: () => void) {
  const target = getActiveEditTarget();
  await act(async () => {
    action();
    // The queue retains its tail even if the write has already finished.
    await whenDocumentSettled(target.documentKey ?? target);
  });
}

async function pickSignal(anchor: HTMLElement, name: string) {
  let resolveOption!: (option: HTMLElement) => void;
  const ready = new Promise<HTMLElement>(resolve => { resolveOption = resolve; });
  const check = () => {
    const option = screen.queryByRole('option', { name });
    if (option) {
      observer.disconnect();
      resolveOption(option);
    }
  };
  // Subscribe before opening; virtualized rows may commit after measurement.
  const observer = new MutationObserver(check);
  optionObservers.add(observer);
  observer.observe(document.body, { childList: true, subtree: true, attributes: true });
  try {
    check();
    fireEvent.click(anchor);
    check();
    const option = await ready;
    const paper = option.closest<HTMLElement>('.MuiPopover-paper')!;
    await finishMuiGrow(paper, muiTheme);
    await editBinding(() => fireEvent.click(option));
    // Finish the exit before another action can reuse the picker or its anchor.
    await finishMuiGrow(paper, muiTheme);
  } finally {
    observer.disconnect();
    optionObservers.delete(observer);
  }
}

function makeSound(scene: Scene, kind: SoundKind, cylinder: boolean): { sound: RVSound; path: string } {
  const node = new Object3D();
  node.name = `Snd${sounds.length}`;
  scene.add(node);
  const registry = new NodeRegistry();
  const path = NodeRegistry.computeNodePath(node);
  registry.register('Drive', path, new RVDrive(node));
  if (cylinder) registry.register('Drive_Cylinder', path, { MinPos: 0, MaxPos: 100 });
  const sound = new RVSound(node);
  node.userData.realvirtual = { Sound: { Kind: kind } };
  sound.Kind = kind;
  sound.init({ registry, scene, expectSceneReady: false } as unknown as ComponentContext);
  sounds.push(sound);
  return { sound, path };
}

/** A duck-typed viewer with its own SoundSystem and node registry. */
function viewerWith(scene: Scene): { viewer: RVViewer; plugin: SoundSystemPlugin; registry: NodeRegistry } {
  const plugin = new SoundSystemPlugin();
  plugins.push(plugin);
  const registry = new NodeRegistry();
  const viewer = {
    scene, camera: new PerspectiveCamera(), renderer: {}, isSimulationPaused: false, registry,
    on: () => () => {},
    getPlugin: (id: string) => (id === 'sound-system' ? plugin : undefined),
  } as unknown as RVViewer;
  plugin.init(viewer);
  return { viewer, plugin, registry };
}

function props(path: string, value: unknown, viewer: RVViewer | null = null, onEdit = vi.fn()) {
  return { value, fieldName: 'Variant', componentType: 'Sound', nodePath: path, viewer, signalStore: null, onEdit };
}

async function eventFixture(bound = true) {
  const scene = new Scene();
  const { viewer, plugin, registry } = viewerWith(scene);
  const node = new Object3D(); node.name = 'Event'; scene.add(node);
  const path = 'Cell/Event';
  const data = {
    // Unmodified Unity-style reference; runtime resolution is represented by event.Signal.
    Signal: bound ? { type: 'ComponentReference', path: 'Cell/Pulse', componentType: 'PLCOutputBool' } : null,
    Edge: 'Rising', Sound: 'Cut', Volume: 0.5, MinInterval: 0.05, Render: 'Synth',
  };
  node.userData.realvirtual = { WebSoundEvent: data };
  registry.registerNode(path, node);
  const signalStore = new SignalStore();
  signalStore.register('Pulse', 'Cell/Pulse', false, 'PLCOutputBool');
  signalStore.register('OtherPulse', 'Cell/OtherPulse', false, 'PLCOutputBool');
  for (const name of ['Pulse', 'OtherPulse']) {
    const signal = new Object3D(); signal.name = name; scene.add(signal);
    registry.registerNode(`Cell/${name}`, signal);
    registry.register('PLCOutputBool', `Cell/${name}`, { address: `Cell/${name}`, signalName: name });
  }
  const manager = new SignalBindingManager(signalStore, registry); managers.push(manager);
  const features = new FeatureLoader(viewer);
  const overlay = new RvExtrasEditorPlugin();
  (overlay as unknown as { _viewer: RVViewer })._viewer = viewer;
  Object.assign(viewer, {
    signalStore, signalBindingManager: manager, signalReapply: new SignalReapplyRegistry(), features,
    simTime: 0, behaviors: { getActiveBinds: () => [] },
    markRenderDirty() {},
    getPlugin: (id: string) => id === plugin.id ? plugin : id === overlay.id ? overlay : undefined,
  });
  features.define({
    id: 'web-sound-event', label: 'Signal event sounds', origin: 'core',
    activation: ['component:WebSoundEvent'], load: async () => eventBody,
  });
  await features.ensure('web-sound-event', 'component:WebSoundEvent');
  const event = new RVWebSoundEvent(node);
  event.Signal = bound ? 'Cell/Pulse' : null; event.Volume = data.Volume; event.Render = 'Synth';
  registry.register('WebSoundEvent', path, event);
  event.init({ registry, signalStore, scene, reapply: viewer.signalReapply, expectSceneReady: false } as ComponentContext);
  events.push(event);
  return { viewer, plugin, registry, event, path, data, signalStore, manager, overlay };
}

describe('Sound inspector (plan-2019 9.8)', () => {
  it('registers renderers for Variant, Volume and CoastDown (not for Kind)', () => {
    expect(fieldRendererRegistry.getRenderer('Sound', 'Variant')).toBe(LazyVariant);
    expect(fieldRendererRegistry.getRenderer('Sound', 'Volume')).toBe(SoundVolumeRenderer);
    expect(fieldRendererRegistry.getRenderer('Sound', 'CoastDown')).toBe(SoundCoastDownRenderer);
    expect(fieldRendererRegistry.getRenderer('Sound', 'Kind')).toBeNull();
    // plan-2280 F6: Render keeps the generic enum dropdown (schema-driven, like Kind).
    expect(fieldRendererRegistry.getRenderer('Sound', 'Render')).toBeNull();
  });

  it('filters the Type options by the effective kind', () => {
    expect(variantOptionsFor('Auto', false)).toEqual(['Auto', 'Large', 'Medium', 'Small']);
    expect(variantOptionsFor('Auto', true)).toEqual(['Auto', 'Hard', 'Cushioned']);
    expect(variantOptionsFor('Drive', true)).toEqual(['Auto', 'Large', 'Medium', 'Small']);
    expect(variantOptionsFor('Hydraulic', true)).toEqual(['Auto']);
    expect(autoHintFor('Auto', false)).toBe('Auto → Medium');
    expect(autoHintFor('Auto', true)).toBe('Auto → Cushioned');
  });

  it('renders the filtered choice, the Auto hint and the Preview button', () => {
    const scene = new Scene();
    const { viewer } = viewerWith(scene);
    const { path } = makeSound(scene, 'Auto', true);
    const onEdit = vi.fn();
    render(<SoundVariantRenderer {...props(path, 'Auto', viewer, onEdit)} />);
    expect(screen.getByTestId('rv-sound-auto-hint').textContent).toBe('Auto → Cushioned');
    fireEvent.mouseDown(screen.getByRole('combobox'));
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['Auto', 'Hard', 'Cushioned']);
    fireEvent.click(screen.getByRole('option', { name: 'Hard' }));
    expect(onEdit).toHaveBeenCalledWith('Hard');
    expect(screen.getByRole('button', { name: 'Preview' })).toBeTruthy();
  });

  it.each(['Auto', 'Full', 'Off'])('Coast down offers Auto / Full / Off and writes %s', (choice) => {
    const onEdit = vi.fn();
    render(<SoundCoastDownRenderer {...props('x', choice === 'Auto' ? 'Full' : 'Auto', null, onEdit)} fieldName="CoastDown" />);
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Coast down' }));
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['Auto', 'Full', 'Off']);
    fireEvent.click(screen.getByRole('option', { name: choice }));
    expect(onEdit).toHaveBeenCalledWith(choice);
  });

  it('shows Auto for an absent CoastDown field', () => {
    render(<SoundCoastDownRenderer {...props('x', undefined)} fieldName="CoastDown" />);
    expect(screen.getByRole('combobox', { name: 'Coast down' }).textContent).toBe('Auto');
  });

  it('bounds the volume at 0–100 % and writes 0..1', () => {
    const onEdit = vi.fn();
    render(<SoundVolumeRenderer {...props('x', 0.5, null, onEdit)} fieldName="Volume" />);
    const input = screen.getByLabelText('Sound volume') as HTMLInputElement;
    expect(screen.getByTestId('rv-number-range').textContent).toBe('0…100');
    fireEvent.change(input, { target: { value: '250' } });
    fireEvent.blur(input);
    expect(onEdit).toHaveBeenLastCalledWith(1);
  });

  it('Preview reaches a voice of the engine — with sound globally off (C9)', async () => {
    FakeAudioContext.reset();
    setAudioContextFactory(fakeAudioFactory());
    const scene = new Scene();
    const camera = new PerspectiveCamera();
    const registry = new NodeRegistry();
    const viewer = {
      scene, camera, registry, renderer: {}, isSimulationPaused: false,
      on: () => () => {},
      getPlugin: (id: string) => (id === 'sound-system' ? plugin : undefined),
    } as unknown as RVViewer;
    const plugin = new SoundSystemPlugin();
    plugins.push(plugin);
    plugin.init(viewer);
    const { sound, path } = makeSound(scene, 'Drive', false);
    registry.registerNode(path, sound.node);
    expect(getSoundSettings().enabled).toBe(false);
    render(<SoundVariantRenderer {...props(path, 'Auto', viewer)} />);
    const dispatch = vi.spyOn(commandRegistry, 'execute');
    const gesture = vi.spyOn(plugin, 'previewFromGesture');
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    expect(dispatch).toHaveBeenCalledWith('sound.preview', { path, componentType: 'Sound' }, { viewer, origin: 'ui' });
    expect(gesture).toHaveBeenCalledExactlyOnceWith(path, 'Sound');
    expect(getSharedAudioContext()).not.toBeNull();
    await gesture.mock.results[0].value;
    expect(plugin.engine?.previewing).toBe(true);
    const ctx = getSharedAudioContext() as unknown as FakeAudioContext;
    expect(ctx.state).toBe('running');
    // Render frames: the preview source (a run-up of this Sound) gets a voice.
    for (let i = 0; i < 40; i++) { ctx.currentTime += 1 / 60; plugin.onRender(1 / 60); }
    const voice = plugin.engine!.voices.find((v) => v.source >= 0);
    expect(voice).toBeDefined();
    expect(plugin.engine!.sources[voice!.source].node).toBe(sound.node);
    // After the preview the context is suspended again (sound is still off).
    for (let i = 0; i < 120; i++) { ctx.currentTime += 1 / 60; plugin.onRender(1 / 60); }
    expect(plugin.engine!.previewing).toBe(false);
    expect(ctx.state).toBe('suspended');
  });
  it('two viewers with the same paths: the inspector edits and previews only the Sound of its own viewer (fix-1 #9)', async () => {
    FakeAudioContext.reset();
    setAudioContextFactory(fakeAudioFactory());
    const sceneA = new Scene(); const sceneB = new Scene();
    const a = viewerWith(sceneA); const b = viewerWith(sceneB);
    // Same node name → the same computed path in both viewers.
    const sa = makeSound(sceneA, 'Auto', false);
    const sb = makeSound(sceneB, 'Auto', true);
    sb.sound.node.name = sa.sound.node.name;
    expect(NodeRegistry.computeNodePath(sb.sound.node)).toBe(sa.path);
    expect(findSoundAt(a.viewer, sa.path)).toBe(sa.sound);
    expect(findSoundAt(b.viewer, sa.path)).toBe(sb.sound);
    expect(findSoundAt(null, sa.path)).toBeNull();
    // Placed content: the registry path is authoritative, not the computed one.
    b.registry.registerNode('Layout/Machine_1/' + sa.path, sb.sound.node);
    expect(findSoundAt(b.viewer, 'Layout/Machine_1/' + sa.path)).toBe(sb.sound);
    expect(findSoundAt(b.viewer, sa.path)).toBeNull();
    // Viewer B's inspector shows B's kind (Cylinder) and previews B's Sound only.
    render(<SoundVariantRenderer {...props('Layout/Machine_1/' + sa.path, 'Auto', b.viewer)} />);
    expect(screen.getByTestId('rv-sound-auto-hint').textContent).toBe('Auto → Cushioned');
    const gesture = vi.spyOn(b.plugin, 'previewFromGesture');
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    await gesture.mock.results[0].value;
    expect(b.plugin.engine?.previewing).toBe(true);
    expect(a.plugin.engine).toBeNull();
    // The preview source is a stroke of B's node (Cylinder), A's Sound is not involved.
    const nodes = b.plugin.engine!.sources.map((v) => v.node);
    expect(nodes).toContain(sb.sound.node);
    expect(nodes).not.toContain(sa.sound.node);
    expect(b.plugin.engine!.sources.find((v) => v.node === sb.sound.node)!.kind).toBe('Cylinder');
  });
});

describe('WebSoundEvent inspector (plan-2283 F6)', () => {
  it('registers every property editor and leaves Signal to the standard schema slot', () => {
    for (const field of ['Edge', 'Sound', 'Render']) {
      expect(fieldRendererRegistry.getRenderer('WebSoundEvent', field)).toBe(LazyEventEnum);
    }
    expect(fieldRendererRegistry.getRenderer('WebSoundEvent', 'Volume')).toBe(SoundVolumeRenderer);
    expect(fieldRendererRegistry.getRenderer('WebSoundEvent', 'MinInterval')).toBe(LazyEventInterval);
    expect(fieldRendererRegistry.getRenderer('WebSoundEvent', 'Signal')).toBeNull();
  });

  it.each([
    { field: 'Edge', choices: ['Rising', 'Falling', 'Both'], fallback: 'Rising' },
    { field: 'Sound', choices: ['Cut', 'Click', 'Clack', 'Valve', 'Beep', 'Custom'], fallback: 'Cut' },
    { field: 'Render', choices: ['Auto', 'Synth'], fallback: 'Auto' },
  ])('$field offers all schema options, shows its default and edits each choice', ({ field, choices, fallback }) => {
    const onEdit = vi.fn();
    const editor = (value: unknown) => <WebSoundEventEnumRenderer {...props('x', value, null, onEdit)}
      componentType="WebSoundEvent" fieldName={field} />;
    const { rerender } = render(editor(undefined));
    expect(screen.getByRole('combobox', { name: field }).textContent).toBe(fallback);
    // Visit the default last: selecting the current MUI value emits no change.
    for (const choice of [...choices.filter(c => c !== fallback), fallback]) {
      fireEvent.mouseDown(screen.getByRole('combobox', { name: field }));
      expect(screen.getAllByRole('option').map(o => o.textContent)).toEqual(choices);
      fireEvent.click(screen.getByRole('option', { name: choice }));
      expect(onEdit).toHaveBeenLastCalledWith(choice);
      rerender(editor(choice));
    }
  });

  it('shows the custom format without exposing the encoded payload in a text box', () => {
    const Clip = 'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQQAAACA/4AA';
    const { container } = render(<WebSoundEventEnumRenderer {...props('x', 'Custom', null)}
      fieldName="Sound" componentType="WebSoundEvent" data={{ Clip }} />);
    expect(container.textContent).toContain('Embedded WAV');
    expect(container.innerHTML).not.toContain(Clip);
    expect(fieldRendererRegistry.isFieldVisible('WebSoundEvent', 'Clip', { Clip })).toBe(false);
  });

  it('renders all editors together and writes through the component edit command', async () => {
    const r = await eventFixture();
    ensureComponentCommandsRegistered();
    const write = vi.spyOn(r.overlay, 'updateOverlayField');
    const commands: Promise<ExecuteResult>[] = [];
    render(<ComponentSection nodePath={r.path} componentType="WebSoundEvent" data={r.data}
      overriddenFields={new Set()} consumedOnly viewer={r.viewer} signalStore={r.signalStore}
      onFieldReset={vi.fn()} onResetComponent={vi.fn()}
      onFieldEdit={(field, value) => {
        commands.push(commandRegistry.execute('component.setFields', {
          path: r.path, type: 'WebSoundEvent', props: JSON.stringify({ [field]: value }),
        }, { origin: 'ui', viewer: r.viewer }));
      }} />);
    expect(screen.getByTestId('slot-row-.-mapped-signal-Signal')).toBeTruthy();
    await prepareEventEditors();
    screen.getByRole('combobox', { name: 'Edge' });
    for (const [field, choice] of [['Edge', 'Both'], ['Sound', 'Beep'], ['Render', 'Auto']]) {
      fireEvent.mouseDown(screen.getByRole('combobox', { name: field }));
      fireEvent.click(screen.getByRole('option', { name: choice }));
      expect(await commands.at(-1)).toMatchObject({ ok: true, value: { applied: { [field]: choice }, rejected: [] } });
    }
    for (const [label, inputValue, field, expected] of [
      ['Sound volume', '75', 'Volume', 0.75],
      ['Min interval', '0.25', 'MinInterval', 0.25],
    ] as const) {
      const input = screen.getByLabelText(label);
      fireEvent.change(input, { target: { value: inputValue } });
      fireEvent.blur(input);
      expect(await commands.at(-1)).toMatchObject({ ok: true, value: { applied: { [field]: expected }, rejected: [] } });
      expect(write).toHaveBeenCalledWith(r.path, 'WebSoundEvent', field, expected, expect.any(Function), expect.anything(), false);
    }
    expect(r.overlay.getSnapshot().overlay?.nodes[r.path]?.WebSoundEvent)
      .toMatchObject({ Edge: 'Both', Sound: 'Beep', Render: 'Auto', Volume: 0.75, MinInterval: 0.25 });
  });

  it('uses the standard PLCOutputBool slot picker and binding manager', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const r = await eventFixture();
    const onFieldEdit = vi.fn();
    render(<ComponentSection nodePath={r.path} componentType="WebSoundEvent" data={r.data}
      overriddenFields={new Set()} consumedOnly viewer={r.viewer} signalStore={r.signalStore}
      onFieldEdit={onFieldEdit} onFieldReset={vi.fn()} onResetComponent={vi.fn()} />);
    await prepareEventEditors();
    const slot = screen.getByTestId('slot-row-.-mapped-signal-Signal');
    markSignalDropCandidates({ name: 'OtherPulse', origin: 'internal', direction: 'output', plcType: 'PLCOutputBool' });
    expect(slot.getAttribute('data-rv-drop-state')).toBe('candidate');
    clearSignalDropCandidates();
    markSignalDropCandidates({ name: 'Feedback', origin: 'internal', direction: 'input', plcType: 'PLCInputBool' });
    expect(slot.getAttribute('data-rv-drop-state')).not.toBe('candidate');
    clearSignalDropCandidates();
    expect(within(slot).getByLabelText('signal for Signal')).toBeTruthy();
    await pickSignal(within(slot).getByLabelText('signal for Signal'), 'OtherPulse');
    act(() => r.manager.tick(0.02));
    expect(r.manager.getBindingLiveness(r.path, 'Signal', '.')).toBe('live');
    expect(screen.getByLabelText('unbind Signal')).toBeTruthy();
    // Signal connections use the binding editor, never scalar onFieldEdit.
    expect(onFieldEdit).not.toHaveBeenCalled();
  });

  it('binds an empty Signal slot, clears its problem and silently seeds each new binding', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const r = await eventFixture(false);
    // Observe the sound runtime's subscriptions only. Picker/slot SignalBadges
    // also subscribe to the store, including during the picker's exit transition.
    const eventSubscriptions = new Set<() => void>();
    const subscribeDirectSignal = r.event.subscribeDirectSignal.bind(r.event);
    vi.spyOn(r.event, 'subscribeDirectSignal').mockImplementation(callback => {
      const dispose = subscribeDirectSignal(callback);
      const unsubscribe = (): void => {
        dispose();
        eventSubscriptions.delete(unsubscribe);
      };
      eventSubscriptions.add(unsubscribe);
      return unsubscribe;
    });
    const writer = createSignalWriter(r.signalStore, 'test:event-inspector', 'interface');
    writer.set('OtherPulse', true);
    setAudioContextFactory(fakeAudioFactory());
    setSoundEnabled(true);
    await r.plugin.activateFromGesture();
    const shot = vi.spyOn(r.plugin.engine!, 'playEventShot');
    const missing = () => getProblems().some(p => p.code === WEB_SOUND_EVENT_NO_SIGNAL_CODE);
    expect(r.event.active).toBe(false);
    expect(eventSubscriptions.size).toBe(0);
    expect(missing()).toBe(true);
    const onFieldEdit = vi.fn();
    render(<ComponentSection nodePath={r.path} componentType="WebSoundEvent" data={r.data}
      overriddenFields={new Set()} consumedOnly viewer={r.viewer} signalStore={r.signalStore}
      onFieldEdit={onFieldEdit} onFieldReset={vi.fn()} onResetComponent={vi.fn()} />);
    await prepareEventEditors();
    const slot = screen.getByTestId('slot-row-.-direct-property-Signal');
    markSignalDropCandidates({ name: 'OtherPulse', origin: 'internal', direction: 'output', plcType: 'PLCOutputBool' });
    expect(slot.getAttribute('data-rv-drop-state')).toBe('candidate');
    clearSignalDropCandidates();
    await pickSignal(within(slot).getByLabelText('signal for Signal'), 'OtherPulse');
    act(() => r.manager.tick(0.02));
    expect(r.event.active).toBe(true);
    expect(missing()).toBe(false);
    expect(eventSubscriptions.size).toBe(1);
    expect(shot).not.toHaveBeenCalled();
    r.viewer.signalReapply.reapplyAll();
    expect(shot).not.toHaveBeenCalled();
    writer.set('OtherPulse', false); writer.set('OtherPulse', true);
    expect(shot).toHaveBeenCalledTimes(1);

    await editBinding(() => fireEvent.click(screen.getByLabelText('unbind Signal')));
    expect(r.event.active).toBe(false);
    expect(eventSubscriptions.size).toBe(0);
    expect(r.manager.getBindingLiveness(r.path, 'Signal', '.')).toBeUndefined();
    expect(missing()).toBe(true);
    Object.assign(r.viewer, { simTime: 1 });
    writer.set('OtherPulse', false); writer.set('OtherPulse', true);
    expect(shot).toHaveBeenCalledTimes(1);
    writer.set('Pulse', true);
    await pickSignal(screen.getByLabelText('signal for Signal'), 'Pulse');
    act(() => r.manager.tick(0.02));
    expect(r.event.active).toBe(true);
    expect(missing()).toBe(false);
    expect(eventSubscriptions.size).toBe(1);
    expect(shot).toHaveBeenCalledTimes(1);
    Object.assign(r.viewer, { simTime: 1 });
    writer.set('Pulse', false); writer.set('Pulse', true);
    expect(shot).toHaveBeenCalledTimes(2);
    expect(onFieldEdit).not.toHaveBeenCalled();
  });

  it('re-resolves a Signal field edit and replaces the edge base without firing', async () => {
    const r = await eventFixture();
    const writer = createSignalWriter(r.signalStore, 'test:event-field-edit', 'interface');
    writer.set('OtherPulse', true);
    setAudioContextFactory(fakeAudioFactory());
    setSoundEnabled(true);
    await r.plugin.activateFromGesture();
    const shot = vi.spyOn(r.plugin.engine!, 'playEventShot');
    r.data.Signal = { type: 'ComponentReference', path: 'Cell/OtherPulse', componentType: 'PLCOutputBool' };
    reapplySchemaForComponent(r.viewer, r.path, 'WebSoundEvent');
    expect(r.event.Signal).toBe('Cell/OtherPulse');
    expect(r.signalStore.listenerCount('Pulse')).toBe(0);
    expect(r.signalStore.listenerCount('OtherPulse')).toBe(1);
    expect(shot).not.toHaveBeenCalled();
    writer.set('OtherPulse', false); writer.set('OtherPulse', true);
    expect(shot).toHaveBeenCalledTimes(1);
  });

  it.each([{ typed: '-25', expected: 0 }, { typed: '250', expected: 1 }])(
    'bounds typed volume $typed percent before writing $expected', ({ typed, expected }) => {
      const onEdit = vi.fn();
      const Volume = fieldRendererRegistry.getRenderer('WebSoundEvent', 'Volume')!;
      render(<Volume {...props('x', 0.5, null, onEdit)} componentType="WebSoundEvent" fieldName="Volume" />);
      const input = screen.getByLabelText('Sound volume');
      expect(screen.getByText('%')).toBeTruthy();
      fireEvent.change(input, { target: { value: typed } });
      expect(onEdit).not.toHaveBeenCalled();
      fireEvent.blur(input);
      expect(onEdit).toHaveBeenLastCalledWith(expected);
    },
  );

  it('bounds the volume slider at 0 and 100 percent and writes normalized values', async () => {
    // Native input: real timers, polling accepted (LOP #365).
    const onEdit = vi.fn();
    render(<SoundVolumeRenderer {...props('x', 0.5, null, onEdit)} componentType="WebSoundEvent" fieldName="Volume" />);
    const slider = screen.getByRole('slider', { name: 'Sound volume percent' });
    expect(slider.getAttribute('min')).toBe('0');
    expect(slider.getAttribute('max')).toBe('100');
    slider.focus();
    await userEvent.keyboard('{End}');
    expect(onEdit).toHaveBeenLastCalledWith(1);
    await userEvent.keyboard('{Home}');
    expect(onEdit).toHaveBeenLastCalledWith(0);
    expect(onEdit.mock.calls.every(([value]) => value >= 0 && value <= 1)).toBe(true);
  });

  it('shows the default interval in seconds and clamps a negative input to zero', () => {
    const onEdit = vi.fn();
    render(<WebSoundEventMinIntervalRenderer {...props('x', undefined, null, onEdit)}
      componentType="WebSoundEvent" fieldName="MinInterval" />);
    const input = screen.getByLabelText('Min interval') as HTMLInputElement;
    expect(input.value).toBe('0.05');
    expect(screen.getByText('s')).toBeTruthy();
    expect(screen.getByTestId('rv-number-range').textContent).toBe('≥ 0');
    fireEvent.change(input, { target: { value: '-2' } });
    expect(onEdit).not.toHaveBeenCalled();
    fireEvent.blur(input);
    expect(onEdit).toHaveBeenLastCalledWith(0);
  });

  it('Preview dispatches synchronously from a trusted click and plays once with sound off', async () => {
    // Native input: real timers, polling accepted (LOP #365).
    const r = await eventFixture();
    const creationGestures: boolean[] = [];
    const creationInClick: boolean[] = [];
    let inClick = false;
    setAudioContextFactory(() => {
      creationGestures.push(navigator.userActivation.isActive);
      creationInClick.push(inClick);
      return fakeAudioFactory()();
    });
    const dispatch = vi.spyOn(commandRegistry, 'execute');
    const gesture = vi.spyOn(r.plugin, 'previewFromGesture');
    const oneShots = audio.audioStats.oneShots;
    render(<div onClickCapture={() => { inClick = true; }} onClick={() => { inClick = false; }}>
      <WebSoundEventEnumRenderer {...props(r.path, 'Cut', r.viewer)} componentType="WebSoundEvent" fieldName="Sound" />
    </div>);
    expect(getSoundSettings().enabled).toBe(false);
    await userEvent.click(screen.getByRole('button', { name: 'Preview' }));
    expect(dispatch).toHaveBeenCalledWith('sound.preview', { path: r.path, componentType: 'WebSoundEvent' },
      { viewer: r.viewer, origin: 'ui' });
    expect(gesture).toHaveBeenCalledExactlyOnceWith(r.path, 'WebSoundEvent');
    expect(creationGestures).toEqual([true]);
    expect(creationInClick).toEqual([true]);
    expect(await dispatch.mock.results[0].value).toMatchObject({ ok: true });
    expect(audio.audioStats.oneShots).toBe(oneShots + 1);
    expect(r.plugin.engine?.enabled).toBe(false);
    expect(getSoundSettings().enabled).toBe(false);
  });
});
