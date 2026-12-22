// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-extension-loader.ts — loads a customer extension through the `@rv-ext` seam (plan-2329).
 *
 * ## The entry contract
 *
 * `extensions/index.ts` (resolved by `scripts/lib/rv-extensions-root.mjs`) is an ES module that
 *  - registers its component types at import time (`registerComponentSchema` /
 *    `registerComponent`), exactly as a core component file does, and
 *  - exports `plugins`: an array of FACTORIES, one per plugin, each returning a fresh
 *    `RVViewerPlugin`. Factories, not instances (plan-2329 R6): a constructor that throws
 *    inside an array literal would take the whole module down with it, a factory fails alone.
 *
 * ## The boot seam (contract exception, plugins 9 / tier-boundary 7)
 *
 * main.ts imports THIS module and the entry with awaited dynamic imports, right after
 * `registerPrivatePlugins` and before the first model load, so component schemas exist before
 * prepare and bake. The extension is its own chunk and never part of the boot set; without an
 * extension the alias points at the typed no-op stub `src/ext-stubs/index.ts`.
 *
 * ## Failure isolation
 *
 * Every step is caught separately and becomes ONE Problems entry naming what failed:
 *  - module evaluation (`await import`) — no plugin of the extension is registered,
 *  - a malformed `plugins` export or a non-function element,
 *  - a factory that throws or returns no plugin,
 *  - `init` that throws — `viewer.use()` swallows init errors itself, so the loader observes
 *    them and takes the plugin out again (inactive, never half-registered),
 *  - a registration refused (duplicate plugin id) or throwing.
 * The viewer and the next plugin of the extension keep running.
 */

import type { RVViewerPlugin } from './rv-plugin';
import type { RVViewer } from './rv-viewer';
import { reportProblem } from './hmi/problems-store';

/** One plugin factory of a customer extension. Called once at startup. */
export type RVExtensionPluginFactory = () => RVViewerPlugin;

/** The shape of `extensions/index.ts` (and of the stub `src/ext-stubs/index.ts`). */
export interface RVExtensionModule {
  /** Plugin factories, registered in order with origin `extension`. */
  readonly plugins?: readonly RVExtensionPluginFactory[];
}

/** Problems code of every extension load failure; survives model changes (app start). */
export const EXTENSION_LOAD_FAILED_CODE = 'extension-load-failed';

/** Where a load failed. */
export type ExtensionLoadStage = 'module' | 'factory' | 'init' | 'register';

export interface ExtensionLoadFailure {
  stage: ExtensionLoadStage;
  /** Plugin id when known, else `plugins[<index>]`, `entry` for the module itself. */
  name: string;
  message: string;
}

export interface ExtensionLoadReport {
  /** Plugin ids registered and active. */
  loaded: string[];
  failed: ExtensionLoadFailure[];
}

/** The part of the viewer the loader needs — narrow on purpose, mockable in tests. */
export type ExtensionHost = Pick<RVViewer, 'use' | 'getPlugins' | 'removePlugin' | 'disablePlugin'>;

function messageOf(e: unknown): string {
  if (e instanceof Error) return e.message || e.name;
  try { return String(e); } catch { return 'unknown error'; }
}

const STAGE_TITLE: Readonly<Record<ExtensionLoadStage, string>> = {
  module: 'Customer extension failed to load',
  factory: 'Customer extension plugin could not be created',
  init: 'Customer extension plugin failed to initialise',
  register: 'Customer extension plugin was not registered',
};

function fail(report: ExtensionLoadReport, stage: ExtensionLoadStage, name: string, error: unknown): void {
  const message = messageOf(error);
  report.failed.push({ stage, name, message });
  console.error(`[rv-ext] ${STAGE_TITLE[stage]}: ${name}`, error);
  reportProblem({
    id: `${EXTENSION_LOAD_FAILED_CODE}:${stage}:${name}`,
    severity: 'error',
    code: EXTENSION_LOAD_FAILED_CODE,
    title: `${STAGE_TITLE[stage]}: ${name}`,
    detail: `${message} — extensions/index.ts (stage: ${stage}). The viewer keeps running without it.`,
  });
}

