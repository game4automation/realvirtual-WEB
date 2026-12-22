// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

const GIT_ENV = { LC_ALL: 'C', LANGUAGE: 'C', LANG: 'C', GIT_TERMINAL_PROMPT: '0' };

/** Runs git; never throws. `spawnError` set when the binary could not be started. */
function gitRun(cwd, args, bin) {
  const r = spawnSync(bin, args, { cwd, encoding: 'utf8', env: { ...process.env, ...GIT_ENV }, maxBuffer: 64 * 1024 * 1024, windowsHide: true });
  if (r.error) return { ok: false, spawnError: r.error, stdout: '', stderr: String(r.error), status: null };
  return { ok: r.status === 0, stdout: (r.stdout ?? '').trim(), stderr: (r.stderr ?? '').trim(), status: r.status };
}

/** Read a JSON file at the branch merge base, or at HEAD~1 on main; fail closed. */
export function fileAtReference(repoRoot, relPath, { git = 'git' } = {}) {
  if (!existsSync(resolve(repoRoot, '.git'))) return { status: 'no-repo' };
  const run = args => gitRun(repoRoot, args, git);
  const fail = error => ({ status: 'error', error });
  const head = run(['rev-parse', '--verify', 'HEAD^{commit}']);
  if (head.spawnError) return { status: 'git-unavailable', error: String(head.spawnError) };
  if (!head.ok) return fail(`HEAD can not be resolved: ${head.stderr || `exit ${head.status}`}`);
  let mainRef = null, mainSha = null;
  for (const target of ['origin/main', 'main']) {
    const r = run(['rev-parse', '--verify', '--quiet', `${target}^{commit}`]);
    if (r.ok && r.stdout) { mainRef = target; mainSha = r.stdout; break; }
  }
  if (!mainRef) return fail('neither origin/main nor main exists: the merge base can not be determined');
  const mb = run(['merge-base', mainRef, 'HEAD']);
  if (!mb.ok || !mb.stdout) return fail(`no merge base of ${mainRef} and HEAD: ${mb.stderr || `exit ${mb.status}`}`);
  let ref = mb.stdout;
  if (ref === head.stdout) {
    const branch = run(['symbolic-ref', '--quiet', '--short', 'HEAD']);
    const onMain = head.stdout === mainSha || (branch.ok && branch.stdout === 'main');
    if (!onMain) return fail(`HEAD ${head.stdout} is an ancestor of ${mainRef} but not main itself; the merge base is not determinable`);
    const parent = run(['rev-parse', '--verify', '--quiet', 'HEAD~1^{commit}']);
    if (!parent.ok || !parent.stdout) return fail('on main, but HEAD~1 can not be resolved (shallow clone?)');
    ref = parent.stdout;
  }
  for (const obj of [`${ref}^{commit}`, `${ref}^{tree}`]) {
    const r = run(['cat-file', '-e', obj]);
    if (!r.ok) return fail(`object ${obj} is not readable: ${r.stderr || `exit ${r.status}`}`);
  }
  const exists = run(['cat-file', '-e', `${ref}:${relPath}`]);
  if (!exists.ok) {
    // git's two wordings for "not in that tree" (diagnose_invalid_oid_path), C locale.
    const absent = /^fatal: path '[^']*' (?:does not exist|exists on disk, but not) in '[^']*'$/m.test(exists.stderr);
    // The path message is also printed when a tree on the way is missing: ls-tree must read every tree.
    const tree = absent ? run(['ls-tree', '--full-tree', ref, '--', relPath]) : null;
    if (absent && tree.ok && tree.stdout === '') return { status: 'absent', ref };
    return fail(`can not read ${relPath} at ${ref}: ${exists.stderr || `exit ${exists.status}`}${tree && !tree.ok ? `; ${tree.stderr}` : ''}`);
  }
  const shown = run(['show', `${ref}:${relPath}`]);
  if (!shown.ok) return fail(`git show ${ref}:${relPath} failed: ${shown.stderr || `exit ${shown.status}`}`);
  try {
    return { status: 'ok', ref, json: JSON.parse(shown.stdout) };
  } catch (error) {
    return fail(`${relPath} at ${ref} is no JSON: ${error}`);
  }
}
