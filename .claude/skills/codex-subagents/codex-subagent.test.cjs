// Tests for codex-subagent.cjs: the sibling lookup, the settings it accepts, the Codex argument
// list, the prompt, the file check and the error digest. Nothing here runs Codex.
//   node --test .claude/skills/codex-subagents/codex-subagent.test.cjs
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const {
  findSiblings, TIERS, roleConfig, configError, buildPrompt, codexArgv, guardRefusal, fileLine, fileCheck, mergeGrant,
  resumePrompt, withDeadTurn, nextTurn, codexErrors,
} = require('./codex-subagent.cjs');
const SCRIPT = path.join(__dirname, 'codex-subagent.cjs');

const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), 'codex-subagent-test-'));
const writeMeta = (dir, meta) => {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta));
};
// The skill's layout: <scratch>/<ws>/codex/<brief id>/{in,run}.
const runDir = (root, id) => path.join(root, 'billing', 'codex', id, 'run');
const brief = (root, id, allowed) => {
  fs.mkdirSync(path.join(root, 'billing', 'codex', id, 'in'), { recursive: true });
  writeMeta(runDir(root, id), { briefId: id, allowed });
};
const ids = (siblings) => siblings.map((s) => s.briefId).sort();

test('two concurrent briefs in the skill layout find each other', (t) => {
  const root = scratch();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  brief(root, 'T-billing-2.1', ['a.test.ts']);
  brief(root, 'T-billing-2.2', ['b.test.ts']);

  const fromFirst = findSiblings(runDir(root, 'T-billing-2.1'));
  const fromSecond = findSiblings(runDir(root, 'T-billing-2.2'));

  assert.deepEqual(ids(fromFirst), ['T-billing-2.2']);
  assert.equal(fromFirst.find((s) => s.allowed.includes('b.test.ts'))?.briefId, 'T-billing-2.2');
  assert.deepEqual(ids(fromSecond), ['T-billing-2.1']);
});

test('a brief never counts itself as a sibling', (t) => {
  const root = scratch();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  brief(root, 'I-billing-3.1', ['src/x.ts']);

  assert.deepEqual(findSiblings(runDir(root, 'I-billing-3.1')), []);
});

test('the older flat layout (codex/<brief id>) still finds siblings', (t) => {
  const root = scratch();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const codex = path.join(root, 'runtime', 'codex');
  writeMeta(path.join(codex, 'I-runtime-3.1'), { briefId: 'I-runtime-3.1', allowed: ['a.ts'] });
  writeMeta(path.join(codex, 'I-runtime-3.2'), { briefId: 'I-runtime-3.2', allowed: ['b.ts'] });

  assert.deepEqual(ids(findSiblings(path.join(codex, 'I-runtime-3.1'))), ['I-runtime-3.2']);
});

test('a sibling meta.json caught mid-write is skipped, not fatal', (t) => {
  const root = scratch();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  brief(root, 'T-billing-2.1', ['a.test.ts']);
  brief(root, 'T-billing-2.3', ['c.test.ts']);
  fs.mkdirSync(runDir(root, 'T-billing-2.2'), { recursive: true });
  fs.writeFileSync(path.join(runDir(root, 'T-billing-2.2'), 'meta.json'), '{"briefId": "T-bil');

  assert.deepEqual(ids(findSiblings(runDir(root, 'T-billing-2.1'))), ['T-billing-2.3']);
});

// ---- settings ----

test('the speeds allowed are exactly the four measured on codex-cli 0.171.0', () => {
  assert.deepEqual(TIERS, ['default', 'fast', 'priority', 'ultrafast']);
});

test('a role with no settings falls back to gpt-6.2-astra at medium, with no speed', () => {
  assert.deepEqual(roleConfig('implementor', {}), { model: 'gpt-6.2-astra', effort: 'medium', tier: '' });
});

test("a role's own settings win, trimmed; the old single knob only fills an empty model", () => {
  const env = {
    CODEX_TEST_WRITER_MODEL: ' gpt-6.2-sol ', CODEX_TEST_WRITER_EFFORT: 'high', CODEX_TEST_WRITER_TIER: 'priority',
    CODEX_SUBAGENT_MODEL: 'old-knob',
  };
  assert.deepEqual(roleConfig('test-writer', env), { model: 'gpt-6.2-sol', effort: 'high', tier: 'priority' });
  assert.equal(roleConfig('implementor', env).model, 'old-knob');
});

test('every allowed speed, and none, passes the config check', () => {
  for (const tier of ['', ...TIERS]) assert.equal(configError({ model: 'gpt-6.2-astra', tier }, ['gpt-6.2-astra']), undefined, tier);
});

