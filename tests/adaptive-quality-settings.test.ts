// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { createElement } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  ADAPTIVE_QUALITY_FEATURE, ADAPTIVE_QUALITY_GATE,
  ADAPTIVE_QUALITY_SET_COMMAND as SET, ADAPTIVE_QUALITY_STATUS_COMMAND as STATUS,
  getAdaptiveQualitySettings, parseStoredAdaptiveQualitySettings, setAdaptiveQuality, subscribeAdaptiveQualitySettings,
} from '../src/core/adaptive-quality-settings-store';
import { setAppConfig } from '../src/core/rv-app-config';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { VisualTab } from '../src/core/hmi/settings/VisualTab';
import { ensureViewCommandsRegistered } from '../src/core/hmi/view-commands';
import { applyVisualPreset, captureCurrentPreset } from '../src/core/hmi/visual-presets';
import { RvDocument } from '../src/core/ops/rv-document';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { runCommandStep } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';
import { macroBookOf, MacroRecorder } from '../src/plugins/mcp-bridge/rv-mcp-macro';
import { visualTabCapableFake } from './helpers/fake-render-viewer';

const key = 'rv-adaptive-quality';
const name = 'Adaptive quality during simulation';
const mount = (viewer: ReturnType<typeof visualTabCapableFake>) =>
  render(createElement(RVViewerProvider, { value: viewer }, createElement(VisualTab)));

beforeEach(() => {
  vi.stubGlobal('__RV_RELEASED_GATES__', [ADAPTIVE_QUALITY_GATE]);
  setAppConfig({});
  setAdaptiveQuality(true);
  localStorage.removeItem(key);
  ensureViewCommandsRegistered();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  setAppConfig({});
  setAdaptiveQuality(true);
  localStorage.clear();
});

it('defaults to on for missing, corrupt and non-boolean preferences', () => {
  for (const raw of [null, '{', 'null', 'false', '{}', '{"adaptiveQuality":"false"}', '{"adaptiveQuality":0}']) {
    expect(parseStoredAdaptiveQualitySettings(raw)).toEqual({ adaptiveQuality: true });
  }
});

it('persists off for reload and only publishes actual changes', () => {
  const listener = vi.fn();
  const off = subscribeAdaptiveQualitySettings(listener);
  try {
    setAdaptiveQuality(true);
    expect(localStorage.getItem(key)).toBeNull();
    setAdaptiveQuality(false);
    const snapshot = getAdaptiveQualitySettings();
    setAdaptiveQuality(false);
    expect(getAdaptiveQualitySettings()).toBe(snapshot);
    expect(listener).toHaveBeenCalledOnce();
    expect(parseStoredAdaptiveQualitySettings(localStorage.getItem(key))).toEqual({ adaptiveQuality: false });
  } finally { off(); }
  setAdaptiveQuality(true);
  expect(listener).toHaveBeenCalledOnce();
});

it('keeps in-memory changes when storage is unavailable', () => {
  vi.stubGlobal('localStorage', undefined);
  setAdaptiveQuality(false);
  expect(getAdaptiveQualitySettings().adaptiveQuality).toBe(false);
});

it('keeps the preference outside visual presets', () => {
  const viewer = Object.assign(visualTabCapableFake(), { applyVisualSettings: vi.fn() });
  const preset = captureCurrentPreset('Quality');
  preset.settings.reflectionEnabled = !preset.settings.reflectionEnabled;
  expect(preset.settings).not.toHaveProperty('adaptiveQuality');
  setAdaptiveQuality(false);
  const stored = localStorage.getItem(key);
  applyVisualPreset(viewer, preset);
  expect(getAdaptiveQualitySettings().adaptiveQuality).toBe(false);
  expect(localStorage.getItem(key)).toBe(stored);
});

it.each(['ui', 'mcp'] as const)('validates %s writes and returns the idle status even with the Visual tab locked', async origin => {
  const opts = { origin, viewer: visualTabCapableFake() };
  setAppConfig({ lockedTabs: ['visual'] });
  expect(commandRegistry.get(SET)).toMatchObject({ scope: 'none', readOnly: false, argsSchema: { enabled: 'boolean' } });
  expect(commandRegistry.get(STATUS)).toMatchObject({ scope: 'none', readOnly: true, argsSchema: {} });
  for (const args of [null, {}, { enabled: 0 }, { enabled: 'false' }]) {
    expect(await commandRegistry.execute(SET, args, opts))
      .toMatchObject({ ok: false, kind: 'invalid-args', reason: 'enabled must be a boolean' });
  }
  expect(localStorage.getItem(key)).toBeNull();
  expect(await commandRegistry.execute(SET, { enabled: false }, opts)).toEqual({ ok: true, value: { enabled: false } });
  expect(await commandRegistry.execute(STATUS, {}, opts)).toEqual({ ok: true, value: {
    available: true, enabled: false, active: false, level: 0, levers: [], trigger: null,
    cpuMsP95: null, budgetMs: 33, suspendedBy: null,
  } });
});

