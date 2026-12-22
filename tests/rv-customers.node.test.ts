// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * The customer register (plan-434 §2.1–§2.3).
 *
 * Everything here runs against SYNTHETIC fixtures in a temp directory — the
 * checks against the real `customers/*.json` live in
 * `rv-customers-registry.node.test.ts`, which skips without the private sibling.
 *
 * The register replaces `delivery/<key>.json` as the record of a customer, so
 * its validator carries the invariants that used to be nowhere: the slug is the
 * identity, the Forgejo coordinates are derived from it rather than typed, the
 * relationship kind decides both the project list and the hub permission, and a
 * credential-shaped VALUE anywhere in the file is a leak, not a convenience.
 */

import { readFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import {
  SHARED_ORG,
  SHARED_REPO,
  assertCustomerInvariants,
  customerRemoteUrl,
  deliversDiagnosis,
  isMailableContact,
  isSharedForgejo,
  listCustomers,
  loadCustomer,
  resolveCustomerForProject,
  resolveCustomerSecrets,
} from '../scripts/_rv-customers.mjs';
import {
  hasDeliveryConfig,
  listDeliveryConfigs,
  loadDeliveryConfigByCustomer,
  sharedDeliveryTarget,
  undeliverableReason,
} from '../scripts/_workspace-lib.mjs';

const temporary: string[] = [];
afterEach(() => temporary.splice(0).forEach(path => rmSync(path, { recursive: true, force: true })));

// `omniverse` resolves to restricted through the rule; `plc` falls to the
// default and is therefore commercial — the pair the entitlement check needs.
const MANIFEST = {
  defaults: 'commercial',
  rules: [{ path: 'src/features/omniverse.register.ts', tier: 'restricted', feature: 'omniverse' }],
  registrations: {
    omniverse: { adapter: './features/omniverse.register' },
    plc: { adapter: './features/plc.register' },
  },
};

const ADATUM = {
  schemaVersion: 1,
  customer: 'adatum',
  displayName: 'ADATUM Maschinentechnik GmbH',
  kind: 'development',
  support: 'basic',
  status: 'active',
  forgejo: { org: 'rv-adatum', repo: 'rv-project-adatum', team: 'members', permission: 'write' },
  contacts: [] as unknown[],
  licensing: {},
  delivery: {
    channel: 'git-workspace',
    tier: 'commercial',
    restrictedFeatures: [] as string[],
    projects: ['adatum3dhmi'],
    connectChannel: 'stable',
    mirror: null,
  },
};

interface FixtureOptions {
  projects?: string[];
  presets?: string[];
  secrets?: Record<string, Record<string, string>>;
}

//! Presets folder of the fixture. Passed explicitly, never derived: the default
//! derivation reaches OUTSIDE the fixture root (it is a sibling repository), and
//! a fixture that writes there pollutes every other test in the same temp dir.
export const fixturePresetsRoot = (root: string) => join(root, '..', 'presets');

function fixture(customers: Record<string, unknown>, options: FixtureOptions = {}): string {
  const wrapper = mkdtempSync(join(tmpdir(), 'rv-customers-'));
  temporary.push(wrapper);
  const root = join(wrapper, 'private');
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'tier-manifest.json'), JSON.stringify(MANIFEST));
  for (const key of options.projects ?? ['adatum3dhmi']) {
    mkdirSync(join(root, 'projects', key), { recursive: true });
    writeFileSync(join(root, 'projects', key, 'project.json'), '{"schemaVersion":2}');
  }
  mkdirSync(join(root, 'customers'), { recursive: true });
  for (const [slug, entry] of Object.entries(customers)) {
    writeFileSync(join(root, 'customers', `${slug}.json`), JSON.stringify(entry, null, 2));
  }
  for (const [slug, secrets] of Object.entries(options.secrets ?? {})) {
    writeFileSync(join(root, 'customers', `${slug}.secrets.json`), JSON.stringify(secrets, null, 2));
  }
  mkdirSync(fixturePresetsRoot(root), { recursive: true });
  for (const key of options.presets ?? []) {
    writeFileSync(join(fixturePresetsRoot(root), `${key}.diagnosis.json`), '{}');
  }
  return root;
}

//! A synthetic licence key in the real shape, assembled so no scanner reads it as one.
const syntheticLicenceKey = () => ['LIC', 'ABCD', 'EFGH', 'IJKL'].join('-');
//! The UUID shape the inference credentials carry.
const syntheticApiKey = () => ['00112233', '4455', '6677', '8899', 'aabbccddeeff'].join('-');

/**
 * The hub URL the translation would otherwise take from a legacy delivery config,
 * which a synthetic register does not have. Restored so no other test inherits it.
 */
function withHubBaseUrl<T>(run: () => T): T {
  const before = process.env.RV_FORGEJO_HUB_URL;
  process.env.RV_FORGEJO_HUB_URL = 'https://git.example.invalid';
  try {
    return run();
  } finally {
    if (before === undefined) delete process.env.RV_FORGEJO_HUB_URL;
    else process.env.RV_FORGEJO_HUB_URL = before;
  }
}

