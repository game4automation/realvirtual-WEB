// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isSecretFileName, isSecretPath, hostedDeployDenyReason } from '../scripts/_rv-guards.mjs';
import { renderProjectSecretPatterns } from '../scripts/_project-secret-patterns.mjs';

const connect = resolve(__dirname, '../../realvirtual-Connect~');
const generated = resolve(connect, 'src/Connect/Core/ProjectSecretPatterns.g.cs');

describe('project secret patterns', () => {
  it.each([
    '.env.local', '.npmrc', 'mcp_auth_token', 'a.mcp_auth_token', 'secrets.local.json',
    'gateway.secrets.json', 'key.pem', 'key.p12', 'key.pfx', 'key.snk', 'id_rsa', 'id_dsa',
    'id_ecdsa', 'id_ed25519', 'key.keystore', 'credentials', 'credentials.json',
    'service-account-demo.json', '.contracts',
  ])('blocks backups and temporary variants of %s, including parent segments', name => {
    for (const suffix of ['', '.bak', '.tmp', '.bak.tmp', '.tmp.bak']) {
      const file = (name + suffix).toUpperCase();
      expect(isSecretFileName(file)).toBe(true);
      expect(isSecretPath(`nested/${file}/child.json`)).toBe(true);
      expect(hostedDeployDenyReason(`nested/${file}`)).toBe('secret');
    }
  });

  it.each(['project.json.bak', 'project.json.tmp', '.trash/doc.glb', 'scripts/a.ts'])('allows %s', path => {
    expect(isSecretPath(path)).toBe(false);
  });

  it.skipIf(!existsSync(connect))('matches the generated CONNECT predicate byte for byte', () => {
    const expected = renderProjectSecretPatterns();
    if (process.env.RV_UPDATE_PROJECT_SECRET_PATTERNS === '1') writeFileSync(generated, expected, 'utf8');
    // Windows checkouts can use CRLF; all other content, including final newlines, stays exact.
    expect(readFileSync(generated, 'utf8').replace(/\r\n/g, '\n')).toBe(expected);
  });
});
