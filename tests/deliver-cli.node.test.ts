// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * T8 — how `deliver.mjs` is addressed (plan-738 F5, §2.7).
 *
 * `deliver.mjs <slug>` is the target form: a delivery goes to a CUSTOMER
 * repository, and the positional now says which one. The two older forms — a
 * project key (`acme3dhmi`) and `--customer <slug>` — still resolve, with a
 * deprecation warning rather than an error. That is deliberate: both are typed
 * from memory and both appear in `deliver-release`'s own child commands, so a
 * hard error would cost a release run to buy nothing.
 *
 * These cases resolve against the REAL customer register rather than a fixture.
 * The register is the thing being resolved against, and a fixture would only
 * prove that the fixture parses. The subject is DISCOVERED in the register (a
 * managed development customer with its own repository and one project), never
 * named: this file is mirrored publicly and names no customer.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

const SCRIPTS = resolve(__dirname, '../scripts');
const PRIVATE_ROOT = resolve(__dirname, '../../realvirtual-WebViewer-Private~');

// deliver.mjs has no .d.mts; a non-literal specifier keeps tsc out of it.
const load = () => import(new URL('../scripts/deliver.mjs', import.meta.url).href) as Promise<{
  resolveDelivery: (options: { token: string | null; customerFlag: string | null }) => {
    customer: string; primary: string | null; projects: string[]; kind: string; support?: string;
  };
  ragDecision: (options: { argv?: string[]; projectless?: boolean; support?: string; projects?: string[] }) => {
    noRag: boolean; reason: string;
  };  managedProjectsDecision: (options: { requestedProjects?: string[]; managedProjects?: string[]; force?: boolean }) => {
    applied: boolean; projects: string[]; force: boolean;
  };
}>;

type RegisterEntry = {
  customer: string; kind?: string; support?: string; forgejo?: unknown;
  delivery?: { channel?: string; projects?: string[] };
};

//! Every entry of the real register, read raw (the loader is what is under test). [] without it.
function registerEntries(): RegisterEntry[] {
  const dir = join(PRIVATE_ROOT, 'customers');
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter(name => name.endsWith('.json') && !name.endsWith('.secrets.json') && !name.endsWith('.cert.json'))
    .sort()
    .map(name => JSON.parse(readFileSync(join(dir, name), 'utf8')) as RegisterEntry);
}

const ENTRIES = registerEntries();
//! An own-repository git delivery: the only shape the slug / project key / --customer forms share.
const ownRepoGit = (entry: RegisterEntry) => entry.kind === 'development'
  && entry.delivery?.channel === 'git-workspace' && !!entry.forgejo;
//! The subject of the argument-form cases: a managed customer with exactly one project, whose key
//! differs from its slug (otherwise the project-key form would read as the slug form).
const SUBJECT = ENTRIES.find(entry => ownRepoGit(entry) && entry.support === 'managed'
  && entry.delivery?.projects?.length === 1 && entry.delivery.projects[0] !== entry.customer);
const SUBJECT_SLUG = SUBJECT?.customer ?? '';
const SUBJECT_PROJECT = SUBJECT?.delivery?.projects?.[0] ?? '';

//! The register has to be there for any of this to mean anything.
const hasRegister = SUBJECT !== undefined;

describe.skipIf(!hasRegister)('T8: deliver.mjs argument forms', () => {
  it('resolves the customer slug silently — this is the form we want typed', async () => {
    const { resolveDelivery } = await load();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const resolved = resolveDelivery({ token: SUBJECT_SLUG, customerFlag: null });
      expect(resolved.customer).toBe(SUBJECT_SLUG);
      expect(resolved.projects).toContain(SUBJECT_PROJECT);
      // No deprecation: the target form must be quiet, or the warning becomes noise.
      expect(warn).not.toHaveBeenCalled();
    } finally { warn.mockRestore(); }
  });

  it('resolves a project key to its customer, with a deprecation warning', async () => {
    const { resolveDelivery } = await load();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const resolved = resolveDelivery({ token: SUBJECT_PROJECT, customerFlag: null });
      // The point of tolerating it: it lands on the same repository as the slug.
      expect(resolved.customer).toBe(SUBJECT_SLUG);
      expect(warn).toHaveBeenCalledTimes(1);
      const message = String(warn.mock.calls[0][0]);
      expect(message).toMatch(/DEPRECATED/);
      expect(message).toMatch(/is a project key/);
      // The warning has to name the replacement, or it is only a complaint.
      expect(message).toContain(`node scripts/deliver.mjs ${SUBJECT_SLUG}`);
    } finally { warn.mockRestore(); }
  });

  it('resolves --customer to the same place, also with a warning (symmetry)', async () => {
    const { resolveDelivery } = await load();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const resolved = resolveDelivery({ token: null, customerFlag: SUBJECT_SLUG });
      expect(resolved.customer).toBe(SUBJECT_SLUG);
      expect(warn).toHaveBeenCalledTimes(1);
      const message = String(warn.mock.calls[0][0]);
      expect(message).toMatch(/--customer is deprecated/);
      expect(message).toContain(`node scripts/deliver.mjs ${SUBJECT_SLUG}`);
    } finally { warn.mockRestore(); }
  });

  it('refuses a name that is neither, and says what to pass instead', async () => {
    const { resolveDelivery } = await load();
    expect(() => resolveDelivery({ token: 'no-such-thing-anywhere', customerFlag: null }))
      .toThrow(/Pass the customer slug/);
  });
});