test('an unknown speed is refused, naming the allowed ones', () => {
  const error = configError({ model: 'gpt-6.2-astra', tier: 'turbo' }, []);
  assert.match(error, /speed turbo isn't one of default, fast, priority, ultrafast/);
});

test('a model outside CODEX_ALLOWED_MODELS is refused; an empty list allows any', () => {
  assert.match(configError({ model: 'gpt-6-astra', tier: '' }, ['gpt-6.2-astra', 'gpt-6.2-sol']), /model gpt-6-astra isn't allowed here/);
  assert.equal(configError({ model: 'anything', tier: '' }, []), undefined);
});

// ---- the Codex argument list ----

const META = { model: 'gpt-6.2-astra', effort: 'high', tier: 'priority', threadId: 'thread-1' };
const TAIL = [
  '-c', 'features.multi_agent_v2=true',
  '-c', 'sandbox_mode=workspace-write',
  '-c', 'shell_environment_policy.inherit=all', '-c', 'shell_environment_policy.ignore_default_excludes=true',
  '-o', 'last-0.md', '-',
];

test('a start passes model, effort, speed and the multi-agent feature, and reads the prompt on stdin', () => {
  assert.deepEqual(codexArgv('codex.js', META, 'last-0.md', 'start'), [
    'codex.js', 'exec', '--json', '-m', 'gpt-6.2-astra', '-c', 'model_reasoning_effort=high', '-c', 'service_tier=priority', ...TAIL,
  ]);
});

test('a resume names the thread and passes the same settings as a start', () => {
  assert.deepEqual(codexArgv('codex.js', META, 'last-0.md', 'resume'), [
    'codex.js', 'exec', 'resume', 'thread-1', '--json', '-m', 'gpt-6.2-astra', '-c', 'model_reasoning_effort=high', '-c', 'service_tier=priority', ...TAIL,
  ]);
});

test('with no speed set, no service_tier is passed and config.toml decides', () => {
  const argv = codexArgv('codex.js', { ...META, tier: '' }, 'last-0.md', 'start');
  assert.equal(argv.some((a) => a.startsWith('service_tier=')), false);
  assert.ok(argv.includes('features.multi_agent_v2=true'));
});

// ---- the prompt ----

const DOCS = { roleFile: '@@role-file@@', claudeMd: '@@claude-md@@', standards: '@@standards@@' };
// The shared wording, verbatim.
const FILES_RULE = "An implementor edits only an existing `.ts` or `.tsx` file under `packages/<pkg>/src/` that carries an `@stub` marker, and never a barrel (`index.ts`, `index.tsx`) or a `types.ts`, whatever it carries: those are the architect's.";
const IMPORTS_RULE = "The implementor adds the imports its body needs, of functions and types that already exist, and lists each under Deviations in its report. It never changes the signature, the JSDoc or the tests, and adds no function: one that doesn't exist yet is a NEEDS.";

test("an implementor's prompt states the file rule and the import rule verbatim", () => {
  const prompt = buildPrompt('implementor', 'billing', '@@brief@@', ['packages/app/src/a.ts'], DOCS);
  assert.ok(prompt.includes(FILES_RULE));
  assert.ok(prompt.includes(IMPORTS_RULE));
});

test("the prompt's two rules are implementor.md's own words, so the two can't drift", () => {
  const role = fs.readFileSync(path.join(__dirname, '..', '..', 'agents', 'implementor.md'), 'utf8').replace(/\s+/g, ' ');
  assert.ok(role.includes(FILES_RULE), 'implementor.md lacks the file rule');
  assert.ok(role.includes(IMPORTS_RULE), 'implementor.md lacks the import rule');
});

test("a test-writer's prompt carries neither implementor rule", () => {
  const prompt = buildPrompt('test-writer', 'billing', '@@brief@@', ['packages/app/src/a.test.ts'], DOCS);
  assert.equal(prompt.includes(FILES_RULE), false);
  assert.equal(prompt.includes(IMPORTS_RULE), false);
});

test('every prompt passes the rules on to any Codex sub-agent the run spawns, then the documents in order', () => {
  const prompt = buildPrompt('test-writer', 'billing', '@@brief@@', ['x.test.ts', 'y.test.ts'], DOCS);
  assert.match(prompt, /spawn Codex sub-agents\. Give each one your allowed-files list and every rule in this list, verbatim/);
  const order = ['@@role-file@@', '@@claude-md@@', '@@standards@@', '@@brief@@', 'x.test.ts\ny.test.ts'].map((s) => prompt.indexOf(s));
  assert.deepEqual(order, order.toSorted((p, q) => p - q));
  assert.equal(order.includes(-1), false);
});

// ---- the file check ----

const SRC = 'packages/app/src/orders/core/pricing';
const stubbedRun = (before, stubbed = []) => ({ existedBefore: (f) => before.includes(f), stubbed });

test("an implementor's edit to a stubbed .ts or .tsx file passes, under packages/<pkg>/src/ or a legacy src/", () => {
  for (const rel of [`${SRC}/lineTotal.ts`, `${SRC}/View.tsx`, 'src/orders/lineTotal.ts']) {
    assert.equal(guardRefusal('implementor', rel, 'modified', stubbedRun([rel], [rel])), undefined, rel);
  }
});

test('an implementor may never write a barrel or a types.ts, even one that carried @stub', () => {
  for (const rel of [`${SRC}/index.ts`, `${SRC}/index.tsx`, 'packages/app/src/orders/types.ts']) {
    assert.match(guardRefusal('implementor', rel, 'modified', stubbedRun([rel], [rel])), /architect's, whatever it carries/, rel);
  }
});

test('an implementor may never write a file that is not .ts or .tsx', () => {
  for (const rel of [`${SRC}/data.json`, `${SRC}/notes.md`, `${SRC}/legacy.js`]) {
    assert.match(guardRefusal('implementor', rel, 'modified', stubbedRun([rel], [rel])), /only \.ts and \.tsx/, rel);
  }
});

test('an implementor may never create, delete, edit a test, or write outside a src root', () => {
  const run = stubbedRun([], []);
  assert.match(guardRefusal('implementor', `${SRC}/helper.ts`, 'created', run), /never creates files/);
  assert.match(guardRefusal('implementor', `${SRC}/lineTotal.ts`, 'deleted', run), /never deletes files/);
  assert.match(guardRefusal('implementor', `${SRC}/lineTotal.test.ts`, 'modified', run), /never edits tests/);
  assert.match(guardRefusal('implementor', 'package.json', 'modified', run), /writes only under packages\/<pkg>\/src\//);
});

test('an implementor may not write an allowed file that had no @stub marker at the start', () => {
  const rel = `${SRC}/lineTotal.ts`;
  assert.match(guardRefusal('implementor', rel, 'modified', stubbedRun([rel], [])), /no @stub marker/);
});

test('a test-writer may write any suite beside a contract that existed at the start', () => {
  const run = stubbedRun([`${SRC}/lineTotal.ts`, `${SRC}/View.tsx`]);
  for (const rel of ['lineTotal.test.ts', 'lineTotal.test-d.ts', 'lineTotal.slow.test.ts', 'lineTotal.perf.test.ts', 'lineTotal.test.tsx', 'View.test.tsx']) {
    assert.equal(guardRefusal('test-writer', `${SRC}/${rel}`, 'created', run), undefined, rel);
  }
});

test('a test-writer may not write a non-test file, a test with no contract at the start, or outside a src root', () => {
  const run = stubbedRun([`${SRC}/lineTotal.ts`]);
  assert.match(guardRefusal('test-writer', `${SRC}/lineTotal.ts`, 'modified', run), /only \*\.test\.ts\(x\)/);
  assert.match(guardRefusal('test-writer', `${SRC}/other.test.ts`, 'created', run), /no contract at .*other\.ts/);
  assert.match(guardRefusal('test-writer', 'tests/lineTotal.test.ts', 'created', run), /writes only under/);
});

const line = (over) => fileLine({
  file: 'f.ts', kind: 'modified', allowed: new Set(['f.ts']), refusal: undefined, owners: [], siblingBriefId: undefined, workstream: 'billing', ...over,
});

test('an allowed file the role may write is ok; one it may not is REFUSED with the reason', () => {
  assert.equal(line({}), '- ok      modified f.ts');
  assert.equal(line({ refusal: 'why' }), '- REFUSED modified f.ts — why');
});

test('a file outside the allowed list keeps its CHECK attribution', () => {
  const stray = { allowed: new Set() };
  assert.match(line({ ...stray, siblingBriefId: 'I-billing-2.2' }), /^- CHECK .* concurrent brief I-billing-2\.2/);
  assert.match(line({ ...stray }), /^- CHECK .* RESERVE/);
  assert.match(line({ ...stray, owners: ['billing'] }), /^- CHECK .* STRAY — in billing's territory/);
  assert.match(line({ ...stray, owners: ['auth'] }), /^- CHECK .* in auth's territory/);
});

// ---- Codex's own errors ----

test('codexErrors lists each error item, error event and failed turn once, with a count', () => {
  const tier = 'Configured service tier `turbo` is not advertised as supported for model `gpt-6.2-sol` and will be omitted from requests.';
  const stdout = [
    '{"type":"thread.started","thread_id":"t"}',
    'not json at all',
    JSON.stringify({ type: 'item.completed', item: { id: 'item_0', type: 'error', message: tier } }),
    JSON.stringify({ type: 'error', message: 'Reconnecting... 1/5' }),
    JSON.stringify({ type: 'error', message: 'Reconnecting... 1/5' }),
    JSON.stringify({ type: 'item.completed', item: { id: 'item_1', type: 'agent_message', text: 'error' } }),
    JSON.stringify({ type: 'turn.failed', error: { message: 'quota\n  exceeded' } }),
  ].join('\n');
  assert.deepEqual(codexErrors(stdout), [tier, 'Reconnecting... 1/5 (×2)', 'quota exceeded']);
});

test('codexErrors finds nothing in a clean run', () => {
  assert.deepEqual(codexErrors('{"type":"turn.completed"}\n'), []);
});

// ---- resuming after a NEEDS ----

const A = `${SRC}/lineTotal.ts`;
const HELPER = `${SRC}/roundMinor.ts`;
const IMPLEMENTOR = { role: 'implementor', workstream: 'billing', allowed: [A], stubbed: [A], audit: [], turns: 0 };
const check = (before, after, meta) => fileCheck({ before, after, meta, holders: () => ['billing'], siblings: [] });

test("a helper the architect stubs at handoff and grants is the implementor's to edit in the resumed turn", () => {
  const handoff = { [A]: 'implemented', [HELPER]: 'stub' };
  const meta = mergeGrant({ ...IMPLEMENTOR, turns: 1 }, [HELPER], (f) => f === HELPER);
  assert.deepEqual(check(handoff, { ...handoff, [HELPER]: 'body' }, meta), [`- ok      modified ${HELPER}`]);
});

test('judged against the start snapshot instead, the same helper would read as a file the implementor created', () => {
  const meta = mergeGrant({ ...IMPLEMENTOR, turns: 1 }, [HELPER], (f) => f === HELPER);
  assert.match(check({ [A]: 'stub' }, { [A]: 'implemented', [HELPER]: 'body' }, meta)[1], /^- REFUSED created .* never creates files/);
});

test('an ungranted helper written in the resumed turn is still a CHECK line', () => {
  const handoff = { [A]: 'implemented', [HELPER]: 'stub' };
  assert.match(check(handoff, { ...handoff, [HELPER]: 'body' }, { ...IMPLEMENTOR, turns: 1 })[0], /^- CHECK   modified .* STRAY/);
});

test('a grant joins the allowed list, adds only files that carry @stub now to the stubbed ones, and is recorded by turn', () => {
  const other = `${SRC}/other.ts`;
  const meta = mergeGrant({ ...IMPLEMENTOR, turns: 2, grants: [{ turn: 1, files: ['x.ts'] }] }, [HELPER, other, A], (f) => f === HELPER);
  assert.deepEqual(meta.allowed, [A, HELPER, other]);
  assert.deepEqual(meta.stubbed, [A, HELPER]);
  assert.deepEqual(meta.grants, [{ turn: 1, files: ['x.ts'] }, { turn: 2, files: [HELPER, other, A] }]);
  assert.equal(mergeGrant(IMPLEMENTOR, [], () => true), IMPLEMENTOR);
});

test('the resume message tells Codex which files it may now edit, and is unchanged without a grant', () => {
  assert.equal(resumePrompt('Use roundMinor.', []), 'Use roundMinor.');
  assert.equal(resumePrompt('Use roundMinor.', [HELPER]),
    `Use roundMinor.\n\n===== ALLOWED FILES ADDED FOR THIS TURN (you may now also create or edit these) =====\n${HELPER}`);
});

// ---- the CLI, with a fake Codex ----

// The script's own environment minus the machine's Codex settings, plus the given ones.
const cliEnv = (extra) => ({ ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('CODEX_'))), ...extra });
const cli = (args, env) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env: cliEnv(env) });

// A stand-in for codex.js: records its argv and stdin, writes a final message to its -o file and
// announces a thread, as codex exec --json does.
const FAKE_CODEX = [
  "const fs = require('node:fs');",
  "const argv = process.argv.slice(2);",
  "fs.writeFileSync(process.env.FAKE_ARGV, JSON.stringify(argv));",
  "fs.writeFileSync(process.env.FAKE_STDIN, fs.readFileSync(0, 'utf8'));",
  "fs.writeSync(1, JSON.stringify({ type: 'thread.started', thread_id: 't1' }) + '\\n');",
  "if (process.env.FAKE_EXTRA_EVENTS) fs.writeSync(1, fs.readFileSync(process.env.FAKE_EXTRA_EVENTS));",
  "if (process.env.FAKE_DELAY_MS) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.env.FAKE_DELAY_MS));",
  "fs.writeFileSync(argv[argv.indexOf('-o') + 1], 'I-billing-2.1: done');",
].join('\n');

function fakeRun(t, meta) {
  const dir = scratch();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const run = path.join(dir, 'run');
  fs.mkdirSync(run);
  fs.writeFileSync(path.join(dir, 'codex.js'), FAKE_CODEX);
  if (meta) {
    fs.writeFileSync(path.join(run, 'meta.json'), JSON.stringify(meta));
    fs.writeFileSync(path.join(run, 'before.json'), '{}');
    fs.writeFileSync(path.join(run, `exit-${meta.turns}`), '0');
  }
  const file = (name, text) => { fs.writeFileSync(path.join(dir, name), text); return path.join(dir, name); };
  return { dir, run, file, env: { CODEX_JS: path.join(dir, 'codex.js'), FAKE_ARGV: path.join(dir, 'argv.json'), FAKE_STDIN: path.join(dir, 'stdin.txt') } };
}

test('start refuses an unknown speed before anything exists', (t) => {
  const { dir, file, env } = fakeRun(t);
  const out = path.join(dir, 'fresh-run');
  const r = cli(['start', 'implementor', 'billing', file('brief.md', 'Brief I-billing-2.1'), file('allowed.txt', A), out], { ...env, CODEX_IMPLEMENTOR_TIER: 'turbo' });
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /speed turbo/);
  assert.equal(fs.existsSync(out), false);
  assert.equal(fs.existsSync(env.FAKE_ARGV), false);
});

// A run keeps the settings it started with, so resume re-checks the saved ones: a speed saved
// under an older allow-list is refused.
test('resume refuses a run whose saved speed is unknown, before the turn moves', (t) => {
  const { run, file, env } = fakeRun(t, { ...IMPLEMENTOR, briefId: 'I-billing-2.1', model: 'gpt-6.2-astra', effort: 'medium', tier: 'turbo', threadId: 't1' });
  const r = cli(['resume', run, file('answer.md', 'Use roundMinor.')], env);
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /speed turbo/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(run, 'meta.json'), 'utf8')).turns, 0);
  assert.deepEqual(fs.readdirSync(run).sort(), ['before.json', 'exit-0', 'meta.json']);
});