//! A standard customer in the SHARED form (plan-434 §2.7): one repository for all
//! of them, the slug as the team name, read-only, and no seed project.
function sharedCustomer(slug: string, overrides: Record<string, unknown> = {}) {
  return {
    ...ADATUM,
    customer: slug,
    displayName: `${slug} GmbH`,
    kind: 'standard',
    licensing: { connect: { issuer: 'portal', key: syntheticLicenceKey() } },
    forgejo: { org: SHARED_ORG, repo: SHARED_REPO, team: slug, permission: 'read' },
    delivery: { ...ADATUM.delivery, projects: [] as string[] },
    ...overrides,
  };
}

describe('customer register — schema and identity', () => {
  it('rejects an unknown field instead of ignoring a typo', () => {
    const root = fixture({ adatum: { ...ADATUM, suport: 'managed' } });
    expect(() => loadCustomer(root, 'adatum')).toThrow(/unknown field "suport"/);
  });

  it('rejects an unknown field inside a nested block', () => {
    const root = fixture({ adatum: { ...ADATUM, forgejo: { ...ADATUM.forgejo, branchProtection: true } } });
    expect(() => loadCustomer(root, 'adatum')).toThrow(/forgejo contains unknown field "branchProtection"/);
  });

  it('refuses a slug that disagrees with the file name', () => {
    // Two identities for one customer is precisely what the register removes.
    const root = fixture({ adatum: { ...ADATUM, customer: 'adatum-gmbh' } });
    expect(() => loadCustomer(root, 'adatum')).toThrow(/the slug IS the file name/);
  });

  it('derives the Forgejo coordinates from the slug rather than trusting what was typed', () => {
    const wrongOrg = fixture({ adatum: { ...ADATUM, forgejo: { ...ADATUM.forgejo, org: 'adatum' } } });
    expect(() => loadCustomer(wrongOrg, 'adatum')).toThrow(/forgejo\.org must be "rv-adatum"/);
    const wrongRepo = fixture({ adatum: { ...ADATUM, forgejo: { ...ADATUM.forgejo, repo: 'rv-adatum' } } });
    expect(() => loadCustomer(wrongRepo, 'adatum')).toThrow(/forgejo\.repo must be "rv-project-adatum"/);
  });

  it('builds the remote from those coordinates and a caller-supplied base URL', () => {
    const root = fixture({ adatum: ADATUM });
    const customer = loadCustomer(root, 'adatum');
    expect(customerRemoteUrl(customer, 'https://git.example.invalid/'))
      .toBe('https://git.example.invalid/rv-adatum/rv-project-adatum.git');
    // No base URL means no guess: this module never carries a host name.
    expect(() => customerRemoteUrl(customer, '')).toThrow(/hub base URL is required/);
  });
});

describe('customer register — relationship invariants', () => {
  it('couples kind and the project list in both directions', () => {
    const emptyDevelopment = fixture({
      adatum: { ...ADATUM, delivery: { ...ADATUM.delivery, projects: [] } },
    });
    expect(() => loadCustomer(emptyDevelopment, 'adatum'))
      .toThrow(/kind "development" requires at least one entry/);

    const seededStandard = fixture({
      acme: {
        ...ADATUM, customer: 'acme', kind: 'standard',
        forgejo: { org: 'rv-acme', repo: 'rv-project-acme', team: 'members', permission: 'read' },
      },
    });
    expect(() => loadCustomer(seededStandard, 'acme')).toThrow(/standard customers get no seed project/);
  });

  it('couples the hub permission to the kind', () => {
    const root = fixture({ adatum: { ...ADATUM, forgejo: { ...ADATUM.forgejo, permission: 'read' } } });
    expect(() => loadCustomer(root, 'adatum')).toThrow(/permission must be "write" for kind "development"/);
  });

  it('demands a forgejo block for a git delivery and allows its absence for a hosted link', () => {
    const missing = fixture({ adatum: { ...ADATUM, forgejo: undefined } });
    expect(() => loadCustomer(missing, 'adatum')).toThrow(/requires a "forgejo" block/);

    const hosted = fixture(
      {
        contoso: {
          ...ADATUM, customer: 'contoso', displayName: 'Contoso', forgejo: undefined,
          delivery: { ...ADATUM.delivery, channel: 'hosted-link', projects: ['Contoso'] },
        },
      },
      { projects: ['Contoso'] },
    );
    expect(loadCustomer(hosted, 'contoso').delivery.channel).toBe('hosted-link');
  });

  it('insists that every named project exists on disk, case included', () => {
    const root = fixture({ adatum: ADATUM }, { projects: ['Adatum3DHMI'] });
    expect(() => loadCustomer(root, 'adatum')).toThrow(/case-sensitive/);
  });

  it('reports a managed customer without a diagnosis preset as a warning, not a failure', () => {
    // fabrikam is exactly this case today; failing the load would stop a delivery
    // over a support-tooling gap, so the doctor gates on it instead.
    const root = fixture({ adatum: { ...ADATUM, support: 'managed' } });
    const warnings: string[] = [];
    const options = { presetsRoot: fixturePresetsRoot(root), onWarning: (w: string) => warnings.push(w) };
    expect(() => loadCustomer(root, 'adatum', options)).not.toThrow();
    expect(warnings.join('\n')).toMatch(/no diagnosis preset for "adatum3dhmi"/);

    const withPreset = fixture({ adatum: { ...ADATUM, support: 'managed' } }, { presets: ['adatum3dhmi'] });
    const findings = assertCustomerInvariants(
      loadCustomer(withPreset, 'adatum', { presetsRoot: fixturePresetsRoot(withPreset) }),
      { fileName: 'adatum', privateRoot: withPreset, presetsRoot: fixturePresetsRoot(withPreset) },
    );
    expect(findings).toEqual({ errors: [], warnings: [] });
  });
});

