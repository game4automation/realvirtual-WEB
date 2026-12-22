// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// plan-2397: Problems codes of the external axis. Kept beside problems-store.ts (the file-size ratchet) and built on
// its primitives. Loads with the feature (NF8); the model change clears them by code prefix in rv-viewer-model-load.ts.
import { clearProblem } from './problems-store';

/** Invalid external axis configuration (one entry per ExternalAxis node). */
export const EXTERNAL_AXIS_CONFIG_CODE = 'external-axis-config';

/** plan-2397 2.7a C: an IKPath segment with an external axis runs without jerk limiting (no smooth-motion provider; info). */
export const IK_PATH_EXTERNAL_HINT_CODE = 'ik-path-external-axis-hint';

/** Clear the configuration finding owned by one external axis node. */
export function clearExternalAxisProblems(nodePath: string): void { clearProblem(`external-axis:${nodePath}`); }
