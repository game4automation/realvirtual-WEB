// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * view-commands — the VIEW commands of the open core (plan-761).
 *
 * One definition per action, several views:
 *
 * | Command             | UI view                                   | MCP tool                 |
 * |---------------------|-------------------------------------------|--------------------------|
 * | `view.renderMode`   | Render-mode pill (Unlit / Shaded / Toon / | `web_view_render_mode`   |
 * |                     | Ray traced when gated in), Visual tab     |                          |
 * |                     | dropdown                                  |                          |
 * | `view.visualPreset` | The two quality rows of the render-mode    | `web_view_visual_preset` |
 * |                     | menu, Visual tab preset dropdown           |                          |
 * | `view.sound`        | Sound segment of the view cluster          | `web_execute`            |
 * | `view.soundVolume`  | Volume slider of the Sound segment         | `web_execute`            |
 * | `view.liveForces`   | Axis Forces window controls (plan-2282)    | `web_execute`            |
 * | `view.environment`  | Visual tab "Environment" row (plan-792)    | `web_execute`            |
 *
 * The two axes are deliberately separate commands on ONE menu: `view.renderMode`
 * is the shading mode, `view.visualPreset` the quality dials (resolution,
 * antialias, shadow map, AO, reflection, UI blur). Folding the dials into
 * `setRenderMode` was rejected (plan-591 §7 alt. 3) — that setter is on purpose
 * limited to mode plus lighting.
 *
 * `'wireframe'` is deliberately NOT a value of `view.renderMode`: the editor's
 * wireframe view stays with `editor.wireframe` (Shift+Z, `web_editor_shortcut`),
 * the pill's fourth segment is a view of that command.
 *
 * The descriptors are open and eager. Render mode, preset and environment
 * honour the Visual tab lock. Adaptive quality is a separate browser
 * preference with its own release gate and lazy implementation.
 */

import {
  CommandError,
  commandRegistry,
  type CommandDescriptor,
  type CommandImpl,
  type CommandMcpMirror,
  type CommandRegistry,
} from './rv-command-registry';
import {
  NO_RENDER_MODE_CONTEXT, RENDER_MODES, isRenderMode, renderModeUnavailableReason, type RenderMode,
} from '../rv-render-modes';
import { RAYTRACED_UNAVAILABLE_MESSAGE } from '../engine/rv-raytraced-hook';
import { isReleased } from '../rv-release-gate';
import { renderModeLockReason, setRenderMode } from './render-mode-controller';
import {
  applyVisualPresetByName, presetsForSource,
  type ApplyPresetResult, type PresetSource,
} from './visual-presets';
import { environmentInvalidReason, isKnownEnvironment, setEnvironmentScene } from './environment-scenes';
import { getAiClicks, setAiClicks } from './ai-click-choreography-store';
import { clampSoundVolume, getSoundSettings, setSoundEnabled, setSoundVolume } from './sound-settings-store';
import { ensureSoundPreviewCommandRegistered } from './sound-preview-command';
import { ERR_EDITOR_UNAVAILABLE } from '../editor/rv-editor-guard-core';

// ─── Args ───────────────────────────────────────────────────────────────

export interface RenderModeArgs { readonly mode: RenderMode | string }

export interface VisualPresetArgs {
  readonly name: string;
  /**
   * Which tier the name is resolved from. `'shipped'` = only `public/presets`
   * — what the two fixed quality rows mean (plan-591 F12); `'any'` (the
   * default) = published + browser-local, the generic MCP / dialog path.
   */
  readonly source?: PresetSource;
}

// ─── Reasons ────────────────────────────────────────────────────────────

/** `mode must be one of simple|default|toon|raytraced` — derived from RENDER_MODES, never a second list. */
export const RENDER_MODE_INVALID = `mode must be one of ${RENDER_MODES.map((m) => m.id).join('|')}`;

/**
 * `name must be one of <names>` — built at CALL time from the very list the
 * apply will resolve against, never a second list (same rule as
 * {@link RENDER_MODE_INVALID}, which can be a constant only because the render
 * modes are compile-time constants; presets are not — they are fetched files
 * plus localStorage).
 */
export function visualPresetInvalid(source?: PresetSource): string {
  const names = presetsForSource(source).map((p) => p.name);
  return names.length
    ? `name must be one of ${names.join('|')}`
    : 'no visual presets are available';
}

// ─── Button keys (the ONE formula for views and bindings) ───────────────

export const VIEW_RENDER_MODE_COMMAND = 'view.renderMode';
export const renderModeKey = (mode: string): string => `${VIEW_RENDER_MODE_COMMAND}:${mode}`;

