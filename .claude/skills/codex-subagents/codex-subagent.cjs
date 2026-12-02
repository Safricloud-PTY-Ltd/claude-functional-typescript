#!/usr/bin/env node
// Runs a test-writer or implementor brief on Codex (GPT) instead of a Claude sub-agent.
// Codex runs outside Claude's hooks, so this script supplies the containment: before each turn it
// hashes every tracked or unignored file (git ls-files -co --exclude-standard; ignored paths such
// as node_modules/, .env or .claude/settings.local.json are not seen) and, when the turn ends,
// classifies every changed file against the brief's allowed list, the role's write rules (the
// path rules implementor.md and test-writer.md state, which guard-writes.sh enforces on a Claude
// sub-agent) and the live territories. It never reverts anything; the architect decides.
//
//   node codex-subagent.cjs start  <test-writer|implementor> <workstream> <brief.md> <allowed.txt> <outdir> [effort]
//   node codex-subagent.cjs wait   <outdir> [seconds=540] [turn]
//                                                             prints that turn's report when done (0 after start, n
//                                                             after the n-th resume; default the current turn); exit 3
//                                                             if not published yet or still running, 4 if it died,
//                                                             5 if not published within 120 s (its start or resume
//                                                             refused or crashed first), 6 if it has no report
//   node codex-subagent.cjs resume <outdir> <message.md> [added.txt]
//                                                             continues the same Codex session (answers to NEEDS);
//                                                             added.txt grants more files from this turn on
//
// start and resume block until codex exits; run them with the Bash tool's run_in_background.
//
// <allowed.txt>, [added.txt]: one repo-relative path per line, the files the brief may create or edit.
// <outdir>: a fresh directory under the scratchpad, one per brief (e.g. .../scratchpad/runtime/codex/I-runtime-3.2/run).
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync, execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..', '..');
// Per-role model, effort and speed from .claude/settings.json `env` (CLAUDE.md, Models).
// CODEX_SUBAGENT_MODEL is the old single knob, read only when the role's _MODEL is empty.
// Speeds, measured on codex-cli 0.171.0 with gpt-6.2-sol and gpt-6.2-astra (2026-12-02), in output
// tokens a second: default 50, priority 72, ultrafast 280 to 400. `fast` is Codex's own alias for
// `priority` (the session records it as priority, and it ran at 72).
const TIERS = ['default', 'fast', 'priority', 'ultrafast'];
const FALLBACK_MODEL = 'gpt-6.2-astra';
const roleConfig = (role, env = process.env) => {
  const v = (k) => (env[`CODEX_${role.toUpperCase().replace(/-/g, '_')}_${k}`] || '').trim();
  return { model: v('MODEL') || env.CODEX_SUBAGENT_MODEL || FALLBACK_MODEL, effort: v('EFFORT') || 'medium', tier: v('TIER') };
};
const allowedModels = (env = process.env) => (env.CODEX_ALLOWED_MODELS || '').split(',').map((s) => s.trim()).filter(Boolean);
// An unknown service_tier is only a warning to Codex: it drops the tier from the request and the
// run still exits 0 (measured 2026-12-02), so the check is here. Returns the refusal, if any.
const configError = ({ model, tier }, allowed) => {
  if (allowed.length && !allowed.includes(model)) return `model ${model} isn't allowed here; CODEX_ALLOWED_MODELS (.claude/settings.json env) is ${allowed.join(', ')}`;
  if (tier && !TIERS.includes(tier)) return `speed ${tier} isn't one of ${TIERS.join(', ')} (the role's *_TIER in .claude/settings.json env)`;
  return undefined;
};
const checkConfig = (cfg) => {
  const error = configError(cfg, allowedModels());
  if (error) die(error);
};

// Codex's JS entry, run with this Node so no shell has to quote paths that contain spaces.
// Looked up only when a run starts, so loading this file (as the tests do) spawns nothing.
const findCodexJs = () => {
  const entry = (dir) => path.join(dir, '@openai', 'codex', 'bin', 'codex.js');
  const quick = [process.env.CODEX_JS, process.env.APPDATA && entry(path.join(process.env.APPDATA, 'npm', 'node_modules'))]
    .find((p) => p && fs.existsSync(p));
  if (quick) return quick;
  try {
    const global = entry(execFileSync('npm', ['root', '-g'], { encoding: 'utf8', shell: true }).trim());
    return fs.existsSync(global) ? global : '';
  } catch { return ''; }
};
const territory = require(path.join(ROOT, '.claude', 'hooks', 'territory.cjs'));

const die = (msg) => { process.stderr.write(`codex-subagent: ${msg}\n`); process.exit(2); };
const read = (p) => fs.readFileSync(p, 'utf8');
const stripFrontmatter = (s) => s.replace(/^---\n[\s\S]*?\n---\n/, '');

