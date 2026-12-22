// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * The button key of `layout.snapAttach`, shared by the layout planner (which
 * declares the command) and the snap-point plugin (whose picker popup is a view
 * of it).
 *
 * A leaf on purpose: the popup is in the startup path, the planner's command
 * table is not. Importing the key from `planner-commands.ts` pulled that whole
 * table into the eager graph, and it was a plugin importing another plugin.
 * What two plugins share lives in core.
 */
export const SNAP_ATTACH_KEY = 'layout.snapAttach';