export const VIEW_VISUAL_PRESET_COMMAND = 'view.visualPreset';
export const visualPresetKey = (name: string): string => `${VIEW_VISUAL_PRESET_COMMAND}:${name}`;

// ─── Implementation ─────────────────────────────────────────────────────

const renderMode: CommandImpl<RenderModeArgs, { renderMode: RenderMode; wireframe: false }> = {
  enabled: (ctx, a) => {
    const lock = renderModeLockReason();
    if (lock) return { reason: lock };
    if (!isRenderMode(a?.mode)) return { reason: RENDER_MODE_INVALID };
    // plan-762 F2: the registry's backend gate — a gated mode (raytraced) is
    // refused with the reason why (no real WebGPU / no backend in this build).
    const gate = renderModeUnavailableReason(
      a.mode, ctx?.viewer?.renderModeContext ?? NO_RENDER_MODE_CONTEXT, RAYTRACED_UNAVAILABLE_MESSAGE,
    );
    if (gate) return { reason: gate };
    return true;
  },
  run: (ctx, a) => {
    if (!isRenderMode(a?.mode)) throw new CommandError(RENDER_MODE_INVALID);
    const mode = a.mode as RenderMode;
    setRenderMode(ctx.viewer, mode);
    return { renderMode: mode, wireframe: false };
  },
};

/**
 * Apply a named visual preset — the quality axis (plan-591).
 *
 * `enabled()` and `run()` both go through `presetsForSource(a?.source)`: ONE
 * expression, two use sites. Checking against `listPresets()` while a fixed row
 * means `'shipped'` would validate against a different set than the one applied
 * — and a browser-local "Default" would hijack "Max Quality" again.
 *
 * No fallback to the other tier: if the shipped preset is missing (the manifest
 * fetch failed silently), the row is disabled with a reason and the command
 * refuses — never a quiet substitution.
 */
const visualPreset: CommandImpl<VisualPresetArgs, ApplyPresetResult> = {
  enabled: (_ctx, a) => {
    const lock = renderModeLockReason();
    if (lock) return { reason: lock };
    const names = presetsForSource(a?.source).map((p) => p.name);
    if (!a?.name || !names.includes(a.name)) return { reason: visualPresetInvalid(a?.source) };
    return true;
  },
  run: (ctx, a) => {
    // `source` travels to the apply; NEVER just the name (see above).
    const result = applyVisualPresetByName(ctx.viewer, a.name, a.source ?? 'any');
    // Unreachable through the registry (`enabled` gates the dispatch), but a
    // direct caller must not get a silent no-op.
    if (!result) throw new Error(visualPresetInvalid(a?.source));
    return result;
  },
};

// ─── Sound (plan-2019 §2.7) ─────────────────────────────────────────────

export interface SoundArgs {
  /** true = on, false = off, omitted = toggle. */
  readonly on?: boolean;
}
export interface SoundVolumeArgs {
  /** Master volume 0..1. */
  readonly value: number;
}

export const VIEW_SOUND_COMMAND = 'view.sound';
export const VIEW_SOUND_VOLUME_COMMAND = 'view.soundVolume';
export const SOUND_VOLUME_INVALID = 'value must be a number from 0 to 1';

/**
 * Drive sounds on / off. Without a user gesture the browser keeps the audio
 * context suspended until the next click or key press — the state is set anyway.
 */
const sound: CommandImpl<SoundArgs, { on: boolean }> = {
  enabled: () => true,
  run: (_ctx, a) => {
    const on = typeof a?.on === 'boolean' ? a.on : !getSoundSettings().enabled;
    setSoundEnabled(on);
    return { on };
  },
};

export const VIEW_AI_CLICKS_COMMAND = 'view.aiClicks';
const aiClicks: CommandImpl<SoundArgs, { on: boolean }> = {
  enabled: () => true,
  run: (_ctx, a) => {
    const on = typeof a?.on === 'boolean' ? a.on : !getAiClicks();
    setAiClicks(on);
    return { on };
  },
};

const soundVolume: CommandImpl<SoundVolumeArgs, { volume: number }> = {
  enabled: (_ctx, a) => {
    const v = a?.value;
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1) return { reason: SOUND_VOLUME_INVALID };
    return true;
  },
  run: (_ctx, a) => {
    setSoundVolume(clampSoundVolume(a.value));
    return { volume: getSoundSettings().volume };
  },
};

// ─── Environment scene (plan-792) ───────────────────────────────────────

