// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { useEffect, useState } from 'react';
import { Alert, Box, Button, Checkbox, FormControlLabel, Typography } from '@mui/material';
import { connectImportFile, type connectImportProject } from '../../core/project/connect/connect-import-files';

type Project = NonNullable<ReturnType<typeof connectImportProject>>;
type Tree = { files: string[]; folders: Map<string, Tree> };
function treeOf(paths: string[]): Tree {
  const root: Tree = { files: [], folders: new Map() };
  for (const path of paths) {
    const parts = path.split('/'); parts.pop();
    let node = root;
    for (const name of parts) {
      if (!node.folders.has(name)) node.folders.set(name, { files: [], folders: new Map() });
      node = node.folders.get(name)!;
    }
    node.files.push(path);
  }
  return root;
}

/** A metadata-only tree of the captured project. No file is read until select() detects it. */
export default function ImportProjectFolderPicker({ project, onSelect, onClose }: {
  project: Project; onSelect: (files: File[]) => void; onClose: () => void;
}) {
  const [tree, setTree] = useState<Tree | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let active = true;
    void (async () => {
      if (!project.backend.listAllFiles) throw new Error('Project file listing is unavailable.');
      const paths = await project.backend.listAllFiles();
      if (active) setTree(treeOf(paths.sort()));
    })().catch(e => { if (active) setError(String(e)); });
    return () => { active = false; };
  }, [project]);
  const renderTree = (node: Tree): React.ReactNode => <>
    {[...node.folders].map(([name, child]) => <Box component="details" key={name} sx={{ pl: 2 }}>
      <summary>{name}</summary>{renderTree(child)}
    </Box>)}
    {node.files.map(path => <Box key={path} sx={{ pl: 2 }}><FormControlLabel label={path.split('/').pop()} control={
      <Checkbox checked={selected.has(path)} onChange={(_, checked) => setSelected(previous => {
        const next = new Set(previous); if (checked) next.add(path); else next.delete(path); return next;
      })} inputProps={{ 'aria-label': path }} />
    } /></Box>)}
  </>;
  async function choose() {
    setBusy(true); setError('');
    try {
      const files = await Promise.all([...selected].map(path => connectImportFile(project.directory, path)));
      onSelect(files); onClose();
    } catch (e) { setError(String(e)); } finally { setBusy(false); }
  }
  return <Box component="section" aria-label="From project folder" sx={{ display: 'grid', gap: 1 }}>
    <Typography>From project folder</Typography>
    <Box sx={{ maxHeight: 240, overflowY: 'auto' }}>{tree && renderTree(tree)}</Box>
    {error && <Alert severity="error">{error}</Alert>}
    <Box sx={{ display: 'flex', justifyContent: 'flex-end', gap: 1 }}>
      <Button disabled={busy} onClick={onClose}>Cancel</Button>
      <Button disabled={busy || !selected.size} onClick={() => { void choose(); }}>Choose selected files</Button>
    </Box>
  </Box>;
}