/**
 * The shared commercial repository (plan-434 §2.7).
 *
 * Standard customers share ONE repository, and each of them is a read team
 * inside it named after their own slug. That makes exactly two forms legal, and
 * the difference between them is not cosmetic: the shared form hands the same
 * bytes to every customer, so anything customer-specific in it — a licence key,
 * a write permission, a team called `members` — is visible to, or usable by,
 * everyone else in the repository.
 */
describe('customer register — managed projects', () => {
  it('accepts managed projects that are a subset of the delivered projects', () => {
    const root = fixture({ adatum: { ...ADATUM, delivery: { ...ADATUM.delivery, managedProjects: ['adatum3dhmi'] } } });
    expect(loadCustomer(root, 'adatum').delivery.managedProjects).toEqual(['adatum3dhmi']);
  });

  it('refuses a managed project the customer is not delivered', () => {
    const root = fixture({ adatum: { ...ADATUM, delivery: { ...ADATUM.delivery, managedProjects: ['other'] } } });
    expect(() => loadCustomer(root, 'adatum')).toThrow(/managedProjects names "other"/);
  });

  it('refuses duplicates and non-string entries', () => {
    const duplicate = fixture({
      adatum: { ...ADATUM, delivery: { ...ADATUM.delivery, managedProjects: ['adatum3dhmi', 'adatum3dhmi'] } },
    });
    expect(() => loadCustomer(duplicate, 'adatum')).toThrow(/managedProjects contains duplicates/);
    const wrongType = fixture({ adatum: { ...ADATUM, delivery: { ...ADATUM.delivery, managedProjects: 'adatum3dhmi' } } });
    expect(() => loadCustomer(wrongType, 'adatum')).toThrow(/managedProjects must be an array/);
  });

  it('passes managed projects through to the delivery config', () => {
    const root = fixture({
      adatum: {
        ...ADATUM,
        licensing: { connect: { issuer: 'portal', key: syntheticLicenceKey() } },
        delivery: { ...ADATUM.delivery, managedProjects: ['adatum3dhmi'] },
      },
    });
    const config = withHubBaseUrl(() => loadDeliveryConfigByCustomer(root, 'adatum'));
    expect(config.managedProjects).toEqual(['adatum3dhmi']);
  });
});

describe('customer register — the shared commercial repository', () => {
  it('accepts both forms, and says which one an entry uses', () => {
    const own = fixture({ adatum: ADATUM });
    expect(isSharedForgejo(loadCustomer(own, 'adatum'))).toBe(false);

    const shared = fixture({ acme: sharedCustomer('acme') });
    const customer = loadCustomer(shared, 'acme');
    expect(isSharedForgejo(customer)).toBe(true);
    expect(customerRemoteUrl(customer, 'https://git.example.invalid'))
      .toBe(`https://git.example.invalid/${SHARED_ORG}/${SHARED_REPO}.git`);
  });

  it('refuses a development customer in the shared repository', () => {
    // Write access is what a development relationship needs, and in the shared
    // repository that is write access to every other customer's product.
    const root = fixture({
      acme: sharedCustomer('acme', {
        kind: 'development',
        delivery: { ...ADATUM.delivery, projects: ['adatum3dhmi'] },
      }),
    });
    expect(() => loadCustomer(root, 'acme')).toThrow(/only kind "standard" shares it/);
  });

  it('insists the team is the slug, because the team IS the customer in there', () => {
    const root = fixture({ acme: sharedCustomer('acme', { forgejo: { org: SHARED_ORG, repo: SHARED_REPO, team: 'members', permission: 'read' } }) });
    expect(() => loadCustomer(root, 'acme')).toThrow(/forgejo\.team must be "acme"/);
  });

  it('refuses write permission in the shared repository', () => {
    const root = fixture({ acme: sharedCustomer('acme', { forgejo: { org: SHARED_ORG, repo: SHARED_REPO, team: 'acme', permission: 'write' } }) });
    expect(() => loadCustomer(root, 'acme')).toThrow(/permission must be "read" in the shared repository/);
  });

  it('refuses a half-shared block, which belongs to neither form', () => {
    const root = fixture({ acme: sharedCustomer('acme', { forgejo: { org: SHARED_ORG, repo: 'rv-project-acme', team: 'acme', permission: 'read' } }) });
    expect(() => loadCustomer(root, 'acme')).toThrow(/names the shared repository only half/);
  });

  it('leaves the own-repo form of a standard customer intact', () => {
    // The register decides per customer; sharing is the default shape, not the
    // only one. An own repo for a standard customer must keep validating.
    const root = fixture({
      acme: sharedCustomer('acme', {
        forgejo: { org: 'rv-acme', repo: 'rv-project-acme', team: 'members', permission: 'read' },
      }),
    });
    expect(isSharedForgejo(loadCustomer(root, 'acme'))).toBe(false);
  });
});