function snapshot() {
  const out = execFileSync('git', ['ls-files', '-co', '--exclude-standard', '-z'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 28 });
  const hashes = {};
  for (const rel of out.split('\0').filter(Boolean)) {
    try { hashes[rel] = crypto.createHash('sha1').update(fs.readFileSync(path.join(ROOT, rel))).digest('hex'); } catch { /* deleted mid-scan */ }
  }
  return hashes;
}

// The implementor's two rules, in implementor.md's words (the tests hold them to it). The file
// check below enforces the first; the second is here so no brief has to grant the imports itself.
const IMPLEMENTOR_FILES = "An implementor edits only an existing `.ts` or `.tsx` file under `packages/<pkg>/src/` that carries an `@stub` marker, and never a barrel (`index.ts`, `index.tsx`) or a `types.ts`, whatever it carries: those are the architect's.";
const IMPLEMENTOR_IMPORTS = "The implementor adds the imports its body needs, of functions and types that already exist, and lists each under Deviations in its report. It never changes the signature, the JSDoc or the tests, and adds no function: one that doesn't exist yet is a NEEDS.";

// The documents every run is given, in prompt order.
const readDocs = (role) => ({
  roleFile: stripFrontmatter(read(path.join(ROOT, '.claude', 'agents', `${role}.md`))),
  claudeMd: read(path.join(ROOT, 'CLAUDE.md')),
  standards: stripFrontmatter(read(path.join(ROOT, '.claude', 'skills', 'code-standards', 'SKILL.md'))),
});

function buildPrompt(role, workstream, brief, allowed, docs) {
  return [
    `You are the ${role} sub-agent for architect ${workstream}, running on Codex in this repository (${ROOT}).`,
    `Follow your role file below. Differences because you run on Codex, not Claude Code:`,
    `- This repository's AGENTS.md describes Codex working alone as the owner of a whole task. You are not that here: you are a sub-agent with one brief. Where AGENTS.md and this prompt differ (scope, git, commits, PRs, asking the owner), this prompt and your role file win.`,
    `- Edit files only with apply_patch. Create or edit ONLY the files listed under "Allowed files"; any other write is a violation the architect will see.`,
    ...(role === 'implementor' ? [
      `- ${IMPLEMENTOR_FILES} The file check flags a write that breaks this even when your allowed list names the file.`,
      `- ${IMPLEMENTOR_IMPORTS}`,
    ] : []),
    `- Never run git commands that change state (add, commit, checkout, restore, stash, reset). Read-only git is fine.`,
    `- Run exactly the validation commands your brief names (pnpm exec vitest/tsgo/eslint/prettier on your paths). Never pnpm check, never the full suite.`,
    `- You may spawn Codex sub-agents. Give each one your allowed-files list and every rule in this list, verbatim: they don't see this prompt, and their writes land in this checkout and count as yours. Wait for every one to finish before your final message.`,
    `- Your final message is your report, in the format your role file gives. Start each text block with your brief id.`,
    '',
    '===== ROLE FILE =====',
    docs.roleFile,
    '===== REPOSITORY INSTRUCTIONS (CLAUDE.md) =====',
    docs.claudeMd,
    '===== CODE STANDARDS (the rulebook you are checked against) =====',
    docs.standards,
    '===== YOUR BRIEF =====',
    brief,
    '===== ALLOWED FILES (the only files you may create or edit) =====',
    allowed.join('\n'),
  ].join('\n');
}

// The arguments after `node`, for a start or for a resume of meta.threadId; the prompt goes on stdin.
const codexArgv = (codexJs, meta, lastFile, mode) => [
  codexJs, 'exec', ...(mode === 'resume' ? ['resume', meta.threadId] : []),
  // `exec resume` accepts neither -s nor -C, so the sandbox is a config override and the working
  // directory comes from the spawn's cwd; both forms then work for start and resume alike.
  '--json', '-m', meta.model, '-c', `model_reasoning_effort=${meta.effort}`,
  ...(meta.tier ? ['-c', `service_tier=${meta.tier}`] : []),
  // Sub-agent spawning, said outright (owner, 2026-12-02). On codex-cli 0.171.0 the 6.x models'
  // catalogue entry (multi_agent_version v2) already gives every session the spawn_agent tools,
  // with this feature on or off (measured); the flag keeps them if a later CLI gates on it.
  '-c', 'features.multi_agent_v2=true',
  '-c', 'sandbox_mode=workspace-write',
  '-c', 'shell_environment_policy.inherit=all', '-c', 'shell_environment_policy.ignore_default_excludes=true',
  '-o', lastFile, '-',
];

