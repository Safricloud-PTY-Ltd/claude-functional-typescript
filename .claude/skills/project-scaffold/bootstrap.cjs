#!/usr/bin/env node
// Builds a project from this skill's assets: copies them, renames the undotted dotfiles, puts
// the project's name in the manifests, sets packageManager to the pnpm that runs it, makes a git
// repository if the target isn't in one, and installs the toolchain listed in toolchain.json.
// The skill's procedure for a new repository runs it, and so does CI's bootstrap job, so the two
// install the same list.
//
//   node .claude/skills/project-scaffold/bootstrap.cjs --name <project-name> [--target <dir>]
//        [--no-lefthook] [--no-install] [--overwrite]
//
//   --target       where to build it; default the current directory. Made if missing.
//   --no-lefthook  leave lefthook out (not installed, no git hooks). On Windows its binary's path
//                  under a deep temp directory passes 260 characters and the install fails.
//   --no-install   copy only: no git, no pnpm, and package.json keeps the template's
//                  packageManager.
//   --overwrite    replace regular files that already exist; without it, any clash stops the
//                  run before anything is written. A path no write can fix (a file where a
//                  directory must go, a directory or symlink where a file must go) always does.
//
// Before copying it also checks git (outside any repository, or at a work tree's root; never
// a bare repository, a directory below a root, or a failing git) and pnpm (major 11 or later).
// Exits 0 when every step succeeded, 1 on a usage error, a clash or a failed check, and with a
// failing step's own status otherwise. Tested by bootstrap.test.cjs beside it.
'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ASSETS = path.join(__dirname, 'assets');
const TOOLCHAIN = path.join(__dirname, 'toolchain.json');
const PLACEHOLDER = '<project-name>';
// npm strips a dotted .gitignore from every tarball it packs, so these ship undotted.
const RENAMES = { gitignore: '.gitignore', gitattributes: '.gitattributes' };
// One npm name segment: the root is <name>, the packages @<name>/<package>. Also keeps the name
// safe to pass through a shell.
const NAME = /^[a-z0-9][a-z0-9._-]*$/;

const USAGE =
  'usage: node bootstrap.cjs --name <project-name> [--target <dir>] [--no-lefthook] [--no-install] [--overwrite]';

/** Parses the command line; returns { options } or { error }. */
function parseArgs(argv) {
  const options = { name: undefined, target: '.', lefthook: true, install: true, overwrite: false };
  const flags = { '--no-lefthook': 'lefthook', '--no-install': 'install', '--overwrite': 'overwrite' };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--name' || arg === '--target') {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) return { error: `${arg} needs a value` };
      options[arg.slice(2)] = value;
      i += 1;
    } else if (Object.hasOwn(flags, arg)) {
      options[flags[arg]] = arg === '--overwrite';
    } else {
      return { error: `unknown argument: ${arg}` };
    }
  }
  if (options.name === undefined) return { error: '--name is required' };
  if (!NAME.test(options.name)) {
    return { error: `--name must match ${NAME} (lowercase letters, digits, . _ -): ${options.name}` };
  }
  return { options };
}

/** Every file under assets/, as a forward-slash path relative to it, sorted. */
function listAssets(dir = ASSETS, prefix = '') {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) => {
      const rel = prefix + entry.name;
      return entry.isDirectory() ? listAssets(path.join(dir, entry.name), `${rel}/`) : [rel];
    })
    .sort();
}

/** Where an asset lands in the project: its own path, with the top-level dotfiles dotted. */
function destination(rel) {
  return Object.hasOwn(RENAMES, rel) ? RENAMES[rel] : rel;
}

/** The asset's text with the project's name in place of the placeholder. */
function withName(text, name) {
  return text.split(PLACEHOLDER).join(name);
}

/** package.json's text with packageManager set to the given pnpm version. */
function withPackageManager(text, pnpmVersion) {
  const field = /"packageManager": "[^"]*"/;
  if (!field.test(text)) throw new Error('package.json has no packageManager field');
  return text.replace(field, `"packageManager": "pnpm@${pnpmVersion}"`);
}

/** The package name in an install spec: `@types/node@^24` is `@types/node`. */
function packageName(spec) {
  const at = spec.indexOf('@', 1);
  return at === -1 ? spec : spec.slice(0, at);
}

/** The pnpm and lefthook commands that install the toolchain, as [command, args] pairs. */
function installCommands(toolchain, name, lefthook) {
  const dev = toolchain.devDependencies.filter(
    (spec) => lefthook || packageName(spec) !== toolchain.gitHooks,
  );
  const packages = Object.entries(toolchain.packages).map(([pkg, deps]) => [
    'pnpm',
    ['--filter', `@${name}/${pkg}`, 'add', ...deps],
  ]);
  const hooks = lefthook ? [['pnpm', ['exec', toolchain.gitHooks, 'install']]] : [];
  return [['pnpm', ['add', '-Dw', ...dev]], ...packages, ...hooks];
}