export interface EnvironmentArgs {
  /** `'none'` or an id of `public/environments/index.json`. */
  readonly id: string;
}

export const VIEW_ENVIRONMENT_COMMAND = 'view.environment';

/**
 * Put the model into an environment scene (a baked hall with its own sky), or take it out again
 * with `id: 'none'`. View state like the render mode: persisted in the visual settings, no document
 * edit, no history step. The Visual tab's "Environment" row is a view of this command; a visual
 * preset sets the same field through `view.visualPreset`.
 */
const environment: CommandImpl<EnvironmentArgs, { environment: string }> = {
  enabled: (_ctx, a) => {
    const lock = renderModeLockReason();
    if (lock) return { reason: lock };
    if (!isKnownEnvironment(a?.id)) return { reason: environmentInvalidReason() };
    return true;
  },
  run: (ctx, a) => {
    if (!isKnownEnvironment(a?.id)) throw new CommandError(environmentInvalidReason());
    setEnvironmentScene(ctx.viewer, a.id);
    return { environment: a.id };
  },
};

// plan-2282: forwarder lazy in live-forces-view-command.ts
export const VIEW_LIVE_FORCES_COMMAND = 'view.liveForces';

type ViewDescriptor = CommandDescriptor<never, unknown>;
type ViewImpl = CommandImpl<never, unknown>;
type ViewSpec = Pick<ViewDescriptor, 'id' | 'label' | 'argsSchema' | 'buttonKey' | 'mcp'> & { impl: ViewImpl };

const PREFERENCE_SPECS: readonly ViewSpec[] = [
  { id: VIEW_AI_CLICKS_COMMAND, label: 'Show AI clicks', argsSchema: { on: 'boolean' }, impl: aiClicks as ViewImpl },
  { id: VIEW_SOUND_COMMAND, label: 'Sound', argsSchema: { on: 'boolean' }, impl: sound as ViewImpl },
  { id: VIEW_SOUND_VOLUME_COMMAND, label: 'Sound volume', argsSchema: { value: 'number' }, impl: soundVolume as ViewImpl },
  { id: VIEW_ENVIRONMENT_COMMAND, label: 'Environment', argsSchema: { id: 'string' }, impl: environment as ViewImpl },
];

// ─── Descriptors ────────────────────────────────────────────────────────

type P = CommandMcpMirror['params'][number];
const req = (name: string, type = 'string'): P => ({ name, type, required: true });
const opt = (name: string, type = 'string'): P => ({ name, type, required: false });

const SPECS: readonly ViewSpec[] = [
  {
    id: VIEW_RENDER_MODE_COMMAND,
    label: 'Render mode',
    argsSchema: { mode: 'string' },
    buttonKey: (a: RenderModeArgs) => renderModeKey(String(a?.mode ?? '')),
    mcp: { tool: 'web_view_render_mode', params: [req('mode', 'string')] },
    impl: renderMode as ViewImpl,
  },
  {
    id: VIEW_VISUAL_PRESET_COMMAND,
    label: 'Visual preset',
    argsSchema: { name: 'string', source: 'string' },
    buttonKey: (a: VisualPresetArgs) => visualPresetKey(String(a?.name ?? '')),
    mcp: {
      tool: 'web_view_visual_preset',
      params: [req('name', 'string'), opt('source', 'string')],
    },
    impl: visualPreset as ViewImpl,
  },
];

/** The view.* command ids (preload, tests). */
export const VIEW_COMMAND_IDS: readonly string[] = [
  ...SPECS.map((s) => s.id), 'view.isolate', 'view.sourceMarkers', VIEW_AI_CLICKS_COMMAND, VIEW_SOUND_COMMAND, VIEW_SOUND_VOLUME_COMMAND,
  VIEW_ENVIRONMENT_COMMAND, VIEW_LIVE_FORCES_COMMAND,
];

function eager({ impl, ...spec }: ViewSpec): ViewDescriptor {
  return {
    ...spec, readOnly: false, scope: 'none', available: true, unavailableReason: 'Not available',
    eagerImpl: impl, impl: () => Promise.resolve(impl),
  };
}

/** Build the view descriptors without registering them. */
export function createViewCommandDescriptors(): ViewDescriptor[] {
  return [...SPECS.map(eager), ...SESSION_VIEW_SPECS.map((s): ViewDescriptor => ({
    ...s, scope: 'none', available: true, unavailableReason: 'Not available',
  })), ...PREFERENCE_SPECS.map(eager)];
}

// ─── editor.wireframe ──────────────────────────────────────────────────────

