// Checks what `npm pack` put in the package: every tracked file the installer needs, none of the
// local-only paths, nothing else untracked, and (off Windows) the executable bit on every file git
// marks executable.
//   npm pack --json --pack-destination <dir> > pack.json
//   node .github/scripts/verify-pack.mjs pack.json
// Run from the checkout that was packed. Exits 1 with every failure listed.
import { readFileSync } from 'node:fs';
import { PAYLOAD, isExecutableMode, isLocalOnly, localOnly, trackedFiles } from './payload.mjs';

/** Root files npm packs whatever `files` says. */
const NPM_ALWAYS = /^(package\.json|readme(\.[^/]*)?|licen[cs]e(\.[^/]*)?)$/i;

/**
 * Reads the one package's entry from `npm pack --json` output.
 *
 * @param text - The JSON npm printed. npm 10 and 11 print an array; npm 12 an object keyed by
 * package name.
 * @returns The entry, with `files` of `{ path, mode }`.
 */
const readPack = (text) => {
  const json = JSON.parse(text);
  return Array.isArray(json) ? json[0] : Object.values(json)[0];
};

/**
 * Lists every way the packed file list falls short.
 *
 * @param files - The packed entries, path to mode.
 * @param root - The checkout that was packed.
 * @returns One line per failure; empty when the package is right.
 */
const findFailures = (files, root) => {
  const tracked = trackedFiles(root, [...PAYLOAD, 'bin']);
  const excluded = localOnly(root);
  const missing = [...tracked.keys()].filter((path) => !files.has(path));
  const leaked = [...files.keys()].filter((path) => isLocalOnly(path, excluded));
  const stray = [...files.keys()].filter(
    (path) => !tracked.has(path) && !isLocalOnly(path, excluded) && !NPM_ALWAYS.test(path),
  );
  const notExecutable =
    process.platform === 'win32'
      ? []
      : [...tracked]
          .filter(([path, mode]) => isExecutableMode(mode) && files.has(path))
          .filter(([path]) => (files.get(path) & 0o111) === 0)
          .map(([path]) => `${path} (mode ${files.get(path).toString(8)})`);
  return [
    ...missing.map((path) => `missing from the package: ${path}`),
    ...leaked.map((path) => `local-only path in the package: ${path}`),
    ...stray.map((path) => `untracked file in the package: ${path}`),
    ...notExecutable.map((path) => `executable in git, not in the package: ${path}`),
  ];
};

const pack = readPack(readFileSync(process.argv[2], 'utf8'));
const files = new Map(pack.files.map((f) => [f.path, f.mode]));
const failures = findFailures(files, process.cwd());
console.log(`verify-pack: ${pack.filename}, ${files.size} entries`);
if (process.platform === 'win32')
  console.log('  executable bits not checked: Windows has none to pack');
failures.forEach((line) => console.error(`  ${line}`));
if (failures.length > 0) process.exit(1);
console.log('  every tracked payload and bin file is in it, no local-only path is');
