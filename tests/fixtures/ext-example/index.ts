// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Example customer extension (plan-2329 test fixture) — written the way a customer writes
 * `extensions/index.ts`: imports through `@rv/…` only, registers one component type at import
 * time and exports plugin FACTORIES.
 *
 * The plugin follows the lifecycle rules a real extension must follow:
 *  - plugins 1: it reaches the viewer through its PluginContext (`events`) only;
 *  - plugins 3: `init` inspects no model content — per-placement work runs on
 *    `layout-content-added`, the per-model marker is built in `onModelLoaded` without a scan;
 *  - plugins 4: everything it built for a model is released on model clear and on
 *    deactivation, including what the late-placement hook built.
 */

import type { Object3D } from 'three';
import type { LoadResult } from '@rv/core/engine/rv-scene-loader';
import { registerComponentSchema } from '@rv/core/engine/rv-component-registry';
import type { RVViewerPlugin } from '@rv/core/rv-plugin';
import type { PluginContext } from '@rv/core/rv-plugin-context';
import type { RVViewer } from '@rv/core/rv-viewer';
import type { RVExtensionPluginFactory } from '@rv/core/rv-extension-loader';

/** Component type registered by the example extension. */
export const EXAMPLE_COMPONENT_TYPE = 'ExampleExtensionCounter';

// component-model 3: every parameter with type, unit where it has one, and a default.
registerComponentSchema(EXAMPLE_COMPONENT_TYPE, {
  StepLength: { type: 'number', unit: 'mm', default: 10 },
  Label: { type: 'string', default: '' },
  Start: { type: 'componentRef', signal: 'PLCOutputBool', default: null },
});

/** Id of the example plugin. */
export const EXAMPLE_PLUGIN_ID = 'example-extension';

export class ExampleExtensionPlugin implements RVViewerPlugin {
  readonly id = EXAMPLE_PLUGIN_ID;
  /** What the plugin currently holds for the open model: `model` plus one key per placement. */
  readonly built = new Set<string>();
  /** How often each hook ran — read by the lifecycle tests. */
  readonly calls = { init: 0, loaded: 0, cleared: 0, deactivated: 0, activated: 0, placements: 0 };
  private _offPlacement: (() => void) | null = null;
  private _hasModel = false;
  private _active = true;

  init(_viewer: RVViewer, context?: PluginContext): void {
    this.calls.init++;
    // No model content here (plugins 3) — only the subscription.
    this._offPlacement = context?.events.on('layout-content-added', (data: { root: Object3D }) => {
      this.calls.placements++;
      if (this._active) this.built.add(`placement:${data.root.uuid}`);
    }) ?? null;
  }

  onModelLoaded(_result: LoadResult): void {
    this.calls.loaded++;
    this._hasModel = true;
    this.built.add('model');
  }

  onModelCleared(): void {
    this.calls.cleared++;
    this._hasModel = false;
    this.built.clear();
  }

  onDeactivate(): void {
    this.calls.deactivated++;
    this._active = false;
    this.built.clear();
  }

  onActivate(): void {
    this.calls.activated++;
    this._active = true;
    if (this._hasModel) this.built.add('model');
  }

  dispose(): void {
    this._offPlacement?.();
    this._offPlacement = null;
    this.built.clear();
  }
}

export const plugins: readonly RVExtensionPluginFactory[] = [
  () => new ExampleExtensionPlugin(),
];
