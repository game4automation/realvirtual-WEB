// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-lazy-core-components — the on-demand core components for a host WITHOUT a
 * FeatureLoader (the embed facade, plan-2227). Same contract as
 * `LoadGLBOptions.features`: the load path awaits the component types a model
 * carries before anything is built or baked. `RVViewer` does this through its
 * FeatureLoader (`signal-connector` feature) instead.
 */

const LAZY: Readonly<Record<string, () => Promise<unknown>>> = {
  IntegratedReference: () => import('./rv-integrated-reference-component'),
  StorageLocations: () => import('../storage-locations/rv-storage-locations'),
  StorageLocation: () => import('../storage-locations/rv-storage-locations'),
  SignalConnector: () => import('./rv-signal-connector'),
  WebSoundEvent: () => import('./rv-web-sound-event'),
  WebLink: () => import('./rv-web-link'),
  SimulationReset: () => import('./rv-simulation-reset'),
  ExternalAxis: () => import('./rv-external-axis'),
  DriveTextureScrolling: () => import('./rv-drive-texture-scrolling'),
  Transparency: () => import('./rv-transparency'),
  LoadStack: () => import('./rv-load-stack'),
  StateStatistics: () => import('./rv-state-statistics-marker'),
  // plan-2480: a Unity export with signs (factory only; schema and capabilities are eager).
  Sign: () => import('./rv-sign'),
};

const loaded = new Set<string>();
// Explicit editor capability declarations, separate from the prescan trigger list.
const AUTHORABLE_COMPONENTS: readonly string[] = ['SignalConnector', 'WebSoundEvent', 'WebLink', 'SimulationReset', 'Transparency', 'LoadStack'];

export const lazyCoreComponentFeatures = {
  /** The lazy types not loaded yet — the prescan looks for these only. */
  pendingComponentTriggerTypes(): ReadonlySet<string> {
    return new Set(Object.keys(LAZY).filter((t) => !loaded.has(t)));
  },
  pendingAuthorableComponentTypes(): ReadonlySet<string> {
    return new Set(AUTHORABLE_COMPONENTS.filter((t) => t in LAZY && !loaded.has(t)));
  },
  /** Load the modules of the given types (registers their components). */
  async ensureForComponentTypes(types: Iterable<string>): Promise<void> {
    for (const t of types) {
      const load = LAZY[t];
      if (!load || loaded.has(t)) continue;
      await load();
      loaded.add(t);
    }
  },
};
