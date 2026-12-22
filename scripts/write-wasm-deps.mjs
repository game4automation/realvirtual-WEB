// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Record the normal dependency closure for precisely the browser build's features. */
export function writeWasmDeps({ manifestPath, target, features, noDefaultFeatures = false, wasm }) {
  manifestPath = resolve(manifestPath);
  wasm = resolve(wasm);
  const args = ['metadata', '--format-version', '1', '--locked', '--offline',
    '--manifest-path', manifestPath, '--filter-platform', target];
  if (features) args.push('--features', features);
  if (noDefaultFeatures) args.push('--no-default-features');
  const run = (command, argv) => execFileSync(command, argv, {
    cwd: dirname(manifestPath), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
  }).trim();
  const metadata = JSON.parse(run('cargo', args));
  if (!metadata.resolve?.root) throw new Error('The manifest must identify one root crate');
  const nodes = new Map(metadata.resolve.nodes.map(node => [node.id, node]));
  const packages = new Map(metadata.packages.map(pkg => [pkg.id, pkg]));
  const visited = new Set([metadata.resolve.root]);
  const visit = id => {
    for (const edge of nodes.get(id)?.deps ?? []) {
      if (!edge.dep_kinds.some(kind => kind.kind === null)) continue;
      if (packages.get(edge.pkg)?.targets?.some(target => target.kind.includes('proc-macro'))) continue;
      if (visited.has(edge.pkg)) continue;
      visited.add(edge.pkg);
      visit(edge.pkg);
    }
  };
  visit(metadata.resolve.root);
  visited.delete(metadata.resolve.root);
  const textRoot = `${basename(wasm, '.wasm')}.licenses`;
  // Original-file selection moved from rv-xt/build.ps1 Write-Notices (plan-2651).
  const originals = directory => readdirSync(directory, { withFileTypes: true })
    .filter(entry => entry.isFile() && /^(LICEN[CS]E|NOTICE|COPYING|COPYRIGHT)/i.test(entry.name))
    .map(entry => entry.name).sort();
  const records = [...visited].map(id => {
    const pkg = packages.get(id);
    if (!pkg) throw new Error(`Missing package metadata: ${id}`);
    return { name: pkg.name, version: pkg.version, license: pkg.license ?? '',
      copyright: (pkg.authors ?? []).join(', '), source: pkg.source ?? pkg.repository ?? '',
      directory: dirname(pkg.manifest_path), licenseFile: pkg.license_file };
  });
  const rustVersion = run('rustc', ['--version']).split(' ')[1];
  const sysroot = run('rustc', ['--print', 'sysroot']);
  records.push({ name: 'rust-std', version: rustVersion, license: '(MIT OR Apache-2.0) AND Unicode-3.0',
    copyright: 'Copyright (c) The Rust Project Contributors', source: 'https://github.com/rust-lang/rust',
    directory: join(sysroot, 'share', 'doc', 'rust', 'licenses'),
    originalFiles: ['MIT.txt', 'Apache-2.0.txt', 'Unicode-3.0.txt'] });
  const pending = [];
  const deps = records.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : (a.version < b.version ? -1 : a.version > b.version ? 1 : 0))
    .map(({ directory, licenseFile, originalFiles, ...record }) => {
      const files = originalFiles ?? (existsSync(directory) ? originals(directory) : []);
      if (licenseFile) {
        const declared = relative(directory, resolve(directory, licenseFile));
        if (!files.includes(declared)) files.push(declared);
        files.sort();
      }
      const licenseFiles = files.map(file => {
        const source = join(directory, file);
        const size = statSync(source).size;
        if (size > 256 * 1024) throw new Error(`License file exceeds 256 KB: ${source} (${size} bytes)`);
        const crateRoot = resolve(dirname(wasm), textRoot, `${record.name}-${record.version}`);
        const destination = resolve(crateRoot, file);
        const local = relative(crateRoot, destination);
        if (!local || isAbsolute(local) || local === '..' || local.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`)) {
          throw new Error(`License file must stay inside its crate directory: ${source}`);
        }
        pending.push([source, destination]);
        return relative(dirname(wasm), destination).replace(/\\/g, '/');
      });
      const copyrights = files.flatMap(file => readFileSync(join(directory, file), 'utf8')
        .split(/\r?\n/).filter(line => /copyright|©/i.test(line)));
      return { ...record, copyright: record.name === 'rust-std' ? record.copyright : copyrights.join('\n') || record.copyright, licenseFiles,
        ...(!files.length ? { licenseText: 'canonical',
          licenseTextReason: 'No LICENSE, COPYING, COPYRIGHT or NOTICE file is supplied in the installed package directory.' } : {}) };
    });
  const sidecar = `${wasm}.json`;
  const previous = existsSync(sidecar) ? JSON.parse(readFileSync(sidecar, 'utf8')) : {};
  const sha256 = createHash('sha256').update(readFileSync(wasm)).digest('hex');
  const licenseRoot = resolve(dirname(wasm), textRoot);
  if (dirname(licenseRoot) !== dirname(wasm) || !basename(licenseRoot).endsWith('.licenses')) {
    throw new Error(`Invalid generated license directory: ${licenseRoot}`);
  }
  rmSync(licenseRoot, { recursive: true, force: true });
  for (const [source, destination] of pending) {
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(source, destination);
  }
  writeFileSync(sidecar, JSON.stringify({ ...previous, sha256, deps }, null, 2) + '\n');
  return deps;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const options = {};
  const names = { '--manifest-path': 'manifestPath', '--target': 'target', '--features': 'features', '--wasm': 'wasm' };
  for (let index = 2; index < process.argv.length; index++) {
    const flag = process.argv[index];
    if (flag === '--no-default-features') options.noDefaultFeatures = true;
    else if (names[flag] && process.argv[index + 1] && !process.argv[index + 1].startsWith('--')) {
      options[names[flag]] = process.argv[++index];
    } else throw new Error(`Unknown or incomplete argument: ${flag}`);
  }
  if (!options.manifestPath || !options.target || !options.wasm) {
    throw new Error('Required: --manifest-path Cargo.toml --target target --wasm artifact.wasm');
  }
  const deps = writeWasmDeps(options);
  console.log(`${options.wasm}.json: ${deps.length} dependencies`);
}
