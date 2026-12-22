// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2701 — permanent POSITIVE fixture of the add rule (tests/add-affordance.node.test.ts).
 * Nothing here may be reported. Never imported by the app.
 */

import { Button, ListItemButton, Menu, MenuItem, Typography } from '@mui/material';
import { Add, Save } from '@mui/icons-material';
import { AddActionButton } from '../../../src/core/hmi/rv-add-action-button';

export function GoodAdds({ run }: { run: () => void }) {
  return <>
    <AddActionButton label="Add interface" onClick={run} />
    <AddActionButton label="New…" variant="primary" menuOpen={false} onClick={run} />
    <MenuItem onClick={run}><Add /> Add mirror…</MenuItem>
    <MenuItem onClick={run}>New folder</MenuItem>
    <Menu open={false}><ListItemButton onClick={run}>Add from the menu</ListItemButton></Menu>
    <Button onClick={run}><span>Address book</span></Button>
    <Button startIcon={<Save />} onClick={run}>Save</Button>
    <Button onClick={run}>Address book</Button>
    <Typography>Add a project folder or create a new one</Typography>
  </>;
}
