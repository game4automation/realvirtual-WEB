// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import type { RVViewer } from '../src/core/rv-viewer';
import type { RVViewerPlugin } from '../src/core/rv-plugin';
import { runDocumentOpen } from '../src/core/engine/rv-document-open';
import { USER_PAUSE_REASON } from '../src/core/engine/rv-constants';
import { commandRegistry, type ExecutedEvent } from '../src/core/hmi/rv-command-registry';
import { makeDraftScene } from '../src/core/hmi/scene/rv-scene-types';
import { clearStartLayoutProblems, getProblems } from '../src/core/hmi/problems-store';
import { attachUsageViewer, isUsageLocked, reserveUsageGate, settleUsageGate } from '../src/core/hmi/usage-gate';
import { LayoutPlannerPlugin } from '../src/plugins/layout-planner';
import { SimControllerPlugin } from '../src/plugins/sim-controller';
import { createTestViewer } from './helpers/create-test-viewer';
import { registerDesFeature } from '../src/features/des.register';
import { assembleGlb } from './helpers/glb-fixture';
import { deferred } from './helpers/start-layout-apply-fixture';
import { useDesktopViewport } from './helpers/compact-viewport';

/**
 * plan-2523, 9.7 — Charakterisierung VOR einer Produktänderung.
 * Erwartung auf dem heutigen Code: ALLE Fälle PASS; kein erwarteter FAIL.
 *
 * Beleg: LayoutPlannerPlugin.onModelLoaded pausiert synchron mit Grund `user`.
 * WebStartLayoutPlugin wartet dagegen auf whenDocumentOpened(), also auf Laden,
 * Szenenbereitschaft und Modusübergabe. Erst danach wendet es das echte Startlayout
 * an. Dessen sim.playPause { paused: false } entfernt denselben Grund nach Accept.
 * Der Moduswechsel NACH der Anwendung pausiert unabhängig vom gespeicherten play.
 *
 * Echter RVViewer, echte GLB-Bytes, loadScene und runDocumentOpen, echte Plugins,
 * echte Befehlsregistry und Pause-Verwaltung. Keine Pause-/Resume-/Apply-Mocks.
 * Nur die Dokumentbytes sind synthetisch; kein Projekt-/Speicherzugriff nötig.
 */

useDesktopViewport();
const originalUrl = location.href;
let webdriverDescriptor: PropertyDescriptor | undefined;

beforeEach(() => {
  history.replaceState(null, '', location.pathname);
  clearStartLayoutProblems();
  webdriverDescriptor = Object.getOwnPropertyDescriptor(navigator, 'webdriver');
  // Der Browser-Runner meldet webdriver=true; die echte Consent-Sperre soll greifen.
  Object.defineProperty(navigator, 'webdriver', { configurable: true, get: () => false });
});

afterEach(() => {
  settleUsageGate();
  clearStartLayoutProblems();
  history.replaceState(null, '', originalUrl);
  if (webdriverDescriptor) Object.defineProperty(navigator, 'webdriver', webdriverDescriptor);
  else Reflect.deleteProperty(navigator, 'webdriver');
});

type Layout = Record<string, unknown> | undefined;
type StartLayoutPlugin = RVViewerPlugin & { whenApplied(): Promise<void> };

