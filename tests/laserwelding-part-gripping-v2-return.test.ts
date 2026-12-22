// SPDX-License-Identifier: AGPL-3.0-only
// @rv-requires-private: the bundled Laser Welding fixtures live in the Private project (plan-2331).
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { definePartGrippingSuite } from './helpers/laserwelding-part-gripping-suite';

definePartGrippingSuite('V2', ['cap-removal', 'reset', 'forced-outputs']);
