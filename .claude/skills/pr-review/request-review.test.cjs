// Tests for request-review.sh, run against fake gh, git and codex: nothing reaches GitHub or
// Codex. Each test copies the script into a fresh temp project, runs it from another directory,
// and reads what the fakes were called with. Run from a shell whose `bash` is the one the hooks
// use (Git Bash on Windows):
//   node --test .claude/skills/pr-review/request-review.test.cjs
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const HEAD = 'abc1234def5678abc1234def5678abc1234def56';
// bash spells its own directories as the script does (pwd -W on Git Bash, pwd -P elsewhere), so
// the test compares like with like on Windows (8.3 temp names) and macOS (/var is /private/var).
const WHERE = '"$(pwd -W 2>/dev/null || pwd -P)"';
const fake = (body) => ['#!/usr/bin/env bash', `printf '%s\\t%s\\t%s\\n' "\${0##*/}" ${WHERE} "$*" >> "$FAKE_STATE/log"`, ...body, ''].join('\n');
const FAKES = {
  gh: fake([
    'if [ "$1 $2" = "auth token" ]; then echo fake-token; exit 0; fi',
    'case "$*" in',
    '  *headRefOid*) echo "$FAKE_HEAD" ;;',
    '  *reviews,comments*) if [ -f "$FAKE_STATE/posted" ]; then echo 1; else echo 0; fi ;;',
    '  *) exit 1 ;;',
    'esac',
  ]),
  git: fake([
    'case "$*" in',
    '  *"rev-parse HEAD"*) echo "$FAKE_HEAD" ;;',
    '  *"status --porcelain"*) ;;',
    '  *) exit 1 ;;',
    'esac',
  ]),
  // The reviewer: records its arguments one per line, its token and its prompt, then "posts".
  codex: fake([
    'for a in "$@"; do printf \'%s\\n\' "$a"; done > "$FAKE_STATE/codex-args"',
    'printf \'%s\' "$GH_TOKEN" > "$FAKE_STATE/codex-token"',
    'cat > "$FAKE_STATE/codex-stdin"',
    '[ -n "$FAKE_NO_POST" ] || : > "$FAKE_STATE/posted"',
  ]),
};

const slash = (p) => p.replace(/\\/g, '/');
const bash = (args, opts) => spawnSync('bash', args, { encoding: 'utf8', ...opts });

// A clean environment: no PATH spelling but ours, no token, no Codex or review settings from the
// machine (Claude Code exports settings.json's env), and empty config homes.
function baseEnv(dirs) {
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([k]) => !/^path$/i.test(k) && !/^(CODEX_|CLAUDE_REVIEW_|GH_|GITHUB_TOKEN$)/.test(k)));
  const inherited = Object.entries(process.env).find(([k]) => /^path$/i.test(k))?.[1] ?? '';
  return {
    ...env, PATH: `${dirs.fakes}${path.delimiter}${inherited}`,
    GH_CONFIG_DIR: dirs.empty, CODEX_HOME: dirs.empty, FAKE_STATE: slash(dirs.state), FAKE_HEAD: HEAD,
  };
}

// The temp tree, and a check that bash really runs the fakes (on Windows a `bash` that is WSL's
// would see none of them) before anything runs the script.
function setup(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'request-review-test-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const dirs = {
    project: path.join(tmp, 'the-project'), caller: path.join(tmp, 'the-caller'),
    fakes: path.join(tmp, 'fakes'), state: path.join(tmp, 'state'), empty: path.join(tmp, 'empty'),
  };
  const skill = path.join(dirs.project, '.claude', 'skills', 'pr-review');
  [...Object.values(dirs), skill].forEach((d) => fs.mkdirSync(d, { recursive: true }));
  const script = path.join(skill, 'request-review.sh');
  fs.copyFileSync(path.join(__dirname, 'request-review.sh'), script);
  Object.entries(FAKES).forEach(([name, body]) => fs.writeFileSync(path.join(dirs.fakes, name), body, { mode: 0o755 }));
  const env = baseEnv(dirs);
  const probe = bash(['-c', 'echo "$OSTYPE"; for c in gh git codex; do command -v "$c"; done'], { env });
  const [ostype, ...found] = probe.stdout.trim().split('\n');
  if (process.platform === 'win32') assert.match(ostype, /msys|cygwin/, `bash here is not Git Bash (OSTYPE ${ostype})`);
  ['gh', 'git', 'codex'].forEach((c, i) => assert.ok(found[i]?.endsWith(`/fakes/${c}`), `bash finds ${c} at ${found[i]}, not the fake`));
  const root = bash(['-c', `cd "$1" && { pwd -W 2>/dev/null || pwd -P; }`, '_', slash(dirs.project)], { env }).stdout.trim();
  const caller = bash(['-c', `cd "$1" && { pwd -W 2>/dev/null || pwd -P; }`, '_', slash(dirs.caller)], { env }).stdout.trim();
  // One review request from the caller's directory, with these settings; what the fakes saw.
  const run = (settings = {}, args = ['7', 'codex'], shell = 'bash') => {
    ['log', 'posted', 'codex-args', 'codex-token', 'codex-stdin'].forEach((f) => fs.rmSync(path.join(dirs.state, f), { force: true }));
    const r = spawnSync(shell, [slash(script), ...args], { encoding: 'utf8', cwd: dirs.caller, env: { ...env, ...settings } });
    const state = (f) => (fs.existsSync(path.join(dirs.state, f)) ? fs.readFileSync(path.join(dirs.state, f), 'utf8') : undefined);
    const calls = (state('log') ?? '').split('\n').filter(Boolean).map((l) => { const [tool, dir, argv] = l.split('\t'); return { tool, dir, argv }; });
    return { ...r, calls, codexArgs: state('codex-args')?.split('\n').filter(Boolean), token: state('codex-token'), prompt: state('codex-stdin') };
  };
  return { run, root, caller };
}