it('ensures a declared feature on enable and before reading its status, never on disable', async () => {
  let ready = false;
  const ensure = vi.fn(async () => {
    await Promise.resolve();
    ready = true;
  });
  const getPlugin = vi.fn(() => ready ? { status: () => ({ active: true, level: 2 }) } : undefined);
  const viewer = Object.assign(visualTabCapableFake(), { features: { isDeclared: () => true, ensure }, getPlugin });
  const opts = { viewer, origin: 'mcp' as const };
  expect((await commandRegistry.execute(SET, { enabled: false }, opts)).ok).toBe(true);
  expect(ensure).not.toHaveBeenCalled();
  expect((await commandRegistry.execute(SET, { enabled: true }, opts)).ok).toBe(true);
  expect(ready).toBe(true);
  expect(ensure).toHaveBeenNthCalledWith(1, ADAPTIVE_QUALITY_FEATURE, 'command:visual.adaptiveQuality.set');
  ready = false;
  expect(await commandRegistry.execute(STATUS, {}, opts)).toEqual({ ok: true, value: { active: true, level: 2 } });
  expect(ensure).toHaveBeenNthCalledWith(2, ADAPTIVE_QUALITY_FEATURE, 'command:visual.adaptiveQuality.status');
  expect(getPlugin).toHaveBeenCalledWith(ADAPTIVE_QUALITY_FEATURE);
});

it('keeps the enabled preference and reports idle when feature loading fails', async () => {
  setAdaptiveQuality(false);
  const ensure = vi.fn(async () => { throw new Error('load failed'); });
  const viewer = Object.assign(visualTabCapableFake(), { features: { isDeclared: () => true, ensure } });
  const opts = { viewer, origin: 'mcp' as const };
  expect(await commandRegistry.execute(SET, { enabled: true }, opts)).toEqual({ ok: true, value: { enabled: true } });
  expect(getAdaptiveQualitySettings().adaptiveQuality).toBe(true);
  expect(await commandRegistry.execute(STATUS, {}, opts)).toEqual({ ok: true, value: {
    available: true, enabled: true, active: false, level: 0, levers: [], trigger: null,
    cpuMsP95: null, budgetMs: 33, suspendedBy: null,
  } });
  expect(ensure).toHaveBeenCalledTimes(2);
});

it('adds no undo step or macro line during an MCP recording', async () => {
  const viewer = visualTabCapableFake();
  const recorder = new MacroRecorder();
  const doc = new RvDocument({ id: 'quality', name: 'Quality', mode: 'asset',
    executor: { async applyForward() {}, async applyInverse() {} } });
  try {
    const book = macroBookOf(doc);
    recorder.start(doc, book, 'quality', { name: 'Quality' });
    const before = doc.changeSeq;
    for (const command of [SET, STATUS]) {
      expect(commandRegistry.get(command)?.undoLabel).toBeUndefined();
      const args = command === SET ? { enabled: false } : {};
      const step = await runCommandStep({ command, args, viewer, recorder, doc });
      expect(step.result.ok).toBe(true);
      expect(step.recorded).toBe(false);
    }
    expect(book.macros.get('quality')?.steps).toHaveLength(0);
    expect(doc.changeSeq).toBe(before);
  } finally { recorder._resetForTest(); doc.dispose(); }
});

it('dispatches the switch through the registry and follows MCP in the open tab', async () => {
  const viewer = visualTabCapableFake();
  const dispatch = vi.spyOn(commandRegistry, 'execute');
  mount(viewer);
  const toggle = screen.getByRole('switch', { name }) as HTMLInputElement;
  await waitFor(() => expect(toggle.disabled).toBe(false));
  expect(toggle.checked).toBe(true);
  fireEvent.click(toggle);
  await waitFor(() => expect(toggle.checked).toBe(false));
  expect(dispatch).toHaveBeenCalledWith(SET, { enabled: false }, expect.objectContaining({ origin: 'ui' }));
  await act(async () => {
    await commandRegistry.execute(SET, { enabled: true }, { origin: 'mcp', viewer });
  });
  expect(toggle.checked).toBe(true);
});

it('hides the switch and refuses both commands without touching the store when closed', async () => {
  vi.stubGlobal('__RV_RELEASED_GATES__', []);
  const viewer = visualTabCapableFake();
  mount(viewer);
  expect(screen.queryByRole('switch', { name })).toBeNull();
  const before = getAdaptiveQualitySettings();
  for (const id of [SET, STATUS]) {
    expect(await commandRegistry.execute(id, id === SET ? { enabled: false } : {}, { viewer, origin: 'mcp' }))
      .toEqual({ ok: false, kind: 'unavailable', reason: 'development' });
  }
  expect(getAdaptiveQualitySettings()).toBe(before);
  expect(localStorage.getItem(key)).toBeNull();
});
