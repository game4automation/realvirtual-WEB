// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { afterEach, expect, it } from 'vitest';
import { contract, runSeamMatrix, type SeamProfile } from './helpers/seam-harness';
import { applyAppProfile, appProfileSessionOnly, commandRefusal, componentWriteRefusal, isUiHidden } from '../src/core/rv-app-profile';

const identity = { projectId: 'p', documentId: 'd' };
const releases: (() => void)[] = [];
function releaseAll() { for (const off of releases.splice(0)) off(); }
afterEach(releaseAll);

const profile: SeamProfile<void> = {
  seam: 'app-profile',
  setup: releaseAll,
  register(_, { self }, entryId) {
    releases.push(applyAppProfile(self.id, { hiddenUi: [entryId] }, identity));
  },
  held: () => ['a', 'b'].filter(isUiHidden),
  callPoint() { /* queried synchronously */ },
  late(_, entryId) { contract(isUiHidden(entryId), 'late profile did not hide its entry'); },
};

it('applies independent project owners immediately on the seam host', async () => {
  const results = await runSeamMatrix(profile, {
    'two-fakes': 'check', 'late-registration': 'check',
    'release-on-disable': { na: 'Project policy survives plugin deactivation.' },
    'release-on-dispose': { na: 'The document manager owns release, tested in model-plugin-app-profile.' },
    'release-on-model-clear': { na: 'The document manager distinguishes reload from clear, tested in model-plugin-app-profile.' },
    order: { na: 'The union is commutative, tested below.' },
    'deferred-import': { na: 'Registration is synchronous. The manager guards asynchronous module resolution.' },
  });
  for (const r of Object.values(results)) expect(r.status, r.detail).not.toBe('failed');
});

it.each([true, false])('combines restrictions and releases only the specified owner (A first: %s)', first => {
  const install = (name: string) => applyAppProfile(name, {
    hiddenUi: [name, 'shared'], commands: { allow: [name, 'shared'], reason: name },
    editableComponentTypes: [name], domainWrites: [name],
  }, identity);
  const a = install('a'), b = install('b');
  releases.push(a, b);
  expect(commandRefusal('a', {})).toBe('b');
  expect(commandRefusal('b', {})).toBe('a');
  expect(commandRefusal('shared', {})).toBeNull();
  expect(componentWriteRefusal('a', 'a')).toBe('b');
  const [off, other, remaining] = first ? [a, b, 'b'] as const : [b, a, 'a'] as const;
  off(); off();
  expect(isUiHidden('shared')).toBe(true);
  expect(isUiHidden(remaining)).toBe(true);
  expect(commandRefusal(remaining, {})).toBeNull();
  other();
  expect(isUiHidden('shared')).toBe(false);
  expect(commandRefusal('new', {})).toBeNull();
});

// plan-2852 P1b A: `sessionOnly` joins the profile as a restricting member, the union of owners.
it.each([true, false])('holds sessionOnly while any owner asks for it and releases only that owner (A first: %s)', first => {
  const a = applyAppProfile('a', { sessionOnly: true }, identity);
  const b = applyAppProfile('b', { sessionOnly: true }, identity);
  const plain = applyAppProfile('plain', { hiddenUi: ['x'] }, identity);
  releases.push(a, b, plain);
  expect(appProfileSessionOnly()).toBe(true);
  const [off, other] = first ? [a, b] : [b, a];
  off(); off();
  expect(appProfileSessionOnly()).toBe(true);
  other();
  expect(appProfileSessionOnly()).toBe(false);
});

it('does not hold sessionOnly for a profile that leaves it out or sets it false', () => {
  releases.push(applyAppProfile('quiet', { hiddenUi: ['a'] }, identity), applyAppProfile('off', { sessionOnly: false }, identity));
  expect(appProfileSessionOnly()).toBe(false);
});
