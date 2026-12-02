// Tests for bootstrap.cjs and toolchain.json: argument parsing, the copy, the install commands,
// the git rule, and that the toolchain list covers what the asset configs import and run.
// Run: node --test .claude/skills/project-scaffold/bootstrap.test.cjs
//
// Nothing here installs a package or touches the network; what an install then does was
// measured in a scratch project (see SKILL.md, Versions).
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const bootstrap = require('./bootstrap.cjs');

const ASSETS = path.join(__dirname, 'assets');
const toolchain = JSON.parse(fs.readFileSync(path.join(__dirname, 'toolchain.json'), 'utf8'));
const devNames = toolchain.devDependencies.map(bootstrap.packageName);

const SCRIPT = path.join(__dirname, 'bootstrap.cjs');

/** Runs bootstrap.cjs as a child process with these arguments. */
const runBootstrap = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });

// The git tests' prerequisite is git itself, decided without gitState, so a gitState that
// wrongly refuses a plain directory fails them instead of skipping them.
const gitMissing = spawnSync('git', ['--version']).status !== 0;

// An environment in which git's repository discovery stops at dir's parent, so dir is
// outside any repository even when the temp directory sits inside one.
const isolated = (dir, extra = {}) => ({
  ...process.env,
  GIT_CEILING_DIRECTORIES: path.dirname(fs.realpathSync.native(dir)),
  ...extra,
});

const tempDir = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bootstrap-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const filesUnder = (dir) =>
  fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name));

test('parseArgs takes a name, a target and the three flags', () => {
  assert.deepEqual(bootstrap.parseArgs(['--name', 'my-proj']).options, {
    name: 'my-proj',
    target: '.',
    lefthook: true,
    install: true,
    overwrite: false,
  });
  const all = ['--name', 'a.b_c-1', '--target', 'x y', '--no-lefthook', '--no-install', '--overwrite'];
  assert.deepEqual(bootstrap.parseArgs(all).options, {
    name: 'a.b_c-1',
    target: 'x y',
    lefthook: false,
    install: false,
    overwrite: true,
  });
});

test('parseArgs refuses a missing or unsafe name, a missing value and an unknown argument', () => {
  for (const argv of [
    [],
    ['--target', 'x'],
    ['--name'],
    ['--name', '--no-install'],
    ['--name', 'My-Proj'],
    ['--name', 'a;b'],
    ['--name', 'a b'],
    ['--name', '-a'],
    ['--name', '@scope/a'],
    ['--name', 'ok', '--force'],
    ['--name', 'ok', 'extra'],
  ]) {
    assert.equal(typeof bootstrap.parseArgs(argv).error, 'string', argv.join(' '));
  }
});

test('listAssets lists every asset file, relative, with forward slashes, sorted', () => {
  const files = bootstrap.listAssets();
  assert.deepEqual(files, files.toSorted());
  for (const rel of ['gitignore', 'gitattributes', 'package.json', 'packages/shared/src/index.ts']) {
    assert.ok(files.includes(rel), rel);
  }
  for (const rel of files) {
    assert.ok(!rel.includes('\\') && !path.isAbsolute(rel), rel);
    assert.ok(fs.statSync(path.join(ASSETS, rel)).isFile(), rel);
  }
  assert.equal(files.length, filesUnder(ASSETS).length);
});

test('destination dots the two top-level dotfiles and nothing else', () => {
  assert.equal(bootstrap.destination('gitignore'), '.gitignore');
  assert.equal(bootstrap.destination('gitattributes'), '.gitattributes');
  assert.equal(bootstrap.destination('packages/app/gitignore'), 'packages/app/gitignore');
  assert.equal(bootstrap.destination('package.json'), 'package.json');
  assert.equal(bootstrap.destination('constructor'), 'constructor');
});

test('withName replaces every placeholder', () => {
  assert.equal(bootstrap.withName('<project-name> @<project-name>/app', 'p'), 'p @p/app');
});

test('withPackageManager sets the field and refuses a manifest without one', () => {
  const text = '{\n  "name": "p",\n  "packageManager": "pnpm@11.25.0",\n  "type": "module"\n}\n';
  assert.equal(
    bootstrap.withPackageManager(text, '11.24.0'),
    text.replace('pnpm@11.25.0', 'pnpm@11.24.0'),
  );
  assert.throws(() => bootstrap.withPackageManager('{}', '11.24.0'));
});