test('resume with a grant snapshots at handoff, tells Codex, and keeps the earlier turn\'s file check', (t) => {
  const audit = [{ turn: 0, lines: [`- ok      modified ${A}`] }];
  const { run, file, env } = fakeRun(t, { ...IMPLEMENTOR, briefId: 'I-billing-2.1', model: 'gpt-6.2-astra', effort: 'medium', tier: '', threadId: 't1', audit });
  const r = cli(['resume', run, file('answer.md', 'Use roundMinor.'), file('added.txt', `${HELPER}\r\n`)], env);
  assert.equal(r.status, 0, r.stderr);
  const meta = JSON.parse(fs.readFileSync(path.join(run, 'meta.json'), 'utf8'));
  assert.equal(meta.turns, 1);
  assert.deepEqual(meta.allowed, [A, HELPER]);
  assert.deepEqual(meta.grants, [{ turn: 1, files: [HELPER] }]);
  assert.ok(fs.existsSync(path.join(run, 'before-1.json')));
  const argv = JSON.parse(fs.readFileSync(env.FAKE_ARGV, 'utf8'));
  assert.deepEqual(argv.slice(0, 3), ['exec', 'resume', 't1']);
  assert.match(fs.readFileSync(env.FAKE_STDIN, 'utf8'), new RegExp(`ADDED FOR THIS TURN[^\\n]*\\n${HELPER}`));
  const report = fs.readFileSync(path.join(run, 'report.md'), 'utf8');
  assert.match(report, /## Files changed in turn 1, since the resume handoff/);
  assert.match(report, new RegExp(`## Turn 0's file check \\(kept\\)\\n- ok      modified ${A}`));
  assert.match(report, /I-billing-2\.1: done/);
  assert.equal(fs.readFileSync(path.join(run, 'report-1.md'), 'utf8'), report);
  assert.deepEqual(meta.audit.map((x) => x.turn), [0, 1]);
});

test('withDeadTurn records the current turn as died, replacing any entry for it and keeping the rest', () => {
  const meta = { ...IMPLEMENTOR, turns: 2, audit: [{ turn: 1, lines: ['a'] }, { turn: 2, lines: ['stale'] }] };
  assert.deepEqual(withDeadTurn(meta, ['b']).audit, [{ turn: 1, lines: ['a'] }, { turn: 2, lines: ['b'], died: true }]);
  assert.deepEqual(withDeadTurn({ ...IMPLEMENTOR }, []).audit, [{ turn: 0, lines: [], died: true }]);
});

// A turn whose process was killed writes no exit file and no file check. The next resume must take
// that check before its handoff snapshot, or the dead turn's writes vanish from every report.
test("a turn that died keeps its file check through later resumes", (t) => {
  const changed = '.claude/skills/codex-subagents/SKILL.md';
  const audit = [{ turn: 0, lines: [] }];
  const { run, file, env } = fakeRun(t, { ...IMPLEMENTOR, briefId: 'I-billing-2.1', model: 'gpt-6.2-astra', effort: 'medium', tier: '', threadId: 't1', audit });
  const meta = () => JSON.parse(fs.readFileSync(path.join(run, 'meta.json'), 'utf8'));
  const resume = (n) => cli(['resume', run, file(`answer-${n}.md`, `answer ${n}`)], env);

  // Turn 1 completes: nothing is marked as died.
  assert.equal(resume(1).status, 0);
  assert.deepEqual(meta().audit.map((x) => [x.turn, Boolean(x.died)]), [[0, false], [1, false]]);

  // Turn 2 is killed mid-turn after changing a file: its baseline holds the file's old hash, and
  // its pid is gone with no exit-2. wait sees the death, records the check and prints it.
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  const baseline = JSON.parse(fs.readFileSync(path.join(run, 'before-1.json'), 'utf8'));
  fs.writeFileSync(path.join(run, 'before-2.json'), JSON.stringify({ ...baseline, [changed]: 'hash before turn 2' }));
  fs.writeFileSync(path.join(run, 'meta.json'), JSON.stringify({ ...meta(), turns: 2, pid: dead }));
  const w = cli(['wait', run, '30'], env);
  assert.equal(w.status, 4, w.stderr);
  assert.match(w.stdout, /died \(turn 2;/);
  assert.match(w.stdout, new RegExp(`the turn died[^\\n]*\\n(- .*\\n)*- .*modified ${changed.replace(/\./g, '\\.')}`));
  assert.ok(fs.existsSync(path.join(run, 'report-2.md')));

  // Resume keeps what wait recorded: with the baseline now matching the tree, a recomputed check
  // would no longer show the file.
  fs.writeFileSync(path.join(run, 'before-2.json'), JSON.stringify(baseline));
  const r3 = resume(3);
  assert.equal(r3.status, 0, r3.stderr);
  const died = meta().audit.find((x) => x.turn === 2);
  assert.equal(died.died, true);
  assert.ok(died.lines.some((l) => l.includes(`modified ${changed}`)), died.lines.join('\n'));
  assert.equal(meta().audit.find((x) => x.turn === 3).lines.some((l) => l.includes(changed)), false);

  // Turn 4 leaves the file alone: the change still shows, under turn 2, marked as died.
  assert.equal(resume(4).status, 0);
  const report = fs.readFileSync(path.join(run, 'report.md'), 'utf8');
  const section = report.split('\n## ').find((s) => s.startsWith("Turn 2's file check"));
  assert.ok(section, report);
  assert.match(section, /the turn died/);
  assert.match(section, new RegExp(`modified ${changed.replace(/\./g, '\\.')}`));
  assert.equal(report.split('\n## ').find((s) => s.startsWith('Files changed in turn 4')).includes(changed), false);
});

test('a turn 0 that died has no thread to resume, so wait keeps its file check for the fresh brief that replaces it', (t) => {
  const changed = '.claude/skills/codex-subagents/SKILL.md';
  const { snapshot } = require('./codex-subagent.cjs');
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  const { run, file, env } = fakeRun(t, { ...IMPLEMENTOR, briefId: 'I-billing-2.1', model: 'gpt-6.2-astra', effort: 'medium', tier: '', pid: dead });
  fs.rmSync(path.join(run, 'exit-0'));
  fs.writeFileSync(path.join(run, 'before.json'), JSON.stringify({ ...snapshot(), [changed]: 'hash before the run' }));
  const w = cli(['wait', run, '30'], env);
  assert.equal(w.status, 4, w.stderr);
  assert.match(w.stdout, new RegExp(`Files changed since the brief started \\(the turn died[^\\n]*\\n(- .*\\n)*- .*modified ${changed.replace(/\./g, '\\.')}`));
  const meta = JSON.parse(fs.readFileSync(path.join(run, 'meta.json'), 'utf8'));
  assert.deepEqual(meta.audit.map((x) => [x.turn, x.died]), [[0, true]]);
  const r = cli(['resume', run, file('answer.md', 'go on')], env);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /no Codex thread id/);
  assert.match(fs.readFileSync(path.join(run, 'report-0.md'), 'utf8'), new RegExp(`modified ${changed.replace(/\./g, '\\.')}`));
});

// What main's wrapper left on disk: no audit, stubbed, tier or per-turn reports; a report.md whose
// file check is cumulative since the brief started.
const LEGACY_REPORT = [
  '# I-billing-2.1 (implementor, gpt-6-astra, medium) — turn 0, codex exit 0',
  'Thread: t1',
  '',
  '## Files changed since the brief started',
  `- ok      modified ${A}`,
  `- CHECK   created ${HELPER} — STRAY — in billing's territory but not in this brief's allowed list`,
  '',
  '## Codex report',
  'I-billing-2.1: NEEDS roundMinor',
].join('\n');

// ---- crash points in the recovery paths ----

const STABLE = '.claude/skills/codex-subagents/SKILL.md';
const STABLE_RE = STABLE.replace(/\./g, '\\.');
const deadPid = () => spawnSync(process.execPath, ['-e', '']).pid;
const readRun = (run, name) => fs.readFileSync(path.join(run, name), 'utf8');

// Every file in a run directory, name to content, to show a refusal changed nothing.
const contents = (run) => Object.fromEntries(fs.readdirSync(run).sort().map((f) => [f, readRun(run, f)]));

test("a run from the wrapper before this version is refused by wait and resume, and nothing in it changes", (t) => {
  const oldMeta = { briefId: 'I-billing-2.1', role: 'implementor', workstream: 'billing', model: 'gpt-6.2-astra', effort: 'medium', allowed: [A], turns: 1, threadId: 't1', pid: deadPid() };
  const { run, file, env } = fakeRun(t, oldMeta);
  fs.rmSync(path.join(run, 'exit-1'));
  fs.writeFileSync(path.join(run, 'exit-0'), '0');
  fs.writeFileSync(path.join(run, 'report.md'), LEGACY_REPORT);
  const before = contents(run);
  for (const r of [cli(['wait', run, '30', '1'], env), cli(['wait', run, '30'], env), cli(['resume', run, file('answer.md', 'go on')], env)]) {
    assert.equal(r.status, 2, r.stdout);
    assert.match(r.stderr, /this run was started by the wrapper before this version; its report\.md is intact; start a fresh brief/);
  }
  assert.deepEqual(contents(run), before);
  assert.equal(fs.existsSync(env.FAKE_ARGV), false);
});

test('a wait that stopped after recording a death but before its reports finishes publishing them on the retry', (t) => {
  const line = `- CHECK   modified ${HELPER} — STRAY — in billing's territory but not in this brief's allowed list`;
  const audit = [{ turn: 0, lines: [] }, { turn: 1, lines: [line], died: true }];
  const { run, env } = fakeRun(t, { ...IMPLEMENTOR, briefId: 'I-billing-2.1', model: 'gpt-6.2-astra', effort: 'medium', tier: '', threadId: 't1', turns: 1, pid: deadPid(), audit });
  fs.rmSync(path.join(run, 'exit-1'));
  fs.writeFileSync(path.join(run, 'exit-0'), '0');
  fs.writeFileSync(path.join(run, 'report.md'), "turn 0's report");
  const w = cli(['wait', run, '30'], env);
  assert.equal(w.status, 4, w.stderr);
  assert.ok(w.stdout.includes(line), w.stdout);
  assert.equal(w.stdout.includes("turn 0's report"), false);
  assert.equal(readRun(run, 'report-1.md'), readRun(run, 'report.md'));
  assert.ok(readRun(run, 'report.md').includes(line));
});

test('a turn that saved its own check and then died before its exit file keeps that check, marked as died', (t) => {
  const line = `- CHECK   modified ${HELPER} — taken when the turn ended`;
  const audit = [{ turn: 0, lines: [] }, { turn: 1, lines: [line] }];
  const { run, env } = fakeRun(t, { ...IMPLEMENTOR, briefId: 'I-billing-2.1', model: 'gpt-6.2-astra', effort: 'medium', tier: '', threadId: 't1', turns: 1, pid: deadPid(), audit });
  fs.rmSync(path.join(run, 'exit-1'));
  const w = cli(['wait', run, '30'], env);
  assert.equal(w.status, 4, w.stderr);
  assert.ok(w.stdout.includes(line), w.stdout);
  assert.deepEqual(JSON.parse(readRun(run, 'meta.json')).audit[1], { turn: 1, lines: [line], died: true });
});

test("a resumed turn carries the new wrapper's pid from its first write, so wait can't take it for the dead one", () => {
  const meta = nextTurn({ ...IMPLEMENTOR, turns: 1, pid: 111, audit: [] }, [HELPER], (f) => f === HELPER, 222);
  assert.equal(meta.turns, 2);
  assert.equal(meta.pid, 222);
  assert.deepEqual(meta.allowed, [A, HELPER]);
  assert.deepEqual(meta.grants, [{ turn: 2, files: [HELPER] }]);
});

// ---- concurrent waits, and what each write leaves on disk ----

test('a wait for turn 1 started before the resume publishes it waits for turn 1, not the finished turn 0', async (t) => {
  const audit = [{ turn: 0, lines: [] }];
  const { run, file, env } = fakeRun(t, { ...IMPLEMENTOR, briefId: 'I-billing-2.1', model: 'gpt-6.2-astra', effort: 'medium', tier: '', threadId: 't1', audit });
  fs.writeFileSync(path.join(run, 'report.md'), 'turn 0: NEEDS roundMinor');
  fs.writeFileSync(path.join(run, 'report-0.md'), 'turn 0: NEEDS roundMinor');
  const { spawn } = require('node:child_process');
  const waiter = spawn(process.execPath, [SCRIPT, 'wait', run, '60', '1'], { env: cliEnv(env) });
  let out = '';
  waiter.stdout.on('data', (d) => { out += d; });
  const exited = new Promise((resolve) => waiter.on('exit', resolve));
  await new Promise((resolve) => setTimeout(resolve, 2500));
  assert.equal(waiter.exitCode, null, `the waiter returned before turn 1 existed: ${out}`);
  const r = cli(['resume', run, file('answer.md', 'Use roundMinor.')], env);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(await exited, 0, out);
  assert.match(out, /— turn 1, codex exit 0/);
  assert.equal(out.includes('turn 0: NEEDS'), false);
});

test('a wait on a run whose meta.json does not exist yet reports it not started, rather than failing', (t) => {
  const { dir, env } = fakeRun(t);
  const run = path.join(dir, 'run');
  const w = cli(['wait', run, '1', '0'], env);
  assert.equal(w.status, 3, w.stderr);
  assert.match(w.stdout, /hasn't started/);
});

test('every file the wrapper writes is published whole: writeFileSync only inside writeAtomic, and no copyFileSync', () => {
  const source = fs.readFileSync(SCRIPT, 'utf8');
  assert.equal(source.match(/\bwriteFileSync\(/g).length, 1);
  assert.match(source, /function writeAtomic[^]*?writeFileSync\(tmp/);
  assert.equal(/\bcopyFileSync\(/.test(source), false);
});

test("a turn that died after saving its events is published with them: Codex's errors and a dropped speed survive", (t) => {
  const warning = 'Configured service tier `turbo` is not advertised as supported for model `gpt-6.2-astra` and will be omitted from requests.';
  const audit = [{ turn: 0, lines: [] }];
  const { run, env } = fakeRun(t, { ...IMPLEMENTOR, briefId: 'I-billing-2.1', model: 'gpt-6.2-astra', effort: 'medium', tier: 'priority', threadId: 't1', turns: 1, pid: deadPid(), audit });
  fs.rmSync(path.join(run, 'exit-1'));
  fs.writeFileSync(path.join(run, 'before-1.json'), '{}');
  fs.writeFileSync(path.join(run, 'events-1.jsonl'), `${JSON.stringify({ type: 'item.completed', item: { type: 'error', message: warning } })}\n`);
  const w = cli(['wait', run, '30', '1'], env);
  assert.equal(w.status, 4, w.stderr);
  assert.match(w.stdout, /priority \(dropped by Codex; see errors\)/);
  assert.ok(w.stdout.includes(`## Codex errors\n- ${warning}`), w.stdout);
});

// ---- round 6: publishing, the run lock, reports per turn, the thread id, the printed command ----

const GRACE = { CODEX_SUBAGENT_PUBLISH_GRACE_SECONDS: '1', CODEX_SUBAGENT_MIN_WATCH_SECONDS: '1' };
const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const spawnWait = (args, env) => {
  const { spawn } = require('node:child_process');
  const child = spawn(process.execPath, [SCRIPT, 'wait', ...args], { env: cliEnv(env) });
  const result = { out: '' };
  // Decoded as a stream, so a character split across two chunks arrives whole.
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (d) => { result.out += d; });
  result.exited = new Promise((resolve) => child.on('exit', resolve));
  result.child = child;
  return result;
};

test('a turn nobody publishes (its start or resume refused or crashed first) ends wait with exit 5 after the grace', (t) => {
  const { dir, env } = fakeRun(t);
  const neverStarted = cli(['wait', path.join(dir, 'run'), '60', '0'], { ...env, ...GRACE });
  assert.equal(neverStarted.status, 5, neverStarted.stdout);
  assert.match(neverStarted.stdout, /refused or crashed before publishing it/);
  const { run, env: env2 } = fakeRun(t, { ...IMPLEMENTOR, briefId: 'I-billing-2.1', model: 'gpt-6.2-astra', effort: 'medium', tier: '', threadId: 't1', audit: [{ turn: 0, lines: [] }] });
  const neverResumed = cli(['wait', run, '60', '1'], { ...env2, ...GRACE });
  assert.equal(neverResumed.status, 5, neverResumed.stdout);
});

test('a recovery that waited for the run lock re-reads the turn, and never writes over the newer turn saved meanwhile', async (t) => {
  const line = '- CHECK   modified x.ts — recorded by the resume that held the lock';
  const meta1 = { ...IMPLEMENTOR, briefId: 'I-billing-2.1', model: 'gpt-6.2-astra', effort: 'medium', tier: '', threadId: 't1', turns: 1, pid: deadPid(), audit: [{ turn: 0, lines: [] }] };
  const { run, env } = fakeRun(t, meta1);
  fs.rmSync(path.join(run, 'exit-1'));
  fs.writeFileSync(path.join(run, 'lock'), String(process.pid));
  const w = spawnWait([run, '60', '1'], env);
  await sleepMs(2000);
  assert.equal(w.child.exitCode, null, `wait went ahead without the lock: ${w.out}`);
  // While the waiter is held, the lock's holder records turn 1's death and moves the run to turn 2.
  const turn2 = { ...meta1, turns: 2, pid: process.pid, audit: [{ turn: 0, lines: [] }, { turn: 1, lines: [line], died: true }] };
  fs.writeFileSync(path.join(run, 'meta.json'), JSON.stringify(turn2));
  fs.writeFileSync(path.join(run, 'report-1.md'), `turn 1 died\n${line}`);
  fs.rmSync(path.join(run, 'lock'));
  assert.equal(await w.exited, 4, w.out);
  assert.ok(w.out.includes(line), w.out);
  assert.deepEqual(JSON.parse(readRun(run, 'meta.json')), turn2);
});

test("a lock left by a process that died is refused with its path, never taken over, and nothing changes", (t) => {
  const deadTurn = { ...IMPLEMENTOR, briefId: 'I-billing-2.1', model: 'gpt-6.2-astra', effort: 'medium', tier: '', threadId: 't1', turns: 1, pid: deadPid(), audit: [{ turn: 0, lines: [] }] };
  const { run, file, env } = fakeRun(t, deadTurn);
  fs.rmSync(path.join(run, 'exit-1'));
  fs.writeFileSync(path.join(run, 'lock'), String(deadPid()));
  const before = contents(run);
  for (const r of [cli(['resume', run, file('answer.md', 'go on')], env), cli(['wait', run, '30', '1'], env)]) {
    assert.equal(r.status, 2, r.stdout);
    assert.match(r.stderr, /lock is left from a run that died; delete it if no wait or resume is running on this brief/);
  }
  assert.deepEqual(contents(run), before);
});

test('start claims its run directory: one that already exists, even without a meta.json, is refused untouched', (t) => {
  const { dir, file, env } = fakeRun(t);
  const out = path.join(dir, 'claimed');
  fs.mkdirSync(out);
  fs.writeFileSync(path.join(out, 'sentinel'), 'left by a start stopped before its meta.json');
  const again = cli(['start', 'implementor', 'billing', file('brief.md', 'Brief I-billing-2.1'), file('allowed.txt', A), out], env);
  assert.equal(again.status, 2, again.stdout);
  assert.match(again.stderr, /already exists \(one start per run directory\)\. If it holds a meta\.json, the brief was started: wait on it or resume it\. If not, a start was stopped before publishing it: use a fresh directory/);
  assert.deepEqual(contents(out), { sentinel: 'left by a start stopped before its meta.json' });
  assert.equal(fs.existsSync(env.FAKE_ARGV), false);
});

test('a resume on a directory with no meta.json says both ways it can have got there', (t) => {
  const { run, file, env } = fakeRun(t);
  const r = cli(['resume', run, file('answer.md', 'go on')], env);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /holds no meta\.json\. If the directory exists, its start was stopped before publishing the brief: start a fresh directory\. If not, no brief was started there/);
});

test('a death recorded for the current turn is final, even when its pid is alive again (reused)', (t) => {
  const line = `- CHECK   modified ${HELPER} — recorded when the turn died`;
  const audit = [{ turn: 0, lines: [] }, { turn: 1, lines: [line], died: true }];
  const { run, file, env } = fakeRun(t, { ...IMPLEMENTOR, briefId: 'I-billing-2.1', model: 'gpt-6.2-astra', effort: 'medium', tier: '', threadId: 't1', turns: 1, pid: process.pid, audit });
  fs.rmSync(path.join(run, 'exit-1'));
  fs.writeFileSync(path.join(run, 'before-1.json'), '{}');
  const w = cli(['wait', run, '5', '1'], env);
  assert.equal(w.status, 4, w.stdout);
  assert.ok(w.stdout.includes(line), w.stdout);
  const r = cli(['resume', run, file('answer.md', 'go on')], env);
  assert.equal(r.status, 0, r.stderr);
});

// ---- round 9 ----

const backdate = (p) => { const old = new Date(Date.now() - 3600 * 1000); fs.utimesSync(p, old, old); };

test('a turn whose previous one ended long ago is not late while a resume holds the lock; with no lock and an old directory it is', (t) => {
  const grace = { CODEX_SUBAGENT_PUBLISH_GRACE_SECONDS: '2', CODEX_SUBAGENT_MIN_WATCH_SECONDS: '1' };
  const { run, env } = fakeRun(t, { ...IMPLEMENTOR, briefId: 'I-billing-2.1', model: 'gpt-6.2-astra', effort: 'medium', tier: '', threadId: 't1', audit: [{ turn: 0, lines: [] }] });
  backdate(path.join(run, 'exit-0'));
  fs.writeFileSync(path.join(run, 'lock'), String(process.pid));
  backdate(run);
  const held = cli(['wait', run, '1', '1'], { ...env, ...grace });
  assert.equal(held.status, 3, held.stdout);
  fs.rmSync(path.join(run, 'lock'));
  backdate(run);
  const abandoned = cli(['wait', run, '1', '1'], { ...env, ...grace });
  assert.equal(abandoned.status, 5, abandoned.stdout);
});

test('a wait calls a pending turn late only after watching it for the minimum itself, even with 0 seconds', (t) => {
  const { run, env } = fakeRun(t, { ...IMPLEMENTOR, briefId: 'I-billing-2.1', model: 'gpt-6.2-astra', effort: 'medium', tier: '', threadId: 't1', audit: [{ turn: 0, lines: [] }] });
  backdate(run);
  const began = Date.now();
  const w = cli(['wait', run, '0', '1'], { ...env, CODEX_SUBAGENT_PUBLISH_GRACE_SECONDS: '1', CODEX_SUBAGENT_MIN_WATCH_SECONDS: '3' });
  assert.equal(w.status, 5, w.stdout);
  assert.ok(Date.now() - began >= 3000, `exit 5 after only ${Date.now() - began} ms`);
});

test("a lock whose pid is alive but which is older than its timeout plus the grace doesn't hold off lateness (pid reuse)", (t) => {
  const { run, env } = fakeRun(t, { ...IMPLEMENTOR, briefId: 'I-billing-2.1', model: 'gpt-6.2-astra', effort: 'medium', tier: '', threadId: 't1', audit: [{ turn: 0, lines: [] }] });
  fs.writeFileSync(path.join(run, 'lock'), String(process.pid));
  backdate(path.join(run, 'lock'));
  backdate(run);
  const w = cli(['wait', run, '1', '1'], { ...env, CODEX_SUBAGENT_PUBLISH_GRACE_SECONDS: '2', CODEX_SUBAGENT_MIN_WATCH_SECONDS: '1' });
  assert.equal(w.status, 5, w.stdout);
  assert.ok(fs.existsSync(path.join(run, 'lock')), 'wait never touches the lock');
});

test('waiting on turn n after turn n-1 died unrecorded exits 4 and names the wait that records it', (t) => {
  const audit = [{ turn: 0, lines: [] }];
  const { run, env } = fakeRun(t, { ...IMPLEMENTOR, briefId: 'I-billing-2.1', model: 'gpt-6.2-astra', effort: 'medium', tier: '', threadId: 't1', turns: 1, pid: deadPid(), audit });
  fs.rmSync(path.join(run, 'exit-1'));
  const w = cli(['wait', run, '30', '2'], { ...env, CODEX_SUBAGENT_MIN_WATCH_SECONDS: '1' });
  assert.equal(w.status, 4, w.stdout);
  assert.match(w.stdout, /turn 1 died before turn 2 was published[^]*wait '[^']+' 540 1/);
  assert.deepEqual(JSON.parse(readRun(run, 'meta.json')).audit, audit);
});

test('an exited worker its parent has not reaped (a zombie) counts as gone', { skip: process.platform !== 'linux' && 'zombies are read from /proc on Linux' }, async (t) => {
  const { spawn } = require('node:child_process');
  // The shell starts a short sleep, prints its pid, then becomes a long sleep that never reaps it.
  const parent = spawn('sh', ['-c', 'sleep 0.2 & echo $!; exec sleep 10']);
  t.after(() => parent.kill('SIGKILL'));
  const zombie = await new Promise((resolve) => parent.stdout.once('data', (d) => resolve(Number(String(d).trim()))));
  await sleepMs(800);
  const stat = fs.readFileSync(`/proc/${zombie}/stat`, 'utf8');
  assert.equal(stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3), 'Z', 'the probe made no zombie');
  const audit = [{ turn: 0, lines: [] }];
  const { run, env } = fakeRun(t, { ...IMPLEMENTOR, briefId: 'I-billing-2.1', model: 'gpt-6.2-astra', effort: 'medium', tier: '', threadId: 't1', turns: 1, pid: deadPid(), workerPid: zombie, audit });
  fs.rmSync(path.join(run, 'exit-1'));
  fs.writeFileSync(path.join(run, 'before-1.json'), '{}');
  const w = cli(['wait', run, '3', '1'], env);
  assert.equal(w.status, 4, w.stdout);
});

test("a turn's events stream to disk as they arrive, and are read back in bounded chunks", async (t) => {
  const { dir, file, env } = fakeRun(t);
  const out = path.join(dir, 'streamed');
  const error = 'quota exceeded';
  const extra = [
    JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'x'.repeat(600) } }),
    JSON.stringify({ type: 'item.completed', item: { type: 'error', message: error } }),
  ].join('\n') + '\n';
  const { spawn } = require('node:child_process');
  const wrapper = spawn(process.execPath, [SCRIPT, 'start', 'implementor', 'billing', file('brief.md', 'Brief I-billing-2.1'), file('allowed.txt', A), out], {
    env: cliEnv({ ...env, FAKE_DELAY_MS: '3000', FAKE_EXTRA_EVENTS: file('extra.jsonl', extra), CODEX_SUBAGENT_READ_CHUNK: '16', CODEX_SUBAGENT_LINE_CAP: '100' }),
    stdio: 'ignore',
  });
  const exited = new Promise((resolve) => wrapper.on('exit', resolve));
  const part = path.join(out, 'events-0.jsonl.part');
  let seen = '';
  for (let i = 0; i < 25 && !seen.includes(error); i += 1) {
    await sleepMs(100);
    try { seen = fs.readFileSync(part, 'utf8'); } catch { /* not yet */ }
  }
  assert.ok(seen.includes(error), 'the events were not on disk while the worker ran');
  assert.equal(await exited, 0);
  assert.equal(readRun(out, 'events-0.jsonl'), `${JSON.stringify({ type: 'thread.started', thread_id: 't1' })}\n${extra}`);
  assert.equal(fs.readdirSync(out).some((f) => f.endsWith('.part')), false);
  const report = readRun(out, 'report-0.md');
  assert.match(report, /^Thread: t1$/m);
  assert.ok(report.includes(`## Codex errors\n- ${error}`), report);
});