describe('customer register — entitlements and contacts', () => {
  it('accepts an entitlement on a restricted feature', () => {
    const root = fixture({
      adatum: { ...ADATUM, delivery: { ...ADATUM.delivery, restrictedFeatures: ['omniverse'] } },
    });
    expect(loadCustomer(root, 'adatum').delivery.restrictedFeatures).toEqual(['omniverse']);
  });

  it('refuses an entitlement on a commercial feature, which would grant nothing', () => {
    const root = fixture({
      adatum: { ...ADATUM, delivery: { ...ADATUM.delivery, restrictedFeatures: ['plc'] } },
    });
    expect(() => loadCustomer(root, 'adatum')).toThrow(/resolves to tier "commercial"/);
  });

  it('refuses a feature that is not registered at all', () => {
    const root = fixture({
      adatum: { ...ADATUM, delivery: { ...ADATUM.delivery, restrictedFeatures: ['teleport'] } },
    });
    expect(() => loadCustomer(root, 'adatum')).toThrow(/not in tier-manifest\.json/);
  });

  it('keeps contact logins unique and demands an address while the account is active', () => {
    const duplicated = fixture({
      adatum: {
        ...ADATUM,
        contacts: [
          { login: 'pb', email: 'pb@example.invalid', status: 'active' },
          { login: 'pb', email: 'other@example.invalid', status: 'active' },
        ],
      },
    });
    expect(() => loadCustomer(duplicated, 'adatum')).toThrow(/used more than once/);

    const noEmail = fixture({ adatum: { ...ADATUM, contacts: [{ login: 'pb', status: 'active' }] } });
    expect(() => loadCustomer(noEmail, 'adatum')).toThrow(/email is required while status is "active"/);

    const retired = fixture({ adatum: { ...ADATUM, contacts: [{ login: 'pb', status: 'inactive' }] } });
    expect(loadCustomer(retired, 'adatum').contacts).toHaveLength(1);
  });
});

describe('customer register — no secret values', () => {
  it('refuses a licence key pasted into the register', () => {
    const root = fixture({
      adatum: { ...ADATUM, billing: { billomatCustomer: syntheticLicenceKey() } },
    });
    expect(() => loadCustomer(root, 'adatum')).toThrow(/credential-shaped value/);
  });

  it('refuses an API-key-shaped value anywhere in the file', () => {
    const root = fixture({ adatum: { ...ADATUM, displayName: syntheticApiKey() } });
    expect(() => loadCustomer(root, 'adatum')).toThrow('holds a credential-shaped value');
  });

  it('refuses a licence key that is not in the CONNECT shape', () => {
    const root = fixture({
      adatum: { ...ADATUM, licensing: { connect: { issuer: 'portal', key: 'connectLicenseKey' } } },
    });
    expect(() => loadCustomer(root, 'adatum')).toThrow(/licensing.connect.key must look like/);
  });

  it('refuses a placeholder licence key, which would look licensed and activate nothing', () => {
    const root = fixture({
      adatum: { ...ADATUM, licensing: { connect: { issuer: 'portal', key: 'LIC-XXXX-XXXX-XXXX' } } },
    });
    expect(() => loadCustomer(root, 'adatum')).toThrow(/looks like a placeholder/);
  });
});

describe('customer register — secret resolution', () => {
  const licensed = {
    ...ADATUM,
    licensing: { connect: { issuer: 'portal', key: syntheticLicenceKey() } },
  };

  it('takes both the licence and the Requesty pair out of the register entry', () => {
    const root = fixture({
      adatum: {
        ...licensed,
        inference: { requestyApiKey: syntheticApiKey(), requestyBaseUrl: 'https://api.example.invalid/v1' },
      },
    });
    const secrets = resolveCustomerSecrets(root, loadCustomer(root, 'adatum'), { env: {} });
    expect(secrets.connectLicenseKey).toBe(syntheticLicenceKey());
    expect(secrets.requestyApiKey).toBe(syntheticApiKey());
    expect(secrets.requestyBaseUrl).toBe('https://api.example.invalid/v1');
  });

  it('lets the environment win over the entry for the Requesty pair', () => {
    // The one-off run against another gateway that worked before the register
    // existed has to keep working.
    const root = fixture({ adatum: { ...licensed, inference: { requestyApiKey: syntheticApiKey() } } });
    const secrets = resolveCustomerSecrets(root, loadCustomer(root, 'adatum'), {
      env: { REQUESTY_API_KEY: 'from-environment', REQUESTY_BASE_URL: 'https://other.example.invalid/v1' },
    });
    expect(secrets.requestyApiKey).toBe('from-environment');
    expect(secrets.requestyBaseUrl).toBe('https://other.example.invalid/v1');
    // No per-customer environment convention was invented for the licence key.
    expect(secrets.connectLicenseKey).toBe(syntheticLicenceKey());
  });

  it('names the register entry when a declared licence carries no key', () => {
    // The state between onboarding and the portal issuing the licence. The
    // message has to name the file to edit — there is no sidecar to look in.
    const root = fixture({ adatum: { ...ADATUM, licensing: { connect: { issuer: 'portal' } } } });
    const call = () => resolveCustomerSecrets(root, loadCustomer(root, 'adatum'), { env: {} });
    expect(call).toThrow('licensing.connect.key');
    expect(call).toThrow('adatum.json');
  });

  it('rejects an unknown field in the inference block', () => {
    const root = fixture({ adatum: { ...licensed, inference: { portalPassword: 'nope' } } });
    expect(() => loadCustomer(root, 'adatum')).toThrow('inference contains unknown field "portalPassword"');
  });

  it('resolves to nothing, without throwing, for a customer that holds no licence', () => {
    const root = fixture({
      contoso: {
        ...ADATUM, customer: 'contoso', displayName: 'Contoso', forgejo: undefined, licensing: {},
        delivery: { ...ADATUM.delivery, channel: 'hosted-link', projects: ['Contoso'] },
      },
    }, { projects: ['Contoso'] });
    const secrets = resolveCustomerSecrets(root, loadCustomer(root, 'contoso'), { env: {} });
    expect(secrets.connectLicenseKey).toBeUndefined();
  });
});