test('packageName strips the version from plain and scoped specs', () => {
  assert.equal(bootstrap.packageName('typescript@6'), 'typescript');
  assert.equal(bootstrap.packageName('@types/node@^24'), '@types/node');
  assert.equal(bootstrap.packageName('@eslint/js'), '@eslint/js');
  assert.equal(bootstrap.packageName('knip'), 'knip');
});

test('installCommands installs the root list, each package, and the hooks unless told not to', () => {
  const commands = bootstrap.installCommands(toolchain, 'p', true);
  assert.deepEqual(commands[0], ['pnpm', ['add', '-Dw', ...toolchain.devDependencies]]);
  assert.deepEqual(commands.slice(1, -1), [
    ['pnpm', ['--filter', '@p/shared', 'add', ...toolchain.packages.shared]],
    ['pnpm', ['--filter', '@p/app', 'add', ...toolchain.packages.app]],
  ]);
  assert.deepEqual(commands.at(-1), ['pnpm', ['exec', 'lefthook', 'install']]);

  const without = bootstrap.installCommands(toolchain, 'p', false);
  assert.equal(without.length, commands.length - 1);
  assert.ok(!without.flat(2).some((arg) => bootstrap.packageName(arg) === 'lefthook'));
});

test('installCommands leaves lefthook out by name, whatever its range', () => {
  const ranged = { ...toolchain, devDependencies: ['vitest', 'lefthook@^2'] };
  assert.deepEqual(bootstrap.installCommands(ranged, 'p', false)[0], ['pnpm', ['add', '-Dw', 'vitest']]);
});

test('toolchain.json names a package for every package the root configs import', () => {
  const configs = ['eslint.config.js', 'vitest.config.ts', 'packages/shared/vitest.config.ts', 'packages/app/vitest.config.ts'];
  for (const config of configs) {
    const text = fs.readFileSync(path.join(ASSETS, config), 'utf8');
    // Import statements only: a comment may quote one.
    for (const [, spec] of text.matchAll(/^import [^;]*? from '([^.'][^']*)';/gm)) {
      if (spec.startsWith('node:')) continue;
      const name = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0];
      assert.ok(devNames.includes(name), `${config} imports ${spec}`);
    }
  }
  const stryker = JSON.parse(fs.readFileSync(path.join(ASSETS, 'stryker.config.json'), 'utf8'));
  for (const plugin of stryker.plugins) assert.ok(devNames.includes(plugin), plugin);
});

test('toolchain.json names a package for every binary the root scripts run', () => {
  const binaries = {
    tsgo: '@typescript/native-preview',
    tsc: 'typescript',
    eslint: 'eslint',
    prettier: 'prettier',
    vitest: 'vitest',
    depcruise: 'dependency-cruiser',
    knip: 'knip',
    stryker: '@stryker-mutator/core',
  };
  const { scripts } = JSON.parse(fs.readFileSync(path.join(ASSETS, 'package.json'), 'utf8'));
  const run = Object.values(scripts).join(' && ');
  for (const [binary, pkg] of Object.entries(binaries)) {
    if (new RegExp(`(^|[&|] *)${binary} `).test(run)) assert.ok(devNames.includes(pkg), binary);
  }
  assert.ok(devNames.includes(toolchain.gitHooks));
  assert.ok(fs.existsSync(path.join(ASSETS, `${toolchain.gitHooks}.yml`)));
});

