// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { useEffect, useState } from 'react';
import { Box, Button, Typography } from '@mui/material';
import { ViewInArOutlined } from '@mui/icons-material';
import { FS } from '../shared-sx';
import { THUMBNAIL_BACKDROP } from '../../thumbnails/thumbnail-backdrop';
import type { ReactNode } from 'react';
import { useCustomBranding } from '../branding-store';
import { useThumbnailUrl } from '../../thumbnails/rv-thumbnail-url-store';
import { collectGallery, galleryLink, type GalleryCard, type GallerySource } from './welcome-gallery-collect';
import { readGallerySources } from './welcome-gallery-sources';

/** Compact horizontal card (Thomas 11.12.2026, layout variant A of the Codex review): small 16:9 preview left,
 * title, project, a three-line summary of what the example contains (documentInfo.summary) and the open link. */
function DemoCard({ card, acceptAndClose }: { card: GalleryCard; acceptAndClose: () => void }) {
  const thumbnail = useThumbnailUrl(card.source.backend, card.document.thumbnail);
  const href = galleryLink(card, location.href);
  const summary = card.document.documentInfo?.summary?.trim();
  const clamp = (lines: number) => ({ display: '-webkit-box', WebkitLineClamp: lines, WebkitBoxOrient: 'vertical', overflow: 'hidden' }) as const;
  return <Box component="article" sx={{ display: 'grid', gridTemplateColumns: { xs: '96px minmax(0, 1fr)', sm: '128px minmax(0, 1fr)' },
    gap: 1.5, alignItems: 'start', p: 1, borderRadius: 1, border: 1,
    borderColor: card.document.showcase?.Featured ? 'primary.dark' : 'divider', '&:hover': { borderColor: 'primary.main' } }}>
    {thumbnail ? <Box component="img" src={thumbnail} alt="" loading="lazy" sx={{ width: '100%', aspectRatio: '4 / 3', objectFit: 'contain', bgcolor: THUMBNAIL_BACKDROP, borderRadius: 0.5 }} />
      : <Box aria-label="No preview available" sx={{ aspectRatio: '4 / 3', bgcolor: 'action.hover', borderRadius: 0.5 }} />}
    <Box sx={{ minWidth: 0, display: 'flex', flexDirection: 'column', gap: 0.25 }}>
      <Typography component="h3" variant="subtitle2" sx={{ fontWeight: 700, lineHeight: 1.3, ...clamp(2) }}>{card.document.name}</Typography>
      <Typography variant="caption" color="text.secondary" noWrap>{card.source.project.name}</Typography>
      {summary && <Typography variant="body2" color="text.secondary" data-testid="welcome-gallery-summary"
        sx={{ fontSize: FS.body, lineHeight: 1.4, mt: 0.25, ...clamp(3) }}>{summary}</Typography>}
      <Button component="a" size="small" href={href ?? undefined} disabled={!href} onClick={acceptAndClose} data-testid="welcome-gallery-open"
        sx={{ alignSelf: 'flex-start', minHeight: 32, px: 1, ml: -1, mt: 0.25 }}>Open demo</Button>
    </Box>
  </Box>;
}
/** Entry tile in the card style (Thomas 11.12.2026): icon instead of a preview, title and one line. The whole tile is the
 * link; the actions are the existing editor routes, unchanged. */
function ActionTile({ href, icon, title, text, testId, acceptAndClose }: { href: string; icon: ReactNode; title: string; text: string;
  testId: string; acceptAndClose: () => void }) {
  return <Box component="a" href={href} onClick={acceptAndClose} data-testid={testId} sx={{ display: 'grid',
    gridTemplateColumns: { xs: '96px minmax(0, 1fr)', sm: '128px minmax(0, 1fr)' }, gap: 1.5, alignItems: 'center', p: 1,
    borderRadius: 1, border: 1, borderColor: 'primary.dark', color: 'inherit', textDecoration: 'none',
    '&:hover, &:focus-visible': { borderColor: 'primary.main', bgcolor: 'action.hover' } }}>
    <Box aria-hidden sx={{ aspectRatio: '4 / 3', display: 'grid', placeItems: 'center', bgcolor: 'action.hover', borderRadius: 0.5,
      color: 'primary.main' }}>{icon}</Box>
    <Box sx={{ minWidth: 0 }}>
      <Typography component="h3" variant="subtitle2" sx={{ fontWeight: 700, lineHeight: 1.3 }}>{title}</Typography>
      <Typography variant="body2" color="text.secondary" sx={{ fontSize: FS.body, lineHeight: 1.4, mt: 0.25 }}>{text}</Typography>
    </Box>
  </Box>;
}
export function WelcomeGallery({ acceptAndClose }: { acceptAndClose: () => void }) {
  const custom = useCustomBranding();
  const [sources, setSources] = useState<GallerySource[]>([]);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let alive = true;
    void readGallerySources().then(value => { if (alive) setSources(value); }, () => { if (alive) setFailed(true); });
    return () => { alive = false; };
  }, []);
  return <Box component="section" aria-label="Demo gallery" sx={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
    {!custom && <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', sm: 'repeat(2, minmax(0, 1fr))', lg: 'repeat(3, minmax(0, 1fr))' }, gap: 1.5 }}>
      <ActionTile href={`${import.meta.env.BASE_URL}?doc=new&mode=editor&import=0`} acceptAndClose={acceptAndClose} testId="welcome-empty-editor"
        icon={<ViewInArOutlined fontSize="large" />} title="Start a new model"
        text="Build your machine from scratch or import your CAD (STEP, JT) in the editor. Your files stay on your computer." />
    </Box>}
    {!failed && collectGallery(sources).length === 0 && <Typography>No demos in this project yet.</Typography>}
    {failed && <Typography role="status">Demo gallery could not be loaded.</Typography>}
    {collectGallery(sources).map(group => <Box key={group.id}>
      <Typography component="h2" variant="h6" sx={{ mb: 1 }}>{group.label}</Typography>
      <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', sm: 'repeat(2, minmax(0, 1fr))', lg: 'repeat(3, minmax(0, 1fr))' }, gap: 1.5 }}>
        {group.cards.map(card => <DemoCard key={`${card.source.backend.id}:${card.document.id}`} card={card} acceptAndClose={acceptAndClose} />)}
      </Box>
    </Box>)}
  </Box>;
}