// A non-zero exit after a long report: on a POSIX pipe whose reader is slow, process.exit() kept
// 65,536 of 8,388,616 bytes (measured in node:24-alpine); process.exitCode kept all of them.
test('a long report reaches a slow reader whole on every exit code: wait sets its exit code and returns', async (t) => {
  const lines = Array.from({ length: 100000 }, (_, i) => `- CHECK   modified packages/app/src/file${i}.ts — a long file check`);
  const audit = [{ turn: 0, lines: [] }, { turn: 1, lines, died: true }];
  const { run, env } = fakeRun(t, { ...IMPLEMENTOR, briefId: 'I-billing-2.1', model: 'gpt-6.2-astra', effort: 'medium', tier: '', threadId: 't1', turns: 1, pid: deadPid(), audit });
  fs.rmSync(path.join(run, 'exit-1'));
  fs.writeFileSync(path.join(run, 'before-1.json'), '{}');
  const w = spawnWait([run, '5', '1'], env);
  w.child.stdout.pause();
  await sleepMs(1500);
  w.child.stdout.resume();
  assert.equal(await w.exited, 4);
  const report = readRun(run, 'report-1.md');
  assert.ok(report.length > 1000000);
  assert.ok(w.out.trimEnd().endsWith(report.trimEnd()), `the report was cut short after ${w.out.length} characters`);
});

