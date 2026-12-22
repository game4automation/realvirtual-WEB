// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-sign-field-renderer.tsx — the Inspector row of a `Sign` (plan-2480 FA-5, R1-12).
 *
 * One value presentation, registered for `Sign.SignName`: a 64 px preview of the picture the node
 * carries as its own material, the readable name and the button "Choose sign…". The button runs the
 * registry command `editor.chooseSign {path}` (descriptor open, implementation commercial); this
 * module holds no catalogue and no picker. Where the command is unavailable (open edition) the
 * button gives way to a hint. The surrounding FieldRow owns the read-only gates, the reset and the
 * refusal text (inspector-editors 3, 5, 8); for the open edition the recipe refusal turns the whole
 * row read-only before this renderer is consulted.
 *
 * `SignIndex` follows the name (the writer sets both), so it has no row of its own; the index is
 * shown small next to the name. `SizeMm` needs no renderer: the standard number row takes unit and
 * bounds from the schema and writes through the recipe writer (inspector-editors 1, 11).
 * Loaded with the feature body `sign.body.ts` only.
 */

import { useEffect, useRef, useState } from 'react';
import { Box, Button, Typography } from '@mui/material';
import { Texture, type Material, type Mesh, type Object3D } from 'three';
import type { RVViewer } from '../rv-viewer';
import { SIGN_TYPE } from '../engine/rv-sign';
import { commandRegistry } from './rv-command-registry';
import { getActiveEditTarget } from './rv-edit-target';
import { getRegisteredSchema } from '../engine/rv-component-registry';
import { fieldRendererRegistry, type FieldRendererProps } from './rv-field-renderer-registry';
import { NumberEditor } from './rv-field-editors';
import { FS, INK_LOW } from './shared-sx';

/** Command that opens the sign picker for a node (commercial implementation). */
export const CHOOSE_SIGN_COMMAND = 'editor.chooseSign';
/** Shown instead of the button where the command has no implementation. */
export const SIGN_CATALOGUE_UNAVAILABLE_HINT = 'Sign catalogue not available in this build';
/** Edge of the preview in px. */
export const SIGN_PREVIEW_PX = 64;

/** `danger-high-voltage` -> `danger high voltage` (the raw name stays in `title`). */
export const readableSignName = (name: string): string => name.replace(/-/g, ' ');

/** The texture a sign node shows: the map of its quad (`_Shape` child of a web sign, the node itself for a Unity sign). */
export function signTextureOf(node: Object3D | null | undefined): Texture | null {
  const mesh = node?.getObjectByProperty('isMesh', true) as Mesh | undefined;
  const material = (Array.isArray(mesh?.material) ? mesh?.material[0] : mesh?.material) as (Material & { map?: Texture | null }) | undefined;
  return material?.map ?? null;
}

type PictureSource = CanvasImageSource & { width?: number; height?: number; complete?: boolean };

/** The decoded picture of a texture, or null while it is not there yet. */
export function signPictureOf(texture: Texture | null | undefined): CanvasImageSource | null {
  const image = texture?.image as PictureSource | null | undefined;
  if (!image || image.complete === false || !(typeof image.width === 'number' ? image.width > 0 : true)) return null;
  return image;
}

function drawPreview(canvas: HTMLCanvasElement, picture: CanvasImageSource | null): boolean {
  const context = canvas.getContext('2d');
  if (!context) return false;
  context.clearRect(0, 0, canvas.width, canvas.height);
  if (!picture) return false;
  try {
    context.drawImage(picture, 0, 0, canvas.width, canvas.height);
    return true;
  } catch {
    return false;
  }
}

/** The 64 px picture of a sign; a neutral frame while there is none. */
function SignPreview({ nodePath, viewer, name }: { nodePath: string; viewer: RVViewer | null; name: string }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const label = name ? `Preview of sign ${readableSignName(name)}` : 'No sign chosen';
  // The picture is looked up again on every refresh: after each render of the row, on every change notification of
  // the open document (another sign, undo, redo - the row itself does not always re-render for a material swap), and
  // when a picture that is not decoded yet arrives: through the image's load event, or - while the texture has no
  // image at all - when the loader marks the texture `needsUpdate` after setting the image (an own setter on the
  // texture reports it; the upload callback would never fire for a sign outside the view). No timers.
  useEffect(() => {
    const element = canvas.current;
    if (!element) return undefined;
    let unhook: (() => void) | null = null;
    const refresh = () => {
      unhook?.(); unhook = null;
      const texture = name ? signTextureOf(viewer?.registry?.getNode(nodePath)) : null;
      drawPreview(element, signPictureOf(texture));
      if (!texture || signPictureOf(texture)) return;
      const image = texture.image as HTMLImageElement | null | undefined;
      image?.addEventListener?.('load', refresh, { once: true });
      const inherited = Object.getOwnPropertyDescriptor(Texture.prototype, 'needsUpdate');
      Object.defineProperty(texture, 'needsUpdate', {
        configurable: true,
        set(this: Texture, flag: boolean) { inherited?.set?.call(this, flag); if (flag) refresh(); },
      });
      unhook = () => {
        image?.removeEventListener?.('load', refresh);
        delete (texture as { needsUpdate?: boolean }).needsUpdate;
      };
    };
    refresh();
    const offDocument = getActiveEditTarget().assetDocument?.subscribe?.(refresh);
    return () => { offDocument?.(); unhook?.(); };
  });
  // A plain canvas: MUI's Box would take `width` / `height` as style props, not as the bitmap size.
  return (
    <Box sx={{ flex: 'none', display: 'flex', border: 1, borderColor: 'divider', borderRadius: 0.5, bgcolor: 'action.hover' }}>
      <canvas ref={canvas} role="img" aria-label={label} data-testid="sign-preview" width={SIGN_PREVIEW_PX} height={SIGN_PREVIEW_PX} />
    </Box>
  );
}