test('toolchain.json gives each asset package the runtime packages its sources import', () => {
  for (const pkg of Object.keys(toolchain.packages)) {
    assert.ok(fs.existsSync(path.join(ASSETS, 'packages', pkg, 'package.json')), pkg);
  }
  const src = path.join(ASSETS, 'packages', 'shared', 'src');
  for (const file of filesUnder(src).filter((f) => /\.tsx?$/.test(f) && !/\.test(-d)?\.tsx?$/.test(f) && !f.includes('test-support'))) {
    for (const [, spec] of fs.readFileSync(file, 'utf8').matchAll(/from '([^.'#][^']*)'/g)) {
      assert.ok(toolchain.packages.shared.includes(spec), `${path.relative(ASSETS, file)} imports ${spec}`);
    }
  }
});

test('copyAssets writes every asset renamed and named, and refuses clashes unless told to overwrite', (t) => {
  const dir = tempDir(t);
  const { written } = bootstrap.copyAssets(dir, 'demo', false);
  assert.equal(written, bootstrap.listAssets().length);
  assert.ok(fs.existsSync(path.join(dir, '.gitignore')) && !fs.existsSync(path.join(dir, 'gitignore')));
  assert.ok(fs.existsSync(path.join(dir, '.gitattributes')));
  for (const file of filesUnder(dir)) {
    assert.ok(!fs.readFileSync(file, 'utf8').includes('<project-name>'), file);
  }
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'packages/app/package.json'), 'utf8')).name, '@demo/app');
  const asset = fs.readFileSync(path.join(ASSETS, 'tsconfig.json'));
  assert.ok(fs.readFileSync(path.join(dir, 'tsconfig.json')).equals(asset), 'bytes kept');

  const manifest = path.join(dir, 'package.json');
  fs.writeFileSync(manifest, 'mine');
  assert.equal(bootstrap.copyAssets(dir, 'demo', false).clashes.length, written);
  assert.equal(fs.readFileSync(manifest, 'utf8'), 'mine');
  assert.equal(bootstrap.copyAssets(dir, 'demo', true).written, written);
  assert.notEqual(fs.readFileSync(manifest, 'utf8'), 'mine');
});

test('copyAssets writes nothing when a path is in the way, with or without overwrite', (t) => {
  for (const overwrite of [false, true]) {
    const dir = tempDir(t);
    // A regular file where packages/ must be a directory, and an original that must survive.
    fs.writeFileSync(path.join(dir, 'packages'), 'a file, not a directory');
    fs.writeFileSync(path.join(dir, 'tsconfig.json'), 'original');
    const result = bootstrap.copyAssets(dir, 'demo', overwrite);
    assert.deepEqual(result.problems, [`${path.join(dir, 'packages')} is not a directory`], `overwrite ${overwrite}`);
    assert.equal(result.written, undefined);
    assert.equal(fs.readFileSync(path.join(dir, 'tsconfig.json'), 'utf8'), 'original');
    assert.equal(fs.readFileSync(path.join(dir, 'packages'), 'utf8'), 'a file, not a directory');
    assert.deepEqual(fs.readdirSync(dir).toSorted(), ['packages', 'tsconfig.json']);
  }
});

test('copyAssets reports each blocked path once and still checks every other destination', (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, 'packages'), 'a file, not a directory');
  fs.mkdirSync(path.join(dir, 'package.json'));
  fs.writeFileSync(path.join(dir, 'tsconfig.json'), 'original');
  const result = bootstrap.copyAssets(dir, 'demo', true);
  assert.deepEqual(result.problems.toSorted(), [
    `${path.join(dir, 'package.json')} exists and is not a regular file`,
    `${path.join(dir, 'packages')} is not a directory`,
  ]);
  assert.equal(fs.readFileSync(path.join(dir, 'tsconfig.json'), 'utf8'), 'original');
});

test('copyAssets with overwrite replaces a hard-linked destination without touching its other name', (t) => {
  const outside = tempDir(t);
  const dir = tempDir(t);
  const backup = path.join(outside, 'package.json.backup');
  const original = '{ "name": "mine", "keep": "these bytes" }\n';
  fs.writeFileSync(backup, original);
  fs.linkSync(backup, path.join(dir, 'package.json'));
  assert.equal(fs.statSync(backup).nlink, 2);
  const result = bootstrap.copyAssets(dir, 'demo', true);
  assert.equal(result.written, bootstrap.listAssets().length);
  assert.equal(fs.readFileSync(backup, 'utf8'), original);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).name, 'demo');
  assert.equal(fs.statSync(backup).nlink, 1);
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name.endsWith('.tmp')), []);
});

test('copyAssets without overwrite leaves a file that appears after the preflight alone', (t) => {
  const dir = tempDir(t);
  const late = path.join(dir, 'tsconfig.json');
  const original = '{ "late": "these bytes" }\n';
  // The seam runs after the preflight, before each write: the file appears in between.
  const result = bootstrap.copyAssets(dir, 'demo', false, {
    beforeWrite: (to) => {
      if (to === late) fs.writeFileSync(late, original);
    },
  });
  assert.equal(fs.readFileSync(late, 'utf8'), original);
  assert.deepEqual(result.clashes, [late]);
  assert.ok(result.written >= 0 && result.written < bootstrap.listAssets().length);
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name.endsWith('.tmp')), []);
});