// ===== The run directory: a state machine =====
//
// Files, their writer, and the order. Every write goes through writeAtomic (a reader sees the
// old text or the new, never part), and every change to meta.json is made under the run lock
// with meta.json re-read inside it, so two processes never write over each other's turn.
//
//   start   before.json, prompt.md, then meta.json {turns: 0, pid}            -> turn 0 published
//   resume  under the lock: adopt a legacy run, record a dead turn, recover a lost thread id;
//           then before-<n>.json, message-<n>.md, then meta.json {turns: n, pid: its own}
//                                                                               -> turn n published
//   run     (in start's or resume's process, after publishing) codex writes last-<n>.md; then
//           events-<n>.jsonl and stderr-<n>.log; then under the lock: meta.json (thread id, the
//           turn's file check), report-<n>.md and report.md, and exit-<n> last -> turn n done
//   wait    reads only, except where it records a death, under the lock, as resume does
//
// What a reader of turn n sees (wait's turnState):
//   no meta.json, or meta.json on turn < n   pending: not published yet. Published within the
//                                             grace (120 s, longer than a snapshot), or wait
//                                             exits 5: its start or resume refused or crashed
//   meta.json on n, exit-<n>                  done; the reports were written before exit-<n>
//   meta.json on n, pid alive, no exit-<n>    running
//   meta.json on n, pid gone, no exit-<n>     died: the turn's process stopped mid-turn
//   meta.json on a turn > n                   over; its audit entry says whether it died
//
// A crash after any one write leaves a state the same step completes when run again: a resume
// stopped before its meta.json leaves the previous turn current; a death is recorded once and its
// reports rewritten on every later sighting; a legacy report is archived once and read from the
// archive; a lock whose holder is gone is taken over.

// Runs codex synchronously, then publishes the turn (see the state machine above).
function run(outdir, mode, codexJs) {
  const saved = JSON.parse(read(path.join(outdir, 'meta.json')));
  // Runs started before the per-role settings existed carry no model or tier; fill from the role.
  const meta = { ...roleConfig(saved.role), ...saved };
  const n = mode === 'resume' ? meta.turns : 0;
  const prompt = mode === 'resume' ? read(path.join(outdir, `message-${n}.md`)) : read(path.join(outdir, 'prompt.md'));
  const last = path.join(outdir, `last-${n}.md`);
  const r = spawnSync(process.execPath, codexArgv(codexJs, meta, last, mode), {
    input: prompt, cwd: ROOT, maxBuffer: 1 << 28, encoding: 'utf8',
  });
  const stdout = r.stdout || '';
  writeAtomic(path.join(outdir, `events-${n}.jsonl`), stdout);
  writeAtomic(path.join(outdir, `stderr-${n}.log`), (r.stderr || '') + (r.error ? `\n${r.error}` : ''));
  withLock(outdir, () => {
    const current = { ...roleConfig(saved.role), ...JSON.parse(read(path.join(outdir, 'meta.json'))) };
    const done = {
      ...current,
      threadId: current.threadId || threadIdFrom(stdout),
      // Each turn's file check is kept, so a resume's report still shows what earlier turns did.
      audit: [...(current.audit || []).filter((t) => t.turn !== n), { turn: n, lines: checkTurn(outdir, current, n) }],
    };
    saveMeta(outdir, done);
    publish(outdir, done, n, r.status, stdout);
    writeAtomic(path.join(outdir, `exit-${n}`), String(r.status ?? 1));
  });
}

// The Codex thread id in a turn's --json events, or undefined. run() and recovery share it: a
// turn that died after saving its events but before meta.json still has a thread to resume.
function threadIdFrom(events) {
  for (const line of events.split('\n')) {
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (e && (e.type === 'thread.started' || e.thread_id)) return e.thread_id || e.id;
  }
  return undefined;
}

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// The run lock: a file named `lock` holding its holder's pid, created exclusively. Every change to
// meta.json happens inside one, after re-reading meta.json. A lock whose pid is gone (or that has
// held no pid for 5 s: a holder stopped between creating and filling it) is stale and taken over:
// it is renamed aside first, and put back if what was renamed turns out to be a live holder's.
let heldLock;
process.on('exit', () => { if (heldLock) { try { fs.unlinkSync(heldLock); } catch { /* already gone */ } } });
function lockIsStale(file) {
  let text;
  let stat;
  try { text = read(file); stat = fs.statSync(file); } catch { return false; }
  const pid = Number(text);
  return Number.isSafeInteger(pid) && pid > 0 ? !alive(pid) : Date.now() - stat.mtimeMs > 5000;
}
function takeStaleLock(file) {
  const aside = `${file}.${process.pid}.stale`;
  try { fs.renameSync(file, aside); } catch { return; }
  if (!lockIsStale(aside)) { try { fs.linkSync(aside, file); } catch { /* the slot was taken; its taker holds it */ } }
  try { fs.unlinkSync(aside); } catch { /* gone */ }
}
function withLock(outdir, fn) {
  const file = path.join(outdir, 'lock');
  const deadline = Date.now() + 60000;
  for (;;) {
    try {
      const fd = fs.openSync(file, 'wx');
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      if (lockIsStale(file)) { takeStaleLock(file); continue; }
      if (Date.now() > deadline) die(`${outdir} has been locked for a minute by another wait or resume (lock file: ${file})`);
      sleep(50);
    }
  }
  heldLock = file;
  try { return fn(); } finally { heldLock = undefined; try { fs.unlinkSync(file); } catch { /* gone */ } }
}