test('the publish grace is counted from disk, so short waits cross it as one long one would', async (t) => {
  const { run, env } = fakeRun(t, { ...IMPLEMENTOR, briefId: 'I-billing-2.1', model: 'gpt-6.2-astra', effort: 'medium', tier: '', threadId: 't1', audit: [{ turn: 0, lines: [] }] });
  const grace = { CODEX_SUBAGENT_PUBLISH_GRACE_SECONDS: '2', CODEX_SUBAGENT_MIN_WATCH_SECONDS: '1' };
  const first = cli(['wait', run, '1', '1'], { ...env, ...grace });
  assert.equal(first.status, 3, first.stdout);
  await sleepMs(2500);
  const second = cli(['wait', run, '1', '1'], { ...env, ...grace });
  assert.equal(second.status, 5, second.stdout);
});

test("a turn whose wrapper alone was killed runs on while its Codex worker lives, and dies only when both are gone", { skip: process.platform !== 'linux' && 'Linux only: on Windows the worker dies with its killed wrapper (measured)' }, async (t) => {
  const { dir, file, env } = fakeRun(t);
  const out = path.join(dir, 'survivor');
  const { spawn } = require('node:child_process');
  const wrapper = spawn(process.execPath, [SCRIPT, 'start', 'implementor', 'billing', file('brief.md', 'Brief I-billing-2.1'), file('allowed.txt', A), out],
    { env: cliEnv({ ...env, FAKE_DELAY_MS: '5000' }), stdio: 'ignore' });
  const metaOf = () => { try { return JSON.parse(readRun(out, 'meta.json')); } catch { return {}; } };
  for (let i = 0; i < 150 && !metaOf().workerPid; i += 1) await sleepMs(100);
  const { workerPid } = metaOf();
  assert.ok(workerPid, 'the wrapper never saved its worker\'s pid');
  const exited = new Promise((resolve) => wrapper.on('exit', resolve));
  wrapper.kill('SIGKILL');
  await exited;
  const meanwhile = cli(['wait', out, '1', '0'], env);
  assert.equal(meanwhile.status, 3, meanwhile.stdout);
  assert.match(meanwhile.stdout, /still running/);
  assert.equal(metaOf().audit.some((x) => x.died), false);
  const gone = () => { try { process.kill(workerPid, 0); return false; } catch { return true; } };
  for (let i = 0; i < 150 && !gone(); i += 1) await sleepMs(100);
  assert.ok(gone(), 'the worker never finished');
  const after = cli(['wait', out, '30', '0'], env);
  assert.equal(after.status, 4, after.stdout);
});