/** Take a plugin out again after a failed init or registration; core plugins cannot be removed. */
function withdraw(host: ExtensionHost, plugin: RVViewerPlugin): void {
  if (!host.getPlugins().includes(plugin)) return;
  try {
    if (!host.removePlugin(plugin.id)) host.disablePlugin(plugin.id);
  } catch (e) {
    console.error(`[rv-ext] could not withdraw plugin '${plugin.id}'`, e);
  }
}

/**
 * Register one plugin with origin `extension`, observing its `init` (which `viewer.use()`
 * catches internally). The instance's own `init` is restored afterwards.
 */
function registerOne(host: ExtensionHost, plugin: RVViewerPlugin, report: ExtensionLoadReport): void {
  const id = plugin.id;
  if (host.getPlugins().some((p) => p.id === id)) {
    fail(report, 'register', id, new Error(`a plugin with id '${id}' is already registered`));
    return;
  }

  type InitFn = NonNullable<RVViewerPlugin['init']>;
  const target = plugin as { init?: InitFn };
  const original = target.init;
  const hadOwn = Object.prototype.hasOwnProperty.call(plugin, 'init');
  let initError: { error: unknown } | null = null;
  let wrapped = false;
  if (typeof original === 'function') {
    try {
      target.init = function wrappedInit(this: RVViewerPlugin, ...args: Parameters<InitFn>): void {
        try {
          original.apply(this, args);
        } catch (e) {
          initError = { error: e };
          throw e;
        }
      };
      wrapped = true;
    } catch {
      // A frozen plugin object: register unobserved (init errors then only reach the console).
    }
  }

  try {
    host.use(plugin, 'extension');
  } catch (e) {
    fail(report, 'register', id, e);
    withdraw(host, plugin);
    return;
  } finally {
    if (wrapped) {
      if (hadOwn) target.init = original;
      else delete target.init;
    }
  }

  if (initError !== null) {
    fail(report, 'init', id, (initError as { error: unknown }).error);
    withdraw(host, plugin);
    return;
  }
  if (!host.getPlugins().includes(plugin)) {
    fail(report, 'register', id, new Error('the viewer did not register the plugin'));
    return;
  }
  report.loaded.push(id);
}

/**
 * Load the customer extension: evaluate the entry module, then create and register each plugin.
 *
 * @param host   the viewer (or a test double with the same four methods)
 * @param importEntry  the one awaited dynamic import of the extension entry, written in main.ts
 *                     (the only src/ file that names the alias — ext-boot-seam guard); a fixture
 *                     module in tests
 */
export async function loadCustomerExtensions(
  host: ExtensionHost,
  importEntry: () => Promise<RVExtensionModule>,
): Promise<ExtensionLoadReport> {
  const report: ExtensionLoadReport = { loaded: [], failed: [] };

  let mod: RVExtensionModule;
  try {
    mod = await importEntry();
  } catch (e) {
    fail(report, 'module', 'entry', e);
    return report;
  }

  const factories = (mod as { plugins?: unknown }).plugins;
  if (factories === undefined) return report;
  if (!Array.isArray(factories)) {
    fail(report, 'module', 'entry', new TypeError('`plugins` must be an array of plugin factories'));
    return report;
  }

  factories.forEach((factory: unknown, index: number) => {
    const slot = `plugins[${index}]`;
    if (typeof factory !== 'function') {
      fail(report, 'factory', slot, new TypeError(
        'not a function — export a factory `() => new MyPlugin()`, not a plugin instance'));
      return;
    }
    let plugin: unknown;
    try {
      plugin = (factory as RVExtensionPluginFactory)();
    } catch (e) {
      fail(report, 'factory', slot, e);
      return;
    }
    if (!plugin || typeof plugin !== 'object' || typeof (plugin as RVViewerPlugin).id !== 'string'
      || (plugin as RVViewerPlugin).id === '') {
      fail(report, 'factory', slot, new TypeError('the factory returned no plugin with a non-empty string `id`'));
      return;
    }
    registerOne(host, plugin as RVViewerPlugin, report);
  });

  if (report.loaded.length > 0) {
    console.info(`[rv-ext] customer extension: ${report.loaded.length} plugin(s) registered (${report.loaded.join(', ')})`);
  }
  return report;
}