describe('customer register — lookup', () => {
  it('finds the owner of a project and reports an ambiguous claim', () => {
    const root = fixture({ adatum: ADATUM });
    expect(resolveCustomerForProject(root, 'adatum3dhmi')?.customer).toBe('adatum');
    expect(resolveCustomerForProject(root, 'not-a-project')).toBeNull();

    const shared = fixture({
      adatum: ADATUM,
      acme: {
        ...ADATUM, customer: 'acme', displayName: 'Acme',
        forgejo: { org: 'rv-acme', repo: 'rv-project-acme', team: 'members', permission: 'write' },
      },
    });
    // Guessing here delivers one customer's project into another's repository.
    expect(() => resolveCustomerForProject(shared, 'adatum3dhmi')).toThrow(/claimed by more than one customer/);
  });

  it('lists nothing rather than failing when the register does not exist yet', () => {
    const root = mkdtempSync(join(tmpdir(), 'rv-customers-empty-'));
    temporary.push(root);
    expect(listCustomers(root)).toEqual([]);
  });
});

describe('customer register — delivery translation', () => {
  // A licence key and a hub URL are what the translation needs; a customer that
  // is not deliverable has neither, and must not be asked for them.
  const LICENSED = {
    ...ADATUM,
    licensing: { connect: { issuer: 'portal', key: syntheticLicenceKey() } },
  };
  const STANDARD = {
    ...ADATUM,
    customer: 'acme',
    displayName: 'Acme AG',
    kind: 'standard',
    licensing: { connect: { issuer: 'portal', key: syntheticLicenceKey() } },
    forgejo: { org: 'rv-acme', repo: 'rv-project-acme', team: 'members', permission: 'read' },
    // The register itself enforces this emptiness for kind "standard".
    delivery: { ...ADATUM.delivery, projects: [] as string[] },
  };
  // A standard customer runs CONNECT like anyone else, so they carry a licence
  // key too — what they do NOT carry is a project (plan-434 Phase 4).
  const registerWithBoth = () => fixture({ adatum: LICENSED, acme: STANDARD });

  it('enumerates both customers, the standard one with an empty project list', () => {
    const root = registerWithBoth();
    const configs = withHubBaseUrl(() => listDeliveryConfigs(root));
    expect(configs.map(config => config.configName)).toEqual(['acme', 'adatum']);
    expect(configs.find(config => config.configName === 'adatum')!.remote)
      .toBe('https://git.example.invalid/rv-adatum/rv-project-adatum.git');
    const standard = configs.find(config => config.configName === 'acme')!;
    expect(standard.projects).toEqual([]);
    expect(standard.kind).toBe('standard');
  });

  it('delivers a standard customer projectlessly, with a null primary project', () => {
    const root = registerWithBoth();
    const config = withHubBaseUrl(() => loadDeliveryConfigByCustomer(root, 'acme'));
    expect(config.projects).toEqual([]);
    // `null`, never `undefined`: the whole pipeline branches on this value, so it
    // has to read as a decision rather than as an absent field (plan-434 Phase 4).
    expect(config.projectKey).toBeNull();
    expect(config.remote).toBe('https://git.example.invalid/rv-acme/rv-project-acme.git');
    expect(config.connectLicenseKey).toMatch(/^LIC(-[A-Z0-9]{4}){3}$/i);
  });

  it('answers hasDeliveryConfig without a hub URL, for a project key and a customer slug alike', () => {
    const root = registerWithBoth();
    expect(hasDeliveryConfig(root, 'adatum3dhmi')).toBe(true);
    // A projectless customer has no project key to ask about, so the slug is the
    // only question there is — and the answer is yes, they have a git delivery.
    expect(hasDeliveryConfig(root, 'acme')).toBe(true);
    expect(hasDeliveryConfig(root, 'not-a-customer')).toBe(false);
  });
});

/**
 * Translating a SHARED customer (plan-434 §2.7).
 *
 * The mechanics of the delivery do not change — it is the same projectless
 * delivery Phase 4 built — but the destination is shared, and that changes two
 * things that must be asserted rather than assumed: nothing customer-specific
 * may be generated into the workspace, and a missing licence value can no
 * longer stop a delivery that never ships one.
 */