test('wait prints only the turn\'s own report: a finished turn with none exits 6, never another turn\'s', (t) => {
  const { run, file, env } = fakeRun(t, { ...IMPLEMENTOR, briefId: 'I-billing-2.1', model: 'gpt-6.2-astra', effort: 'medium', tier: '', threadId: 't1', audit: [{ turn: 0, lines: [] }] });
  assert.equal(cli(['resume', run, file('answer.md', 'go on')], env).status, 0);
  const missing = cli(['wait', run, '30', '0'], env);
  assert.equal(missing.status, 6, missing.stdout);
  assert.match(missing.stdout, /no report exists for turn 0/);
  assert.equal(cli(['wait', run, '30', '1'], env).status, 0);
});

test("a dead turn 0 whose events hold the thread id can be resumed, directly or after a wait, and the id is kept", (t) => {
  const events = `${JSON.stringify({ type: 'thread.started', thread_id: 't0' })}\n`;
  const setup = () => {
    const made = fakeRun(t, { ...IMPLEMENTOR, briefId: 'I-billing-2.1', model: 'gpt-6.2-astra', effort: 'medium', tier: '', pid: deadPid() });
    fs.rmSync(path.join(made.run, 'exit-0'));
    fs.writeFileSync(path.join(made.run, 'events-0.jsonl'), events);
    return made;
  };
  const direct = setup();
  const r = cli(['resume', direct.run, direct.file('answer.md', 'go on')], direct.env);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(direct.env.FAKE_ARGV, 'utf8')).slice(0, 3), ['exec', 'resume', 't0']);
  assert.equal(JSON.parse(readRun(direct.run, 'meta.json')).threadId, 't0');

  const waited = setup();
  assert.equal(cli(['wait', waited.run, '30', '0'], waited.env).status, 4);
  assert.equal(JSON.parse(readRun(waited.run, 'meta.json')).threadId, 't0');
  assert.equal(cli(['resume', waited.run, waited.file('answer.md', 'go on')], waited.env).status, 0);
});