/** The wireframe view of the editor (Shift+Z, fourth segment of the render-mode pill). */
export const EDITOR_WIREFRAME_COMMAND = 'editor.wireframe';

/** `on` omitted / null = flip the current state (the key press); a boolean sets it. */
export interface WireframeArgs { readonly on?: boolean | null }

/**
 * `editor.wireframe` — view state, not a document edit: no op, no undo. The swap itself is
 * open viewer code (rv-wireframe-view.ts), so the implementation is open too.
 *
 * It lives here and not in `editor-command-descriptors.ts` because the render-mode pill shows
 * it from the first frame, and that pill was the one edge that pulled the whole editor
 * descriptor table into the start-up graph (plan-2364). Everything else about it is unchanged:
 * the id, the `editor` scope, the shortcut, the availability and the button key are the ones
 * the editor table gave it.
 */
export function createWireframeCommandDescriptor(): CommandDescriptor<never, unknown> {
  const impl = {
    enabled: () => true,
    run: (ctx, args: WireframeArgs) => {
      const on = typeof args?.on === 'boolean' ? args.on : !ctx.viewer.wireframe;
      ctx.viewer.wireframe = on;
      return { wireframe: on };
    },
  } as CommandImpl<never, unknown>;
  return {
    id: EDITOR_WIREFRAME_COMMAND,
    label: 'Wireframe',
    readOnly: false,
    shortcut: 'Shift+Z',
    scope: 'editor',
    available: true,
    unavailableReason: ERR_EDITOR_UNAVAILABLE,
    buttonKey: () => EDITOR_WIREFRAME_COMMAND,
    argsSchema: { on: 'boolean' },
    impl: () => Promise.resolve(impl),
  };
}

/**
 * Idempotent registration of `editor.wireframe`. Called by the view registration AND by the
 * editor registration, so the command exists exactly once in a registry whichever of the two
 * runs first, and a registry that only ever sees the editor table still has it. It asks the
 * registry instead of keeping its own set: a caller that registered the editor descriptor list
 * by hand already brought the command.
 */
export function ensureWireframeCommandRegistered(registry: CommandRegistry = commandRegistry): void {
  if (registry.get(EDITOR_WIREFRAME_COMMAND)) return;
  registry.register(createWireframeCommandDescriptor());
}

const registered = new WeakSet<CommandRegistry>();

/** Idempotent eager registration of the view commands. */
export function ensureViewCommandsRegistered(registry: CommandRegistry = commandRegistry): void {
  ensureSoundPreviewCommandRegistered(registry);
  ensureWireframeCommandRegistered(registry);
  if (registered.has(registry)) return;
  registered.add(registry);
  for (const d of createViewCommandDescriptors()) registry.register(d);

  // Keep the preference store out of startup. The Visual tab preloads its own switch.
  const adaptive = {
    scope: 'none' as const, available: true,
    availableNow: () => isReleased('visual.adaptiveQuality'), unavailableReason: 'development',
  };
  registry.register({
    ...adaptive, id: 'visual.adaptiveQuality.set', label: 'Adaptive quality', readOnly: false,
    argsSchema: { enabled: 'boolean' },
    impl: () => import('./adaptive-quality-command-impls').then(m => m.adaptiveQualitySet),
  });
  registry.register({
    ...adaptive, id: 'visual.adaptiveQuality.status', label: 'Adaptive quality status', readOnly: true,
    argsSchema: {},
    impl: () => import('./adaptive-quality-command-impls').then(m => m.adaptiveQualityStatus),
  });
}

// plan-2007: the agent-only view commands keep their bodies in session-view-command-impls.ts,
// loaded on first use — the isolate framing math must not ride in the eager startup graph.
const SESSION_VIEW_SPECS: readonly Pick<ViewDescriptor, 'id' | 'label' | 'readOnly' | 'argsSchema' | 'impl'>[] = [
  { id: 'view.isolate', label: 'Isolate nodes', readOnly: false, argsSchema: { paths: 'string' }, impl: async () => (await import('./session-view-command-impls')).viewIsolate as ViewImpl },
  { id: 'view.sourceMarkers', label: 'Source markers', readOnly: false, argsSchema: { visible: 'boolean' }, impl: async () => (await import('./session-view-command-impls')).viewSourceMarkers as ViewImpl },
  { id: VIEW_LIVE_FORCES_COMMAND, label: 'Axis forces', readOnly: false, argsSchema: { open: 'boolean', mode: 'string', frozen: 'boolean', span: 'number', mechanismPath: 'string' }, impl: async () => (await import('./live-forces-view-command')).viewLiveForces as ViewImpl },
];
