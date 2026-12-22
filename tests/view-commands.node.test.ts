// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-761 §9.2 — the descriptor `view.renderMode`: registration (idempotent),
 * the guards (enum incl. the refused `'wireframe'`, the deployment lock), the
 * per-mode button key, the MCP mirror and `run`.
 *
 * Node environment: `rv-command-bootstrap.node.test.ts` covers the editor
 * descriptors and NOT `view.*`, so this file is the registration proof.
 */

import schema from '../schema/v1/rv-odt.json';
import { RENDER_MODE_IDS } from '../src/core/rv-render-modes';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { ensureSessionOverlayCommandsRegistered } from '../src/core/hmi/session-overlay-commands';
import { ensureComponentCommandsRegistered } from '../src/core/hmi/component-commands';
import { ensureQueryCommandsRegistered } from '../src/core/hmi/query-commands';
import { ensureDocumentCommandsRegistered } from '../src/core/hmi/document-commands';
import { ensureSignalAutomapCommandsRegistered } from '../src/core/hmi/signal-automap-commands';
import { ensureDesPlcCommandsRegistered } from '../src/core/hmi/des-plc-commands';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import {
  ensureViewCommandsRegistered, createViewCommandDescriptors, renderModeKey,
  RENDER_MODE_INVALID, VIEW_COMMAND_IDS,
} from '../src/core/hmi/view-commands';
import {
  LIVE_FORCES_UNAVAILABLE, LIVE_FORCES_MODE_INVALID, LIVE_FORCES_SPAN_INVALID, registerLiveForcesViewImpl,
  type LiveForcesViewArgs, type LiveForcesViewState,
} from '../src/core/hmi/live-forces-view-command';
import { RENDER_MODE_LOCKED } from '../src/core/hmi/render-mode-controller';
import { setAppConfig } from '../src/core/rv-app-config';
import { fakeRaytracedBackendFactory, fakeRenderViewer } from './helpers/fake-render-viewer';
import { registerRaytracedBackend, RAYTRACED_UNAVAILABLE_MESSAGE } from '../src/core/engine/rv-raytraced-hook';