test('copyAssets writes nothing through a directory that became a link out of the target', (t) => {
  const outside = tempDir(t);
  const dir = tempDir(t);
  // packages/ is made into a junction to another directory after the preflight passed.
  const result = bootstrap.copyAssets(dir, 'demo', true, {
    beforeWrite: (to) => {
      const packages = path.join(dir, 'packages');
      if (to.startsWith(packages) && !fs.existsSync(packages)) fs.symlinkSync(outside, packages, 'junction');
    },
  });
  assert.deepEqual(fs.readdirSync(outside), []);
  assert.match(result.problems.join('\n'), /resolves outside/);
});

// Preloaded into the script's process: logs every file a write call puts in place in the
// target, so a test counts real publications, main's included, not loop iterations.
const RECORDER = `'use strict';
const fs = require('node:fs');
const log = process.env.PUBLISH_LOG;
const target = process.env.PUBLISH_TARGET;
for (const [name, at] of [['linkSync', 1], ['copyFileSync', 1], ['renameSync', 1], ['writeFileSync', 0]]) {
  const real = fs[name];
  fs[name] = function (...args) {
    const result = real.apply(this, args);
    if (typeof args[at] === 'string' && args[at].startsWith(target)) fs.appendFileSync(log, args[at] + '\\n');
    return result;
  };
}
`;

// A pnpm for full runs, in node so one body serves sh and cmd. --version prints 11.24.0; any
// other call writes a marker file into its cwd, and the first such call, when FAKE_RETARGET
// names a link, points that link at FAKE_RETARGET_TO (a deployment's `current` moving).
const FAKE_PNPM = `'use strict';
const fs = require('node:fs');
const path = require('node:path');
if (process.argv[2] === '--version') {
  console.log('11.24.0');
} else {
  fs.writeFileSync(path.join(process.cwd(), 'pnpm-ran-here-' + process.hrtime.bigint()), '');
  const link = process.env.FAKE_RETARGET;
  const flag = link && link + '.moved';
  if (link && !fs.existsSync(flag)) {
    fs.rmSync(link, { recursive: false, force: true });
    fs.symlinkSync(process.env.FAKE_RETARGET_TO, link, 'junction');
    fs.writeFileSync(flag, '');
  }
}
`;

