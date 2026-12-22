// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * terms-gate-boot.browser.test.ts — plan-2209 §9.4: the terms gate in the boot.
 *
 * main.ts cannot be imported here (its module body grabs the index.html DOM and
 * starts `init()` against the dev server), so the boot is covered in two halves:
 *
 *  1. The boot SOURCE (`main.ts?raw`): the terms gate is a guarded dynamic import
 *     that runs before the analytics gate and before `RVViewer.create`, with no
 *     static import; the boot's storage accesses all go through the never-
 *     throwing wrappers.
 *  2. The boot CHAIN at runtime, in the order main.ts runs it: terms gate →
 *     analytics gate → `RVViewer.create` → `loadModel` → `whenSceneReady`,
 *     including the case where `localStorage` AND `sessionStorage` throw on
 *     every access for the whole run (Safari private mode, blocked site data).
 *
 * Not covered here: main.ts's own module body and the parts of `init()` between
 * the gates and the first model load (project resolution, dashboard, plugins).
 *
 * The build define is `off` under vitest, so the chain passes `{ mode: 'demo' }`;
 * Playwright's `navigator.webdriver === true` is forced to false per test.
 */

import { mainBootAbsenceViolations } from './helpers/main-boot-contract';
import { collectMainBootSources, mainBootOrderProblems } from './helpers/main-boot-contract';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { reserveUsageGate, settleUsageGate, isUsageLocked, whenUsageGranted, attachUsageViewer, configureUsageGate, isInteractionLocked } from '../src/core/hmi/usage-gate';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { SimControllerPlugin } from '../src/plugins/sim-controller';
import { grantTermsConsent } from '../src/core/hmi/terms-consent-store';
import { vi } from 'vitest';
import mainBootEntrySource from '../src/main.ts?raw';
const mainBootModules = import.meta.glob<string>('../src/boot/*.ts', { query: '?raw', import: 'default', eager: true });
const mainBootSources = collectMainBootSources(mainBootEntrySource, mainBootModules);
const mainSource = mainBootSources.text;
import { requireTermsConsent, resetTermsGateForTests, TERMS_GATE_ROOT_ID } from '../src/core/hmi/terms-gate';
import { hasTermsConsent, revokeTermsConsent } from '../src/core/hmi/terms-consent-store';
import { requireAnalyticsConsent, resetAnalyticsGateForTests } from '../src/core/hmi/consent-gate';
import { resetAnalyticsConsent, resetAnalyticsSessionDecline } from '../src/core/consent-store';
import { getAppConfig, setAppConfig } from '../src/core/rv-app-config';
import { readLocalStorage, removeLocalStorage, writeLocalStorage, TERMS_CONSENT_KEY } from '../src/core/hmi/rv-storage-keys';
import { resolveBootMode } from '../src/core/rv-boot-mode';
import { createTestViewer, type TestViewerHandle } from './helpers/create-test-viewer';
import { installRealTermsUi } from './helpers/install-terms-ui';

installRealTermsUi();

const ANALYTICS_GATE_ID = 'rv-consent-gate-root';
const FIXTURE = '/demo-realvirtual/DemoRealvirtualWeb.glb';

function setWebdriver(value: boolean): void {
  Object.defineProperty(navigator, 'webdriver', { configurable: true, get: () => value });
}

