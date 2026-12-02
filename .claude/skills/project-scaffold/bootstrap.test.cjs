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
    for (const [, spec] of text.matchAll(/from '([^.'][^']*)'/g)) {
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

test('gitState inits outside a repository, not at its root, and refuses below its root', (t) => {
  const dir = tempDir(t);
  const outside = bootstrap.gitState(dir);
  if (!outside.init) return t.skip(`${os.tmpdir()} is inside a git repository`);
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: dir }).status, 0);
  assert.deepEqual(bootstrap.gitState(dir), { init: false });
  const below = path.join(dir, 'sub');
  fs.mkdirSync(below);
  assert.match(bootstrap.gitState(below).error, /inside the repository/);
});

test('the script copies only with --no-install, and exits 1 on a clash or a usage error', (t) => {
  const dir = tempDir(t);
  const script = path.join(__dirname, 'bootstrap.cjs');
  const go = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
  assert.equal(go('--name', 'demo', '--target', dir, '--no-install').status, 0);
  assert.ok(fs.existsSync(path.join(dir, 'packages', 'shared', 'src', 'index.ts')));
  assert.ok(!fs.existsSync(path.join(dir, '.git')) && !fs.existsSync(path.join(dir, 'node_modules')));
  const clash = go('--name', 'demo', '--target', dir, '--no-install');
  assert.equal(clash.status, 1);
  assert.match(clash.stderr, /nothing was written/);
  assert.equal(go('--name', 'Bad Name').status, 1);
});