/**
 * What is at a path: 'none', 'dir', 'file' or 'other' (a symlink, a device, anything a stat
 * error other than ENOENT says can't be written through). Never throws. Below a regular file
 * POSIX answers ENOTDIR where Windows answers ENOENT, so callers stop at the first ancestor
 * that isn't a directory rather than stat past it. `follow` stats through symlinks.
 */
function kindAt(at, follow = false) {
  try {
    const stat = follow ? fs.statSync(at) : fs.lstatSync(at);
    if (stat.isDirectory()) return 'dir';
    return stat.isFile() ? 'file' : 'other';
  } catch (error) {
    return error.code === 'ENOENT' ? 'none' : 'other';
  }
}

/**
 * Whether the target is a directory, followed through links (a symlink or junction to one is
 * fine), making it when nothing is there. False when something else is there or when it can't
 * be made (below a regular file, say, which Windows reports as ENOENT and POSIX as ENOTDIR).
 */
function ensureDirectory(target) {
  const kind = kindAt(target, true);
  if (kind !== 'none') return kind === 'dir';
  try {
    fs.mkdirSync(target, { recursive: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * Checks every destination before anything is written. A problem is something no write can
 * fix: a directory the copy needs that exists as a file or a symlink, or a destination that
 * exists as anything but a regular file. Each is reported once, and every other destination
 * is still checked. A clash is a regular file already there.
 */
function preflight(target, files) {
  const problems = new Set();
  const clashes = [];
  for (const [, to] of files) {
    const parts = path.relative(target, to).split(path.sep);
    let blocked = false;
    for (let i = 1; i < parts.length; i += 1) {
      const dir = path.join(target, ...parts.slice(0, i));
      const kind = kindAt(dir);
      if (kind === 'dir') continue;
      if (kind !== 'none') {
        problems.add(`${dir} is not a directory`);
        blocked = true;
      }
      break;
    }
    if (blocked) continue;
    const kind = kindAt(to);
    if (kind === 'file') clashes.push(to);
    else if (kind !== 'none') problems.add(`${to} exists and is not a regular file`);
  }
  return { problems: [...problems], clashes };
}

/**
 * Writes a file by creating a fresh sibling and renaming it over the destination, never by
 * writing into the destination. Writing into it would change every other name of the same
 * file: a hard link to a backup outside the target, say. The rename replaces the directory
 * entry, so another name keeps its bytes. `wx` refuses to reuse a temp name that exists.
 */
function writeReplacing(to, text) {
  const temp = path.join(path.dirname(to), `.${path.basename(to)}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  fs.writeFileSync(temp, text, { flag: 'wx' });
  try {
    fs.renameSync(temp, to);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
}

/**
 * Copies the assets into target, renamed and named. Writes nothing when the preflight finds a
 * problem, or when a destination exists and overwrite is false; returns what it found instead.
 */
function copyAssets(target, name, overwrite) {
  const files = listAssets().map((rel) => [rel, path.join(target, ...destination(rel).split('/'))]);
  const { problems, clashes } = preflight(target, files);
  if (problems.length > 0) return { problems, clashes: [] };
  if (clashes.length > 0 && !overwrite) return { problems: [], clashes };
  for (const [rel, to] of files) {
    fs.mkdirSync(path.dirname(to), { recursive: true });
    writeReplacing(to, withName(fs.readFileSync(path.join(ASSETS, ...rel.split('/')), 'utf8'), name));
  }
  return { problems: [], clashes: [], written: files.length };
}

// pnpm 11 is the major the configs were measured on, and the first whose defaults the
// pnpm-workspace.yaml settings assume; older ones lack allowBuilds (10.26) or
// minimumReleaseAge (10.16), or ignore them.
const PNPM_MAJOR = 11;

/** Checks `pnpm --version`'s output; returns { version } or { error }. */
function checkPnpm(output) {
  const match = /^(\d+)\.\d+\.\d+$/.exec(output);
  if (match === null) return { error: `pnpm --version gave ${JSON.stringify(output)}; install pnpm ${PNPM_MAJOR} or later first` };
  if (Number(match[1]) < PNPM_MAJOR) {
    return { error: `pnpm ${output} is too old: pnpm-workspace.yaml needs ${PNPM_MAJOR} or later (allowBuilds, minimumReleaseAge)` };
  }
  return { version: output };
}

// One install step can take minutes on a cold store; a hung registry call shouldn't take an hour.
const STEP_TIMEOUT_MS = 20 * 60 * 1000;

// Windows runs pnpm through a .cmd shim, which Node spawns only with a shell. Every argument is
// a name validated above or a spec from toolchain.json, double-quoted so that cmd leaves a `^`
// in a range alone.
function run(command, args, cwd) {
  const line = [command, ...args.map((arg) => `"${arg}"`)].join(' ');
  process.stdout.write(`bootstrap: ${line}\n`);
  const result = spawnSync(line, { cwd, shell: true, stdio: 'inherit', timeout: STEP_TIMEOUT_MS });
  if (result.status === null) process.stderr.write(`bootstrap: stopped (${result.signal ?? result.error})\n`);
  return result.status ?? 1;
}

function capture(command, args, cwd) {
  const result = spawnSync([command, ...args].join(' '), {
    cwd,
    shell: true,
    encoding: 'utf8',
    timeout: STEP_TIMEOUT_MS,
  });
  return { status: result.status ?? 1, stdout: (result.stdout ?? '').trim() };
}

/** The same directory, compared through symlinks and, on Windows, without regard to case. */
function sameDirectory(a, b) {
  const real = (dir) => fs.realpathSync.native(path.resolve(dir));
  return process.platform === 'win32'
    ? real(a).toLowerCase() === real(b).toLowerCase()
    : real(a) === real(b);
}

/**
 * Whether the target needs `git init`: yes outside any repository, no at a work tree's root.
 * Everything else is an error, found before anything is copied: below a work tree's root
 * (lefthook, .github/ and no-stubs's git grep would act on the outer repository), a bare
 * repository or a git directory (no work tree), git missing, and any other git failure.
 * Outside is recognised by git's own message, read in the C locale.
 */
function gitState(target, env = process.env) {
  const result = spawnSync('git', ['rev-parse', '--is-bare-repository', '--show-toplevel'], {
    cwd: target,
    encoding: 'utf8',
    env: { ...env, LC_ALL: 'C', LANGUAGE: 'C' },
  });
  if (result.error !== undefined) return { error: `git didn't run (${result.error.code ?? result.error.message}); install git first` };
  const [bare, top] = (result.stdout ?? '').trim().split('\n');
  const stderr = (result.stderr ?? '').trim();
  if (bare === 'true') return { error: `${target} is a bare repository; use a directory with a work tree` };
  if (result.status !== 0) {
    // Only the discovery diagnostic, plain or stopped at a mount point. "fatal: not a git
    // repository: '<path>'" is a GIT_DIR that names nothing, a broken setup to report.
    if ((bare === undefined || bare === '') && stderr.startsWith('fatal: not a git repository (or any ')) {
      return { init: true };
    }
    return { error: `git rev-parse failed in ${target}: ${stderr || `exit ${result.status}`}` };
  }
  if (top !== undefined && sameDirectory(top, target)) return { init: false };
  return { error: `${target} is inside the repository at ${top}; use its root or a directory outside it` };
}

function main(argv) {
  const { options, error } = parseArgs(argv);
  if (error !== undefined) {
    process.stderr.write(`bootstrap: ${error}\n${USAGE}\n`);
    return 1;
  }
  const target = path.resolve(options.target);
  if (!ensureDirectory(target)) {
    process.stderr.write(`bootstrap: ${target} is not a directory and can't be made one\n`);
    return 1;
  }
  const git = options.install ? gitState(target) : { init: false };
  if (git.error !== undefined) {
    process.stderr.write(`bootstrap: ${git.error}\n`);
    return 1;
  }
  // Read from a neutral directory, before the copy: inside the target, the asset's own
  // packageManager would make pnpm switch to that version and report it instead.
  const pnpmRun = options.install ? capture('pnpm', ['--version'], os.tmpdir()) : undefined;
  const pnpm = pnpmRun === undefined ? undefined : checkPnpm(pnpmRun.status === 0 ? pnpmRun.stdout : '');
  if (pnpm?.error !== undefined) {
    process.stderr.write(`bootstrap: ${pnpm.error}\n`);
    return 1;
  }
  const { problems, clashes, written } = copyAssets(target, options.name, options.overwrite);
  if (problems.length > 0) {
    process.stderr.write(`bootstrap: nothing was written:\n  ${problems.join('\n  ')}\n`);
    return 1;
  }
  if (clashes.length > 0) {
    process.stderr.write(
      `bootstrap: these exist already; nothing was written (--overwrite replaces them):\n  ${clashes.join('\n  ')}\n`,
    );
    return 1;
  }
  process.stdout.write(`bootstrap: copied ${written} files into ${target}\n`);
  if (pnpm === undefined) return 0;

  const manifest = path.join(target, 'package.json');
  writeReplacing(manifest, withPackageManager(fs.readFileSync(manifest, 'utf8'), pnpm.version));
  // no-stubs (git grep) and lefthook both need a repository.
  if (git.init) {
    const status = run('git', ['init'], target);
    if (status !== 0) return status;
  }
  const toolchain = JSON.parse(fs.readFileSync(TOOLCHAIN, 'utf8'));
  for (const [command, args] of installCommands(toolchain, options.name, options.lefthook)) {
    const status = run(command, args, target);
    if (status !== 0) return status;
  }
  return 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = {
  parseArgs,
  listAssets,
  destination,
  withName,
  withPackageManager,
  packageName,
  installCommands,
  copyAssets,
  checkPnpm,
  gitState,
};
