// Checks a project the installer wrote: exactly the tracked payload, byte for byte, nothing
// local-only, settings.json parsing with every hook it names present, the executable bit kept
// (off Windows), and the installed write guard denying and allowing as it should.
//   node .github/scripts/verify-install.mjs <target>
// Run from the checkout the payload came from. Exits 1 with every failure listed. Reads the
// target and writes nothing in it. Tested by verify-install.test.mjs beside it.
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { PAYLOAD, isExecutableMode, trackedFiles } from './payload.mjs';

/**
 * Lists everything under a directory that the payload could account for.
 *
 * @param dir - Absolute directory.
 * @returns Slash-separated paths relative to `dir`: every entry that isn't a directory (files,
 * and symlinks, which the payload has none of), and every empty directory with a trailing `/`,
 * so an empty leaked `.claude/locks/` still shows.
 */
const walk = (dir) =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .map((entry) => [entry, join(entry.parentPath, entry.name)])
    .filter(([entry, abs]) => !entry.isDirectory() || readdirSync(abs).length === 0)
    .map(([entry, abs]) => {
      const rel = relative(dir, abs).split(sep).join('/');
      return entry.isDirectory() ? `${rel}/` : rel;
    });

/**
 * Compares the installed files with the tracked payload.
 *
 * @returns One line per missing, extra, changed or non-executable file.
 */
const compareTree = (root, target, tracked) => {
  const installed = new Set(walk(target));
  const missing = [...tracked.keys()].filter((path) => !installed.has(path));
  const extra = [...installed].filter((path) => !tracked.has(path));
  const present = [...tracked].filter(([path]) => installed.has(path));
  const changed = present.filter(
    ([path]) => !readFileSync(join(root, path)).equals(readFileSync(join(target, path))),
  );
  const notExecutable =
    process.platform === 'win32'
      ? []
      : present.filter(
          ([path, mode]) =>
            isExecutableMode(mode) && (statSync(join(target, path)).mode & 0o111) === 0,
        );
  return [
    ...missing.map((path) => `not installed: ${path}`),
    ...extra.map((path) => `installed but not in the payload (a leak or a stray): ${path}`),
    ...changed.map(([path]) => `installed with different bytes: ${path}`),
    ...notExecutable.map(([path]) => `executable in git, not once installed: ${path}`),
  ];
};

/**
 * Parses the installed settings.json and checks that every script its hooks run exists.
 *
 * @returns One line per failure.
 */
const checkSettings = (target) => {
  const file = join(target, '.claude', 'settings.json');
  if (!existsSync(file)) return ['no .claude/settings.json installed'];
  const text = readFileSync(file, 'utf8');
  const parsed = (() => {
    try {
      return JSON.parse(text);
    } catch (error) {
      return error;
    }
  })();
  if (parsed instanceof Error) return [`.claude/settings.json does not parse: ${parsed.message}`];
  const scripts = [...text.matchAll(/\$\{CLAUDE_PROJECT_DIR\}\/([^"\\\s]+\.(?:sh|cjs|mjs))/g)].map(
    (m) => m[1],
  );
  if (scripts.length === 0) return ['.claude/settings.json names no hook script'];
  return scripts
    .filter((rel) => !existsSync(join(target, rel)))
    .map((rel) => `settings.json runs ${rel}, which is not installed`);
};

/**
 * Runs the installed write guard as Claude Code would, for one agent and one file.
 *
 * @param hook - How to start it: [command, ...args].
 * @returns The exit status.
 */
const runGuard = (hook, target, agentType, file) =>
  spawnSync(hook[0], hook.slice(1), {
    input: JSON.stringify({
      agent_id: `a-${agentType}`,
      agent_type: agentType,
      tool_input: { file_path: file },
    }),
    env: { ...process.env, CLAUDE_PROJECT_DIR: target },
    encoding: 'utf8',
  }).status;

/**
 * Copies the installed hooks into a new temporary project, each file keeping the installed
 * file's mode, with one probe contract beside them.
 *
 * @param target - The installed project. Read, never written.
 * @returns The temporary project's root, which the caller removes.
 */
const makeProbeProject = (target) => {
  const project = mkdtempSync(join(tmpdir(), 'verify-install-probe-'));
  const from = join(target, '.claude', 'hooks');
  const to = join(project, '.claude', 'hooks');
  cpSync(from, to, { recursive: true });
  readdirSync(from).forEach((name) => chmodSync(join(to, name), statSync(join(from, name)).mode));
  const orders = join(project, 'packages', 'app', 'src', 'orders');
  mkdirSync(orders, { recursive: true });
  writeFileSync(join(orders, 'lineTotal.ts'), 'export {};\n');
  return project;
};

/**
 * Checks that the installed guard refuses a test-writer outside src/ (exit 2) and lets it write
 * a test beside a contract (exit 0), through `bash <hook>` as settings.json starts it and, off
 * Windows, by running the hook itself, which needs the executable bit and the shebang.
 *
 * @returns One line per wrong answer.
 * @remarks Runs the installed hooks from a temporary copy of them, so the target is never
 * written: pointed at a real project, it leaves that project's packages/ and locks alone.
 */
const probeGuard = (target) => {
  const project = makeProbeProject(target);
  const hook = join(project, '.claude', 'hooks', 'guard-writes.sh');
  const orders = join(project, 'packages', 'app', 'src', 'orders');
  const starts = process.platform === 'win32' ? [['bash', hook]] : [['bash', hook], [hook]];
  const cases = [
    ['a test-writer writing README.md', join(project, 'README.md'), 2],
    ['a test-writer writing a test beside its contract', join(orders, 'lineTotal.test.ts'), 0],
  ];
  const failures = starts.flatMap((start) =>
    cases
      .map(([what, file, want]) => [what, want, runGuard(start, project, 'test-writer', file)])
      .filter(([, want, got]) => got !== want)
      .map(
        ([what, want, got]) =>
          `${start.length > 1 ? 'bash guard-writes.sh' : 'guard-writes.sh run directly'}: ${what} exited ${got}, want ${want}`,
      ),
  );
  rmSync(project, { recursive: true, force: true });
  return failures;
};

const target = process.argv[2];
const root = process.cwd();
if (target === undefined || !existsSync(join(target, '.claude'))) {
  console.error(`verify-install: nothing was installed at ${target}: no .claude/ there`);
  process.exit(1);
}
const tracked = trackedFiles(root, PAYLOAD);
const failures = [
  ...compareTree(root, target, tracked),
  ...checkSettings(target),
  ...probeGuard(target),
];
console.log(`verify-install: ${target}, ${tracked.size} payload files expected`);
if (process.platform === 'win32') console.log('  executable bits not checked: Windows has none');
failures.forEach((line) => console.error(`  ${line}`));
if (failures.length > 0) process.exit(1);
console.log(
  '  the payload arrived whole, nothing else did, settings.json parses, the guard answers',
);