/** Runs the whole script with the fake pnpm first on PATH and the recorder preloaded. */
const runFull = (t, dir, args, extraEnv = {}) => {
  const work = tempDir(t);
  const fakes = path.join(work, 'fakes');
  fs.mkdirSync(fakes);
  fs.writeFileSync(path.join(fakes, 'fake-pnpm.cjs'), FAKE_PNPM);
  fs.writeFileSync(path.join(fakes, 'pnpm'), '#!/bin/sh\nexec node "$(dirname "$0")/fake-pnpm.cjs" "$@"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(fakes, 'pnpm.cmd'), '@node "%~dp0fake-pnpm.cjs" %*\r\n');
  const recorder = path.join(work, 'recorder.cjs');
  fs.writeFileSync(recorder, RECORDER);
  const log = path.join(work, 'publishes.log');
  fs.writeFileSync(log, '');
  const pathKey = Object.keys(process.env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH';
  const env = {
    ...process.env,
    [pathKey]: `${fakes}${path.delimiter}${process.env[pathKey]}`,
    GIT_CEILING_DIRECTORIES: path.dirname(fs.realpathSync.native(dir)),
    PUBLISH_LOG: log,
    // Writes land on the path main resolves (the JS realpath, which keeps a drive letter and
    // an 8.3 short name), so the recorder watches that spelling.
    PUBLISH_TARGET: fs.realpathSync(dir),
    ...extraEnv,
  };
  const run = spawnSync(process.execPath, ['--require', recorder, SCRIPT, ...args], { env, encoding: 'utf8' });
  const published = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean);
  return { run, published };
};

for (const overwrite of [false, true]) {
  test(`a full run publishes every file exactly once${overwrite ? ' with --overwrite over an existing manifest' : ''}`, { skip: gitMissing && 'git is not on PATH' }, (t) => {
    const dir = tempDir(t);
    const target = path.join(dir, 'project');
    if (overwrite) {
      fs.mkdirSync(target);
      fs.writeFileSync(path.join(target, 'package.json'), '{ "name": "old" }\n');
    }
    const args = ['--name', 'demo', '--target', target, '--no-lefthook', ...(overwrite ? ['--overwrite'] : [])];
    const { run, published } = runFull(t, dir, args);
    assert.equal(run.status, 0, run.stderr);
    const counts = Map.groupBy(published, (file) => file);
    assert.equal(counts.size, bootstrap.listAssets().length);
    assert.deepEqual([...counts].filter(([, times]) => times.length !== 1), []);
    const manifest = JSON.parse(fs.readFileSync(path.join(target, 'package.json'), 'utf8'));
    assert.equal(manifest.packageManager, 'pnpm@11.24.0');
    assert.equal(manifest.name, 'demo');
  });
}

test('a full run keeps working in the directory its target link named, if the link moves', { skip: gitMissing && 'git is not on PATH' }, (t) => {
  const dir = tempDir(t);
  const first = path.join(dir, 'first');
  const second = path.join(dir, 'second');
  fs.mkdirSync(first);
  fs.mkdirSync(second);
  const current = path.join(dir, 'current');
  fs.symlinkSync(first, current, 'junction');
  // The fake pnpm moves `current` to second/ during the first install step.
  const { run } = runFull(t, dir, ['--name', 'demo', '--target', current, '--no-lefthook'], {
    FAKE_RETARGET: current,
    FAKE_RETARGET_TO: second,
  });
  assert.equal(run.status, 0, run.stderr);
  assert.ok(fs.existsSync(path.join(first, 'package.json')) && fs.existsSync(path.join(first, '.git')));
  const ran = (where) => fs.readdirSync(where).filter((name) => name.startsWith('pnpm-ran-here-'));
  assert.equal(ran(first).length, 3, 'every pnpm step ran in first/');
  assert.deepEqual(ran(second), [], 'no pnpm step followed the moved link');
});

// Publication counts are the full-run test's job; this one checks the seam and the manifest.
test('copyAssets visits each file once and writes package.json with the given pnpm', (t) => {
  for (const overwrite of [false, true]) {
    const dir = tempDir(t);
    const publishes = new Map();
    const result = bootstrap.copyAssets(dir, 'demo', overwrite, {
      pnpmVersion: '11.24.0',
      beforeWrite: (to) => publishes.set(to, (publishes.get(to) ?? 0) + 1),
    });
    assert.equal(result.written, bootstrap.listAssets().length);
    assert.equal(publishes.size, bootstrap.listAssets().length);
    assert.deepEqual([...new Set(publishes.values())], [1], `overwrite ${overwrite}`);
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    assert.equal(manifest.packageManager, 'pnpm@11.24.0');
    assert.equal(manifest.name, 'demo');
  }
  // Without a pnpm version (--no-install), the template's pin stays.
  const dir = tempDir(t);
  bootstrap.copyAssets(dir, 'demo', false);
  const template = JSON.parse(fs.readFileSync(path.join(ASSETS, 'package.json'), 'utf8')).packageManager;
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).packageManager, template);
});

test('copyAssets stops on a destination that became a symlink, in either mode', (t) => {
  for (const overwrite of [false, true]) {
    const dir = tempDir(t);
    const outside = tempDir(t);
    const pointee = path.join(outside, 'kept.json');
    fs.writeFileSync(pointee, 'outside');
    const late = path.join(dir, 'tsconfig.json');
    // Windows refuses a file symlink without a privilege; a junction is the same kind of
    // non-regular entry and needs none.
    const link = () =>
      process.platform === 'win32' ? fs.symlinkSync(outside, late, 'junction') : fs.symlinkSync(pointee, late, 'file');
    const result = bootstrap.copyAssets(dir, 'demo', overwrite, {
      beforeWrite: (to) => {
        if (to === late) link();
      },
    });
    assert.match(result.problems.join('\n'), /tsconfig\.json exists and is not a regular file/, `overwrite ${overwrite}`);
    assert.ok(fs.lstatSync(late).isSymbolicLink(), `overwrite ${overwrite}: the link was replaced`);
    assert.equal(fs.readFileSync(pointee, 'utf8'), 'outside');
    assert.ok(result.written < bootstrap.listAssets().length);
  }
});

