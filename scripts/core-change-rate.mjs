// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Git numstat change frequency (plan-2598 R1-12, plan-2641 F9). */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

function isoWeek(date) {
  const day = new Date(`${date}T00:00:00Z`);
  day.setUTCDate(day.getUTCDate() + 4 - (day.getUTCDay() || 7));
  const year = day.getUTCFullYear();
  const week = Math.ceil((((day - new Date(Date.UTC(year, 0, 1))) / 86400000) + 1) / 7);
  return `${year}-W${String(week).padStart(2, '0')}`;
}

function stats(commits, planSet) {
  const included = plan => !planSet || planSet.has(plan);
  const plans = new Set(commits.flatMap(row => row.plans).filter(included));
  const corePlans = new Set(commits.filter(row => row.core).flatMap(row => row.plans).filter(included));
  const coreCommits = commits.filter(row => row.core).length;
  return { commitsTotal: commits.length, commitsTouchingCore: coreCommits, plansTotal: plans.size,
    plansTouchingCore: corePlans.size, commitShare: commits.length ? coreCommits / commits.length : 0,
    planShare: plans.size ? corePlans.size / plans.size : 0 };
}

export function computeCoreChangeRate(logText, { corePaths = ['src/core', 'src/boot'], planGroups } = {}) {
  const paths = corePaths.map(path => path.replace(/\\/g, '/').replace(/\/+$/, ''));
  const commits = [];
  let current;
  for (const line of logText.split(/\r?\n/)) {
    const header = line.match(/^([a-f\d]+)\t(\d{4}-\d{2}-\d{2})\t(.*)$/i);
    if (header) {
      current = { sha: header[1], date: header[2], core: false,
        plans: [...new Set([...header[3].matchAll(/\bplan-(\d+)\??\b/gi)].map(match => Number(match[1])))] };
      commits.push(current);
      continue;
    }
    const numstat = line.match(/^(?:\d+|-)\t(?:\d+|-)\t(.+)$/);
    if (!current || !numstat) continue;
    // Git's compact rename form: src/{old => core}/file.ts; also handle full paths.
    const name = numstat[1].replace(/"/g, '').replace(/\\/g, '/');
    const expanded = name.includes('{') ? [
      name.replace(/\{([^{}]*?) => [^{}]*?\}/g, '$1'),
      name.replace(/\{[^{}]*? => ([^{}]*?)\}/g, '$1'),
    ] : name.split(' => ');
    if (expanded.some(file => paths.some(path => file === path || file.startsWith(`${path}/`)))) current.core = true;
  }
  // A repeated commit in concatenated logs is still one commit.
  const unique = [...new Map(commits.map(row => [row.sha, row])).values()];
  const weeks = new Map();
  for (const row of unique) {
    const week = isoWeek(row.date);
    if (!weeks.has(week)) weeks.set(week, []);
    weeks.get(week).push(row);
  }
  const report = { ...stats(unique), weeks: [...weeks].sort(([a], [b]) => a.localeCompare(b))
    .map(([week, rows]) => ({ week, ...stats(rows) })) };
  if (planGroups !== undefined) {
    const groups = new Map();
    if (planGroups instanceof Map) {
      for (const [plan, names] of planGroups) {
        for (const name of names) {
          if (!groups.has(name)) groups.set(name, new Set());
          groups.get(name).add(plan);
        }
      }
    } else {
      if (!planGroups || typeof planGroups !== 'object' || Array.isArray(planGroups)) throw new Error('Invalid plan groups');
      for (const [name, ids] of Object.entries(planGroups)) {
        if (!Array.isArray(ids) || ids.some(id => !Number.isSafeInteger(id) || id < 1)) throw new Error(`Invalid plan IDs for group: ${name}`);
        groups.set(name, new Set(ids));
      }
    }
    if (groups.has('unassigned')) throw new Error('Group name unassigned is reserved');
    const assigned = new Set([...groups.values()].flatMap(ids => [...ids]));
    report.groups = [...groups].map(([group, ids]) => ({ group,
      ...stats(unique.filter(row => row.plans.some(id => ids.has(id))), ids) }));
    report.groups.push({ group: 'unassigned', ...stats(unique.filter(row => !row.plans.some(id => assigned.has(id)))) });
  }
  return report;
}

function main(argv) {
  let since;
  let until;
  let corePaths = ['src/core', 'src/boot'];
  let json = false;
  let groupsPath;
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === '--json') { json = true; continue; }
    if (!['--since', '--until', '--core', '--plan-groups'].includes(flag) || !argv[i + 1] || argv[i + 1].startsWith('--')) {
      throw new Error(`Unknown argument or missing value: ${flag}`);
    }
    const value = argv[++i];
    if (flag === '--since') since = value;
    if (flag === '--until') until = value;
    if (flag === '--core') corePaths = value.split(',').filter(Boolean);
    if (flag === '--plan-groups') groupsPath = value;
  }
  if (!since) throw new Error('Usage: core-change-rate.mjs --since <date> [--until <date>] [--core src/core,src/boot] [--plan-groups <path.json>] [--json]');
  let planGroups;
  if (groupsPath) {
    const input = JSON.parse(readFileSync(groupsPath, 'utf8'));
    if (!input || !Object.hasOwn(input, 'groups') || !input.groups) throw new Error('Expected {"groups": {"name": [planId, ...]}}');
    planGroups = input.groups;
  }
  const args = ['log', '--numstat', '--format=%H%x09%ad%x09%s', '--date=short', `--since=${since}`];
  if (until) args.push(`--until=${until}`);
  const result = spawnSync('git', args, { cwd: resolve(dirname(fileURLToPath(import.meta.url)), '..'), encoding: 'utf8', maxBuffer: 512 * 1024 * 1024 });
  if (result.error || result.status !== 0) {
    const error = new Error(`git log failed: ${result.error?.message ?? result.stderr}`);
    error.code = 2;
    throw error;
  }
  const report = computeCoreChangeRate(result.stdout, { corePaths, planGroups });
  if (json) console.log(JSON.stringify(report, null, 2));
  else {
    console.log(`Core commits: ${report.commitsTouchingCore}/${report.commitsTotal} (${(100 * report.commitShare).toFixed(1)}%)`);
    console.log(`Core plans: ${report.plansTouchingCore}/${report.plansTotal} (${(100 * report.planShare).toFixed(1)}%)`);
    for (const week of report.weeks) console.log(`${week.week}: commits ${week.commitsTouchingCore}/${week.commitsTotal}; plans ${week.plansTouchingCore}/${week.plansTotal}`);
    if (report.groups) {
      console.log('Commits may count in multiple groups; plan counts include only the IDs of each group.');
      for (const group of report.groups) console.log(`group ${group.group}: commits ${group.commitsTouchingCore}/${group.commitsTotal} (${(100 * group.commitShare).toFixed(1)}%); plans ${group.plansTouchingCore}/${group.plansTotal} (${(100 * group.planShare).toFixed(1)}%)`);
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(process.argv.slice(2)); }
  catch (error) { console.log(error.message); process.exitCode = error.code === 2 ? 2 : 1; }
}
