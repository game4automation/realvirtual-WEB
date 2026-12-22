// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * des-bodies.ts — the DES-only bodies of the library behaviours.
 *
 * The behaviours are start-up code (eager glob in core/behaviors.ts); what only a DES run
 * executes lives in the modules below and plugs itself into a side-effect-free seam. The DES
 * runner's import of the Source seam points here, so all of them load with the runner.
 */

import './conveyor-lane';

export { bindSourceDesArrival, scriptSources } from './source-des-modes';
