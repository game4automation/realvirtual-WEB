// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Git views injected into the pin's actual walker; no alternative graph or byte metric. */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { PIN_METRIC } from './eager-metric.mjs';

export const TOOL_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const privateRootFor = root => resolve(root, '../realvirtual-WebViewer-Private~');
const inside = (root, path) => path === root || path.startsWith(root + sep);
const byteCounts = new Map();

function git(root, args, options = {}) {
  return execFileSync('git', args, {
    cwd: root, maxBuffer: 128 * 1024 * 1024, windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'], ...options,
  });
}

/** Resolve once, so a moving branch cannot mix files from different commits. */
export function resolveCommit(root, ref) {
  if (!existsSync(resolve(root, '.git'))) throw new Error('Required repository is missing');
  if (typeof ref !== 'string' || !ref || ref.startsWith('-')) throw new Error('Invalid git reference');
  try {
    return git(root, ['rev-parse', '--verify', `${ref}^{commit}`], { encoding: 'utf8' }).trim();
  } catch {
    throw new Error('Required commit is unavailable');
  }
}

/** Read blobs in one batch, with byte offsets (UTF-8 and CRLF remain exact). */
export function readGitTree(root, ref) {
  const commit = resolveCommit(root, ref);
  const inventory = new Map();
  for (const row of git(root, ['ls-tree', '-rz', '--long', commit], { encoding: 'utf8' }).split('\0').filter(Boolean)) {
    const match = /^(\d+) (blob|commit) ([0-9a-f]+) +(?:\d+|-)\t([\s\S]+)$/.exec(row);
    if (!match) throw new Error('Unreadable git tree inventory');
    const [, mode, , object, path] = match;
    if (/[\r\n]/.test(path)) throw new Error('Unsupported git tree path');
    inventory.set(resolve(root, path), { mode, object });
  }
  const paths = [...inventory.keys()].filter(path => /\.(ts|tsx|mjs)$/.test(path))
    .map(path => relative(root, path).replace(/\\/g, '/'));
  const blobs = paths.length ? git(root, ['cat-file', '--batch'], {
    input: paths.map(path => `${commit}:${path}\n`).join(''),
  }) : Buffer.alloc(0);
  const files = new Map();
  const directories = new Set([resolve(root)]);
  for (const file of inventory.keys()) {
    for (let dir = dirname(file); inside(resolve(root), dir); dir = dirname(dir)) {
      directories.add(dir);
      if (dir === resolve(root)) break;
    }
  }
  let offset = 0;
  for (const path of paths) {
    if (/[\r\n]/.test(path)) throw new Error('Unsupported git tree path');
    const end = blobs.indexOf(10, offset);
    const header = blobs.toString('utf8', offset, end).match(/^[0-9a-f]+ blob (\d+)$/);
    const size = header ? Number(header[1]) : NaN;
    if (end < 0 || !Number.isSafeInteger(size) || offset + size > blobs.length
      || end + 1 + size >= blobs.length || blobs[end + 1 + size] !== 10) {
      throw new Error('Unreadable git tree blob');
    }
    const absolute = resolve(root, path);
    files.set(absolute, blobs.subarray(end + 1, end + 1 + size));
    offset = end + 1 + size + 1;
  }
  if (offset !== blobs.length) throw new Error('Git batch length mismatch');
  return { root: resolve(root), commit, files, directories, inventory };
}

/** Omit tree directory probes in legacy compare mode to preserve its old public view. */
export function gitTreeFs(trees, { strict = false } = {}) {
  const owner = path => trees.find(tree => inside(tree.root, resolve(path)));
  const outside = () => { throw new Error('Walker attempted to access outside the git views'); };
  return {
    existsSync(path) {
      const tree = owner(path);
      if (!tree && strict) return outside();
      return tree ? tree.files.has(resolve(path)) || (strict && tree.directories.has(resolve(path)))
        : !strict && existsSync(path);
    },
    readFileSync(path, encoding) {
      const tree = owner(path);
      if (!tree) {
        if (strict) throw new Error('Walker attempted to read outside the git views');
        return readFileSync(path, encoding);
      }
      const blob = tree.files.get(resolve(path));
      if (!blob) throw new Error('Walker requested a file absent from the git view');
      return encoding ? blob.toString(encoding) : blob;
    },
    inventory(directory) {
      const tree = owner(directory);
      if (!tree) {
        if (strict) return outside();
        return readdirSync(directory, { withFileTypes: true })
          .map(entry => ({ name: entry.name, directory: entry.isDirectory() }));
      }
      const entries = new Map();
      for (const path of [...tree.inventory.keys(), ...tree.directories]) {
        if (path === resolve(directory)) continue;
        const tail = relative(resolve(directory), path);
        if (tail.startsWith('..' + sep) || tail === '..') continue;
        const [name, ...rest] = tail.split(sep);
        entries.set(name, { name, directory: rest.length > 0 || tree.directories.has(path) });
      }
      return [...entries.values()].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    },
  };
}

function replaceOnce(source, before, after) {
  if (source.split(before).length !== 2) throw new Error('Static import walker injection mismatch');
  return source.replace(before, after);
}