describe('view.renderMode', () => {
  let registry: CommandRegistry;
  beforeEach(() => {
    registry = new CommandRegistry();
    setAppConfig({});
    ensureViewCommandsRegistered(registry);
    ensureSessionOverlayCommandsRegistered(registry);
    ensureComponentCommandsRegistered(registry);
    ensureQueryCommandsRegistered(registry);
    ensureDocumentCommandsRegistered(registry);
    ensureSignalAutomapCommandsRegistered(registry);
    ensureDesPlcCommandsRegistered(registry);
  });
  afterEach(() => setAppConfig({}));

  it('registers once (idempotent) with mcp mirror web_view_render_mode and argsSchema {mode:string}', () => {
    ensureViewCommandsRegistered(registry);
    ensureSessionOverlayCommandsRegistered(registry);
    ensureComponentCommandsRegistered(registry);
    ensureQueryCommandsRegistered(registry);
    ensureDocumentCommandsRegistered(registry);
    ensureSignalAutomapCommandsRegistered(registry);
    ensureDesPlcCommandsRegistered(registry);
    const d = registry.get('view.renderMode')!;
    expect(d).toBeDefined();
    expect(d.mcp?.tool).toBe('web_view_render_mode');
    expect(d.mcp?.params).toEqual([{ name: 'mode', type: 'string', required: true }]);
    expect(d.argsSchema).toEqual({ mode: 'string' });
    expect(d.scope).toBe('none');
    expect(d.available).toBe(true);
    expect(d.readOnly).toBe(false);
    expect(d.eagerImpl).toBeDefined();
    expect(registry.list().filter((x) => x.id === 'view.renderMode')).toHaveLength(1);
    // plan-591 added the second view command — these two are exact list
    // comparisons on purpose, so a new one cannot slip in unnoticed.
    // plan-2019 added the two sound commands, plan-2282 the Axis Forces window.
    // plan-792 added view.environment (d82733ad3).
    expect(VIEW_COMMAND_IDS).toEqual(['view.renderMode', 'view.visualPreset', 'view.isolate', 'view.sourceMarkers', 'view.aiClicks', 'view.sound', 'view.soundVolume', 'view.environment', 'view.liveForces']);
    expect(createViewCommandDescriptors().map((x) => x.id))
      .toEqual(['view.renderMode', 'view.visualPreset', 'view.isolate', 'view.sourceMarkers', 'view.liveForces', 'view.aiClicks', 'view.sound', 'view.soundVolume', 'view.environment']);
  });

  it("refuses unknown modes incl. 'wireframe', and locked deployments, each with a reason", () => {
    const viewer = fakeRenderViewer();
    expect(registry.enabled('view.renderMode', { mode: 'shiny' }, viewer))
      .toEqual({ reason: RENDER_MODE_INVALID });
    expect(RENDER_MODE_INVALID).toBe('mode must be one of simple|default|toon|raytraced');
    expect(registry.enabled('view.renderMode', { mode: 'wireframe' }, viewer))
      .toEqual({ reason: RENDER_MODE_INVALID });
    expect(registry.enabled('view.renderMode', {}, viewer)).toEqual({ reason: RENDER_MODE_INVALID });
    expect(registry.enabled('view.renderMode', { mode: 'toon' }, viewer)).toBe(true);
    setAppConfig({ lockedTabs: ['visual'] });
    expect(registry.enabled('view.renderMode', { mode: 'toon' }, viewer))
      .toEqual({ reason: RENDER_MODE_LOCKED });
    setAppConfig({ lockSettings: true });
    expect(registry.enabled('view.renderMode', { mode: 'toon' }, viewer))
      .toMatchObject({ reason: expect.stringMatching(/locked/) });
  });

  it('the lock wins over an invalid mode (one reason, the lock)', () => {
    setAppConfig({ lockedTabs: ['visual'] });
    expect(registry.enabled('view.renderMode', { mode: 'wireframe' }, fakeRenderViewer()))
      .toEqual({ reason: RENDER_MODE_LOCKED });
  });

  it('start-layout schema contains exactly keep plus accepted render-mode arguments', () => {
    expect(schema.$defs.WebStartLayout.properties.RenderMode.enum).toEqual(['keep', ...RENDER_MODE_IDS]);
    registerRaytracedBackend(fakeRaytracedBackendFactory);
    try {
      const viewer = fakeRenderViewer({ hasCompute: true });
      for (const mode of RENDER_MODE_IDS) expect(registry.enabled('view.renderMode', { mode }, viewer), mode).toBe(true);
    } finally { registerRaytracedBackend(null); }
  });

  it('buttonKey is per mode', () => {
    expect(registry.buttonKeyOf('view.renderMode', { mode: 'toon' })).toBe('view.renderMode:toon');
    expect(registry.buttonKeyOf('view.renderMode', { mode: 'simple' })).toBe(renderModeKey('simple'));
    expect(registry.buttonKeyOf('view.renderMode', undefined)).toBe('view.renderMode:');
  });

  it('run sets the mode via setRenderMode and returns {renderMode, wireframe:false}', async () => {
    const viewer = fakeRenderViewer({ renderMode: 'default' });
    const r = await registry.execute('view.renderMode', { mode: 'simple' }, { origin: 'ui', viewer });
    expect(r).toEqual({ ok: true, value: { renderMode: 'simple', wireframe: false } });
    expect(viewer.renderMode).toBe('simple');
    expect(viewer.calls).toContain('renderMode=simple');
  });

  it('a refused execute is kind disabled with the rule text and touches the viewer not at all', async () => {
    const viewer = fakeRenderViewer({ renderMode: 'default' });
    const r = await registry.execute('view.renderMode', { mode: 'wireframe' }, { origin: 'mcp', viewer });
    expect(r).toMatchObject({ ok: false, kind: 'disabled', reason: RENDER_MODE_INVALID });
    expect(viewer.calls).toEqual([]);
    setAppConfig({ lockSettings: true });
    const locked = await registry.execute('view.renderMode', { mode: 'toon' }, { origin: 'mcp', viewer });
    expect(locked).toMatchObject({ ok: false, kind: 'disabled', reason: RENDER_MODE_LOCKED });
    expect(viewer.calls).toEqual([]);
    expect(viewer.renderMode).toBe('default');
  });

  // ── plan-762 §9.3: enabled() carries the registry gate, with a reason ──
  describe('raytraced gate (plan-762)', () => {
    afterEach(() => registerRaytracedBackend(null));

    it('refuses raytraced without compute with "needs the WebGPU backend"', () => {
      registerRaytracedBackend(fakeRaytracedBackendFactory);
      expect(registry.enabled('view.renderMode', { mode: 'raytraced' }, fakeRenderViewer({ hasCompute: false })))
        .toEqual({ reason: 'Ray traced needs the WebGPU backend' });
    });

    it('refuses raytraced with compute but without a backend with RAYTRACED_UNAVAILABLE_MESSAGE', () => {
      expect(registry.enabled('view.renderMode', { mode: 'raytraced' }, fakeRenderViewer({ hasCompute: true })))
        .toEqual({ reason: RAYTRACED_UNAVAILABLE_MESSAGE });
    });

    it('allows raytraced with compute AND a backend, and run sets it', async () => {
      registerRaytracedBackend(fakeRaytracedBackendFactory);
      const viewer = fakeRenderViewer({ renderMode: 'default', hasCompute: true });
      expect(registry.enabled('view.renderMode', { mode: 'raytraced' }, viewer)).toBe(true);
      const r = await registry.execute('view.renderMode', { mode: 'raytraced' }, { origin: 'ui', viewer });
      expect(r).toEqual({ ok: true, value: { renderMode: 'raytraced', wireframe: false } });
      expect(viewer.renderMode).toBe('raytraced');
    });

    it('a gated refusal is kind disabled and touches the viewer not at all; the lock still wins', async () => {
      const viewer = fakeRenderViewer({ renderMode: 'default' });
      const r = await registry.execute('view.renderMode', { mode: 'raytraced' }, { origin: 'mcp', viewer });
      expect(r).toMatchObject({ ok: false, kind: 'disabled', reason: 'Ray traced needs the WebGPU backend' });
      expect(viewer.calls).toEqual([]);
      setAppConfig({ lockedTabs: ['visual'] });
      expect(registry.enabled('view.renderMode', { mode: 'raytraced' }, viewer)).toEqual({ reason: RENDER_MODE_LOCKED });
    });

    it('the three ungated modes stay enabled on every backend', () => {
      for (const mode of ['simple', 'default', 'toon']) {
        expect(registry.enabled('view.renderMode', { mode }, fakeRenderViewer({ hasCompute: false })), mode).toBe(true);
      }
    });
  });
});