const REVIEW = { CODEX_REVIEW_MODEL: 'gpt-6.2-sol', CODEX_REVIEW_EFFORT: 'ultra', CODEX_REVIEW_TIER: 'priority', CODEX_ALLOWED_MODELS: 'gpt-6.2-astra, gpt-6.2-sol' };
const argsAfterTier = [
  '-c', 'features.multi_agent_v2=true', '-s', 'workspace-write', '-c', 'sandbox_workspace_write.network_access=true',
  '-c', 'shell_environment_policy.inherit=all', '-c', 'shell_environment_policy.ignore_default_excludes=true', '-',
];

test('run from another directory, every gh and git call happens in the project root', (t) => {
  const { run, root, caller } = setup(t);
  const r = run(REVIEW);
  assert.equal(r.status, 0, r.stderr);
  assert.notEqual(root, caller);
  assert.deepEqual(r.calls[0], { tool: 'gh', dir: root, argv: r.calls[0].argv });
  assert.match(r.calls[0].argv, /^pr view 7 --json reviews,comments/);
  r.calls.forEach((c) => assert.equal(c.dir, root, `${c.tool} ${c.argv}`));
});

test('a round hands Codex the model, effort, speed, multi-agent feature, sandbox, token and prompt', (t) => {
  const { run } = setup(t);
  const r = run(REVIEW);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.codexArgs, ['exec', '-m', 'gpt-6.2-sol', '-c', 'model_reasoning_effort=ultra', '-c', 'service_tier=priority', ...argsAfterTier]);
  assert.equal(r.token, 'fake-token');
  assert.match(r.prompt, /running gpt-6\.2-sol at ultra effort, priority speed/);
  assert.match(r.prompt, /review 1 of 9/);
  assert.match(r.prompt, /You alone post, once\./);
  assert.match(r.stdout, /codex review 1\/9 posted on PR #7/);
});

test('with no speed set, no service_tier is passed', (t) => {
  const { run } = setup(t);
  const r = run({ ...REVIEW, CODEX_REVIEW_TIER: '' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.codexArgs, ['exec', '-m', 'gpt-6.2-sol', '-c', 'model_reasoning_effort=ultra', ...argsAfterTier]);
});

// macOS runners put a Homebrew bash 5 first on PATH; /bin/bash is the 3.2 the script must also
// run under, where an empty array under set -u is an unbound variable unless guarded.
test('under /bin/bash (3.2 on macOS) a round passes with a speed and without one', { skip: process.platform === 'win32' && 'no /bin/bash on Windows' }, (t) => {
  const { run } = setup(t);
  for (const tier of ['priority', '']) {
    const r = run({ ...REVIEW, CODEX_REVIEW_TIER: tier }, ['7', 'codex'], '/bin/bash');
    assert.equal(r.status, 0, `${tier || 'no speed'}: ${r.stderr}`);
    assert.equal(r.codexArgs.includes('service_tier=priority'), tier === 'priority');
  }
});

test('with no model or effort set, Codex gets gpt-6.2-astra at medium', (t) => {
  const { run } = setup(t);
  const r = run({});
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.codexArgs.slice(0, 5), ['exec', '-m', 'gpt-6.2-astra', '-c', 'model_reasoning_effort=medium']);
});

test('every allowed speed reaches Codex', (t) => {
  const { run } = setup(t);
  for (const tier of ['default', 'fast', 'priority', 'ultrafast']) {
    const r = run({ ...REVIEW, CODEX_REVIEW_TIER: tier });
    assert.equal(r.status, 0, `${tier}: ${r.stderr}`);
    assert.ok(r.codexArgs.includes(`service_tier=${tier}`), tier);
  }
});

test('an unknown speed is refused before any gh call', (t) => {
  const { run } = setup(t);
  const r = run({ ...REVIEW, CODEX_REVIEW_TIER: 'turbo' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /CODEX_REVIEW_TIER is turbo; .* only default, fast, priority and ultrafast are allowed here/);
  assert.deepEqual(r.calls, []);
});

test('a model outside CODEX_ALLOWED_MODELS, the fallback included, is refused before any gh call', (t) => {
  const { run } = setup(t);
  const named = run({ ...REVIEW, CODEX_REVIEW_MODEL: 'gpt-6-astra' });
  assert.equal(named.status, 1);
  assert.match(named.stderr, /codex model gpt-6-astra isn't allowed here/);
  assert.deepEqual(named.calls, []);
  const fallback = run({ CODEX_ALLOWED_MODELS: 'gpt-6.2-sol' });
  assert.equal(fallback.status, 1);
  assert.match(fallback.stderr, /codex model gpt-6\.2-astra isn't allowed here/);
  assert.deepEqual(fallback.calls, []);
});

test('a reviewer that exits without posting fails the round', (t) => {
  const { run } = setup(t);
  const r = run({ ...REVIEW, FAKE_NO_POST: '1' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /without posting round 1/);
});
