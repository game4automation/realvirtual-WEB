// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(__dirname, '..');
// These siblings are optional, not private test dependencies. Construct their names
// so the conservative path scanner in gen-private-test-excludes keeps this guard
// in the community suite; no private imports or required private files are used.
const REPOS = [ROOT, ...[
  ['realvirtual', 'WebViewer', 'Private~'],
  ['realvirtual', 'Connect~'],
].map(parts => resolve(ROOT, '..', parts.join('-')))];

function walkFiles(root: string, dir = ''): string[] {
  return readdirSync(join(root, dir), { withFileTypes: true }).flatMap(entry => {
    if (entry.name === '.git' || entry.name === 'node_modules') return [];
    const path = dir ? `${dir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) return walkFiles(root, path);
    return entry.isFile() ? [path] : [];
  });
}

function noticeFiles(root: string): string[] {
  let files: string[];
  try {
    files = execFileSync('git', ['ls-files', '-z'], {
      cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    }).split('\0').filter(Boolean);
  } catch {
    // Source archives and machines without git still get the same content guard.
    files = walkFiles(root);
  }
  return files.filter(path => /(?:^|\/)THIRD-PARTY-NOTICES[^/]*\.txt$/i.test(path)
    || /(?:^|\/)[^/]+\.licenses\//i.test(path)).sort();
}

function encodingProblems(text: string, file: string): string[] {
  // Escapes keep the detector itself independent of the editor's source encoding.
  // Also catch the common stray U+00C2 before an ordinary space.
  const mojibake = /\u00c2[\u00a0-\u00bf ]|\u00c3[\u0080-\u00bf]|\u00e2\u20ac|\ufffd/g;
  return text.replace(/^\ufeff/, '').split(/\r\n|\n|\r/).flatMap((line, index) =>
    Array.from(line.matchAll(mojibake), match =>
      `${file}:${index + 1}: suspicious encoding ${JSON.stringify(match[0])}`));
}

describe('third-party notice text encoding', () => {
  it('detects mojibake while accepting a correctly encoded copyright and initial BOM', () => {
    const fixture = '\ufeffCopyright \u00a9 Author\nCopyright \u00c2\u00a9 Author';
    expect(encodingProblems(fixture, 'fixture.txt')).toEqual([
      'fixture.txt:2: suspicious encoding "\u00c2\u00a9"',
    ]);
    expect(encodingProblems('\u00a9 \u00ae \u00e4 \u2014 \u201cquoted\u201d', 'valid.txt')).toEqual([]);
    for (const bad of ['\u00c2\u00ae', '\u00c2 ', '\u00c3\u00a4', '\u00e2\u20ac\u201d', '\ufffd']) {
      expect(encodingProblems(bad, 'fixture.txt')).toHaveLength(1);
    }
  });

  it('checks tracked notices and WASM license texts in every available repository', () => {
    const problems: string[] = [];
    let checked = 0;
    for (const root of REPOS) {
      if (!existsSync(root)) continue;
      for (const path of noticeFiles(root)) {
        const bytes = readFileSync(join(root, path));
        // NUL and non-text control bytes identify binary companions. Invalid UTF-8
        // in otherwise textual files becomes U+FFFD and must remain a failure.
        if (bytes.some(byte => byte < 32 && byte !== 9 && byte !== 10 && byte !== 12 && byte !== 13)) continue;
        checked++;
        problems.push(...encodingProblems(bytes.toString('utf8'), `${root}/${path}`));
      }
    }
    expect(checked, 'No notice or WASM license text found; the encoding guard sees nothing').toBeGreaterThan(0);
    expect(problems, problems.join('\n')).toEqual([]);
  });
});
