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

/** A fresh, unguessable sibling of `to` for staging its contents. */
function tempBeside(to) {
  return path.join(path.dirname(to), `.${path.basename(to)}.${crypto.randomBytes(6).toString('hex')}.tmp`);
}

/**
 * Writes `text` to a new temp file created exclusively (never through an existing name) and
 * returns its path. With `mode`, the file gets exactly those permission bits, whatever the
 * umask; without, the usual 0o666 under the umask.
 */
function stage(to, text, mode) {
  const temp = tempBeside(to);
  const fd = fs.openSync(temp, 'wx', mode ?? 0o666);
  try {
    fs.writeFileSync(fd, text);
    if (mode !== undefined) fs.fchmodSync(fd, mode);
  } catch (error) {
    try {
      fs.closeSync(fd);
    } catch {
      // the write's error is the one to report
    }
    throw discard(temp, error);
  }
  try {
    fs.closeSync(fd);
  } catch (error) {
    throw discard(temp, error);
  }
  return temp;
}

/**
 * Removes a temp file after `error` and returns `error` for the caller to throw: the first
 * failure (a full disk, say) is the one reported. If the removal fails too, the error carries
 * the leftover path as `tempFile` and the removal's failure as `cleanupError`.
 */
function discard(temp, error) {
  try {
    fs.rmSync(temp, { force: true });
  } catch (cleanupError) {
    if (error instanceof Error) Object.assign(error, { tempFile: temp, cleanupError });
  }
  return error;
}

// Filesystems without hard links answer these; a copy with COPYFILE_EXCL is exclusive too.
const NO_HARD_LINKS = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'ENOSYS']);

/**
 * Publishes a file that must not exist yet. The staged copy is hard-linked into place, which
 * fails with EEXIST if anything has appeared at `to` since the preflight, so a late file
 * keeps its bytes; the caller reports it as a clash.
 */
function writeNew(to, text) {
  const temp = stage(to, text);
  try {
    try {
      fs.linkSync(temp, to);
    } catch (error) {
      if (!NO_HARD_LINKS.has(error.code)) throw error;
      fs.copyFileSync(temp, to, fs.constants.COPYFILE_EXCL);
    }
  } catch (error) {
    throw discard(temp, error);
  }
  fs.rmSync(temp, { force: true });
}

/**
 * Replaces a file (--overwrite) by renaming a staged copy over it, never by writing into it:
 * writing into it would change every other name of the same file, a hard link to a backup
 * outside the target, say. The copy gets the replaced file's own permission bits, so a 0600
 * file stays 0600 under any umask; a file that isn't there takes the new-file mode.
 */
function writeReplacing(to, text, existing) {
  const temp = stage(to, text, existing?.isFile() ? existing.mode & 0o777 : undefined);
  try {
    fs.renameSync(temp, to);
  } catch (error) {
    throw discard(temp, error);
  }
}

/**
 * Makes `dir` below the target one level at a time, never following a link: each level must
 * be, or be made, a real directory. Returns the first level that isn't one (a file, or a
 * symlink or junction that has appeared since the preflight), or undefined when all are.
 * A recursive mkdir would follow such a link and make directories outside the target.
 */
