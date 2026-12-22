// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * MaintenancePanel — thin entry of the maintenance guide stepper in the `messages`
 * column (plan-2572, ui-surfaces rule 10).
 *
 * `MessagePanel` renders this entry only while a guide is not idle (dialog,
 * flythrough, step-by-step, summary), so the first frame never needs the stepper.
 * The body (`MaintenancePanelBody.tsx`: stepper, command views, the `maintenance.*`
 * descriptors and the document links) is a `React.lazy` chunk inside this entry's
 * own `Suspense`; it loads when the user opens a guide, never on the load path.
 * Until it arrives the entry renders nothing, exactly as the body does while idle.
 * The import identity `MessagePanel → MaintenancePanel.tsx` is unchanged
 * (core-plugin-boundary, plugins rule 10).
 */

import { lazy, Suspense } from 'react';

const MaintenancePanelBody = lazy(() => import('./MaintenancePanelBody')
  .then((m) => ({ default: m.MaintenancePanel })));

/** The guide stepper; loads its body on first use (ui-surfaces rule 10). */
export function MaintenancePanel() {
  return (
    <Suspense fallback={null}>
      <MaintenancePanelBody />
    </Suspense>
  );
}
