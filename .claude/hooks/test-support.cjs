// Test support for the shell guard's suites (git-policy.test.cjs, worker-policy.test.cjs): one
// fake project and one hook runner, so every suite sends the input the harness sends. Not a test
// file itself; node --test runs it only through the suites that require it.
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// What guard-git.sh runs, and what that requires.
const HOOKS = ['guard-git.sh', 'git-policy.cjs', 'gh-policy.cjs', 'designer-policy.cjs', 'worker-policy.cjs', 'territory.cjs'];
// The render script's parser, which the designer's fence reads its arguments with.
const ARGS = path.join(__dirname, '..', 'skills', 'design-preview', 'args.cjs');

/**
 * Makes a fake project in the temp folder: the hooks under .claude/hooks and, unless `parser` is
 * false, the render script's parser under .claude/skills/design-preview. Removed by `after`.
 * @param after - registers the cleanup: `test.after`, or `(fn) => t.after(fn)` inside a test
 *   (t.after needs its `this`)
 * @param options - `prefix` for the folder name; `parser: false` leaves the parser out
 * @returns the project's root
 */
function makeProject(after, { prefix = 'guard-test-', parser = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.claude', 'hooks'), { recursive: true });
  HOOKS.forEach((f) => fs.copyFileSync(path.join(__dirname, f), path.join(root, '.claude', 'hooks', f)));
  if (parser) {
    fs.mkdirSync(path.join(root, '.claude', 'skills', 'design-preview'), { recursive: true });
    fs.copyFileSync(ARGS, path.join(root, '.claude', 'skills', 'design-preview', 'args.cjs'));
  }
  return root;
}

/**
 * The hook input the harness sends for one tool call.
 * @param who - an agent type, or 'main' for the main session (no agent fields)
 * @param command - the command, as tool_input.command
 * @param options - `tool` (default Bash), `cwd`, `id` (the agent_id; null for a session started
 *   with --agent, which carries agent_type alone)
 */
function hookInput(who, command, { tool = 'Bash', cwd, id = `a-${who}` } = {}) {
  const input = { session_id: 's', hook_event_name: 'PreToolUse', tool_name: tool, tool_input: { command }, cwd };
  if (who !== 'main') Object.assign(input, { agent_type: who }, id ? { agent_id: id } : {});
  return input;
}

/**
 * Runs the guard on one input, from the project at `root`, as the harness would.
 * @param options - `through: 'bash'` runs guard-git.sh, else git-policy.cjs directly
 * @returns spawnSync's result: status, stdout, stderr
 */
function runHook(root, input, { through = 'node' } = {}) {
  const [cmd, args] = through === 'bash'
    ? ['bash', [path.join(root, '.claude', 'hooks', 'guard-git.sh')]]
    : ['node', [path.join(root, '.claude', 'hooks', 'git-policy.cjs')]];
  return spawnSync(cmd, args, { input: JSON.stringify(input), env: { ...process.env, CLAUDE_PROJECT_DIR: root }, encoding: 'utf8' });
}

/** hookInput and runHook in one: `who` runs `command` in the project at `root` (cwd defaults to it). */
const ask = (root, who, command, options = {}) => runHook(root, hookInput(who, command, { cwd: root, ...options }), options);

module.exports = { HOOKS, ARGS, makeProject, hookInput, runHook, ask };
