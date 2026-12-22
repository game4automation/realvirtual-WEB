// Test-only filesystem backend: protect the MAIN checkout, including linked-worktree callers.
// Loaded in Node workers and in Vitest's browser command server, never in the product.
const fs = require('node:fs');
const path = require('node:path');
const { fileURLToPath } = require('node:url');
const { syncBuiltinESMExports } = require('node:module');
const KEY = Symbol.for('rv.test-project-write-guard');

function canonicalProjectsRoots(privateRoot = path.resolve(__dirname, '../../realvirtual-WebViewer-Private~')) {
  if (!fs.existsSync(privateRoot)) return [];
  let gitDir = path.join(privateRoot, '.git');
  if (fs.existsSync(gitDir) && fs.statSync(gitDir).isFile()) {
    const match = /^gitdir:\s*(.+)\s*$/m.exec(fs.readFileSync(gitDir, 'utf8'));
    if (!match) throw new Error('Cannot identify canonical Private checkout: invalid .git file');
    gitDir = path.resolve(privateRoot, match[1].trim());
    if (!fs.existsSync(gitDir)) throw new Error('Cannot identify canonical Private checkout: gitdir is unavailable');
  }
  const commonFile = path.join(gitDir, 'commondir');
  if (fs.existsSync(commonFile)) gitDir = path.resolve(gitDir, fs.readFileSync(commonFile, 'utf8').trim());
  // A source archive without .git is its own checkout. In a worktree use the common .git parent.
  const checkout = fs.existsSync(gitDir) ? path.dirname(gitDir) : privateRoot;
  return [path.join(checkout, 'projects')];
}

// Resolve the existing ancestor as well: new destinations and junction/symlink aliases are covered.
function physicalPath(value, links = 0) {
  if (links > 40) throw new Error('Too many symlinks in test write destination');
  let current = path.resolve(value);
  const tail = [];
  while (true) {
    let entry;
    try { entry = fs.lstatSync(current); }
    catch (error) { if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error; }
    if (entry) {
      if (entry.isSymbolicLink()) {
        return physicalPath(path.resolve(path.dirname(current), fs.readlinkSync(current), ...tail), links + 1);
      }
      return path.resolve(fs.realpathSync(current), ...tail);
    }
    const parent = path.dirname(current);
    if (parent === current) return path.resolve(current, ...tail);
    tail.unshift(path.basename(current));
    current = parent;
  }
}

function createWriteRefusal(roots) {
  const protectedRoots = roots.flatMap(root => [path.resolve(root), physicalPath(root)]);
  if (!protectedRoots.length) return () => {};
  const normalize = value => process.platform === 'win32' ? value.toLowerCase() : value;
  return function refuse(value) {
    // File descriptor writes are protected when the descriptor is opened below.
    if (typeof value === 'number') return;
    const input = value instanceof URL ? fileURLToPath(value) : Buffer.isBuffer(value) ? value.toString() : value;
    if (typeof input !== 'string') return;
    for (const candidate of [path.resolve(input), physicalPath(input)]) {
      for (const root of protectedRoots) {
        const rel = path.relative(normalize(root), normalize(candidate));
        if (rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`))) {
          throw new Error(`Tests must not write canonical Private projects/: ${input}. Use a temporary copy.`);
        }
      }
    }
  };
}

function installProjectWriteGuard() {
  if (globalThis[KEY]) return globalThis[KEY];
  const roots = canonicalProjectsRoots();
  const refuse = createWriteRefusal(roots);
  const methods = {
    writeFile: [0], appendFile: [0], truncate: [0], unlink: [0], rm: [0], rmdir: [0], mkdir: [0], mkdtemp: [0],
    rename: [0, 1], copyFile: [1], cp: [1], symlink: [1], link: [0, 1],
    chmod: [0], chown: [0], utimes: [0], lutimes: [0], lchown: [0], lchmod: [0],
  };
  for (const [name, indexes] of Object.entries(methods)) {
    for (const [backend, method] of [[fs, name], [fs, `${name}Sync`], [fs.promises, name]]) {
      const original = backend[method];
      if (typeof original !== 'function') continue;
      backend[method] = function (...args) {
        for (const index of indexes) refuse(args[index]);
        return original.apply(this, args);
      };
    }
  }
  const writes = flags => typeof flags === 'number'
    ? (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_APPEND)) !== 0
    : typeof flags === 'string' && /[wa+]/.test(flags);
  for (const [backend, method] of [[fs, 'open'], [fs, 'openSync'], [fs.promises, 'open']]) {
    const original = backend[method];
    backend[method] = function (target, flags, ...rest) {
      if (writes(flags)) refuse(target);
      return original.call(this, target, flags, ...rest);
    };
  }
  const stream = fs.createWriteStream;
  fs.createWriteStream = function (target, ...rest) {
    refuse(target);
    return stream.call(this, target, ...rest);
  };
  // Update already imported ESM fs bindings, including Vite browser.commands.
  syncBuiltinESMExports();
  globalThis[KEY] = { roots, refuse };
  return globalThis[KEY];
}

/** Browser -> Node command bridge probe; target paths are fixed, never supplied by a browser. */
function browserProjectWriteProbe() {
  const { roots } = installProjectWriteGuard();
  if (!roots.length) return { hasPrivate: false };
  let refusal = '';
  const parent = path.join(roots[0], '__plan2537_absent_probe_parent__');
  if (fs.existsSync(parent)) throw new Error('Guard probe parent must not exist');
  // Missing parent also prevents disk changes if the refusal itself regresses.
  try { fs.writeFileSync(path.join(parent, 'probe'), 'must refuse'); }
  catch (error) { refusal = error.message; }
  const temp = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'rv-project-copy-'));
  try {
    const copy = path.join(temp, 'projects/Development');
    fs.mkdirSync(copy, { recursive: true });
    const manifest = path.join(copy, 'project.json');
    fs.copyFileSync(path.join(roots[0], 'Development/project.json'), manifest);
    const document = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    document.name = 'Temporary guard test copy';
    fs.writeFileSync(manifest, JSON.stringify(document));
    return { hasPrivate: true, refusal, temporaryCopy: JSON.parse(fs.readFileSync(manifest, 'utf8')).name };
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
}

module.exports = { canonicalProjectsRoots, createWriteRefusal, installProjectWriteGuard, browserProjectWriteProbe };