function makeDirectories(target, dir) {
  const parts = path.relative(target, dir).split(path.sep).filter(Boolean);
  for (let i = 1; i <= parts.length; i += 1) {
    const level = path.join(target, ...parts.slice(0, i));
    if (kindAt(level) === 'none') {
      try {
        fs.mkdirSync(level);
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
    }
    if (kindAt(level) !== 'dir') return level;
  }
  return undefined;
}

/** Whether `dir`, resolved through every link, is the target or inside it. */
function insideTarget(realTarget, dir) {
  const real = fs.realpathSync.native(dir);
  const relative = path.relative(realTarget, real);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

/**
 * Copies the assets into target, renamed and named. Writes nothing when the preflight finds a
 * problem, or when a destination exists and overwrite is false; returns what it found instead.
 * The preflight is a check, not a lock, so each write re-checks: a directory that now
 * resolves outside the target stops the copy, a destination that is now anything but a
 * regular file stops it (in either mode: --overwrite replaces regular files only), and
 * without overwrite a regular file that has appeared since is left alone and reported as a
 * clash. Each file is published once, in its final form: with `pnpmVersion`, package.json
 * already carries it as `packageManager`; without (--no-install), it keeps the template's pin.
 * `beforeWrite` is a seam for tests, called once before each publish.
 */
function copyAssets(target, name, overwrite, { beforeWrite = () => {}, pnpmVersion } = {}) {
  const files = listAssets().map((rel) => [rel, path.join(target, ...destination(rel).split('/'))]);
  const { problems, clashes } = preflight(target, files);
  if (problems.length > 0) return { problems, clashes: [] };
  if (clashes.length > 0 && !overwrite) return { problems: [], clashes };
  const realTarget = fs.realpathSync.native(target);
  let written = 0;
  for (const [rel, to] of files) {
    beforeWrite(to);
    const blocked = makeDirectories(target, path.dirname(to));
    if (blocked !== undefined) {
      return { problems: [`${blocked} is no longer a directory (it resolves outside the target or isn't one); stopped`], clashes: [], written };
    }
    if (!insideTarget(realTarget, path.dirname(to))) {
      return { problems: [`${path.dirname(to)} resolves outside ${target}; stopped`], clashes: [], written };
    }
    const named = withName(fs.readFileSync(path.join(ASSETS, ...rel.split('/')), 'utf8'), name);
    const text = rel === 'package.json' && pnpmVersion !== undefined ? withPackageManager(named, pnpmVersion) : named;
    const notRegular = { problems: [`${to} exists and is not a regular file; stopped`], clashes: [], written };
    if (overwrite) {
      const existing = fs.lstatSync(to, { throwIfNoEntry: false });
      if (existing !== undefined && !existing.isFile()) return notRegular;
      writeReplacing(to, text, existing);
    } else {
      try {
        writeNew(to, text);
      } catch (error) {
        // A clash is reported as one only when its staged copy is gone; a .tmp left behind
        // surfaces as the error, with tempFile and cleanupError on it.
        if (error.code !== 'EEXIST' || error.cleanupError !== undefined) throw error;
        return kindAt(to) === 'file' ? { problems: [], clashes: [to], written } : notRegular;
      }
    }
    written += 1;
  }
  return { problems: [], clashes: [], written };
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
  const requested = path.resolve(options.target);
  if (!ensureDirectory(requested)) {
    process.stderr.write(`bootstrap: ${requested} is not a directory and can't be made one\n`);
    return 1;
  }
  // Resolved once: a target given as a link (a deployment's `current`) may move mid-run, and
  // the checks, the copy, `git init` and every pnpm step must all act on the directory it
  // named at the start. Messages keep the spelling that was asked for. The JS realpath, not
  // .native: .native turns a mapped drive into its UNC path, and cmd (which runs pnpm's
  // scripts) refuses a UNC working directory and runs in C:\Windows instead. Both resolve
  // links; the containment check compares .native forms on both sides.
  const target = fs.realpathSync(requested);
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
  // package.json is published once, already carrying the pnpm that runs this (CI's
  // pnpm/action-setup reads it); with --no-install it keeps the template's pin.
  const { problems, clashes, written } = copyAssets(target, options.name, options.overwrite, {
    pnpmVersion: pnpm?.version,
  });
  // The preflight stops before any write; a re-check during the copy stops after some.
  const sofar = written === undefined || written === 0 ? 'nothing was written' : `${written} files were written before it stopped`;
  if (problems.length > 0) {
    process.stderr.write(`bootstrap: ${sofar}:\n  ${problems.join('\n  ')}\n`);
    return 1;
  }
  if (clashes.length > 0) {
    process.stderr.write(
      `bootstrap: these exist already and were left alone; ${sofar} (--overwrite replaces them):\n  ${clashes.join('\n  ')}\n`,
    );
    return 1;
  }
  process.stdout.write(`bootstrap: copied ${written} files into ${requested}\n`);
  if (pnpm === undefined) return 0;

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