test('the wait command start and resume print runs as printed in bash, from the repository root', (t) => {
  const { dir, run, file, env } = fakeRun(t);
  const fresh = path.join(dir, "fresh run's dir");
  const started = cli(['start', 'implementor', 'billing', file('brief.md', 'Brief I-billing-2.1'), file('allowed.txt', A), fresh], env);
  assert.equal(started.status, 0, started.stderr);
  const resumed = cli(['resume', fresh, file('answer.md', 'go on')], env);
  assert.equal(resumed.status, 0, resumed.stderr);
  for (const [output, turn] of [[started.stdout, 0], [resumed.stdout, 1]]) {
    const command = output.match(/wait with: (.*)$/m)[1];
    // No path separator is a backslash; the one backslash allowed is the shell's '\'' quote escape.
    assert.equal(command.replace(/'\\''/g, '').includes('\\'), false, command);
    const r = spawnSync('bash', ['-c', command], { encoding: 'utf8', cwd: path.join(__dirname, '..', '..', '..'), env: cliEnv(env) });
    assert.equal(r.status, 0, `${command}\n${r.stderr}`);
    assert.match(r.stdout, new RegExp(`— turn ${turn}, codex exit 0`));
  }
  assert.ok(run);
});

test('the printed path keeps a POSIX backslash that is part of a directory name', { skip: path.sep === '\\' && 'a backslash is the separator here' }, (t) => {
  const { dir, file, env } = fakeRun(t);
  const odd = path.join(dir, 'odd\\name');
  const started = cli(['start', 'implementor', 'billing', file('brief.md', 'Brief I-billing-2.1'), file('allowed.txt', A), odd], env);
  assert.equal(started.status, 0, started.stderr);
  const command = started.stdout.match(/wait with: (.*)$/m)[1];
  assert.ok(command.includes('odd\\name'), command);
  const r = spawnSync('bash', ['-c', command], { encoding: 'utf8', cwd: path.join(__dirname, '..', '..', '..'), env: cliEnv(env) });
  assert.equal(r.status, 0, `${command}\n${r.stderr}`);
});