/** Value editor of `Sign.SignName`: preview, readable name, "Choose sign…". */
export function SignFieldEditor({ value, nodePath, viewer, data }: FieldRendererProps) {
  const name = typeof value === 'string' ? value : '';
  const index = typeof data?.SignIndex === 'number' ? data.SignIndex : null;
  const [refusal, setRefusal] = useState<string | null>(null);
  useEffect(() => setRefusal(null), [nodePath]);
  // Availability is a property of the descriptor: false in the open edition, where no implementation exists.
  const available = commandRegistry.get(CHOOSE_SIGN_COMMAND)?.available === true;
  const choose = async () => {
    setRefusal(null);
    const result = await commandRegistry.execute(CHOOSE_SIGN_COMMAND, { path: nodePath }, { origin: 'ui', viewer: viewer ?? undefined });
    if (!result.ok) setRefusal(result.reason);
  };
  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.5, alignItems: 'flex-start' }}>
      <Box sx={{ display: 'flex', gap: 1, alignItems: 'center', minWidth: 0 }}>
        <SignPreview nodePath={nodePath} viewer={viewer} name={name} />
        <Box sx={{ minWidth: 0 }}>
          {/* At most two lines, then an ellipsis; the full readable name stays in the title. */}
          <Typography title={name ? readableSignName(name) : undefined} data-testid="sign-name" data-sign-name={name || undefined}
            sx={{ fontSize: FS.body, overflowWrap: 'anywhere', color: name ? 'text.primary' : INK_LOW,
              display: '-webkit-box', WebkitBoxOrient: 'vertical', WebkitLineClamp: 2, overflow: 'hidden' }}>
            {name ? readableSignName(name) : 'No sign chosen'}
          </Typography>
          {name && index !== null && <Typography component="span" data-testid="sign-index" sx={{ fontSize: FS.micro, color: INK_LOW }}>#{index}</Typography>}
        </Box>
      </Box>
      {available
        ? <Button size="small" variant="outlined" onClick={() => void choose()} sx={{ textTransform: 'none', fontSize: FS.label }}>Choose sign…</Button>
        : <Typography data-testid="sign-catalogue-hint" sx={{ fontSize: FS.label, color: INK_LOW }}>{SIGN_CATALOGUE_UNAVAILABLE_HINT}</Typography>}
      {refusal && <Typography role="alert" data-testid="sign-choose-refusal" sx={{ fontSize: FS.label, color: 'error.main' }}>{refusal}</Typography>}
    </Box>
  );
}

/**
 * Value editor of `Sign.SizeMm`: the standard number editor with unit and bounds read from the schema. It commits
 * on Enter / blur only (`liveCommit={false}`, like the Primitive recipe fields): a commit rebuilds the quad and the
 * row shows "Applying…" meanwhile, so a live commit mid-typing swallowed the keystrokes that followed.
 */
export function SignSizeEditor({ value, onEdit, ruleCheck }: FieldRendererProps) {
  const descriptor = getRegisteredSchema(SIGN_TYPE)?.SizeMm;
  const validate = (next: number): string | null => (Number.isFinite(next) ? ruleCheck?.refusal(next) ?? null : 'Enter a finite number.');
  return <NumberEditor value={typeof value === 'number' ? value : (descriptor?.default as number | undefined) ?? 0}
    onChange={next => onEdit?.(next)} unit={descriptor?.unit} min={descriptor?.min} max={descriptor?.max} step={descriptor?.step}
    liveCommit={false} validate={validate} ariaLabel="SizeMm" />;
}

/** Registers the Sign rows (feature body, tests). Idempotent. */
export function registerSignFieldRenderers(): void {
  fieldRendererRegistry.register({ componentType: 'Sign', fieldName: 'SignName', component: SignFieldEditor, layout: 'value' });
  fieldRendererRegistry.register({ componentType: 'Sign', fieldName: 'SizeMm', component: SignSizeEditor, layout: 'value' });
  // The index follows the name: no row of its own. The legacy Size has no row either (scope none).
  fieldRendererRegistry.registerVisibility('Sign', field => field !== 'SignIndex');
}
