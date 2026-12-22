// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Lazy blueprint resource contract; never imported by the startup component. */
export const BLUEPRINT_GLYPH_VERSION = 'bitmap-5x7-ascii-v1';
export const BLUEPRINT_CODE128_VERSION = 'code128-b-v1';
export const BLUEPRINT_DATAMATRIX_VERSION = 'ecc200-ascii-square-10-26-v1';
export const blueprintLabelVersions = () => ({ GlyphSet: BLUEPRINT_GLYPH_VERSION,
  Code128: BLUEPRINT_CODE128_VERSION, DataMatrix: BLUEPRINT_DATAMATRIX_VERSION });

export interface BlueprintLabel {
  face: '+x' | '-x' | '+y' | '-y' | '+z' | '-z';
  kind: 'text' | 'barcode' | 'datamatrix';
  value: string;
  /** Height of the entire white label area, including quiet zones, in mm. */
  sizeMm: number;
}

/** Single-region ECC200 square symbols: [side, data codewords, ECC codewords]. */
export const DATAMATRIX_SIZES = [[10,3,5], [12,5,7], [14,8,10], [16,12,12],
  [18,18,14], [20,22,18], [22,30,20], [24,36,24], [26,44,28]] as const;

/** ASCII encodation packs digit pairs; no mode switching, ECI or extended ASCII. */
export function dataMatrixSymbol(value: string): readonly [number, number, number] | undefined {
  let words = 0;
  for (let i = 0; i < value.length; i++, words++) {
    if (/[0-9]/.test(value[i]) && i + 1 < value.length && /[0-9]/.test(value[i + 1])) i++;
  }
  return DATAMATRIX_SIZES.find(s => words <= s[1]);
}

/** Exact pixel allocation, computed before the host creates a texture or pixel buffer.
 * Text replaces each non-printable/non-ASCII Unicode code point with '?'. */
export function blueprintLabelLayout(label: BlueprintLabel): { width: number; height: number; pixels: number } {
  const width = label.kind === 'text' ? Array.from(label.value).length * 6 + 2
    : label.kind === 'barcode' ? (label.value.length + 2) * 11 + 13 + 20
      : (dataMatrixSymbol(label.value)?.[0] ?? 0) + 2;
  const height = label.kind === 'text' ? 9 : label.kind === 'barcode' ? 48 : width;
  return { width, height, pixels: width * height };
}
