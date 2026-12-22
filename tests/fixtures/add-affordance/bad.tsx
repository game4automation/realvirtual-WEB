// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2701 — permanent NEGATIVE fixture of the add rule (tests/add-affordance.node.test.ts).
 * Every construct marked "hit" must be reported. Never imported by the app.
 */

import type { ReactNode } from 'react';
import { Button, IconButton, ListItem, ListItemButton } from '@mui/material';
import { Add as Plus } from '@mui/icons-material';
import AddIcon from '@mui/icons-material/Add';

function SectionAction({ label, onClick, icon }: { label: string; onClick: () => void; icon?: ReactNode }) {
  return <button onClick={onClick}>{icon}{label}</button>;
}

export function BadAdds({ run }: { run: () => void }) {
  return <>
    <Button startIcon={<Plus />} onClick={run}>Create</Button>{/* hit: icon (named alias) */}
    <Button onClick={run}>Add bridge</Button>{/* hit: borderless text */}
    <Button onClick={run}>+ New</Button>{/* hit: "+ " text */}
    <IconButton aria-label="Add" onClick={run}><AddIcon /></IconButton>{/* hit: icon (default import) */}
    <SectionAction label="New project" onClick={run} />{/* hit: wrapper label prop */}
    <span onClick={run}>{'Add entry'}</span>{/* hit: any element with onClick */}
    <Button onClick={run}><span>Add item</span></Button>{/* hit: nested static label text */}
    <ListItemButton onClick={run}>Add row</ListItemButton>{/* hit: a list item is no menu entry */}
    <ListItem><IconButton aria-label="Add" onClick={run}><Plus /></IconButton></ListItem>{/* hit: add icon inside a ListItem */}
  </>;
}