async function waitFor<T>(fn: () => T | null | undefined, timeoutMs = 3000): Promise<T> {
  const start = performance.now();
  for (;;) {
    const v = fn();
    if (v) return v;
    if (performance.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

const accept = () => document.querySelector<HTMLElement>('[data-testid="rv-terms-gate-accept"]');

/** Make every access to window.localStorage / sessionStorage throw until restored. */
function blockStorage(): () => void {
  const blocked = (name: string) => ({
    configurable: true,
    get(): Storage { throw new DOMException(`Access to ${name} is denied`, 'SecurityError'); },
  });
  // Window attributes live on the global object itself: keep the originals to put back.
  const originals = (['localStorage', 'sessionStorage'] as const).map((name) => {
    const own = Object.getOwnPropertyDescriptor(window, name);
    Object.defineProperty(window, name, blocked(name));
    return [name, own] as const;
  });
  return () => {
    for (const [name, own] of originals) {
      if (own) Object.defineProperty(window, name, own);
      else delete (window as unknown as Record<string, unknown>)[name];
    }
  };
}

let savedConfig: ReturnType<typeof getAppConfig>;
let handle: TestViewerHandle | null = null;

beforeEach(() => {
  savedConfig = getAppConfig();
  revokeTermsConsent();
  resetAnalyticsConsent();
  resetAnalyticsSessionDecline();
  setWebdriver(false);
});

afterEach(async () => {
  settleUsageGate();
  handle?.dispose();
  handle = null;
  resetTermsGateForTests();
  await waitFor(() => document.getElementById(TERMS_GATE_ROOT_ID) === null);
  resetAnalyticsGateForTests();
  setAppConfig(savedConfig);
  delete (navigator as unknown as Record<string, unknown>).webdriver;
  revokeTermsConsent();
  resetAnalyticsConsent();
  resetAnalyticsSessionDecline();
});

describe('boot source order (main.ts?raw)', () => {
  const viewerAt = mainSource.indexOf('await RVViewer.create(');

  it('reserves synchronously before config and starts a dynamic, parallel terms decision', () => {
    const imports = mainBootSources.files['src/boot/boot-viewer.ts'].match(/^import .*$/gm)!;
    expect(imports[1]).toContain("from '../core/hmi/usage-gate'");
    const init = mainBootSources.files['src/boot/boot-viewer.ts'];
    expect(init.indexOf('reserveUsageGate()')).toBeLessThan(init.indexOf('await fetchAppConfig()'));
    expect(init).toContain('.then(() => configureUsageGate(appConfig.termsOnFirstAction))');
    expect(mainSource.slice(0, viewerAt)).not.toContain('await requireTermsConsent(');
    expect(mainSource).not.toMatch(/^import[^\n]*from ['"][^'"]*terms-gate['"]/m);
    // The terms UI (React) is injected before the reservation; usage-gate.ts never imports it.
    expect(mainSource).toMatch(/if \(__RV_TERMS_GATE__ !== 'off'\) \{[^}]*installTermsUi\(\{[\s\S]*?\}\);\s*reserveUsageGate\(\);/);
  });

  it('waits for config, releases terms separately and never awaits analytics in boot', () => {
    expect(mainSource).toMatch(/setAppConfig\(appConfig\);\s*configReady\(\);/);
    expect(mainSource).toContain('.then(() => configureUsageGate(appConfig.termsOnFirstAction))');
    expect(mainSource).toContain('.then(() => startAnalyticsConsent())');
    expect(mainSource).toContain("if (outcome === 'granted') initAnalytics();");
    expect(mainSource).not.toContain('await requireAnalyticsConsent(');
    expect(mainSource).toContain("if (__RV_TERMS_GATE__ === 'off') startAnalyticsConsent();");
  });

  it('boot and model-load storage accesses go through the never-throwing wrappers', () => {
    // Every remaining mention of the raw storages is a comment, never a call.
    const rawCalls = mainSource.split('\n').filter((line) =>
      /\b(localStorage|sessionStorage)\s*\.\s*(getItem|setItem|removeItem|clear|key)\b/.test(line)
      && !/^\s*(\/\/|\*)/.test(line));
    expect(rawCalls).toEqual([]);
    expect(mainSource).toMatch(/params\.get\('renderer'\) \?\? readLocalStorage\(LS_KEY_RENDERER\)/);
    expect(mainSource).toMatch(/writeLocalStorage\(LS_KEY_MODEL, identityUrl\)/);
    // d6784974e (LOP #850 B4): project-only resume skips the saved model read.
    expect(mainSource).toMatch(/const savedModel = (?:projectResumeOnly \? null : )?readLocalStorage\(LS_KEY_MODEL\)/);
    expect(mainSource).toMatch(/removeLocalStorage\(LS_KEY_MODEL\)/);
  });
});

describe('boot chain at runtime (plan-2209 §9.4)', () => {
  it('intercepts the real sim-controller capture shortcut while locked (plan-2299 R1)', () => {
    reserveUsageGate();
    const plugin = new SimControllerPlugin();
    const viewer = { simulationPauseReasons: [], setSimulationPaused: vi.fn() };
    plugin.onModelLoaded({}, viewer as never);
    const dispatch = vi.spyOn(commandRegistry, 'execute').mockResolvedValue({ ok: true, value: undefined });
    const space = () => window.dispatchEvent(new KeyboardEvent('keydown', {
      key: ' ', code: 'Space', bubbles: true, cancelable: true,
    }));
    try {
      space();
      expect(dispatch).not.toHaveBeenCalled();
      settleUsageGate();
      space();
      expect(dispatch).toHaveBeenCalledWith('sim.playPause', { paused: true }, { origin: 'shortcut', viewer });
    } finally { plugin.dispose(); dispatch.mockRestore(); }
  });

  it('(a) the analytics gate appears only after the terms were accepted', async () => {
    setAppConfig({ ...savedConfig, analytics: { googleAnalyticsId: 'G-TEST123' } });
    const order: string[] = [];
    const boot = (async () => {
      await requireTermsConsent({ mode: 'demo' });
      order.push('terms');
      const outcome = await requireAnalyticsConsent('');
      order.push(`analytics:${outcome}`);
    })();

    await waitFor(accept);
    expect(accept()!.textContent).toBe('Accept and start demo');
    expect(document.querySelector<HTMLAnchorElement>('[data-testid="rv-terms-gate-link"]')?.href)
      .toBe('https://realvirtual.io/en/terms/#part-b');
    await new Promise((r) => setTimeout(r, 20));
    expect(document.getElementById(ANALYTICS_GATE_ID)).toBeNull();
    expect(order).toEqual([]);

    accept()!.click();
    await waitFor(() => document.getElementById(ANALYTICS_GATE_ID));
    expect(order).toEqual(['terms']);
    expect(document.getElementById(TERMS_GATE_ROOT_ID)?.querySelector('[data-testid="rv-terms-gate"]') ?? null).toBeNull();

    // Two separate decisions: the terms accept did not grant analytics.
    const analyticsAccept = Array.from(document.getElementById(ANALYTICS_GATE_ID)!.querySelectorAll('button'))
      .find((b) => b.textContent === 'Accept')!;
    analyticsAccept.click();
    await boot;
    expect(order).toEqual(['terms', 'analytics:granted']);
  });

  it('(b) a deep link ?doc=…&mode=des#x is unchanged after Accept and still decides the boot mode', async () => {
    const original = window.location.href;
    const deepLink = `${window.location.pathname}?doc=doc_demo&mode=des#x`;
    window.history.replaceState(window.history.state, '', deepLink);
    try {
      const href = window.location.href;
      const p = requireTermsConsent({ mode: 'demo' });
      (await waitFor(accept)).click();
      await p;
      expect(window.location.href).toBe(href);
      expect(window.location.hash).toBe('#x');
      const params = new URLSearchParams(window.location.search);
      expect(params.get('doc')).toBe('doc_demo');
      const boot = resolveBootMode(
        { locked: null, url: params.get('mode'), hostedStart: null, published: null, resume: null },
        { has: () => true, peekRestoreTarget: (f = 'hmi') => f },
      );
      expect(boot).toEqual({ mode: 'des', source: 'url' });
    } finally {
      window.history.replaceState(window.history.state, '', original);
    }
  });

  it('(c) with permanently throwing storage the dialog appears and Accept continues to a loaded model', async () => {
    const errors: unknown[] = [];
    const onError = (e: ErrorEvent) => { errors.push(e.error ?? e.message); };
    const onRejection = (e: PromiseRejectionEvent) => { errors.push(e.reason); };
    window.addEventListener('error', onError);
    window.addEventListener('unhandledrejection', onRejection);
    const bytes = await (await fetch(FIXTURE)).arrayBuffer();

    const restore = blockStorage();
    try {
      expect(() => window.localStorage).toThrow();
      expect(() => window.sessionStorage).toThrow();

      // main.ts's storage wrappers degrade instead of throwing.
      expect(readLocalStorage('rv-webviewer-renderer')).toBeNull();
      expect(writeLocalStorage('rv-webviewer-last-model', 'x')).toBe(false);
      expect(() => removeLocalStorage('rv-webviewer-last-model')).not.toThrow();

      // Terms gate → dialog → Accept (held for this session only).
      const terms = requireTermsConsent({ mode: 'demo' });
      (await waitFor(accept)).click();
      await terms;
      expect(hasTermsConsent('demo')).toBe(true);

      // Analytics gate with no tracker configured, as on most deploys.
      setAppConfig({ ...savedConfig, analytics: undefined });
      expect(await requireAnalyticsConsent('')).toBe('not-configured');

      // Viewer creation and the first model load, still with blocked storage.
      handle = await createTestViewer('webgl');
      await handle.viewer.loadModel('DemoRealvirtualWeb.glb', { data: bytes.slice(0) });
      await handle.viewer.whenSceneReady();
      expect(handle.viewer.registry).toBeTruthy();
      expect(handle.viewer.scene.children.length).toBeGreaterThan(0);

      // Still blocked at the end — nothing silently restored it.
      expect(() => window.localStorage).toThrow();
    } finally {
      restore();
      window.removeEventListener('error', onError);
      window.removeEventListener('unhandledrejection', onRejection);
    }
    expect(errors).toEqual([]);
    // Nothing was persisted: the accept lived in the session fallback only.
    expect(localStorage.getItem(TERMS_CONSENT_KEY)).toBeNull();
  }, 120_000);

  it('(d) navigator.webdriver === true skips the gate, writes no record and leaves storage unchanged', async () => {
    setWebdriver(true);
    localStorage.setItem('rv-boot-probe', '1');
    const before = { ...localStorage } as Record<string, string>;
    await requireTermsConsent({ mode: 'demo' });
    expect(document.getElementById(TERMS_GATE_ROOT_ID)).toBeNull();
    expect({ ...localStorage }).toEqual(before);
    expect(localStorage.getItem(TERMS_CONSENT_KEY)).toBeNull();
    localStorage.removeItem('rv-boot-probe');
  });
});


describe('parallel analytics decision (plan-2299)', () => {
  it('a URL decline never starts GA, even with a configured tracker', async () => {
    grantTermsConsent('demo', 'en');
    reserveUsageGate();
    const initAnalytics = vi.fn();
    setAppConfig({ ...savedConfig, analytics: { googleAnalyticsId: 'G-TEST000000' } });
    await requireTermsConsent({ mode: 'demo' });
    const outcome = await requireAnalyticsConsent('?consent=decline');
    if (outcome === 'granted') initAnalytics();
    settleUsageGate();
    expect(outcome).toBe('declined');
    expect(initAnalytics).not.toHaveBeenCalled();
    expect(isUsageLocked()).toBe(false);
  });

  it('stored terms wait for config, then release without waiting for analytics', async () => {
    grantTermsConsent('demo', 'en');
    reserveUsageGate();
    let configReady!: () => void;
    const config = new Promise<void>(resolve => { configReady = resolve; });
    const initAnalytics = vi.fn();
    const decision = config.then(async () => {
      await configureUsageGate(false, 'demo');
      void requireAnalyticsConsent('').then(outcome => { if (outcome === 'granted') initAnalytics(); });
    });
    await Promise.resolve();
    expect(document.getElementById(ANALYTICS_GATE_ID)).toBeNull();
    expect(isInteractionLocked()).toBe(true);
    setAppConfig({ ...savedConfig, analytics: { googleAnalyticsId: 'G-TEST000000' } });
    configReady(); await decision;
    await whenUsageGranted();
    expect(isInteractionLocked()).toBe(false);
    const root = await waitFor(() => document.getElementById(ANALYTICS_GATE_ID));
    const button = await waitFor(() => Array.from(root.querySelectorAll('button')).find(b => b.textContent === 'Accept'));
    expect(initAnalytics).not.toHaveBeenCalled();
    expect(root.hasAttribute('data-rv-usage-gate')).toBe(false);
    button.click();
    await waitFor(() => initAnalytics.mock.calls.length === 1);
  });
});

it('awaits boot phases in main and keeps the guarded constructs in their owning phase', () => {
  expect(mainBootOrderProblems(mainBootSources, [
    ["src/boot/boot-viewer.ts","await RVViewer.create("],
    ["src/boot/boot-viewer.ts","await fetchAppConfig()"],
    ["src/boot/boot-viewer.ts","configureUsageGate(appConfig.termsOnFirstAction)"],
    ["src/boot/boot-viewer.ts","reserveUsageGate()"],
  ])).toEqual([]);
});

it('covers forbidden boot constructs in every phase (with injection controls)', () => {
  expect(mainBootAbsenceViolations(mainBootSources, 'terms')).toEqual([]);
  expect(mainBootAbsenceViolations(mainBootSources, 'storage')).toEqual([]);
});
