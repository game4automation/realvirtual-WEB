// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { execFileSync } from 'node:child_process';
import { lstatSync, realpathSync, mkdirSync, copyFileSync, readFileSync } from 'node:fs';
import { isSecretPath, secretContentViolation } from '../_rv-guards.mjs';
import { extname, resolve, relative, join, dirname, isAbsolute } from 'node:path';

export function extensionSourceProblem(customer) {
  const ext = customer?.extensions;
  if (ext?.source === undefined) return null;
  return typeof ext.source === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(customer.customer)
    && ext.source === `extensions/${customer.customer}`
    ? null : 'extensions.source must be extensions/<own customer slug>.';
}

// No recursive copy or Git-error fallback: only reviewed, tracked regular files enter a build.
export function stageExtensions(privateRoot, destination, customer) {
  if (customer?.extensions?.enabled !== true) return null;
  const problem = extensionSourceProblem(customer);
  if (problem) throw new Error(problem);
  const source = customer.extensions.source;
  if (!source) throw new Error('Hosted extensions require extensions.source, including workspace customers.');
  if (lstatSync(privateRoot).isSymbolicLink()) throw new Error('Private root links/junctions are forbidden.');
  const base = realpathSync(privateRoot);
  const check = (rel) => {
    let current = resolve(privateRoot);
    for (const part of rel.split('/')) {
      current = join(current, part);
      if (lstatSync(current).isSymbolicLink()) throw new Error('Extension links/junctions are forbidden.');
    }
    const canonical = realpathSync(current);
    const inside = relative(base, canonical);
    if (isAbsolute(inside) || inside === '..' || inside.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`))
      throw new Error('Extension source escapes private tree.');
    return current;
  };
  check(source);
  const git = (args) => execFileSync('git', args, { cwd: privateRoot, encoding: 'utf8' });
  if (git(['status', '--porcelain', '--untracked-files=all', '--', source]).trim())
    throw new Error('Extension source tree must be clean.');
  const files = git(['ls-files', '-z', '--', source]).split('\0').filter(Boolean);
  if (!files.some(f => f === `${source}/index.ts` || f === `${source}/index.tsx`))
    throw new Error('Tracked extension entry missing.');
  for (const file of files) {
    const rel = file.slice(source.length + 1);
    if (!file.startsWith(`${source}/`) || rel.split('/').some(p => !p || p === '..')
      || isSecretPath(rel)
      || /(?:^|\/)(?:\.contracts|\.git|node_modules|customers|projects|internal)(?:\/|$)/i.test(rel)
      || /(?:secret|credential|\.env|\.key(?:\.[\w-]+|~)*$)/i.test(rel))
      throw new Error('Forbidden extension source file.');
    const from = check(file);
    if (!lstatSync(from).isFile()) throw new Error('Extension source must be a regular file.');
    const text = readFileSync(from, 'utf8');
    // Relative references into the private tree must stay within this customer's source.
    for (const match of text.matchAll(/(?:from\s*|import\s*(?:\(\s*)?|require\s*\(\s*)['"]([^'"]+)['"]/g)) {
      if (!match[1].startsWith('.')) continue;
      const target = resolve(dirname(from), match[1]);
      const inPrivate = relative(base, target);
      const inSource = relative(resolve(privateRoot, source), target);
      if (!inPrivate.startsWith('..') && !isAbsolute(inPrivate)
          && (inSource.startsWith('..') || isAbsolute(inSource)))
        throw new Error('Extension import crosses into another private source area.');
    }
    if (secretContentViolation(rel.toLowerCase(), extname(rel).toLowerCase(), text, { requireParser: true }))
      throw new Error('Secret content in extension source.');
    if (!destination) continue;
    const to = join(destination, rel);
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(from, to);
  }
  return destination;
}
