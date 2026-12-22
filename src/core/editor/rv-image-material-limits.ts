// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-image-material-limits — the limits of an image a document material may embed
 * (plan-2480 FA-8 / R2-16). Pure: no three.js, no DOM. The callers (material upload,
 * `editor.materialDefine`, the rule runner's `resolve()`) measure the image and ask
 * here; an image over a limit is refused with a message, never silently shrunk.
 */

/** Image formats an image material may embed. */
export const IMAGE_MATERIAL_MIME_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const;
/** Largest edge of an embedded image, in pixels (both width and height). */
export const IMAGE_MATERIAL_MAX_EDGE_PX = 2048;
/** Largest encoded image, in bytes (2 MB). */
export const IMAGE_MATERIAL_MAX_BYTES = 2 * 1024 * 1024;

/** Why an image cannot become an image material. */
export type ImageMaterialRefusalCode =
  | 'image-format-unsupported'
  | 'image-too-large'
  | 'image-file-too-large'
  | 'image-empty';

/** A refusal: a stable code for callers and tests, and a message for the user. */
export interface ImageMaterialRefusal {
  code: ImageMaterialRefusalCode;
  message: string;
}

/** What a caller knows about the image: pixel size, encoded size in bytes, MIME type. */
export interface ImageMaterialFacts {
  width: number;
  height: number;
  bytes: number;
  mime: string;
}

/** `null` when the image may be embedded, otherwise the first limit it breaks. */
export function imageMaterialRefusal(image: ImageMaterialFacts): ImageMaterialRefusal | null {
  const mime = image.mime.trim().toLowerCase();
  if (!(IMAGE_MATERIAL_MIME_TYPES as readonly string[]).includes(mime)) {
    return {
      code: 'image-format-unsupported',
      message: `Image format "${image.mime}" is not supported; use PNG, JPEG or WebP.`,
    };
  }
  if (!(image.width > 0) || !(image.height > 0) || !(image.bytes > 0)) {
    return { code: 'image-empty', message: 'The image is empty or could not be decoded.' };
  }
  if (image.width > IMAGE_MATERIAL_MAX_EDGE_PX || image.height > IMAGE_MATERIAL_MAX_EDGE_PX) {
    return {
      code: 'image-too-large',
      message: `The image is ${image.width} × ${image.height} px; at most ${IMAGE_MATERIAL_MAX_EDGE_PX} × ${IMAGE_MATERIAL_MAX_EDGE_PX} px is allowed.`,
    };
  }
  if (image.bytes > IMAGE_MATERIAL_MAX_BYTES) {
    const mb = (image.bytes / (1024 * 1024)).toFixed(1);
    return { code: 'image-file-too-large', message: `The image file is ${mb} MB; at most 2 MB is allowed.` };
  }
  return null;
}
