// SPDX-License-Identifier: AGPL-3.0-only
// @rv-requires-private: the logic matrix retains the bundled Laser Welding V1 continuation case (plan-2331).
import { registerLogicMatrix } from './continuation-matrix-helpers';

// plan-2207 Phase 3: pure LogicStep models (the Laser GLB runs its LogicStep fallback without the PLC plugin).
registerLogicMatrix(['DemoRealvirtualWeb', 'LaserWeldingAssemblyStation'], ['DemoRealvirtualWeb']);
