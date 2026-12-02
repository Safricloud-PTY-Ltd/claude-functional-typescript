// What the scaffold ships, as this checkout's git index records it, and what it must never ship.
// Shared by the install smoke test's scripts. PAYLOAD mirrors bin/cli.mjs on purpose: the smoke
// test compares an installed tree with it file for file, so if the two drift it fails by name.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** The paths bin/cli.mjs copies into a project, relative to the package root. */
export const PAYLOAD = ['CLAUDE.md', '.claude'];

/**
 * Lists tracked files under the given paths with the mode git records for each.
 *
 * @param root - The checkout to ask.
 * @param paths - Pathspecs relative to `root`.
 * @returns Slash-separated path to git mode (`100644`, `100755`, `120000`).
 * @remarks Runs git. Untracked files are absent, which is the point: a clone has none.
 */
export const trackedFiles = (root, paths) =>
  new Map(
    execFileSync('git', ['ls-files', '-s', '-z', '--', ...paths], { cwd: root, encoding: 'utf8' })
      .split('\0')
      .filter(Boolean)
      .map((line) => {
        const [meta, path] = line.split('\t');
        return [path, meta.split(' ')[0]];
      }),
  );

/**
 * Lists the paths under .claude/ that this repo keeps out of git, from its .gitignore.
 *
 * @param root - The checkout whose .gitignore is read.
 * @returns One entry per ignored .claude/ line, without a trailing slash, marked `dir` when
 * the line names a directory. These are what the installer and the package must leave out.
 * @remarks Reads one file. .gitignore is the source because it is where a new local-only path
 * gets added first; the CLI's EXCLUDED list and package.json's `files` must follow it.
 */
export const localOnly = (root) =>
  readFileSync(join(root, '.gitignore'), 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith('.claude/'))
    .map((line) => ({ path: line.replace(/\/$/, ''), dir: line.endsWith('/') }));

/**
 * Says whether a path is one of the local-only paths or lies beneath one.
 *
 * @param path - Slash-separated, relative to the package root.
 * @param excluded - The result of `localOnly`.
 * @returns True when the path must not ship.
 * @remarks Pure.
 */
export const isLocalOnly = (path, excluded) =>
  excluded.some(({ path: ex }) => path === ex || path.startsWith(`${ex}/`));

/**
 * Says whether a git mode is the executable one.
 *
 * @param mode - A mode as `trackedFiles` returns it.
 * @returns True for `100755`.
 * @remarks Pure.
 */
export const isExecutableMode = (mode) => mode === '100755';
