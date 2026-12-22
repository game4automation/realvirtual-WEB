// SPDX-License-Identifier: AGPL-3.0-only
// @rv-requires-private: the bundled Laser Welding fixtures live in the Private project (plan-2331).
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * laserwelding-station-flow-v2-start.test.ts — station flow of the V2 (PLCopen Motion) model:
 * from the load and the production run until every unit has 10 cycles.
 * The cases live in laserwelding-station-flow.suite.ts; this file only picks the version and the
 * parts, so it has its own viewer and stays far below the per-file time limit.
 */

import { defineStationFlowSuite } from './laserwelding-station-flow.suite';
import { VERSIONS } from './helpers/laserwelding-versions';

defineStationFlowSuite(VERSIONS[1], ['start']);
