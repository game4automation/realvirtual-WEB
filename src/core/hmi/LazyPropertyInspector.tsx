// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * LazyPropertyInspector — the property inspector as an on-demand chunk (plan-2510).
 *
 * `TopBar` and `MobileSelectionSheet` mount the inspector only once something is selected, yet
 * their static import kept the panel and everything only it needs (~290 KB of source) in the
 * boot set. Both mount this host instead. The chunk is requested by React rendering the host,
 * that is on the first selection — never from a load, materialisation or scene-ready path.
 *
 * The selection lives in the editor store, not in the panel: a selection made or changed while
 * the chunk is still on its way is simply what the panel reads when it arrives. The fallback is
 * empty; the panel is a floating window (desktop) or fills the sheet's content area (mobile), so
 * nothing jumps when it appears.
 */

import { lazy, Suspense } from 'react';
import type { PropertyInspectorProps } from './rv-property-inspector';
import { ensureInspectorBootRegistrations } from './rv-inspector-boot-registrations';

// What the panel used to register by being imported at startup stays a startup registration.
ensureInspectorBootRegistrations();

/** The one request for the panel chunk. A property, so a test can hold the chunk back and watch the time it loads. */
export const propertyInspectorChunk = {
  load: () => import('./rv-property-inspector'),
};

const PropertyInspectorBody = lazy(() =>
  propertyInspectorChunk.load().then((m) => ({ default: m.PropertyInspector })));

export function LazyPropertyInspector(props: PropertyInspectorProps) {
  return (
    <Suspense fallback={null}>
      <PropertyInspectorBody {...props} />
    </Suspense>
  );
}