describe('customer register — shared delivery translation', () => {
  // Overrides per slug rather than secrets files: the licence is part of the
  // entry now, so "this customer has no key yet" is expressed in the entry.
  const sharedRegister = (overrides: Record<string, Record<string, unknown>> = {}) => fixture({
    acme: sharedCustomer('acme', overrides.acme ?? {}),
    beta: sharedCustomer('beta', overrides.beta ?? {}),
  });

  it('points a shared customer at the one shared remote and says so in the config', () => {
    const root = sharedRegister();
    const config = withHubBaseUrl(() => loadDeliveryConfigByCustomer(root, 'acme'));
    expect(config.remote).toBe(`https://git.example.invalid/${SHARED_ORG}/${SHARED_REPO}.git`);
    expect(config.sharedRepo).toBe(true);
    // Still exactly the projectless delivery of Phase 4 — only the target moved.
    expect(config.projects).toEqual([]);
    expect(config.projectKey).toBeNull();
    expect(config.kind).toBe('standard');
  });

  it('marks an own-repo delivery as not shared', () => {
    const root = fixture({ adatum: { ...ADATUM, licensing: { connect: { issuer: 'portal', key: syntheticLicenceKey() } } } });
    const config = withHubBaseUrl(() => loadDeliveryConfigByCustomer(root, 'adatum'));
    expect(config.sharedRepo).toBe(false);
    expect(config.remote).toBe('https://git.example.invalid/rv-adatum/rv-project-adatum.git');
  });

  it('translates a shared customer whose licence key has not been issued yet', () => {
    // The key is not delivered in the shared channel, so its absence cannot be
    // what stops the delivery. The register still DECLARES the licence, and the
    // doctor still reports it as owed — that is the management view, not this one.
    const root = sharedRegister({ acme: { licensing: { connect: { issuer: 'portal' } } } });
    expect(() => withHubBaseUrl(() => loadDeliveryConfigByCustomer(root, 'acme'))).not.toThrow();
    const config = withHubBaseUrl(() => loadDeliveryConfigByCustomer(root, 'acme'));
    expect(config.connectLicenseKey).toBeUndefined();
    // The same gap in an own repo still stops the delivery: there the key IS
    // shipped, so a workspace without one is a broken delivery.
    const own = fixture(
      { adatum: { ...ADATUM, licensing: { connect: { issuer: 'portal' } } } },
    );
    expect(() => withHubBaseUrl(() => loadDeliveryConfigByCustomer(own, 'adatum')))
      .toThrow(/licensing.connect.key/);
  });

  it('does not read two customers on one remote as a conflict', () => {
    const root = sharedRegister();
    const configs = withHubBaseUrl(() => listDeliveryConfigs(root));
    expect(configs.map(config => config.configName)).toEqual(['acme', 'beta']);
    expect(new Set(configs.map(config => config.remote)).size).toBe(1);
    expect(hasDeliveryConfig(root, 'acme')).toBe(true);
    expect(hasDeliveryConfig(root, 'beta')).toBe(true);
  });

  it('collapses the shared customers into one target for the release run', () => {
    const root = sharedRegister();
    const target = withHubBaseUrl(() => sharedDeliveryTarget(root))!;
    expect(target.org).toBe(SHARED_ORG);
    expect(target.repo).toBe(SHARED_REPO);
    expect(target.remote).toBe(`https://git.example.invalid/${SHARED_ORG}/${SHARED_REPO}.git`);
    expect(target.customers).toEqual(['acme', 'beta']);
  });

  it('reports no shared target when nobody is on the shared channel', () => {
    const root = fixture({ adatum: ADATUM });
    expect(withHubBaseUrl(() => sharedDeliveryTarget(root))).toBeNull();
  });
});

/**
 * The grouping a release run reads (plan-434 Phase 5).
 *
 * `/deliver-release` turns the register into a list of deliveries, and the two
 * primitives it does that with live here: `undeliverableReason` decides who is
 * in the release at all, and `sharedDeliveryTarget` decides that all shared
 * customers are ONE delivery rather than one each. Both are asserted on
 * synthetic registers, so a change in either is caught without a hub, a build,
 * or the real customer files.
 */
describe('customer register — release grouping', () => {
  const releaseRegister = () => fixture({
    // Two own repositories and three customers on the shared one: the shape the
    // grouping has to collapse from five entries to three deliveries.
    adatum: ADATUM,
    fabrikam: {
      ...ADATUM,
      customer: 'fabrikam',
      displayName: 'FABRIKAM',
      forgejo: { org: 'rv-fabrikam', repo: 'rv-project-fabrikam', team: 'members', permission: 'write' },
      delivery: { ...ADATUM.delivery, projects: ['fabrikam'] },
    },
    acme: sharedCustomer('acme'),
    beta: sharedCustomer('beta'),
    gamma: sharedCustomer('gamma'),
  }, { projects: ['adatum3dhmi', 'fabrikam'] });

  it('collapses every shared customer into one target and leaves own repos alone', () => {
    const root = releaseRegister();
    const shared = withHubBaseUrl(() => sharedDeliveryTarget(root))!;
    expect(shared.customers).toEqual(['acme', 'beta', 'gamma']);
    expect(shared.remote).toBe(`https://git.example.invalid/${SHARED_ORG}/${SHARED_REPO}.git`);

    const own = listCustomers(root).filter(customer => !isSharedForgejo(customer));
    expect(own.map(customer => customer.customer)).toEqual(['adatum', 'fabrikam']);
    // Three deliveries, not five: two own repositories plus the one shared.
    const remotes = new Set([
      ...own.map(customer => customerRemoteUrl(customer, 'https://git.example.invalid')),
      shared.remote,
    ]);
    expect(remotes.size).toBe(3);
  });

  it('names the reason a customer is not in the release rather than dropping them', () => {
    const root = fixture({
      adatum: ADATUM,
      // Contoso's shape: a real customer, published to the CDN, with no git delivery.
      contoso: { ...ADATUM, customer: 'contoso', displayName: 'Contoso', forgejo: undefined,
        delivery: { ...ADATUM.delivery, channel: 'hosted-link' } },
    });
    expect(undeliverableReason(loadCustomer(root, 'adatum'))).toBeNull();
    expect(undeliverableReason(loadCustomer(root, 'contoso')))
      .toMatch(/is a "hosted-link" customer, no git delivery/);
  });

  it('excludes an undeliverable shared customer from the shared target', () => {
    // Hub access to the shared repository without a git delivery: the register
    // permits the combination one field at a time, and the release run must not
    // then claim it delivered to them.
    const root = fixture({
      acme: sharedCustomer('acme'),
      ghost: sharedCustomer('ghost', {
        delivery: { ...ADATUM.delivery, projects: [] as string[], channel: 'hosted-link' },
      }),
    });
    expect(withHubBaseUrl(() => sharedDeliveryTarget(root))!.customers).toEqual(['acme']);
  });
});

