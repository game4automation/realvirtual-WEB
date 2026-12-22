// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Mounted only inside the opened checklist; both public and private hosts use the open project store. */
import { useEffect, useState, useSyncExternalStore } from 'react';
import { Button, Typography } from '@mui/material';
import { getProjectStore } from '../project/project-store';
import { FS, INK_LOW } from './shared-sx';
import { projectMcpStateText, readProjectMcpState, writeProjectMcpJson, type ProjectMcpState } from './ai-project-mcp-json';

export function AiProjectMcpAction({ mcpUrl }: { mcpUrl: string }) {
  const project = getProjectStore();
  const snapshot = useSyncExternalStore(project.subscribe, project.getSnapshot);
  const backend = project.getBackend();
  const projectId = snapshot.project?.id;
  const [view, setView] = useState<{
    backend: typeof backend; url: string; state: ProjectMcpState; message?: string;
  } | null>(null);
  const [pending, setPending] = useState(false);
  useEffect(() => {
    let alive = true;
    void readProjectMcpState(project, mcpUrl).then((state) => {
      if (alive) setView({ backend, url: mcpUrl, state });
    });
    return () => { alive = false; };
  }, [project, backend, projectId, mcpUrl, snapshot.writable]);

  const current = view?.backend === backend && view?.url === mcpUrl;
  if (!current || !view || !snapshot.writable || backend?.kind !== 'folder') return null;
  const stateText = projectMcpStateText(view.state);
  if (view.state === 'same' || view.state === 'unreadable') return (
    <Typography sx={{ fontSize: FS.label, color: INK_LOW }}>
      {stateText}
    </Typography>
  );
  if (view.state !== 'absent' && view.state !== 'other-url') return null;
  const write = async () => {
    if (project.getBackend() !== backend) return;
    setPending(true);
    try {
      const result = await writeProjectMcpJson(project, mcpUrl);
      if (project.getBackend() !== backend) return;
      setView({ backend, url: mcpUrl,
        state: result === 'written' || result === 'unchanged' ? 'same' : view.state,
        message: result === 'refused-unparsable' ? 'Not changed. Correct .mcp.json; see Problems.'
          : 'Not changed. Check that this project is writable and try again.',
      });
    } finally {
      setPending(false);
    }
  };
  return <>
    {view.state === 'other-url' && <Typography sx={{ fontSize: FS.label, color: INK_LOW }}>
      {stateText}
    </Typography>}
    <Button size="small" variant="text" disabled={pending} onClick={() => { void write(); }}
      sx={{ textTransform: 'none', fontSize: FS.label, alignSelf: 'flex-start' }}>
      {view.state === 'absent' ? "Add CONNECT to this project's .mcp.json" : "Update this project's .mcp.json"}
    </Button>
    {view.message && <Typography sx={{ fontSize: FS.label, color: INK_LOW }}>{view.message}</Typography>}
  </>;
}