// Writes whole or not at all: a crash mid-write leaves the previous file (or none), never half of
// one, and a reader sees the old text or the new. The only writeFileSync in this file (a test
// holds it to that). On Windows a rename over a file another process has open fails with EPERM
// or EBUSY for that moment, so it is retried for up to a second.
function writeAtomic(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  for (let attempt = 0; ; attempt += 1) {
    try { fs.renameSync(tmp, file); return; } catch (e) {
      if (attempt >= 50 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e;
      sleep(20);
    }
  }
}
const saveMeta = (outdir, meta) => writeAtomic(path.join(outdir, 'meta.json'), JSON.stringify(meta, null, 2));

// Writes turn n's report to report-<n>.md and report.md, from meta and the run directory alone, so
// writing it again gives the same text. Returns it.
function publish(outdir, meta, n, status, stdout) {
  const text = report(outdir, meta, n, status, stdout);
  writeAtomic(path.join(outdir, `report-${n}.md`), text);
  writeAtomic(path.join(outdir, 'report.md'), text);
  return text;
}

// Turn n's file check, against its baseline and the tree as it is now.
function checkTurn(outdir, meta, n) {
  const territories = territory.load(ROOT);
  return fileCheck({
    before: baseline(outdir, n), after: snapshot(), meta, siblings: findSiblings(outdir),
    holders: (f) => territory.holders(territories, f).map((t) => t.name),
  });
}

// The meta with the current turn's file check recorded as a turn that died (see recordDeath).
const withDeadTurn = (meta, lines) => ({
  ...meta, audit: [...(meta.audit || []).filter((t) => t.turn !== meta.turns), { turn: meta.turns, lines, died: true }],
});

// The snapshot a turn is judged against: the start's for turn 0, the resume handoff's after that
// (a run resumed before handoff snapshots existed falls back to the start's).
function baseline(outdir, n) {
  const own = path.join(outdir, `before-${n}.json`);
  return JSON.parse(read(n > 0 && fs.existsSync(own) ? own : path.join(outdir, 'before.json')));
}

// The other briefs' meta.json files next to this one, so the report can attribute a file to the
// concurrent brief that was allowed it. The skill's layout is <scratch>/<ws>/codex/<brief id>/run,
// so siblings are codex/*/run/meta.json; an outdir not named `run` is the older flat layout,
// codex/<brief id>, whose siblings are codex/*/meta.json. A meta.json caught mid-write is skipped.
function findSiblings(outdir) {
  const self = path.resolve(outdir);
  const nested = path.basename(self) === 'run';
  const root = nested ? path.dirname(path.dirname(self)) : path.dirname(self);
  const metaOf = (d) => (nested ? path.join(root, d, 'run', 'meta.json') : path.join(root, d, 'meta.json'));
  const parse = (p) => { try { return JSON.parse(read(p)); } catch { return undefined; } };
  return fs.readdirSync(root).map(metaOf)
    .filter((p) => path.dirname(p) !== self && fs.existsSync(p))
    .map(parse).filter((m) => m && Array.isArray(m.allowed));
}

// A test-writer's and an implementor's write rules, on paths alone. Territories and locks are
// the guard's alone; a deletion, which Edit and Write can't make, is never the role's.
const SRC_ROOT = /^(packages\/[^/]+\/)?src\//;
const TEST_FILE = /\.test(-d)?\.tsx?$/;
const ARCHITECTS_FILES = new Set(['index.ts', 'index.tsx', 'types.ts']);

// Why this change breaks the role's write rules, or undefined.
// `existedBefore(rel)` answers from the snapshot taken at start; `stubbed` lists the allowed files
// that carried an @stub marker then (undefined for a run started before it was recorded).
function guardRefusal(role, rel, kind, { existedBefore, stubbed }) {
  if (kind === 'deleted') return `a ${role} never deletes files`;
  if (!SRC_ROOT.test(rel)) return `a ${role} writes only under packages/<pkg>/src/ (or src/ in a repo bootstrapped before the workspace layout)`;
  const isTest = TEST_FILE.test(rel);
  if (role === 'test-writer') {
    if (!isTest) return 'a test-writer writes only *.test.ts(x) and *.test-d.ts(x) files';
    const base = rel.replace(TEST_FILE, '').replace(/\.slow$/, '').replace(/\.perf$/, '');
    return existedBefore(`${base}.ts`) || existedBefore(`${base}.tsx`) ? undefined : `no contract at ${base}.ts or ${base}.tsx when the brief started`;
  }
  if (isTest) return 'an implementor never edits tests';
  if (kind === 'created') return 'an implementor never creates files';
  if (ARCHITECTS_FILES.has(path.posix.basename(rel))) return "a barrel (index.ts, index.tsx) or a types.ts is the architect's, whatever it carries";
  if (!/\.tsx?$/.test(rel)) return 'an implementor edits only .ts and .tsx files';
  if (stubbed && !stubbed.includes(rel)) return 'it carried no @stub marker when the brief started';
  return undefined;
}

// One line of the file check. An allowed file the role may not write is REFUSED: the allowed list
// was wrong, and the role's rules (a Claude sub-agent's guard) would have stopped the write.
function fileLine({ file, kind, allowed, refusal, owners, siblingBriefId, workstream }) {
  if (allowed.has(file)) return refusal ? `- REFUSED ${kind} ${file} — ${refusal}` : `- ok      ${kind} ${file}`;
  const why = siblingBriefId ? `allowed to concurrent brief ${siblingBriefId} (probably that one)`
    : owners.length === 0 ? 'RESERVE — no territory: a stray write unless the orchestrator made it'
    : owners.includes(workstream) ? `STRAY — in ${workstream}'s territory but not in this brief's allowed list`
    : `in ${owners.join(', ')}'s territory (probably a sibling architect's agent)`;
  return `- CHECK   ${kind} ${file} — ${why}`;
}

// Every error Codex reported in a run's --json events, once each with a count. A speed the model
// doesn't advertise arrives here (Codex drops it from the request and still exits 0).
function codexErrors(stdout) {
  const counts = new Map();
  for (const line of stdout.split('\n')) {
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    const message = e?.type === 'error' ? e.message
      : e?.type === 'item.completed' && e.item?.type === 'error' ? e.item.message
      : e?.type === 'turn.failed' ? e.error?.message : undefined;
    if (typeof message !== 'string') continue;
    const text = message.replace(/\s+/g, ' ').trim().slice(0, 400);
    counts.set(text, (counts.get(text) || 0) + 1);
  }
  return [...counts].map(([text, count]) => (count > 1 ? `${text} (×${count})` : text));
}

// The file check for one turn: every file whose hash differs between the turn's baseline snapshot
// and `after`, one line each. `holders(file)` names the territories holding a file; `siblings` are
// the concurrent briefs' metas.
function fileCheck({ before, after, meta, holders, siblings }) {
  const allowed = new Set(meta.allowed);
  return [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter((f) => before[f] !== after[f]).sort()
    .map((file) => {
      const kind = !(file in after) ? 'deleted' : !(file in before) ? 'created' : 'modified';
      return fileLine({
        file, kind, allowed, workstream: meta.workstream,
        refusal: guardRefusal(meta.role, file, kind, { existedBefore: (f) => f in before, stubbed: meta.stubbed }),
        owners: holders(file),
        siblingBriefId: siblings.find((s) => s.allowed.includes(file))?.briefId,
      });
    });
}

// A resume's grant: files the architect adds at handoff, typically a helper stub it wrote for a
// NEEDS. They join the allowed list, and those that carry @stub now join the stubbed ones (an
// allowed file stubbed at an earlier turn stays: the implementor holds it). Recorded per turn.
// A run the earlier wrapper started has no stubbed list: its original allowed files keep the
// leniency they always had, but every grant is checked.
function mergeGrant(meta, grant, hasStub) {
  if (grant.length === 0) return meta;
  return {
    ...meta,
    allowed: [...new Set([...meta.allowed, ...grant])],
    stubbed: [...new Set([...(meta.stubbed ?? meta.allowed), ...grant.filter(hasStub)])],
    grants: [...(meta.grants || []), { turn: meta.turns, files: grant }],
  };
}

// The resume message as Codex gets it: the architect's answer, then the files it may now edit.
const resumePrompt = (message, grant) => (grant.length === 0 ? message : [
  message, '', '===== ALLOWED FILES ADDED FOR THIS TURN (you may now also create or edit these) =====', ...grant,
].join('\n'));

// The heading for a kept file check from an earlier turn.
const keptHeading = (t) => (t.legacy
  ? `## Turns 0 to ${t.turn}'s file check (kept from the earlier wrapper, cumulative since the brief started; its whole report is report-legacy.md)`
  : t.died ? `## Turn ${t.turn}'s file check (kept; the turn died, so it was taken when that was found and may include later changes)`
    : `## Turn ${t.turn}'s file check (kept)`);

// The heading for turn n's own check, which says what its baseline was (see baseline()).
const ownHeading = (outdir, n) => (n === 0 ? '## Files changed since the brief started'
  : fs.existsSync(path.join(outdir, `before-${n}.json`)) ? `## Files changed in turn ${n}, since the resume handoff`
    : `## Files changed since the brief started (turn ${n} has no handoff snapshot, so this covers every turn)`);

function report(outdir, meta, n, status, stdout) {
  const audit = meta.audit || [];
  const own = audit.find((t) => t.turn === n && !t.legacy);
  const lines = own?.lines || [];
  const earlier = audit.filter((t) => t.turn < n || (t.legacy && t.turn === n && !own)).toSorted((p, q) => p.turn - q.turn);
  const errors = codexErrors(stdout);
  const tierDropped = errors.some((e) => /service tier .* will be omitted/i.test(e));
  const speed = meta.tier ? `, ${meta.tier}${tierDropped ? ' (dropped by Codex; see errors)' : ''}` : '';
  const lastFile = path.join(outdir, `last-${n}.md`);
  return [
    `# ${meta.briefId} (${meta.role}, ${meta.model}, ${meta.effort}${speed}) — turn ${n}, codex exit ${status}`,
    `Thread: ${meta.threadId || 'unknown'}`,
    ...(errors.length ? ['', '## Codex errors', ...errors.map((e) => `- ${e}`)] : []),
    '',
    ownHeading(outdir, n) + (own?.died ? ' (the turn died: checked when that was found, so it may include later changes)' : ''),
    lines.length ? lines.join('\n') : '- none',
    ...earlier.flatMap((t) => ['', keptHeading(t), t.lines.length ? t.lines.join('\n') : '- none']),
    '',
    '## Codex report',
    fs.existsSync(lastFile) ? read(lastFile) : `(no final message; see ${path.join(outdir, `stderr-${n}.log`)})`,
  ].join('\n');
}

// Runs codex in this process. The architect starts `start` and `resume` with the Bash tool's
// run_in_background, as a shell script would, so codex.exe shares Claude Code's own console.
// The earlier detached runner had no console to hand down (Windows ignores CREATE_NO_WINDOW
// next to DETACHED_PROCESS), and a windowsHide child gets a console of its own rather than
// sharing one. With the detached runner a console window flashed on every brief on Windows;
// with this foreground launcher a real brief ran with no window (owner-observed, 2026-10-28).
// The pid, which start and resume save in meta.json before they get here, lets `wait` tell a
// killed run from a slow one.
function launch(outdir, mode, codexJs) {
  run(outdir, mode, codexJs);
}

const codexOrDie = () => findCodexJs() || die('codex CLI not found (npm i -g @openai/codex, or set CODEX_JS to its bin/codex.js)');

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

// The run's state on disk. The pid is read before the exit file: run() writes exit-<n> before its
// process ends, so a gone pid with no exit file is a turn that died.
function runState(outdir) {
  const meta = JSON.parse(read(path.join(outdir, 'meta.json')));
  const gone = Boolean(meta.pid) && !alive(meta.pid);
  const done = fs.existsSync(path.join(outdir, `exit-${meta.turns}`));
  return { meta, done, died: gone && !done };
}

// Recovery: wait and resume both meet a turn that died, and a run the earlier wrapper started.
// Each step below writes its result before the next step can overwrite anything, so a process
// stopped after any one write leaves a state the same step, run again, completes.

// A turn whose process died (its Bash task killed) wrote no exit file. The first time the death
// is seen, by wait or by resume, its file check is saved in meta.json marked died: the one run()
// saved if it got that far, else one taken now against the turn's baseline. Every later call
// reuses it. Both reports are then (re)written from meta and the turn's saved events (Codex's
// errors survive if run() got as far as saving them), so a call stopped between the save and the
// reports finishes them on the next. Returns the meta.
// A thread id found only in the events (the turn died between saving them and meta.json) is kept.
// Called under the run lock with a meta.json just read.
function recordDeath(outdir, meta) {
  const n = meta.turns;
  const eventsFile = path.join(outdir, `events-${n}.jsonl`);
  const events = fs.existsSync(eventsFile) ? read(eventsFile) : '';
  const prior = (meta.audit || []).find((t) => t.turn === n && !t.legacy);
  const withCheck = prior?.died ? meta : withDeadTurn(meta, prior ? prior.lines : checkTurn(outdir, meta, n));
  const next = { ...withCheck, threadId: withCheck.threadId || threadIdFrom(events) };
  if (JSON.stringify(next) !== JSON.stringify(meta)) saveMeta(outdir, next);
  publish(outdir, next, n, `none: pid ${meta.pid} gone, no exit file`, events);
  return next;
}

// A run the earlier wrapper started has no meta.audit, and its report.md holds a file check
// cumulative since the brief started. Its file check is kept as the audit of the turns it
// covered (all of them when the last turn finished, all but the last when that one died; none
// when no turn finished).
function importLegacy(meta, text, lastDone) {
  const section = text.split(/\r?\n## /).find((s) => s.startsWith('Files changed since the brief started'));
  const lines = section ? section.split(/\r?\n/).slice(1).filter((l) => l.startsWith('- ') && l !== '- none') : [];
  const turn = lastDone ? meta.turns : meta.turns - 1;
  return { ...meta, audit: turn < 0 ? [] : [{ turn, lines, legacy: true }] };
}

// Adopts such a run before wait or resume replaces anything: report.md is copied to
// report-legacy.md once, atomically (so an archive that exists is whole), the import always
// reads that copy (report.md may have been rewritten since a stopped attempt), and meta.json is
// saved last. A run with no report.md and no copy (no turn of it finished) has nothing to adopt.
function adoptLegacy(outdir, meta, lastDone) {
  if (Array.isArray(meta.audit)) return meta;
  const current = path.join(outdir, 'report.md');
  const archive = path.join(outdir, 'report-legacy.md');
  if (!fs.existsSync(archive)) {
    if (!fs.existsSync(current)) return meta;
    writeAtomic(archive, read(current));
  }
  const next = importLegacy(meta, read(archive), lastDone);
  saveMeta(outdir, next);
  return next;
}

// The next turn's meta: the turn count moved, the wrapper starting it as its pid from the first
// write (wait would otherwise take the previous, dead pid for this turn's), and any grant merged.
const nextTurn = (meta, added, hasStubFn, pid) => mergeGrant({ ...meta, turns: meta.turns + 1, pid }, added, hasStubFn);

// Where turn `want` stands (the current turn when `want` is undefined): `pending` when it hasn't
// been published yet (no meta.json, as at the very start, or meta.json still on an earlier turn,
// as while a resume takes its snapshot), `running`, `done`, or `died`. A later turn in meta.json
// means `want` is over, and its own audit entry says how it ended.
function turnState(outdir, want) {
  const metaFile = path.join(outdir, 'meta.json');
  if (!fs.existsSync(metaFile)) return { status: 'pending', n: want ?? 0 };
  const { meta, done, died } = runState(outdir);
  const n = want ?? meta.turns;
  if (meta.turns < n) return { meta, n, status: 'pending' };
  if (meta.turns > n) return { meta, n, over: true, status: (meta.audit || []).some((t) => t.turn === n && t.died) ? 'died' : 'done' };
  return { meta, n, status: done ? 'done' : died ? 'died' : 'running' };
}

// Turn n's report: its own report-<n>.md; for a turn the earlier wrapper ran, its archived report
// (cumulative through the last turn it covers); for the current turn of a run never adopted, the
// report.md that wrapper wrote. Undefined when none of these exists.
function reportFor(outdir, meta, n) {
  const own = path.join(outdir, `report-${n}.md`);
  if (fs.existsSync(own)) return read(own);
  const legacy = (meta?.audit || []).find((t) => t.legacy && t.turn >= n);
  const archive = path.join(outdir, 'report-legacy.md');
  if (legacy && fs.existsSync(archive)) {
    return `(turn ${n} ran under the earlier wrapper; its report, cumulative through turn ${legacy.turn}, follows)\n\n${read(archive)}`;
  }
  const current = path.join(outdir, 'report.md');
  if (meta && !Array.isArray(meta.audit) && n === meta.turns && fs.existsSync(current)) return read(current);
  return undefined;
}

// How long a turn may stay unpublished before wait gives up on it: longer than a resume's
// snapshot and handoff. The environment variable exists for the tests.
const publishGraceMs = () => 1000 * Number(process.env.CODEX_SUBAGENT_PUBLISH_GRACE_SECONDS || 120);

// Exit codes: 0 the turn is done (its report printed); 3 still running, or not published yet and
// still within the grace; 4 it died (its kept file check printed); 5 not published within the
// grace; 6 it ended but no report for it exists.
function wait(outdir, seconds, want) {
  const started = Date.now();
  const deadline = started + seconds * 1000;
  const grace = started + publishGraceMs();
  let state = turnState(outdir, want);
  while (Date.now() < deadline && (state.status === 'running' || (state.status === 'pending' && Date.now() < grace))) {
    sleep(1000);
    state = turnState(outdir, want);
  }
  // A death is recorded under the run lock, with the turn re-read there: the turn may have been
  // recorded and moved on by a resume while this wait was looking.
  if (state.status === 'died' && !state.over) {
    state = withLock(outdir, () => {
      const now = turnState(outdir, want);
      if (now.status === 'died' && !now.over) recordDeath(outdir, adoptLegacy(outdir, now.meta, false));
      return turnState(outdir, want);
    });
  }
  const { meta, n } = state;
  const id = meta?.briefId || path.basename(path.resolve(outdir, '..'));
  if (state.status === 'pending') {
    const where = meta ? `the run is still at turn ${meta.turns}` : 'there is no meta.json yet';
    const late = Date.now() >= grace;
    process.stdout.write(late
      ? `${id}: turn ${n} was not published within ${publishGraceMs() / 1000} s (${where}): its start or resume refused or crashed before publishing it, or none was run. Read that Bash task's output.\n`
      : `${id}: turn ${n} hasn't started yet (${where}); call wait again\n`);
    process.exit(late ? 5 : 3);
  }
  if (state.status === 'running') { process.stdout.write(`${id}: still running (turn ${n})\n`); process.exit(3); }
  const text = reportFor(outdir, meta, n);
  if (text === undefined) { process.stdout.write(`${id}: turn ${n} ended, but no report exists for turn ${n}\n`); process.exit(6); }
  if (state.status === 'died') {
    process.stdout.write(`${id}: died (turn ${n}; its process was gone with no exit file). Its Bash task was killed; its file check is below and kept. Start a fresh brief, or resume if it has a thread id.\n\n${text}\n`);
    process.exit(4);
  }
  process.stdout.write(text + '\n');
}

// The wait command for turn n, as the architect pastes it into Bash (Git Bash on Windows): run
// from the repository root, forward slashes, every path single-quoted.
const shellQuote = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
const forward = (p) => p.replace(/\\/g, '/');
const waitCommand = (outdir, n) => `node ${shellQuote(forward(path.relative(ROOT, __filename)))} wait ${shellQuote(forward(path.resolve(outdir)))} 540 ${n}`;

// One repo-relative path per line, slashes forward.
const parseList = (text) => text.split(/\r?\n/).map((s) => s.trim().replace(/\\/g, '/')).filter(Boolean);
// The guard checks the marker before a write; afterwards an implemented body has dropped it.
const hasStub = (rel) => { try { return read(path.join(ROOT, rel)).includes('@stub'); } catch { return false; } };

module.exports = {
  findSiblings, TIERS, roleConfig, configError, buildPrompt, codexArgv, guardRefusal, fileLine, fileCheck, mergeGrant,
  resumePrompt, withDeadTurn, importLegacy, nextTurn, codexErrors, snapshot,
};

const [cmd, ...a] = require.main === module ? process.argv.slice(2) : ['--required'];
if (cmd === '--required') {
  // Loaded by a test: no CLI.
} else if (cmd === 'start') {
  const [role, workstream, briefFile, allowedFile, outdir, effortArg] = a;
  if (!['test-writer', 'implementor'].includes(role) || !outdir) die('usage: start <test-writer|implementor> <workstream> <brief.md> <allowed.txt> <outdir> [effort]');
  const codexJs = codexOrDie();
  // The role's settings, with the brief's own effort as a one-off override. Checked before any
  // directory exists, so a refusal leaves nothing behind.
  const cfg = roleConfig(role);
  const { model, tier } = cfg;
  const effort = effortArg || cfg.effort;
  checkConfig({ model, tier });
  if (fs.existsSync(path.join(outdir, 'meta.json'))) die(`${outdir} already holds a brief; use a fresh directory or resume`);
  fs.mkdirSync(outdir, { recursive: true });
  const brief = read(briefFile);
  const allowed = parseList(read(allowedFile));
  const briefId = (brief.match(/Brief\s+([TI]-[\w.-]+)/) || [])[1] || path.basename(outdir);
  const stubbed = allowed.filter(hasStub);
  // The baseline and the prompt first, then meta.json with this wrapper's pid: until meta.json
  // exists, wait reports turn 0 as not started, and from then on it has a pid to watch.
  writeAtomic(path.join(outdir, 'before.json'), JSON.stringify(snapshot()));
  writeAtomic(path.join(outdir, 'prompt.md'), buildPrompt(role, workstream, brief, allowed, readDocs(role)));
  saveMeta(outdir, { briefId, role, workstream, model, effort, tier, allowed, stubbed, turns: 0, pid: process.pid });
  process.stdout.write(`${briefId}: started on ${model} (${effort}${tier ? `, ${tier}` : ''}); wait with: ${waitCommand(outdir, 0)}\n`);
  launch(outdir, 'start', codexJs);
} else if (cmd === 'resume') {
  const [outdir, messageFile, addedFile] = a;
  if (!outdir || !messageFile) die('usage: resume <outdir> <message.md> [added.txt]');
  if (!fs.existsSync(path.join(outdir, 'meta.json'))) die(`${outdir} holds no brief (no meta.json); start one`);
  const message = read(messageFile);
  const added = addedFile ? parseList(read(addedFile)) : [];
  const codexJs = codexOrDie();
  // The handoff, under the run lock with the turn re-read there (a wait may be recording the
  // same death). meta.json goes last: until it does, the previous turn is still the current one,
  // and a resume run again redoes the handoff files.
  const meta = withLock(outdir, () => {
    const { meta: saved, done, died } = runState(outdir);
    if (!done && !died) die(`${saved.briefId} is still running`);
    checkConfig({ ...roleConfig(saved.role), ...saved });
    const adopted = adoptLegacy(outdir, saved, done);
    const checked = died ? recordDeath(outdir, adopted) : adopted;
    if (!checked.threadId) die(`${saved.briefId} has no Codex thread id to resume (its first turn ended before Codex started a thread); start a fresh brief`);
    const next = nextTurn(checked, added, hasStub, process.pid);
    // This turn's baseline: what the architect changed at handoff (a helper stub for a NEEDS, its
    // tests, a fixed contract) is not the run's doing.
    writeAtomic(path.join(outdir, `before-${next.turns}.json`), JSON.stringify(snapshot()));
    writeAtomic(path.join(outdir, `message-${next.turns}.md`), resumePrompt(message, added));
    saveMeta(outdir, next);
    return next;
  });
  process.stdout.write(`${meta.briefId}: resumed (turn ${meta.turns}); wait with: ${waitCommand(outdir, meta.turns)}\n`);
  launch(outdir, 'resume', codexJs);
} else if (cmd === 'wait') {
  const [outdir, secondsArg, turnArg] = a;
  if (!outdir || (turnArg !== undefined && !/^\d+$/.test(turnArg))) die('usage: wait <outdir> [seconds=540] [turn]');
  wait(outdir, Number(secondsArg || 540), turnArg === undefined ? undefined : Number(turnArg));
} else {
  die('usage: start | wait | resume (see the header of this file)');
}