describe('customer register — fixture hygiene', () => {
  it('keeps the presets folder inside the fixture wrapper', () => {
    // Regression guard: the first version of this fixture derived the presets
    // path the way production does — as a SIBLING of the private root — and so
    // wrote it next to the OS temp dir, where the next test found a preset it
    // had never created.
    const root = fixture({ adatum: ADATUM }, { presets: ['adatum3dhmi'] });
    expect(existsSync(join(fixturePresetsRoot(root), 'adatum3dhmi.diagnosis.json'))).toBe(true);
    expect(fixturePresetsRoot(root).startsWith(tmpdir())).toBe(true);
  });
});

// plan-679 Phase 2: the register's `support` decides the diagnosis package; there is no second field.
describe('deliversDiagnosis', () => {
  it('managed -> true, basic -> false, projectless/shared -> false', () => {
    expect(deliversDiagnosis({ support: 'managed', delivery: { projects: ['adatum3dhmi'] } })).toBe(true);
    expect(deliversDiagnosis({ support: 'basic', delivery: { projects: ['fabrikam'] } })).toBe(false);
    expect(deliversDiagnosis({ support: 'managed', delivery: { projects: [] } })).toBe(false);
    expect(deliversDiagnosis({
      support: 'managed', delivery: { projects: ['x'] }, forgejo: { org: SHARED_ORG, repo: SHARED_REPO },
    })).toBe(false);
    // The delivery-config shape (projects at the top level) answers the same.
    expect(deliversDiagnosis({ support: 'managed', projects: ['adatum3dhmi'] })).toBe(true);
    expect(deliversDiagnosis({ support: 'managed', projects: ['x'], sharedRepo: true })).toBe(false);
    expect(deliversDiagnosis(null)).toBe(false);
  });
});


describe('self-host target inventory', () => {
  it.each([undefined, {}, { url: '', base: ' ' }, { url: 'https://appliance.test' },
    { base: './' }, { url: 'http://appliance.test:8080', base: '/app/6.11.3/' }])('accepts %j', selfHost => {
    expect(assertCustomerInvariants(sharedCustomer('fixture', { selfHost })).errors).toEqual([]);
  });

  it.each([null, false, { url: 1 }, { base: false }, { path: '/' },
    { url: 'https://appliance.test/#private' }, { base: '//appliance.test/' }])('rejects invalid metadata %j', selfHost => {
    const errors = assertCustomerInvariants(sharedCustomer('fixture', { selfHost })).errors.join(' ');
    expect(errors).toContain('selfHost');
    expect(errors).not.toContain('appliance.test');
  });
});

describe('customer sharing policy', () => {
  const policyCustomer = (share?: unknown) => ({
    schemaVersion: 1, customer: 'fixture', displayName: 'Fixture', kind: 'standard',
    support: 'basic', status: 'active', contacts: [],
    forgejo: { org: 'rv-fixture', repo: 'rv-project-fixture', team: 'members', permission: 'read' },
    licensing: { connect: { issuer: 'portal', key: syntheticLicenceKey() } },
    delivery: { channel: 'git-workspace', tier: 'commercial', restrictedFeatures: [], projects: [], connectChannel: 'stable', mirror: null },
    ...(share === undefined ? {} : { share }),
  });

  it.each([undefined, { allowed: true }, { allowed: false }])('accepts an optional boolean policy %j', share => {
    expect(assertCustomerInvariants(policyCustomer(share)).errors).toEqual([]);
  });

  it.each([null, false, [], {}, { allowed: 'false' }, { allowed: 0 }, { allowed: false, default: true }])('rejects malformed or unknown sharing policy %j', share => {
    const errors = assertCustomerInvariants(policyCustomer(share)).errors;
    expect(errors.some(error => /share/.test(error))).toBe(true);
  });

  it.each([true, false])('rejects any sharing policy on a shared repository (allowed=%s)', allowed => {
    const customer = policyCustomer({ allowed });
    customer.forgejo = { org: SHARED_ORG, repo: SHARED_REPO, team: 'fixture', permission: 'read' };
    expect(assertCustomerInvariants(customer).errors.join(' '))
      .toMatch(/shared repository delivers one settings.json to every standard customer.*own repository/);
  });

  it.each([undefined, { allowed: true }, { allowed: false }])('carries only the operator lock into delivery config: %j', share => {
    const root = fixture({ fixture: policyCustomer(share) }, { projects: [] });
    const config = withHubBaseUrl(() => loadDeliveryConfigByCustomer(root, 'fixture'));
    if (share?.allowed === false) expect(config.share).toEqual({ allowed: false });
    else expect(config).not.toHaveProperty('share');
  });
});


