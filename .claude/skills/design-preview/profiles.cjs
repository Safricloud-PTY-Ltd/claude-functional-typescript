// Where render.cjs keeps the throwaway browser profiles it makes, and how it clears up the
// ones a run killed outright left behind. Profiles live in a folder of their own under the
// temp folder, one per user, and each carries a marker naming the processes that use it.
// The sweep looks only in that folder, and removes only a profile with that marker, an hour
// old, whose processes are all gone. Nothing else in the temp folder is ever touched.
'use strict';

const fs = require('node:fs');
const path = require('node:path');

// Not `design-preview-...`: an older render.cjs swept every hour-old `design-preview-*` entry in
// the temp folder, and a copy of it still running somewhere must not take this folder too.
const ROOT_NAME = 'design-preview.profiles';
const PROFILE_PREFIX = 'profile-';
const MARKER = '.design-preview-profile';

// A private folder of this user's under tmp, named `name`. On POSIX, where /tmp is shared,
// the name carries the user id and the folder's owner and mode are checked. On Windows the
// temp folder is the user's own (%TEMP%); one pointed at a shared folder isn't defended
// against. render.cjs keeps two: the profiles here, and its shots when there's no
// node_modules to put them in.
const privatePath = (tmp, name) => {
  const uid = process.getuid?.();
  return path.join(tmp, uid === undefined ? name : `${name}-${uid}`);
};
const rootPath = (tmp) => privatePath(tmp, ROOT_NAME);

// Makes the private folder if it isn't there, and returns it; undefined when the name is
// taken by something that isn't a folder of ours alone (a file, a symlink, another user's
// folder, or one others may read or write), so the caller works without it rather than in it.
const privateFolder = (tmp, name) => {
  const root = privatePath(tmp, name);
  try {
    fs.mkdirSync(root, { mode: 0o700 });
  } catch (error) {
    if (error.code !== 'EEXIST') return undefined;
  }
  let stat;
  try {
    stat = fs.lstatSync(root);
  } catch {
    return undefined;
  }
  if (!stat.isDirectory()) return undefined;
  const uid = process.getuid?.();
  if (uid !== undefined && (stat.uid !== uid || (stat.mode & 0o077) !== 0)) return undefined;
  return root;
};
const profileRoot = (tmp) => privateFolder(tmp, ROOT_NAME);

const writeMarker = (profile, pids) => fs.writeFileSync(path.join(profile, MARKER), JSON.stringify(pids));

// A fresh profile in root, marked with this process's id.
const makeProfile = (root) => {
  const profile = fs.mkdtempSync(path.join(root, PROFILE_PREFIX));
  writeMarker(profile, { node: process.pid });
  return profile;
};

// Adds the browser's process id to the profile's marker.
const markBrowser = (profile, browserPid) => writeMarker(profile, { node: process.pid, browser: browserPid });

// Whether a process exists (one we may not signal counts). Only a whole number above 0 is
// asked about: process.kill(0) or a negative pid would reach a whole process group.
const isAlive = (pid) => {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
};

// The marker's process ids and age, or undefined when there is no readable marker.
const readMarker = (profile, now) => {
  try {
    const file = path.join(profile, MARKER);
    const pids = JSON.parse(fs.readFileSync(file, 'utf8'));
    const ids = [pids.node, pids.browser].filter((pid) => pid !== undefined);
    if (ids.length === 0 || !ids.every((pid) => Number.isSafeInteger(pid) && pid > 0)) return undefined;
    return { ids, age: now - fs.statSync(file).mtimeMs };
  } catch {
    return undefined;
  }
};

// Removes the profiles in root that a run killed outright left: marked, older than maxAgeMs,
// and with every marked process gone. Best effort; returns how many went. alive is for tests.
const sweepProfiles = (root, now, maxAgeMs, alive = isAlive) => {
  let names;
  try {
    names = fs.readdirSync(root);
  } catch {
    return 0;
  }
  const stale = names.filter((name) => {
    if (!name.startsWith(PROFILE_PREFIX)) return false;
    const marker = readMarker(path.join(root, name), now);
    return marker !== undefined && marker.age > maxAgeMs && !marker.ids.some(alive);
  });
  return stale.filter((name) => {
    try {
      fs.rmSync(path.join(root, name), { recursive: true, force: true });
      return true;
    } catch {
      return false;
    }
  }).length;
};

module.exports = { isAlive, privatePath, privateFolder, rootPath, profileRoot, makeProfile, markBrowser, sweepProfiles, PROFILE_PREFIX, MARKER };