test('copyAssets removes its temp file when staging fails, and keeps the error', (t) => {
  const dir = tempDir(t);
  const real = fs.fchmodSync;
  // Fail every staged file's chmod, as a full disk would fail the write.
  fs.fchmodSync = () => {
    throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
  };
  t.after(() => {
    fs.fchmodSync = real;
  });
  fs.writeFileSync(path.join(dir, 'package.json'), 'existing');
  assert.throws(() => bootstrap.copyAssets(dir, 'demo', true), { code: 'ENOSPC' });
  fs.fchmodSync = real;
  assert.deepEqual(filesUnder(dir).filter((file) => file.endsWith('.tmp')), []);

  // The same when closing the staged file fails, after a write that worked.
  const closeDir = tempDir(t);
  const realClose = fs.closeSync;
  fs.closeSync = () => {
    throw Object.assign(new Error('i/o error'), { code: 'EIO' });
  };
  t.after(() => {
    fs.closeSync = realClose;
  });
  assert.throws(() => bootstrap.copyAssets(closeDir, 'demo', false), { code: 'EIO' });
  fs.closeSync = realClose;
  assert.deepEqual(filesUnder(closeDir).filter((file) => file.endsWith('.tmp')), []);
});

test('copyAssets reports a late file whose staged copy can\'t be removed as an error, not a clash', (t) => {
  const dir = tempDir(t);
  const realRm = fs.rmSync;
  t.after(() => {
    fs.rmSync = realRm;
  });
  const late = path.join(dir, 'tsconfig.json');
  // Only the late file's staged copy can't be removed; every other file publishes normally.
  fs.rmSync = (at, ...rest) => {
    const name = path.basename(String(at));
    if (name.startsWith('.tsconfig.json.') && name.endsWith('.tmp')) {
      throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    }
    return realRm(at, ...rest);
  };
  let thrown;
  try {
    bootstrap.copyAssets(dir, 'demo', false, {
      beforeWrite: (to) => {
        if (to === late) fs.writeFileSync(late, 'late');
      },
    });
  } catch (error) {
    thrown = error;
  }
  fs.rmSync = realRm;
  assert.equal(thrown?.code, 'EEXIST');
  assert.match(thrown.tempFile, /\.tmp$/);
  assert.equal(thrown.cleanupError?.code, 'EACCES');
  assert.equal(fs.readFileSync(late, 'utf8'), 'late');
});

test('copyAssets keeps the first error when removing the temp file fails too', (t) => {
  const dir = tempDir(t);
  const realChmod = fs.fchmodSync;
  const realRm = fs.rmSync;
  t.after(() => {
    fs.fchmodSync = realChmod;
    fs.rmSync = realRm;
  });
  fs.writeFileSync(path.join(dir, 'package.json'), 'existing');
  fs.fchmodSync = () => {
    throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
  };
  fs.rmSync = (at, ...rest) => {
    if (String(at).endsWith('.tmp')) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    return realRm(at, ...rest);
  };
  let thrown;
  try {
    bootstrap.copyAssets(dir, 'demo', true);
  } catch (error) {
    thrown = error;
  }
  fs.fchmodSync = realChmod;
  fs.rmSync = realRm;
  assert.equal(thrown?.code, 'ENOSPC');
  assert.match(thrown.tempFile, /\.tmp$/);
  assert.equal(thrown.cleanupError?.code, 'EACCES');
});

for (const [mode, umask] of [
  [0o600, 0o002],
  [0o640, 0o077],
]) {
  test(`copyAssets with overwrite keeps a ${mode.toString(8)} file ${mode.toString(8)} under umask ${umask.toString(8).padStart(3, '0')}`, { skip: process.platform === 'win32' && 'POSIX file modes' }, (t) => {
    const dir = tempDir(t);
    const kept = path.join(dir, 'package.json');
    fs.writeFileSync(kept, 'private');
    fs.chmodSync(kept, mode);
    const previous = process.umask(umask);
    t.after(() => process.umask(previous));
    bootstrap.copyAssets(dir, 'demo', true);
    assert.equal(fs.statSync(kept).mode & 0o777, mode);
    assert.notEqual(fs.readFileSync(kept, 'utf8'), 'private');
  });
}

test('copyAssets refuses a destination that is a directory, even with overwrite', (t) => {
  const dir = tempDir(t);
  fs.mkdirSync(path.join(dir, 'package.json'));
  const result = bootstrap.copyAssets(dir, 'demo', true);
  assert.deepEqual(result.problems, [`${path.join(dir, 'package.json')} exists and is not a regular file`]);
  assert.deepEqual(fs.readdirSync(dir), ['package.json']);
});