describe('contact releaseMail schema ? isolated register fixture', () => {
  it.each([undefined, true, false])('loads releaseMail=%s without a private sibling', (releaseMail) => {
    const contact = { login: 'fixture-user', email: 'fixture@example.test', status: 'active',
      ...(releaseMail === undefined ? {} : { releaseMail }) };
    const root = fixture({ adatum: { ...ADATUM, contacts: [contact] } });
    // Only synthetic register data and projects exist beside this loader input.
    expect(readdirSync(join(root, '..')).sort()).toEqual(['presets', 'private']);
    expect(loadCustomer(root, 'adatum', { presetsRoot: fixturePresetsRoot(root) }).contacts).toEqual([contact]);
  });

  it.each(['no', 1, null])('rejects releaseMail=%j as a schema error', (releaseMail) => {
    const root = fixture({ adatum: { ...ADATUM, contacts: [
      { login: 'fixture-user', email: 'fixture@example.test', status: 'active', releaseMail },
    ] } });
    expect(() => loadCustomer(root, 'adatum', { presetsRoot: fixturePresetsRoot(root) }))
      .toThrow(/contacts\[0\]\.releaseMail must be a boolean when present/);
  });
});


describe('isMailableContact', () => {
  const contact = { status: 'active', email: 'fixture@example.test' };
  it.each([undefined, true, false])('honors releaseMail=%s', (releaseMail) => {
    expect(isMailableContact({ ...contact, releaseMail })).toBe(releaseMail !== false);
  });
  it.each([undefined, null, {}, { ...contact, status: 'inactive' }])('rejects inactive or missing contacts: %j', (value) => {
    expect(isMailableContact(value)).toBe(false);
  });
  it.each([undefined, null, 42, '', 'invalid', 'invalid@', 'a b@example.test',
    'a@example.test,b@example.test', 'a@example.test;b@example.test', '<a@example.test>'])('rejects invalid single addresses: %j', (email) => {
    expect(isMailableContact({ ...contact, email })).toBe(false);
  });
});


// R1-1: inspect source transitively, without loading a commercial sibling or spawning a process.
function coreDependencyProblems(roots: string[]) {
  const visited = new Set<string>(), problems: string[] = [];
  const forbidden = new RegExp('realvirtual-WebViewer-' + 'Private~|@rv-' + 'private', 'i');
  function visit(file: string) {
    file = resolve(file);
    if (visited.has(file)) return;
    visited.add(file);
    const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
    function inspect(node: ts.Node) {
      // Inspect literal paths used by imports and filesystem calls, including nested URL/path expressions.
      // Comments and regular-expression literals are deliberately not interpreted as dependencies.
      if (ts.isStringLiteralLike(node) && forbidden.test(node.text)) {
        let ancestor: ts.Node | undefined = node.parent;
        while (ancestor && !ts.isStatement(ancestor)) {
          if (ts.isCallExpression(ancestor) && /(?:readFile|readdir|opendir|stat|access|exists|createReadStream|import|require)/i.test(ancestor.expression.getText(source)))
            problems.push(file + ': forbidden path');
          ancestor = ancestor.parent;
        }
      }
      let specifier: string | undefined;
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier))
        specifier = node.moduleSpecifier.text;
      if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || node.expression.getText(source) === 'require')
        && node.arguments[0] && ts.isStringLiteralLike(node.arguments[0])) specifier = node.arguments[0].text;
      if (specifier && forbidden.test(specifier)) { problems.push(file + ': forbidden path'); return; }
      if (specifier?.startsWith('.')) {
        const target = resolve(dirname(file), specifier);
        const candidates = extname(target) ? [target, target.replace(/\.(?:mjs|js)$/, '.ts')]
          : [target, ...['.mjs', '.ts', '.js'].flatMap(ext => [target + ext, join(target, 'index' + ext)])];
        const dependency = candidates.find(candidate => existsSync(candidate));
        if (!dependency) problems.push(file + ': unresolved relative import');
        else if (/\.(?:mjs|ts|js)$/.test(dependency)) visit(dependency);
      }
      ts.forEachChild(node, inspect);
    }
    inspect(source);
  }
  roots.forEach(visit);
  return problems;
}

describe('R1-1 transitive core isolation', () => {
  it('keeps the register and this test independent of the commercial tree', () => {
    const self = fileURLToPath(import.meta.url);
    expect(coreDependencyProblems([self, resolve(dirname(self), '../scripts/_rv-customers.mjs')])).toEqual([]);
  });
  it.each(['import', 'read'])('detects a transitive forbidden %s in synthetic source', kind => {
    const root = mkdtempSync(join(tmpdir(), 'rv-core-guard-')); temporary.push(root);
    writeFileSync(join(root, 'entry.ts'), "import './middle.js';");
    writeFileSync(join(root, 'middle.js'), "export * from './leaf.mjs';");
    const privatePath = '../../realvirtual-WebViewer-' + 'Private~/scripts/example.mjs';
    writeFileSync(join(root, 'leaf.mjs'), kind === 'import'
      ? `import '${privatePath}';` : `readFileSync('${privatePath}', 'utf8');`);
    expect(coreDependencyProblems([join(root, 'entry.ts')]).some(problem => problem.includes('forbidden path'))).toBe(true);
  });
});
