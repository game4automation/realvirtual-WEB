// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { globRegex, toPosix } from '../_rv-fs-utils.mjs';

//! Resolves one private source path to its tier and optional feature key.
export function resolveTier(manifest, relativePath) {
  const normalized = toPosix(relativePath).replace(/^\.\//, '');
  const matches = manifest.rules.filter((rule) => rule.matcher.test(normalized));
  if (matches.length > 1) throw new Error(`Multiple tier rules match ${normalized}.`);
  return matches[0] ?? { tier: manifest.defaults, feature: null, path: null };
}

//! Tier of one manifest registration, resolved from its adapter file.
export function featureTier(manifest, feature) {
  const adapter = manifest.registrations[feature].adapter.replace(/^\.\//, '') + '.ts';
  return resolveTier(manifest, `src/${adapter}`).tier;
}

export function deliverableFeatures(manifest, gates, profile, audience) {
  const developmentAllowed = audience === 'beta' || audience === 'dev';
  const entitled = new Set(profile.restrictedFeatures ?? []);
  const selected = [];
  for (const feature of Object.keys(manifest.registrations)) {
    if (manifest.registrations[feature].status === 'development' && !developmentAllowed) continue;
    const tier = featureTier(manifest, feature);
    if (tier === 'commercial' && profile.tier === 'commercial') selected.push(feature);
    if (tier === 'restricted' && entitled.has(feature)) selected.push(feature);
  }
  const ordered = [];
  const seen = new Set();
  function add(feature) {
    if (seen.has(feature)) return;
    for (const dependency of manifest.registrations[feature].requires) {
      if (!selected.includes(dependency) && manifest.registrations[dependency]?.status === 'development' && !developmentAllowed) {
        throw new Error(`${feature} requires withheld development feature ${dependency}.`);
      }
      if (!selected.includes(dependency)) throw new Error(`${feature} requires non-entitled feature ${dependency}.`);
      add(dependency);
    }
    seen.add(feature);
    ordered.push(feature);
  }
  for (const feature of selected) add(feature);
  return ordered;
}

// Glob subtraction is evaluated per path so overlapping shared globs stay precise.
export function deliverableSourceExcludes(manifest, profile, audience) {
  const delivered = new Set(deliverableFeatures(manifest, null, profile, audience));
  const withheld = Object.entries(manifest.registrations).filter(([id, reg]) => reg.status === 'development' && !delivered.has(id));
  const adapters = withheld.map(([, reg]) => `src/${reg.adapter.replace(/^\.\//, '')}.ts`);
  const patterns = withheld.flatMap(([, reg]) => reg.sources ?? []).map(globRegex);
  const shared = [...delivered].flatMap(id => {
    const reg = manifest.registrations[id];
    return [...(reg.sources ?? []), `src/${reg.adapter.replace(/^\.\//, '')}.ts`];
  }).map(globRegex);
  const owners = new Set(withheld.map(([id]) => id));
  return path => {
    if (adapters.includes(path)) return true;
    return patterns.some(re => re.test(path)) && !shared.some(re => re.test(path))
      && !manifest.rules.some(rule => !owners.has(rule.feature) && globRegex(rule.path).test(path));
  };
}