/** The helper source is tooling; every measured byte comes through the supplied filesystem. */
export async function loadEagerWalker({ root = TOOL_ROOT, fs, strict = false } = {}) {
  const helper = resolve(TOOL_ROOT, 'tests/helpers/static-import-graph.ts');
  let source = readFileSync(helper, 'utf8')
    .replaceAll('__dirname', JSON.stringify(resolve(root, 'tests/helpers')));
  source = replaceOnce(source, "from 'typescript'", `from '${import.meta.resolve('typescript')}'`);
  source = replaceOnce(source, '../../scripts/lib/rv-extensions-root.mjs',
    pathToFileURL(resolve(TOOL_ROOT, 'scripts/lib/rv-extensions-root.mjs')).href);
  let facades = 0;
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    // Load the factory without instantiating the ordinary disk-backed test exports.
    // Filesystem injection is a factory argument, never a rewrite of a node:fs import.
    transformers: { before: [context => ast => ts.visitNode(ast, function visit(node) {
      if (ts.isVariableStatement(node) && node.declarationList.declarations.some(declaration =>
        ts.isObjectBindingPattern(declaration.name) && declaration.initializer
        && ts.isCallExpression(declaration.initializer) && ts.isIdentifier(declaration.initializer.expression)
        && declaration.initializer.expression.text === 'createEagerWalker')) {
        facades++;
        return undefined;
      }
      return ts.visitEachChild(node, visit, context);
    })] },
  }).outputText;
  if (facades !== 1) throw new Error('Static import walker factory contract mismatch');
  const module = await import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`);
  const walker = module.createEagerWalker({ root, fs, strict });
  if (typeof walker.eagerGraph !== 'function' || typeof walker.codeBytes !== 'function'
    || typeof walker.eagerEdges !== 'function' || typeof walker.resolveSpec !== 'function') {
    throw new Error('Static import walker contract mismatch');
  }
  return walker;
}

const excluded = (spec, metric) => {
  if (/[?&](?:url|raw)(?:[=&]|$)/.test(spec)) return true;
  const extension = /\.([a-z0-9]+)(?:\?.*)?$/i.exec(spec)?.[1];
  return extension != null && !['ts', 'tsx', ...(metric === 'full' ? ['mjs'] : [])].includes(extension.toLowerCase());
};
const local = spec => spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('@rv/')
  || spec.startsWith('@rv-private/') || spec === '@rv-ext' || spec.startsWith('@rv-ext/');

/** Strict paired measurement. Missing source edges fail instead of silently shrinking the graph. */
export async function measureGitState(root, refs, { metric = PIN_METRIC } = {}) {
  const privateRoot = privateRootFor(root);
  const trees = [readGitTree(root, refs.web), readGitTree(privateRoot, refs.private)];
  const fs = gitTreeFs(trees, { strict: true });
  const walker = await loadEagerWalker({ root, fs, strict: true });
  const graph = walker.eagerGraph(resolve(root, 'src/main.ts'), { metric });
  const files = new Map();
  let bytes = 0;
  for (const [index, tree] of trees.entries()) {
    for (const [file, identity] of tree.inventory) {
      const source = tree.files.has(file) && (metric === 'full' || !file.endsWith('.mjs'));
      const cacheKey = `${identity.object}:${file.endsWith('.tsx') ? 'tsx' : file.endsWith('.mjs') ? 'js' : 'ts'}`;
      if (source && !byteCounts.has(cacheKey)) byteCounts.set(cacheKey, walker.codeBytes(file));
      // Other tracked files remain visible in the report, with zero bytes in this metric.
      const count = source ? byteCounts.get(cacheKey) : 0;
      files.set((index ? 'private/' : '') + relative(tree.root, file).replace(/\\/g, '/'),
        { bytes: count, eager: graph.has(file), ...identity });
      if (graph.has(file)) bytes += count;
    }
  }
  for (const file of graph) {
    if (!trees.some(tree => tree.files.has(file))) throw new Error('Walker reached a file outside the git trees');
    for (const spec of walker.staticSpecifiers(fs.readFileSync(file, 'utf8'))) {
      if (local(spec) && !excluded(spec, metric) && !walker.resolveSpec(file, spec, { metric })) {
        throw new Error('Walker could not resolve a static source import');
      }
    }
  }
  const sum = [...graph].reduce((total, file) => total + walker.codeBytes(file), 0);
  if (sum !== bytes) throw new Error('Walker byte accounting mismatch');
  return { refs: { web: trees[0].commit, private: trees[1].commit }, bytes, files };
}

/** Show changed source files even when lazy, and unchanged files whose reachability changed. */
export function fileDeltas(base, head) {
  return [...new Set([...base.files.keys(), ...head.files.keys()])].flatMap(file => {
    const before = base.files.get(file);
    const after = head.files.get(file);
    const delta = (after?.bytes ?? 0) - (before?.bytes ?? 0);
    const eagerDelta = (after?.eager ? after.bytes : 0) - (before?.eager ? before.bytes : 0);
    if (before && after && before.object === after.object && before.mode === after.mode && before.eager === after.eager) return [];
    return [{ file, delta, eagerDelta }];
  }).sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta) || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
}
