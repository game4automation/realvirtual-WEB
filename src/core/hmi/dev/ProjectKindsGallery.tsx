// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { useState } from 'react';
import { Box, Typography } from '@mui/material';
import { ProjectKindChips } from '../projects/ProjectKindChips';
import { ProjectsList, ROW_MAX_WIDTH, type ProjectListRow } from '../projects/ProjectsList';
import { PROJECT_KIND_LABELS, PROJECT_KIND_OPTIONS, type KindSelection } from '../projects/project-kind-filter';
import { FS, INK_HIGH, PANEL_SURFACE } from '../shared-sx';

/** Fixed dashboard fixtures: changing a filter leaves every row available for comparison. */
const PROJECT_KIND_ROWS: ProjectListRow[] = [
  ...PROJECT_KIND_OPTIONS.map(kind => ({
    id: `gallery-${kind}`, name: `${PROJECT_KIND_LABELS[kind]} project`, kind, hint: 'local' as const,
  })),
  { id: 'gallery-none', name: 'Project with no kind', hint: 'local' },
];

/** Dashboard reference pieces, reached only through the dev gallery's gated import. */
export function ProjectKindsGallery() {
  const [selection, setSelection] = useState<KindSelection>(['library']);
  return (
    <Box component="section" aria-labelledby="gallery-project-kinds"
      sx={{ width: '100%', maxWidth: ROW_MAX_WIDTH, bgcolor: PANEL_SURFACE, borderRadius: 1 }}>
      <Typography id="gallery-project-kinds"
        sx={{ px: 2, pt: 2, fontSize: FS.title, fontWeight: 600, color: INK_HIGH }}>
        Project kinds
      </Typography>
      <ProjectKindChips rows={PROJECT_KIND_ROWS} selection={selection} onChange={setSelection} />
      <ProjectsList rows={PROJECT_KIND_ROWS} activeProjectId={null} modeLocked={false}
        onOpenProject={() => {}} onAdd={() => {}} onNew={() => {}} onLocate={() => {}}
        onRemove={() => {}} onRenameProject={() => {}} onDeleteProject={() => {}} />
    </Box>
  );
}
