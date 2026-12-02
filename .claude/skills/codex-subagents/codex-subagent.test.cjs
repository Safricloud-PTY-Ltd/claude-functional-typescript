// Tests for codex-subagent.cjs: the sibling lookup, the settings it accepts, the Codex argument
// list, the prompt, the file check and the error digest. Nothing here runs Codex.
//   node --test .claude/skills/codex-subagents/codex-subagent.test.cjs
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  findSiblings, TIERS, roleConfig, configError, buildPrompt, codexArgv, guardRefusal, fileLine, codexErrors,
} = require('./codex-subagent.cjs');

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
  // A run started before the markers were recorded can't be judged on them.
  assert.equal(guardRefusal('implementor', rel, 'modified', { existedBefore: () => true, stubbed: undefined }), undefined);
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
