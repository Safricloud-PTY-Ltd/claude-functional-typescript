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
//   --no-install   copy and configure only: no git, no pnpm.
//   --overwrite    replace files that already exist; without it, any clash stops the run before
//                  anything is written.
//
// Exits 0 when every step succeeded, 1 on a usage error or a clash, and with a failing step's
// own status otherwise. Tested by bootstrap.test.cjs beside it.
'use strict';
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
 * Copies the assets into target, renamed and named. Writes nothing when a destination exists
 * and overwrite is false; returns the clashes instead.
 */
function copyAssets(target, name, overwrite) {
  const files = listAssets().map((rel) => [rel, path.join(target, ...destination(rel).split('/'))]);
  const clashes = files.filter(([, to]) => fs.existsSync(to)).map(([, to]) => to);
  if (clashes.length > 0 && !overwrite) return { clashes };
  for (const [rel, to] of files) {
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.writeFileSync(to, withName(fs.readFileSync(path.join(ASSETS, ...rel.split('/')), 'utf8'), name));
  }
  return { clashes: [], written: files.length };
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
 * Whether the target needs `git init`: yes outside any work tree, no at a repository's root.
 * Inside a repository but below its root is an error, because lefthook, .github/ and no-stubs's
 * git grep would all act on the outer repository.
 */
function gitState(target) {
  const top = capture('git', ['rev-parse', '--show-toplevel'], target);
  if (top.status !== 0) return { init: true };
  if (sameDirectory(top.stdout, target)) return { init: false };
  return { error: `${target} is inside the repository at ${top.stdout}; use its root or a directory outside it` };
}

function main(argv) {
  const { options, error } = parseArgs(argv);
  if (error !== undefined) {
    process.stderr.write(`bootstrap: ${error}\n${USAGE}\n`);
    return 1;
  }
  const target = path.resolve(options.target);
  fs.mkdirSync(target, { recursive: true });
  const git = options.install ? gitState(target) : { init: false };
  if (git.error !== undefined) {
    process.stderr.write(`bootstrap: ${git.error}\n`);
    return 1;
  }
  // Read from a neutral directory, before the copy: inside the target, the asset's own
  // packageManager would make pnpm switch to that version and report it instead.
  const pnpm = options.install ? capture('pnpm', ['--version'], os.tmpdir()) : undefined;
  if (pnpm !== undefined && (pnpm.status !== 0 || !/^\d+\.\d+\.\d+$/.test(pnpm.stdout))) {
    process.stderr.write(`bootstrap: pnpm --version gave ${JSON.stringify(pnpm.stdout)}; install pnpm 11 first\n`);
    return 1;
  }
  const { clashes, written } = copyAssets(target, options.name, options.overwrite);
  if (clashes.length > 0) {
    process.stderr.write(
      `bootstrap: these exist already; nothing was written (--overwrite replaces them):\n  ${clashes.join('\n  ')}\n`,
    );
    return 1;
  }
  process.stdout.write(`bootstrap: copied ${written} files into ${target}\n`);
  if (pnpm === undefined) return 0;

  const manifest = path.join(target, 'package.json');
  fs.writeFileSync(manifest, withPackageManager(fs.readFileSync(manifest, 'utf8'), pnpm.stdout));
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
  gitState,
};