describe('view.aiClicks', () => {
  it('sets and toggles the device preference', async () => {
    const { getAiClicks, setAiClicks } = await import('../src/core/hmi/ai-click-choreography-store');
    const registry = new CommandRegistry();
    ensureViewCommandsRegistered(registry);
    const viewer = fakeRenderViewer();
    const result = await registry.execute('view.aiClicks', { on: false }, { origin: 'mcp', viewer });
    expect(result).toMatchObject({ ok: true, value: { on: false } });
    expect(getAiClicks()).toBe(false);
    await registry.execute('view.aiClicks', {}, { origin: 'mcp', viewer });
    expect(getAiClicks()).toBe(true);
    setAiClicks(true);
  });
});

// ─── plan-2282 R1-2 / R2-4 — view.liveForces: open descriptor, Private impl ──

describe('view.liveForces', () => {
  let registry: CommandRegistry;
  beforeEach(async () => {
    registry = new CommandRegistry();
    ensureViewCommandsRegistered(registry);
    // The forwarder is lazy (out of the eager startup graph): load it like a view does.
    await registry.preload(['view.liveForces']);
  });

  const state = (over: Partial<LiveForcesViewState> = {}): LiveForcesViewState => ({
    open: false, mode: 'force', frozen: false, span: null, mechanismPath: null, livePaths: [], ...over,
  });

  /** A feature loader that registers the impl when the feature activates (what the Private body does). */
  function featureViewer(opts: { declared: boolean }) {
    const viewer: Record<string, unknown> = {};
    const loads: string[] = [];
    let current = state();
    viewer.features = {
      isDeclared: (id: string) => opts.declared && id === 'mechanism-live-forces',
      ensure: async (id: string, trigger: string) => {
        loads.push(`${id}<-${trigger}`);
        registerLiveForcesViewImpl(viewer, {
          enabled: (_ctx, a: LiveForcesViewArgs) => (a?.mechanismPath === 'nope' ? { reason: 'unknown mechanism' } : true),
          run: (_ctx, a: LiveForcesViewArgs) => {
            current = { ...current, open: a.open ?? current.open, mode: (a.mode as 'force' | 'motor') ?? current.mode, livePaths: ['M'] };
            return current;
          },
        });
      },
    };
    return { viewer, loads };
  }

  it('is an open, display-only descriptor: no macro, no undo, no mcp tool (door web_execute)', () => {
    const d = registry.get('view.liveForces')!;
    expect(d.available).toBe(true);
    expect(d.readOnly).toBe(false);
    expect(d.macro).toBeUndefined();
    expect(d.undoLabel).toBeUndefined();
    expect(d.mcp).toBeUndefined();
    expect(d.eagerImpl).toBeUndefined(); // lazy: not part of the startup graph
    expect(d.argsSchema).toEqual({ open: 'boolean', mode: 'string', frozen: 'boolean', span: 'number', mechanismPath: 'string' });
  });

  it('community: refuses with the reason and loads nothing', async () => {
    const { viewer, loads } = featureViewer({ declared: false });
    expect(registry.enabled('view.liveForces', { open: true }, viewer as never)).toEqual({ reason: LIVE_FORCES_UNAVAILABLE });
    const r = await registry.execute('view.liveForces', { open: true }, { origin: 'mcp', viewer: viewer as never });
    expect(r.ok).toBe(false);
    expect(r.ok ? '' : r.reason).toBe(LIVE_FORCES_UNAVAILABLE);
    expect(loads).toEqual([]);
  });

  it('first call before the feature is active ensures it and opens the window', async () => {
    const { viewer, loads } = featureViewer({ declared: true });
    expect(registry.enabled('view.liveForces', { open: true }, viewer as never)).toBe(true);
    const r = await registry.execute('view.liveForces', { open: true }, { origin: 'mcp', viewer: viewer as never });
    expect(loads).toEqual(['mechanism-live-forces<-command:view.liveForces']);
    expect(r).toEqual({ ok: true, value: state({ open: true, livePaths: ['M'] }) });
  });

  it('judges the mode before activation and forwards the impl rule after it', async () => {
    const { viewer } = featureViewer({ declared: true });
    expect(registry.enabled('view.liveForces', { mode: 'speed' }, viewer as never)).toEqual({ reason: LIVE_FORCES_MODE_INVALID });
    await registry.execute('view.liveForces', { open: true }, { origin: 'mcp', viewer: viewer as never });
    expect(registry.enabled('view.liveForces', { mechanismPath: 'nope' }, viewer as never)).toEqual({ reason: 'unknown mechanism' });
  });

  it('rejects an unsupported span before loading the feature', async () => {
    const { viewer, loads } = featureViewer({ declared: true });
    expect(registry.enabled('view.liveForces', { span: 4 }, viewer as never)).toEqual({ reason: LIVE_FORCES_SPAN_INVALID });
    expect(await registry.execute('view.liveForces', { span: 4 }, { origin: 'mcp', viewer: viewer as never }))
      .toMatchObject({ ok: false, reason: LIVE_FORCES_SPAN_INVALID });
    expect(loads).toEqual([]);
  });
});
