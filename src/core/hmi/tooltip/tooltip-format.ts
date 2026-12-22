// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import type { SignalValue } from '../../../interfaces/base-industrial-interface';

// Shared by DOM and canvas renderers without loading or registering UI components.
export interface ParsedTag {
  tag: string;
  attributes: string;
  text: string;
}

const TAG_RE = /<(\w+)(?:\s+([^>]+))?>([^]*?)<\/\1>/g;
const ATTR_RE = /(\w+)=["']([^"']*)["']/g;

export function parseTags(content: string): ParsedTag[] {
  const tags: ParsedTag[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  TAG_RE.lastIndex = 0;
  while ((match = TAG_RE.exec(content)) !== null) {
    // Capture plain text before this tag
    if (match.index > lastIndex) {
      const plain = content.slice(lastIndex, match.index).trim();
      if (plain) {
        tags.push({ tag: 'text', attributes: '', text: plain });
      }
    }
    tags.push({ tag: match[1].toLowerCase(), attributes: match[2] ?? '', text: match[3].trim() });
    lastIndex = match.index + match[0].length;
  }
  // Capture trailing plain text after the last tag
  if (lastIndex < content.length) {
    const plain = content.slice(lastIndex).trim();
    if (plain) {
      tags.push({ tag: 'text', attributes: '', text: plain });
    }
  }
  return tags;
}

export function extractAttr(attributes: string, name: string): string | null {
  ATTR_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ATTR_RE.exec(attributes)) !== null) {
    if (match[1] === name) return match[2];
  }
  return null;
}

/** Format a signal value for the tooltip (mirrors the badge's display rules). */
export function formatSignalValue(value: SignalValue | undefined): string {
  if (value === undefined) return '—';
  if (typeof value === 'boolean') return value ? 'True' : 'False';
  if (typeof value === 'number') return Number.isInteger(value) ? String(value) : value.toFixed(2);
  return `"${value}"`;
}
