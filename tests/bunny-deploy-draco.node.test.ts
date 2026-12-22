// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { generateKeyPairSync } from 'node:crypto';
// @ts-expect-error - deploy-script exports are intentionally outside the declared partner surface.
import { deployPublic } from '../scripts/bunny-deploy.mjs';
import { hasDraco, isSigned } from '../scripts/compress-glb.mjs';
import { parseDracoArguments } from '../scripts/lib/rv-publish-draco.mjs';
import { sha256Buffer } from '../scripts/lib/rv-hash.mjs';
import { signGlbBytes, verifyGlbBytes } from '../scripts/rv-sign-glb.mjs';
import { publishDracoFixture } from './helpers/publish-draco-fixture';
import { createDemoDeployFixture } from './helpers/demo-deploy-fixture';

describe('demo projects deploy integration (plan-2331 9.3)', () => {
  let distDir: string;
  const { model, cfg, opts, put, fixture, deps, setup, cleanup } = createDemoDeployFixture();

  beforeEach(() => {
    ({ distDir } = setup());
  });
  afterEach(cleanup);

  it.each([
    { name: 'shipped default', argv: [], channelDefault: undefined, compressed: false, resolution: 'raw | channel-default | channel-default-off' },
    { name: 'post-acceptance default', argv: [], channelDefault: { demo: true, hosted: true, delivery: false }, compressed: true, resolution: 'draco | channel-default' },
    { name: '--draco', argv: ['--draco'], channelDefault: undefined, compressed: true, resolution: 'draco | cli' },
    { name: '--no-draco', argv: ['--no-draco'], channelDefault: undefined, compressed: false, resolution: 'raw | cli | opt-out' },
  ])('signs and stamps demo staging with $name', async ({ argv, channelDefault, compressed, resolution }) => {
    const source = fixture();
    const raw = await publishDracoFixture();
    put(source, model, raw);
    const sourceManifest = readFileSync(join(source, 'project.json'));
    expect(isSigned(raw)).toBe(false);
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    vi.stubEnv('RV_SIGN_PRIVATE_KEY', Buffer.from(privateKey.export({ format: 'pem', type: 'pkcs8' }) as string).toString('base64'));
    vi.stubEnv('RV_SIGN_CUSTOMER_CERT', '');
    const key = Buffer.from(publicKey.export({ format: 'jwk' }).x!, 'base64url');
    await deployPublic(cfg, { ...opts, draco: parseDracoArguments(argv), compress: { channelDefault, thresholdBytes: 1 } }, deps());
    const bytes = readFileSync(join(distDir, 'projects/sample-cell', model));
    expect(hasDraco(bytes)).toBe(compressed);
    expect(isSigned(bytes)).toBe(true);
    expect(verifyGlbBytes(bytes, key)).toBe('valid');
    if (!compressed) expect(bytes).toEqual(signGlbBytes(raw, { privateKey, customerCert: null }));
    const manifest = JSON.parse(readFileSync(join(distDir, 'projects/sample-cell/project.json'), 'utf8'));
    expect(manifest.documents[0]).toMatchObject({ sha256: sha256Buffer(bytes), sizeBytes: bytes.length });
    expect(manifest.unknownField).toEqual({ preserved: true });
    expect(readFileSync(join(source, model))).toEqual(raw);
    expect(readFileSync(join(source, 'project.json'))).toEqual(sourceManifest);
    const output = vi.mocked(console.log).mock.calls.map(args => String(args[0])).join('\n');
    expect(output).toContain('raw bytes | draco bytes | decision | source | reason');
    expect(output).toContain(resolution);
  }, 60_000);

});
