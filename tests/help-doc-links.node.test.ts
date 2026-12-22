// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * Help links must point at pages that exist. Every target of the topic tables
 * (panel, mode, component, prefix family) is checked against the documentation
 * source (`Documentation/web/src/content/docs/**`) — the offline slug snapshot
 * alone cannot see a page that moved. Skips cleanly when the documentation tree
 * is not part of the checkout (public repository, CI without Plastic).
 */

import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  COMPONENT_PREFIX_TOPICS, COMPONENT_TOPICS, KNOWN_DOC_SLUGS, MODE_TOPICS, PANEL_TOPICS,
  componentTopicFor, type HelpTopic,
} from '../src/core/hmi/help-topics';

const HERE = dirname(fileURLToPath(import.meta.url));
const DOCS_REL = ['Documentation', 'web', 'src', 'content', 'docs'];

/** Finds the docs tree: env override, a parent project, or the project of the main checkout (worktrees). */
function findDocsDir(): string | null {
  const candidates: string[] = [];
  if (process.env.RV_DOCS_WEB_DIR) candidates.push(process.env.RV_DOCS_WEB_DIR);
  let dir = HERE;
  for (let i = 0; i < 8; i++) {
    candidates.push(resolve(dir, ...DOCS_REL));
    dir = dirname(dir);
  }
  try {
    const common = execFileSync('git', ['rev-parse', '--git-common-dir'], { cwd: HERE, encoding: 'utf8' }).trim();
    // <project>/Assets/realvirtual-WebViewer~/.git -> <project>
    candidates.push(resolve(HERE, common, '..', '..', '..', ...DOCS_REL));
  } catch { /* no git: the other candidates have to do */ }
  return candidates.find((c) => existsSync(c)) ?? null;
}

const DOCS = findDocsDir();

function pageExists(slug: string): boolean {
  if (!DOCS) return false;
  if (slug === '') return existsSync(resolve(DOCS, 'index.mdx')) || existsSync(resolve(DOCS, 'index.md'));
  return ['.md', '.mdx'].some((ext) => existsSync(resolve(DOCS, slug + ext)))
    || ['index.md', 'index.mdx'].some((f) => existsSync(resolve(DOCS, slug, f)));
}

function pageText(slug: string): string {
  for (const f of [slug + '.md', slug + '.mdx', slug + '/index.md', slug + '/index.mdx']) {
    const p = resolve(DOCS!, f);
    if (existsSync(p)) return readFileSync(p, 'utf8');
  }
  return '';
}

/** Starlight heading id: lowercase, punctuation dropped, spaces to hyphens. */
function headingIds(md: string): string[] {
  return md.split(/\r?\n/).filter((l) => /^#{2,6} /.test(l))
    .map((l) => l.replace(/^#+ /, '').toLowerCase().replace(/[^a-z0-9 -]/g, '').trim().replace(/ +/g, '-'));
}

const ALL_TOPICS: Array<[string, HelpTopic]> = [
  ...Object.entries(PANEL_TOPICS).map(([k, t]) => [`panel ${k}`, t] as [string, HelpTopic]),
  ...Object.entries(MODE_TOPICS).map(([k, t]) => [`mode ${k}`, t] as [string, HelpTopic]),
  ...Object.entries(COMPONENT_TOPICS).map(([k, t]) => [`component ${k}`, t] as [string, HelpTopic]),
  ...COMPONENT_PREFIX_TOPICS.map(([p, t]) => [`prefix ${p}`, t] as [string, HelpTopic]),
];

describe.skipIf(!DOCS)('help targets exist in the documentation source', () => {
  it.each(ALL_TOPICS)('%s points at an existing page', (_name, topic) => {
    expect(pageExists(topic.slug), `no page for slug '${topic.slug}'`).toBe(true);
  });

  it('every anchor exists as a heading on its page', () => {
    for (const [name, topic] of ALL_TOPICS) {
      if (!topic.anchor) continue;
      expect(headingIds(pageText(topic.slug)), `${name}: anchor '${topic.anchor}'`).toContain(topic.anchor);
    }
  });

  it('every known slug is a real page', () => {
    for (const slug of KNOWN_DOC_SLUGS) {
      expect(pageExists(slug), `known slug '${slug}' has no page`).toBe(true);
    }
  });
});

describe('component → page mapping', () => {
  it('resolves exact types and prefix families', () => {
    expect(componentTopicFor('Drive')?.slug).toBe('components/drives');
    expect(componentTopicFor('Drive_Cylinder')?.slug).toBe('components/drives');
    expect(componentTopicFor('LogicStep_Delay')?.slug).toBe('components/signals-and-logic');
    expect(componentTopicFor('PLCOutputBool')?.slug).toBe('components/signals-and-logic');
    expect(componentTopicFor('Sensor')?.slug).toBe('components/material-flow');
  });

  it('returns null for types without a page (and for inherited object keys)', () => {
    expect(componentTopicFor('Metadata')).toBeNull();
    expect(componentTopicFor('constructor')).toBeNull();
    expect(componentTopicFor('')).toBeNull();
  });

  it('only maps to slugs that are labelled (known)', () => {
    for (const [, topic] of ALL_TOPICS) expect(KNOWN_DOC_SLUGS).toContain(topic.slug);
  });
});