test('checkPnpm takes pnpm 11 or later and refuses older or unreadable versions', () => {
  assert.deepEqual(bootstrap.checkPnpm('11.24.0'), { version: '11.24.0' });
  assert.deepEqual(bootstrap.checkPnpm('12.15.0'), { version: '12.15.0' });
  for (const output of ['10.26.0', '10.16.0', '9.15.9', '', 'v11.0.0', '11.0', 'pnpm 11.24.0']) {
    assert.equal(typeof bootstrap.checkPnpm(output).error, 'string', output);
  }
  assert.match(bootstrap.checkPnpm('10.33.0').error, /too old/);
});

test('gitState inits outside a repository, not at its root, and refuses below its root', { skip: gitMissing && 'git is not on PATH' }, (t) => {
  const dir = tempDir(t);
  const env = isolated(dir);
  assert.deepEqual(bootstrap.gitState(dir, env), { init: true });
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: dir }).status, 0);
  assert.deepEqual(bootstrap.gitState(dir, env), { init: false });
  const below = path.join(dir, 'sub');
  fs.mkdirSync(below);
  assert.match(bootstrap.gitState(below, env).error, /inside the repository/);
  assert.match(bootstrap.gitState(path.join(dir, '.git'), env).error, /work tree/);
});

test('gitState refuses a bare repository, a failing git and a missing git', { skip: gitMissing && 'git is not on PATH' }, (t) => {
  const dir = tempDir(t);
  assert.deepEqual(bootstrap.gitState(dir, isolated(dir)), { init: true });
  const bare = path.join(dir, 'bare');
  fs.mkdirSync(bare);
  assert.equal(spawnSync('git', ['init', '-q', '--bare'], { cwd: bare }).status, 0);
  assert.match(bootstrap.gitState(bare, isolated(dir)).error, /bare repository/);
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo);
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: repo }).status, 0);
  const badConfig = isolated(dir, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.bare', GIT_CONFIG_VALUE_0: 'bogus' });
  assert.match(bootstrap.gitState(repo, badConfig).error, /bad boolean config value/);
  const noGit = isolated(dir, { PATH: path.dirname(process.execPath), Path: path.dirname(process.execPath) });
  assert.match(bootstrap.gitState(dir, noGit).error, /git didn't run/);
  // A GIT_DIR that names nothing is a broken setup, not "outside a repository".
  const missingGitDir = isolated(dir, { GIT_DIR: path.join(dir, 'no-such-git-dir') });
  assert.match(bootstrap.gitState(dir, missingGitDir).error, /not a git repository: /);
});

test('the script takes a target that links to a directory and refuses one below a file', (t) => {
  const dir = tempDir(t);
  const go = runBootstrap;
  const real = path.join(dir, 'real');
  fs.mkdirSync(real);
  const link = path.join(dir, 'link');
  fs.symlinkSync(real, link, 'junction');
  assert.equal(go('--name', 'demo', '--target', link, '--no-install').status, 0);
  assert.ok(fs.existsSync(path.join(real, 'packages', 'shared', 'src', 'index.ts')));
  fs.writeFileSync(path.join(dir, 'file'), 'a file');
  const below = go('--name', 'demo', '--target', path.join(dir, 'file', 'sub'), '--no-install');
  assert.equal(below.status, 1);
  assert.match(below.stderr, /^bootstrap: .* is not a directory and can't be made one\n$/);
  const onFile = go('--name', 'demo', '--target', path.join(dir, 'file'), '--no-install');
  assert.equal(onFile.status, 1);
  assert.match(onFile.stderr, /^bootstrap: .* is not a directory and can't be made one\n$/);
});

test('the script copies only with --no-install, and exits 1 on a clash or a usage error', (t) => {
  const dir = tempDir(t);
  const go = runBootstrap;
  assert.equal(go('--name', 'demo', '--target', dir, '--no-install').status, 0);
  assert.ok(fs.existsSync(path.join(dir, 'packages', 'shared', 'src', 'index.ts')));
  assert.ok(!fs.existsSync(path.join(dir, '.git')) && !fs.existsSync(path.join(dir, 'node_modules')));
  const template = JSON.parse(fs.readFileSync(path.join(ASSETS, 'package.json'), 'utf8')).packageManager;
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).packageManager, template);
  const clash = go('--name', 'demo', '--target', dir, '--no-install');
  assert.equal(clash.status, 1);
  assert.match(clash.stderr, /nothing was written/);
  assert.equal(go('--name', 'Bad Name').status, 1);
});
