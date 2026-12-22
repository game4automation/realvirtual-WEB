// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// Erst MUI pruefen; eigene Icons nur hier, nur selbst gezeichnet oder frei lizenziert.
import { SvgIcon, type SvgIconProps } from '@mui/material';

// Self-drawn filled pins with the same 2px arrow weight and inset as Material icons.
export function PinBeforeIcon(props: SvgIconProps) {
  return <SvgIcon {...props} viewBox="0 0 24 24" data-testid="PinBeforeIcon">
    <path fillRule="evenodd" d="M13 3.67A7 7 0 0 0 3 10c0 5 7 12 7 12s7-7 7-12h-4V3.67ZM10 8a2 2 0 1 0 0 4 2 2 0 0 0 0-4Z" />
    <path d="m18 1-4 4 1.41 1.41L17 4.83V11h2V4.83l1.59 1.58L22 5l-4-4Z" />
  </SvgIcon>;
}

export function PinAfterIcon(props: SvgIconProps) {
  return <SvgIcon {...props} viewBox="0 0 24 24" data-testid="PinAfterIcon">
    <path fillRule="evenodd" d="M13 3.67A7 7 0 0 0 3 10c0 5 7 12 7 12s7-7 7-12h-4V3.67ZM10 8a2 2 0 1 0 0 4 2 2 0 0 0 0-4Z" />
    <path d="M17 1v6.17l-1.59-1.58L14 7l4 4 4-4-1.41-1.41L19 7.17V1h-2Z" />
  </SvgIcon>;
}

/** Corner-to-corner icon: dashed box A, arrow from its corner onto the dotted corner of box B. */
export function AlignCornerIcon(props: SvgIconProps) {
  return (
    <SvgIcon {...props} viewBox="0 0 24 24">
      <rect x="2.5" y="2.5" width="7" height="7" fill="none" stroke="currentColor" strokeWidth="1.6" strokeDasharray="2 1.6" />
      <rect x="12.5" y="12.5" width="9" height="9" fill="none" stroke="currentColor" strokeWidth="1.8" />
      <path d="M9.5 9.5 L11.6 11.6" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
      <path d="M12.6 9.6 L12.6 12.6 L9.6 12.6" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="12.5" cy="12.5" r="1.9" fill="currentColor" />
    </SvgIcon>
  );
}