async function plannerFixture() {
  const handle = await createTestViewer('webgl', { desRunner: false });
  const viewer = handle.viewer;
  registerDesFeature(viewer); // plan-2695: the DES workspace body ensures this dependency.
  onTestFinished(() => { settleUsageGate(); handle.dispose(); });
  attachUsageViewer(viewer);
  viewer.use(new SimControllerPlugin({ shortcuts: false }), 'core');
  viewer.use(new LayoutPlannerPlugin(), 'core');
  for (const id of ['planner', 'hmi', 'des'] as const) viewer.modes.register({ id, label: id });
  await viewer.modes.setModeAsync('planner');
  expect(viewer.modes.activeMode).toBe('planner');
  expect(viewer.simulationPauseReasons).toContain(USER_PAUSE_REASON);

  const commands: ExecutedEvent[] = [];
  const isolation = deferred();
  onTestFinished(commandRegistry.onExecuted(event => {
    commands.push(event);
    if (event.id === 'group.isolate') isolation.resolve();
  }));

  async function open(layout: Layout) {
    // Auch ohne Enabled bleibt das AUTORIERTE Feld abwesend; der Parser liest true
    // aus dem Schema. Extras liegen an der echten Dokumentwurzel (glTF scene).
    const bytes = assembleGlb({
      asset: { version: '2.0' }, scene: 0,
      scenes: [{ name: 'Planner document', nodes: [0],
        extras: { realvirtual: layout === undefined ? {} : { WebStartLayout: layout } } }],
      nodes: [{ name: 'Body' }],
    }, null);
    const scene = makeDraftScene({ kind: 'builtin', url: 'planner-simstate.glb', label: 'Planner document' });
    const loaded = await runDocumentOpen({
      begin: () => viewer.beginDocumentOpen(), current: () => viewer.documentOpenId,
      editorExplicit: false, setEditorExplicit: value => { viewer.startLayoutEditorExplicit = value; },
      load: async openContext => {
        await viewer.loadScene(scene, undefined, { data: bytes, openContext });
        return viewer.currentModelRoot!;
      },
      handoff: async () => {
        await viewer.whenSceneReady();
        // Die echte Planer-Pause muss VOR der Freigabe des Dokuments greifen.
        expect(viewer.isSimulationPaused).toBe(true);
        expect(viewer.simulationPauseReasons).toContain(USER_PAUSE_REASON);
        expect(commands.filter(event => event.id === 'sim.playPause')).toEqual([]);
      },
      complete: openId => viewer.markDocumentOpened(openId),
    });
    expect(loaded).toBe(viewer.currentModelRoot);
    expect((await viewer.whenDocumentOpened()).openId).toBe(viewer.documentOpenId);
    const plugin = viewer.getPlugin<StartLayoutPlugin>('web-start-layout');
    if (layout !== undefined) expect(plugin).toBeDefined();
    return { loaded, applied: plugin?.whenApplied() ?? Promise.resolve() };
  }

  return { viewer, commands, isolation: isolation.promise, open };
}

interface Case {
  name: string;
  layout: Layout;
  paused: boolean;
  command?: boolean;
  previousPause?: boolean;
  invalid?: boolean;
  reason: string;
}

const cases: Case[] = [
  { name: 'play, Enabled=true', layout: { SimState: 'play', Enabled: true }, paused: false, command: false,
    reason: 'Resume folgt der Dokumentöffnung und entfernt die Planer-Pause.' },
  { name: 'play, Enabled fehlt', layout: { SimState: 'play' }, paused: false, command: false,
    reason: 'Schema-Default Enabled=true; Resume folgt der Planer-Pause.' },
  { name: 'keep', layout: { SimState: 'keep' }, paused: true,
    reason: 'Kein Simulationsbefehl; die Planer-Pause bleibt.' },
  { name: 'pause', layout: { SimState: 'pause' }, paused: true, command: true,
    reason: 'Explizites Pause bestätigt die bestehende Planer-Pause.' },
  { name: 'ohne WebStartLayout', layout: undefined, paused: true,
    reason: 'Keine Startlayout-Anwendung; die Planer-Pause bleibt.' },
  { name: 'play, Enabled=false', layout: { SimState: 'play', Enabled: false }, paused: true,
    reason: 'Das deaktivierte Layout wird vor dem Parsen übersprungen.' },
  { name: 'ungültiges Layout trotz play', layout: { SimState: 'play', SpeedFactor: -1 }, paused: true, invalid: true,
    reason: 'Schemafehler blockiert die gesamte Anwendung vor Resume.' },
  { name: 'unbekannter SimState', layout: { SimState: 'invalid' }, paused: true,
    reason: 'Enum-Warnung verwendet den Schema-Default keep; kein Resume.' },
  ...(['play', 'keep', 'pause'] as const).map(simState => ({
    name: `${simState} nach vorheriger Nutzer-Pause`, layout: { SimState: simState }, previousPause: true,
    paused: simState !== 'play', command: simState === 'keep' ? undefined : simState === 'pause',
    reason: 'Nutzer und Planer verwenden denselben Grund user; nur explizites play entfernt ihn.',
  })),
  { name: 'play mit Start-Arbeitsbereich planner', layout: { SimState: 'play', Mode: 'planner' },
    paused: false, command: false, reason: 'Der Arbeitsbereich wird vor SimState angewandt; play gewinnt danach.' },
];

