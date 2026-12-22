// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import odt from '../schema/v1/rv-odt.json';
import { classifyWebLinkUrl } from '../src/core/engine/rv-web-link-url';

describe('classifyWebLinkUrl', () => {
  it.each(['http://x', 'HTTPS://x'])('accepts web URL %s', url => {
    expect(classifyWebLinkUrl(url)).toBe('web');
  });
  it.each(['javascript:alert(1)', 'JavaScript:alert(1)', 'data:text/html,test', 'file:///c',
    'blob:test', '//host', '\\\\host', '/\\host', 'java\nscript:alert(1)', 'https://', 'https:example.org',
    ' https://example.org/a ', '  ', '\t\n', 'http://?', 'docs/a\tb', 'java\tscript:alert(1)',
    './data:text/html,hello', './blob:https://example.org/id', 'a/../javascript:x', '.\\data:text/html,x',
    'docs/a:b.pdf', 'https:///x', 'https://#x', 'https://\\x'])('rejects %s', url => {
    expect(classifyWebLinkUrl(url)).toBe('rejected');
  });
  it.each(['docs/x.pdf', '../a', 'components/drive', '.\\docs\\x.pdf'])('resolves relative target %s', url => {
    expect(classifyWebLinkUrl(url)).toBe('relative');
  });
  it('has no target for an empty string', () => {
    expect(classifyWebLinkUrl('')).toBe('empty');
  });
  it.each([null, undefined, {}, 42])('rejects malformed serialized values %s', value => {
    expect(classifyWebLinkUrl(value)).toBe('rejected');
  });
});

describe('WebLink.Url schema pattern and runtime verdicts', () => {
  const pattern = new RegExp(odt.$defs.WebLink.properties.Url.pattern, 'u');
  it.each([
    ['', 'empty'],
    ['\n', 'rejected'],
    ['manual.pdf\n', 'rejected'],
    ['https://x.y/z\n', 'rejected'],
    ['docs/Übersicht.pdf', 'relative'],
    ['http://192.168.10.4:8080', 'web'],
    ['HTTPS://x.y/z', 'web'],
    ['javascript:alert(1)', 'rejected'],
    ['data:text/html,x', 'rejected'],
    ['./data:text/html,hello', 'rejected'],
    ['./blob:https://example.org/id', 'rejected'],
    ['a/../javascript:x', 'rejected'],
    ['.\\data:text/html,x', 'rejected'],
    ['docs/a:b.pdf', 'rejected'],
    ['file:///c:/x', 'rejected'],
    ['//evil.example', 'rejected'],
    ['\\\\server\\share', 'rejected'],
    ['mailto:a@b.c', 'rejected'],
    ['manual.pdf', 'relative'],
    ['./docs/a.pdf', 'relative'],
    [' manual.pdf', 'rejected'],
    ['https://x.y/a b', 'rejected'],
    ['docs/a b.pdf', 'relative'],
    ['manual.pdf ', 'relative'],
    ['http://?', 'rejected'],
    ['https:///x', 'rejected'],
    ['https://#x', 'rejected'],
    ['https://\\x', 'rejected'],
    ['docs/a\tb', 'rejected'],
    ['java\tscript:alert(1)', 'rejected'],
    ['docs/a\x7fb', 'rejected'],
    ['https://x\x01y', 'rejected'],
    ['manual.pdf\u2028', 'rejected'],
    ['manual.pdf\u2029', 'rejected'],
  ] as const)('agrees on %j (%s)', (url, kind) => {
    const accepted = pattern.test(url);
    expect(accepted).toBe(kind !== 'rejected');
    expect(classifyWebLinkUrl(url)).toBe(kind);
    expect(classifyWebLinkUrl(url) !== 'rejected').toBe(accepted);
  });

  // Host and port parsing is deliberately stricter than the schema's lexical pattern.
  it.each(['http://[', 'https://x:bad'])('schema accepts, runtime refuses to open %s', url => {
    expect(pattern.test(url)).toBe(true);
    expect(classifyWebLinkUrl(url)).toBe('rejected');
  });
});
