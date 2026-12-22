// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * `delivery/<key>.json` → `customers/<slug>.json` (plan-434 Phase 1).
 *
 * The migration has two properties that matter more than its output: it never
 * writes without `--apply`, and it never *invents*. The file name is a project
 * name, not a customer name, so the slug is an input — and the remote URL
 * already in the config is the evidence that checks it. A migrator that
 * silently accepted a mismatch would write a register entry pointing at a
 * repository the customer does not pull from.
 *
 * The third property is the one this whole phase exists for: the licence key
 * and the inference credentials leave the register and land in the gitignored
 * secrets file.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCustomer } from '../scripts/_rv-customers.mjs';
import { migrateDeliveryConfig, parseForgejoRemote } from '../scripts/migrate-delivery-config.mjs';

const temporary: string[] = [];
afterEach(() => temporary.splice(0).forEach(path => rmSync(path, { recursive: true, force: true })));

const MANIFEST = { defaults: 'commercial', rules: [], registrations: {} };
const syntheticLicenceKey = () => ['LIC', 'ABCD', 'EFGH', 'IJKL'].join('-');
const syntheticApiKey = () => ['00112233', '4455', '6677', '8899', 'aabbccddeeff'].join('-');

const LEGACY = {
  project: 'Acme 3D HMI',
  tier: 'commercial',
  restrictedFeatures: [] as string[],
  remote: 'https://git.example.invalid/rv-acme/rv-project-acme.git',
  mirror: null,
  connectChannel: 'stable',
  connectLicenseKey: syntheticLicenceKey(),
  requestyApiKey: syntheticApiKey(),
  requestyBaseUrl: 'https://api.example.invalid/v1',
};

function fixture(configs: Record<string, unknown>, projects: string[] = ['acme3dhmi']): string {
  const root = mkdtempSync(join(tmpdir(), 'rv-migrate-delivery-'));
  temporary.push(root);
  writeFileSync(join(root, 'tier-manifest.json'), JSON.stringify(MANIFEST));
  mkdirSync(join(root, 'delivery'), { recursive: true });
  for (const [name, config] of Object.entries(configs)) {
    writeFileSync(join(root, 'delivery', `${name}.json`), JSON.stringify(config, null, 2));
  }
  for (const key of projects) {
    mkdirSync(join(root, 'projects', key), { recursive: true });
    writeFileSync(join(root, 'projects', key, 'project.json'), '{"schemaVersion":2}');
  }
  return root;
}

describe('migrate-delivery-config', () => {
  it('parses a Forgejo remote and refuses anything it cannot read', () => {
    expect(parseForgejoRemote('https://git.example.invalid/rv-acme/rv-project-acme.git'))
      .toEqual({ base: 'https://git.example.invalid', org: 'rv-acme', repo: 'rv-project-acme' });
    expect(parseForgejoRemote('git@git.example.invalid:rv-acme/rv-project-acme.git')).toBeNull();
    expect(parseForgejoRemote('https://git.example.invalid/only-one-segment')).toBeNull();
  });

  it('writes nothing on a dry run', () => {
    const root = fixture({ acme3dhmi: LEGACY });
    const result = migrateDeliveryConfig(root, 'acme3dhmi', { slug: 'acme' });
    expect(result.actions.map(action => action.status)).toEqual(['created', 'created']);
    expect(existsSync(join(root, 'customers', 'acme.json'))).toBe(false);
    expect(existsSync(join(root, 'customers', '.gitignore'))).toBe(false);
  });

  it('writes every value into the entry and no sidecar at all', () => {
    const root = fixture({ acme3dhmi: LEGACY });
    migrateDeliveryConfig(root, 'acme3dhmi', { slug: 'acme', apply: true });

    const customer = loadCustomer(root, 'acme');
    expect(customer.licensing?.connect).toEqual({ issuer: 'portal', key: syntheticLicenceKey() });
    expect(customer.inference).toEqual({
      requestyApiKey: syntheticApiKey(),
      requestyBaseUrl: 'https://api.example.invalid/v1',
    });
    // The sidecar mechanism is gone (2026-09-13), so nothing may appear beside
    // the entry — a file written "just in case" is a second place to keep in sync.
    expect(existsSync(join(root, 'customers', 'acme.secrets.json'))).toBe(false);
    expect(customer.secretsRef).toBeUndefined();

    expect(customer.delivery.projects).toEqual(['acme3dhmi']);
    expect(customer.forgejo).toEqual({
      org: 'rv-acme', repo: 'rv-project-acme', team: 'members', permission: 'write',
    });
  });

  it('ignores the secrets file for git, from the first write on', () => {
    const root = fixture({ acme3dhmi: LEGACY });
    migrateDeliveryConfig(root, 'acme3dhmi', { slug: 'acme', apply: true });
    const ignore = readFileSync(join(root, 'customers', '.gitignore'), 'utf8');
    expect(ignore).toContain('*.secrets.json*');
    expect(ignore).toContain('*.cert.json*');
  });

  it('is idempotent — a second apply changes nothing', () => {
    const root = fixture({ acme3dhmi: LEGACY });
    migrateDeliveryConfig(root, 'acme3dhmi', { slug: 'acme', apply: true });
    const before = readFileSync(join(root, 'customers', 'acme.json'), 'utf8');
    const second = migrateDeliveryConfig(root, 'acme3dhmi', { slug: 'acme', apply: true });
    expect(second.actions.every(action => action.status === 'unchanged')).toBe(true);
    expect(readFileSync(join(root, 'customers', 'acme.json'), 'utf8')).toBe(before);
  });

  it('aborts when the remote does not belong to the requested slug', () => {
    const root = fixture({ acme3dhmi: LEGACY });
    // The default slug is the FILE name, which here is a project name — exactly
    // the case that must fail loudly rather than invent a customer.
    expect(() => migrateDeliveryConfig(root, 'acme3dhmi', {}))
      .toThrow(/does not match slug "acme3dhmi"/);
    expect(() => migrateDeliveryConfig(root, 'acme3dhmi', { slug: 'fabrikam' }))
      .toThrow(/expected rv-fabrikam\/rv-project-fabrikam/);
  });

  it('derives the support level from the presence of a diagnosis preset', () => {
    const root = fixture({ acme3dhmi: LEGACY });
    expect(migrateDeliveryConfig(root, 'acme3dhmi', { slug: 'acme' }).support).toBe('basic');

    const presets = join(root, 'presets');
    mkdirSync(presets, { recursive: true });
    writeFileSync(join(presets, 'acme3dhmi.diagnosis.json'), '{}');
    expect(migrateDeliveryConfig(root, 'acme3dhmi', { slug: 'acme', presetsRoot: presets }).support)
      .toBe('managed');
  });

  it('carries a multi-project config across unchanged and leaves contacts empty', () => {
    const root = fixture(
      { acme: { ...LEGACY, customer: 'acme', projects: ['acme3dhmi', 'acme-line2'] } },
      ['acme3dhmi', 'acme-line2'],
    );
    const result = migrateDeliveryConfig(root, 'acme', { apply: true });
    expect(result.entry.delivery.projects).toEqual(['acme3dhmi', 'acme-line2']);
    // Inventing an address would put a wrong password-reset channel on record.
    expect(result.entry.contacts).toEqual([]);
  });
});