describe.each([false, true])('K2: echte Dokumentöffnung, Nutzungsbestätigung ausstehend=%s (Erwartung Bestand: PASS)', consentPending => {
  it.each(cases)('$name — EXPECT PASS: $reason', async testCase => {
    const f = await plannerFixture();
    if (testCase.previousPause) {
      // Ein echter Nutzerbefehl vor dem Öffnen, ohne nachgebildete Pause-Verwaltung.
      await executePause(f.viewer, true);
      expect(f.viewer.isSimulationPaused).toBe(true);
    }
    // Start läuft; so kann die Pause beim Dokumentöffnen nicht mit der beim
    // ursprünglichen Eintritt in den Planer verwechselt werden.
    if (!testCase.previousPause) {
      await executePause(f.viewer, false);
      expect(f.viewer.isSimulationPaused).toBe(false);
    }
    f.commands.length = 0;
    if (consentPending) {
      reserveUsageGate();
      expect(isUsageLocked()).toBe(true);
    }
    const opened = await f.open(testCase.layout);
    if (consentPending) {
      if (testCase.command === false) {
        // Die echte Anwendung läuft nach document-opened, darf aber vor Accept
        // kein play ausführen. group.isolate ist ein beobachteter echter Befehl.
        await f.isolation;
        expect(f.commands.some(event => event.id === 'sim.playPause')).toBe(false);
      } else await opened.applied;
      expect(f.viewer.isSimulationPaused).toBe(true);
      expect(f.viewer.simulationPauseReasons).toContain(USER_PAUSE_REASON);
      expect(f.viewer.simulationPauseReasons).toContain('usage-gate');
      settleUsageGate();
      expect(isUsageLocked()).toBe(false);
    }
    await opened.applied;
    expect(f.viewer.modes.activeMode).toBe('planner');
    expect(f.viewer.isSimulationPaused).toBe(testCase.paused);
    expect(f.viewer.simulationPauseReasons.includes(USER_PAUSE_REASON)).toBe(testCase.paused);
    const simCommands = f.commands.filter(event => event.id === 'sim.playPause');
    expect(simCommands.map(event => event.args)).toEqual(
      testCase.command === undefined ? [] : [{ paused: testCase.command }],
    );
    expect(simCommands.every(event => event.result.ok)).toBe(true);
    const raw = opened.loaded.userData.realvirtual?.WebStartLayout;
    if (testCase.layout === undefined) expect(raw).toBeUndefined();
    else {
      expect(raw).toEqual(testCase.layout);
      if (!('Enabled' in testCase.layout)) expect(raw).not.toHaveProperty('Enabled');
    }
    if (testCase.invalid) expect(getProblems().some(problem =>
      problem.code === 'start-layout-skipped' && problem.title.includes('SpeedFactor'))).toBe(true);
  });
});

it.each(['hmi', 'des'] as const)('EXPECT PASS: %s -> planner pausiert auch nach gespeichertem play', async from => {
  const f = await plannerFixture();
  const opened = await f.open({ SimState: 'play' });
  await opened.applied;
  expect(f.viewer.isSimulationPaused).toBe(false);
  await f.viewer.modes.setModeAsync(from);
  await executePause(f.viewer, false);
  expect(f.viewer.isSimulationPaused).toBe(false);
  f.commands.length = 0;
  await f.viewer.modes.setModeAsync('planner');
  expect(f.viewer.modes.activeMode).toBe('planner');
  expect(f.viewer.isSimulationPaused).toBe(true);
  expect(f.viewer.simulationPauseReasons).toContain(USER_PAUSE_REASON);
  await f.viewer.getPlugin<StartLayoutPlugin>('web-start-layout')!.whenApplied();
  expect(f.viewer.isSimulationPaused).toBe(true);
  expect(f.commands.some(event => event.id === 'sim.playPause')).toBe(false);
});

async function executePause(viewer: RVViewer, paused: boolean): Promise<void> {
  expect(await commandRegistry.execute('sim.playPause', { paused }, { viewer, origin: 'ui' })).toMatchObject({ ok: true });
}