/**
 * plan-679 Phase 2 — the register decides the diagnosis package.
 *
 * 6.5.0 died on three basic customers because nobody typed `--no-rag` and they have no preset.
 * `support: "managed"` already means "we run diagnosis for them", so the delivery asks it.
 */
describe('plan-679: diagnosis from the register', () => {
  it('basic -> no-rag without the flag; managed -> diagnosis; projectless and --no-rag -> none', async () => {
    const { ragDecision } = await load();
    expect(ragDecision({ argv: [], support: 'basic', projects: ['fabrikam'] })).toEqual({ noRag: true, reason: 'register: support=basic' });
    expect(ragDecision({ argv: [], support: 'managed', projects: ['acme3dhmi'] }).noRag).toBe(false);
    expect(ragDecision({ argv: [], projectless: true, support: 'managed', projects: [] })).toMatchObject({ noRag: true, reason: 'projectless' });
    expect(ragDecision({ argv: ['--no-rag'], support: 'managed', projects: ['acme3dhmi'] })).toMatchObject({ noRag: true, reason: '--no-rag' });
    // A legacy delivery/<key>.json carries no support field and keeps its old default.
    expect(ragDecision({ argv: [], projects: ['x'] }).noRag).toBe(false);
  });

  it.skipIf(!hasRegister)('the real register: a managed customer carries diagnosis, the basic customers do not', async () => {
    const { resolveDelivery, ragDecision } = await load();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const managed = resolveDelivery({ token: SUBJECT_SLUG, customerFlag: null });
      expect(managed.support).toBe('managed');
      expect(ragDecision({ support: managed.support, projects: managed.projects }).noRag).toBe(false);
      const basicSlugs = ENTRIES.filter(entry => ownRepoGit(entry) && entry.support === 'basic').map(entry => entry.customer);
      for (const slug of basicSlugs) {
        let resolved;
        try { resolved = resolveDelivery({ token: slug, customerFlag: null }); } catch { continue; } // secrets absent on this machine
        expect(resolved.support, slug).toBe('basic');
        expect(ragDecision({ support: resolved.support, projects: resolved.projects }).noRag, slug).toBe(true);
      }
    } finally { warn.mockRestore(); }
  });
});

describe('T8: flags', () => {
  //! Runs the CLI far enough to see argument handling, never far enough to build.
  const cli = (...args: string[]) =>
    spawnSync(process.execPath, [join(SCRIPTS, 'deliver.mjs'), ...args], { encoding: 'utf8', timeout: 30000 });

  it('documents --projects and --force, and the three exit codes', () => {
    const help = cli('--help');
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('--projects <name…|all>');
    expect(help.stdout).toContain('--force');
    // Case-sensitivity is the one thing a reader must not have to discover by
    // destroying a folder, so the help text names the Contoso case explicitly.
    expect(help.stdout).toMatch(/case-sensitive \(Contoso, not contoso\)/);
    expect(help.stdout).toContain('never a folder the customer created');
    for (const line of ['0  delivered', '1  --projects would replace', '2  the delivery failed']) {
      expect(help.stdout).toContain(line);
    }
  });

  it('rejects --seed-missing with a message that names the replacement', () => {
    // Removed rather than ignored: silently accepting it would let a caller
    // believe a folder was seeded when nothing was written at all.
    const removed = cli('acme', '--seed-missing');
    expect(removed.status).toBe(2);
    expect(removed.stderr).toMatch(/--seed-missing was removed with plan-738/);
    expect(removed.stderr).toMatch(/--projects <name…\|all> instead/);
  });

  it('does not mistake a --projects value for the customer slug', () => {
    // `--projects` is variadic, so its values look exactly like the positional.
    // Reading `Contoso` as a second slug is the regression this pins.
    const parsed = cli('acme', '--projects', 'Contoso', 'demo-realvirtual');
    expect(parsed.stderr).not.toMatch(/Only one <slug> is allowed/);
    const empty = cli('acme', '--projects');
    expect(empty.status).toBe(2);
    expect(empty.stderr).toMatch(/--projects needs at least one name/);
  });
});

/**
 * Register `delivery.managedProjects`: the project folders we maintain go with every delivery,
 * without a prompt, unless `--projects` names something else (15.12.2026: viewer 6.11.2 went out
 * next to a project of 08.12. because nobody typed --projects).
 */
describe('managed projects from the register', () => {
  it('adds the managed folders and forces the replace when --projects is absent', async () => {
    const { managedProjectsDecision } = await load();
    expect(managedProjectsDecision({ requestedProjects: [], managedProjects: ['VendorLine'], force: false }))
      .toEqual({ applied: true, projects: ['VendorLine'], force: true });
  });

  it('leaves an explicit --projects and its own --force alone', async () => {
    const { managedProjectsDecision } = await load();
    expect(managedProjectsDecision({ requestedProjects: ['all'], managedProjects: ['VendorLine'], force: false }))
      .toEqual({ applied: false, projects: [], force: false });
    expect(managedProjectsDecision({ requestedProjects: ['OwnLine'], managedProjects: ['VendorLine'], force: true }).force).toBe(true);
  });

  it('changes nothing for a customer without managed projects', async () => {
    const { managedProjectsDecision } = await load();
    expect(managedProjectsDecision({ requestedProjects: [], managedProjects: [], force: false }))
      .toEqual({ applied: false, projects: [], force: false });
    expect(managedProjectsDecision({ requestedProjects: [] }).applied).toBe(false);
  });
});
