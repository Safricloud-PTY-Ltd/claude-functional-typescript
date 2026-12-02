// Tests for profiles.cjs: the private profile folder, the marker, and the sweep.
//   node --test .claude/skills/design-preview/profiles.test.cjs
'use strict';
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { isAlive, rootPath, profileRoot, makeProfile, markBrowser, sweepProfiles, PROFILE_PREFIX, MARKER } = require('./profiles.cjs');

const HOUR = 60 * 60 * 1000;
const tempDir = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'profiles-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const age = (target, ms) => {
  const when = new Date(Date.now() - ms);
  fs.utimesSync(target, when, when);
};

describe('profileRoot', () => {
  test('makes a private folder of its own under the temp folder, and finds it again', (t) => {
    const tmp = tempDir(t);
    const root = profileRoot(tmp);
    assert.equal(root, rootPath(tmp));
    assert.ok(fs.statSync(root).isDirectory());
    if (process.platform !== 'win32') assert.equal(fs.statSync(root).mode & 0o077, 0);
    assert.equal(profileRoot(tmp), root);
  });

  test('declines a name taken by a file', (t) => {
    const tmp = tempDir(t);
    fs.writeFileSync(rootPath(tmp), 'not a folder');
    assert.equal(profileRoot(tmp), undefined);
  });

  test('declines a symlink, or a folder others may write to', { skip: process.platform === 'win32' ? 'POSIX only' : false }, (t) => {
    const tmp = tempDir(t);
    const elsewhere = path.join(tmp, 'elsewhere');
    fs.mkdirSync(elsewhere);
    fs.symlinkSync(elsewhere, rootPath(tmp));
    assert.equal(profileRoot(tmp), undefined);
    fs.unlinkSync(rootPath(tmp));
    fs.mkdirSync(rootPath(tmp), { mode: 0o777 });
    fs.chmodSync(rootPath(tmp), 0o777);
    assert.equal(profileRoot(tmp), undefined);
  });

  test('declines a folder of ours that others may only read (0755)', { skip: process.platform === 'win32' ? 'POSIX only' : false }, (t) => {
    const tmp = tempDir(t);
    fs.mkdirSync(rootPath(tmp));
    fs.chmodSync(rootPath(tmp), 0o755);
    assert.equal(profileRoot(tmp), undefined);
    fs.chmodSync(rootPath(tmp), 0o700);
    assert.equal(profileRoot(tmp), rootPath(tmp));
  });
});

describe('makeProfile and markBrowser', () => {
  test('a profile is marked with this process, then with its browser', (t) => {
    const root = profileRoot(tempDir(t));
    const profile = makeProfile(root);
    assert.ok(path.basename(profile).startsWith(PROFILE_PREFIX));
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(profile, MARKER), 'utf8')), { node: process.pid });
    markBrowser(profile, 4242);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(profile, MARKER), 'utf8')), { node: process.pid, browser: 4242 });
  });
});

describe('isAlive', () => {
  test('this process is alive; a pid that is 0, negative or not a whole number is never asked about', () => {
    assert.equal(isAlive(process.pid), true);
    for (const pid of [0, -1, -process.pid, 1.5, NaN, undefined]) assert.equal(isAlive(pid), false, String(pid));
  });
});

describe('sweepProfiles', () => {
  test('removes only marked profiles an hour old whose processes are all gone', (t) => {
    const tmp = tempDir(t);
    const root = profileRoot(tmp);
    const profile = (pids, ms) => {
      const dir = makeProfile(root);
      fs.writeFileSync(path.join(dir, MARKER), JSON.stringify(pids));
      age(path.join(dir, MARKER), ms);
      return path.basename(dir);
    };
    const dead = 999991;
    const live = 999992;
    const gone = profile({ node: dead, browser: dead }, 2 * HOUR);
    const browserLive = profile({ node: dead, browser: live }, 2 * HOUR);
    const fresh = profile({ node: dead, browser: dead }, 60 * 1000);
    const unmarked = path.basename(fs.mkdtempSync(path.join(root, PROFILE_PREFIX)));
    age(path.join(root, unmarked), 2 * HOUR);
    const junk = profile({ node: dead }, 2 * HOUR);
    fs.writeFileSync(path.join(root, junk, MARKER), 'not json');
    age(path.join(root, junk, MARKER), 2 * HOUR);
    fs.mkdirSync(path.join(root, 'notes'));
    age(path.join(root, 'notes'), 2 * HOUR);

    assert.equal(sweepProfiles(root, Date.now(), HOUR, (pid) => pid === live), 1);
    assert.deepEqual(fs.readdirSync(root).sort(), [browserLive, fresh, unmarked, junk, 'notes'].sort());
    assert.ok(!fs.existsSync(path.join(root, gone)));
  });

  test('never looks outside its folder: an old same-prefix entry beside it survives', (t) => {
    const tmp = tempDir(t);
    const root = profileRoot(tmp);
    for (const name of ['design-preview-notes', `design-preview-${PROFILE_PREFIX}x`, 'design-preview-abc123']) {
      fs.mkdirSync(path.join(tmp, name));
      fs.writeFileSync(path.join(tmp, name, MARKER), JSON.stringify({ node: 999991 }));
      age(path.join(tmp, name, MARKER), 2 * HOUR);
      age(path.join(tmp, name), 2 * HOUR);
    }
    fs.writeFileSync(path.join(tmp, 'design-preview-notes.txt'), 'mine');
    age(path.join(tmp, 'design-preview-notes.txt'), 2 * HOUR);
    sweepProfiles(root, Date.now(), HOUR, () => false);
    assert.deepEqual(fs.readdirSync(tmp).sort(),
      [path.basename(root), 'design-preview-abc123', 'design-preview-notes', 'design-preview-notes.txt', `design-preview-${PROFILE_PREFIX}x`].sort());
  });
});
