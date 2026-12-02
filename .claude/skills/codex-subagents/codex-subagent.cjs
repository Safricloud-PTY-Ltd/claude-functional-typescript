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
// The invariant: one driver per run directory. One start claims it; after that, wait and resume
// run one after the other, never two at once on the same run. The run lock enforces it and is
// never taken over: a lock left by a process that died is cleared by hand. A run directory from
// the wrapper before this version (no `audit` or `stubbed` in meta.json) is refused, untouched.
//
// <allowed.txt>, [added.txt]: one repo-relative path per line, the files the brief may create or edit.
// <outdir>: a fresh directory under the scratchpad, one per brief (e.g. .../scratchpad/runtime/codex/I-runtime-3.2/run).
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');
const { StringDecoder } = require('node:string_decoder');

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
// Files, their writer, and the order. Whole files are written with writeAtomic (temp file, then
// rename: a reader sees the old text or the new, never part); the two streams are written into
// .part files and renamed in whole by moveInto. Every change to meta.json is made under the run
// lock with meta.json re-read inside it. The lock backs up the invariant in the header; it is not
// a licence for two drivers.
//
//   start   claims the directory (a non-recursive mkdir: a second start fails there), then
//           before.json, prompt.md, then meta.json {turns: 0, pid, audit: [], stubbed}
//                                                                               -> turn 0 published
//   resume  takes the lock first; under it: record a dead turn, recover a lost thread id; then
//           before-<n>.json, message-<n>.md, then meta.json {turns: n, pid: its own}
//                                                                               -> turn n published
//   run     (in start's or resume's process, after publishing) opens events-<n>.jsonl.part and
//           stderr-<n>.log.part, spawns codex and saves its workerPid under the lock; the streams
//           go into the .part files as they arrive and codex writes last-<n>.md; when codex
//           exits, both .part files are renamed into place, then under the lock: meta.json
//           (thread id, the turn's file check), report-<n>.md and report.md, and exit-<n> last
//                                                                               -> turn n done
//   wait    reads only, except where it records a death, under the lock, as resume does
//
// What a reader of turn n sees (wait's turnState):
//   no meta.json, or meta.json on turn < n   pending: not published yet. Late, and wait exits 5
//                                             (its start or resume refused or crashed), only when
//                                             all of: the grace (120 s) has passed since the run
//                                             directory's last change, which a start or resume
//                                             makes and a looking wait doesn't; this wait has
//                                             watched it pending for 10 s; no live process holds
//                                             the lock (a lock older than its 60 s timeout plus
//                                             the grace doesn't count, against pid reuse); and
//                                             turn n-1 isn't running. If turn n-1's processes are
//                                             gone with no exit file and no death recorded, the
//                                             same 10 s and lock rules hold, then wait exits 4,
//                                             naming `wait <n-1>` to record that death
//   meta.json on n, exit-<n>                  done; the reports were written before exit-<n>
//   meta.json on n, pid or workerPid alive    running
//   meta.json on n, both gone, no exit-<n>    died: the turn's processes stopped mid-turn; once
//                                             recorded in the audit, final whatever pids do
//   meta.json on a turn > n                   over; its audit entry says whether it died
//
// A crash after any one write leaves a state the same step completes when run again: a resume
// stopped before its meta.json leaves the previous turn current; a death is recorded once and its
// reports rewritten on every later sighting. A crash inside the lock leaves the lock behind: the
// next resume, or a wait that would record a death, refuses with its path until it is deleted by
// hand; a wait on a pending turn takes no lock, and reports 5 once the lock is too old to count.

// Runs codex, then publishes the turn (see the state machine above). The worker's pid is saved as
// soon as it exists: killing only this wrapper can leave Codex running (on Linux it keeps going,
// reparented), and a turn counts as running while either process lives.
function run(outdir, mode, codexJs) {
  const meta = JSON.parse(read(path.join(outdir, 'meta.json')));
  const n = mode === 'resume' ? meta.turns : 0;
  const prompt = mode === 'resume' ? read(path.join(outdir, `message-${n}.md`)) : read(path.join(outdir, 'prompt.md'));
  const last = path.join(outdir, `last-${n}.md`);
  // Each chunk goes to a .part file as it arrives, so nothing of either stream is held in memory
  // (a stream past V8's string limit would otherwise throw after a good run); renamed on publish.
  const eventsFile = path.join(outdir, `events-${n}.jsonl`);
  const stderrFile = path.join(outdir, `stderr-${n}.log`);
  const eventsFd = fs.openSync(`${eventsFile}.part`, 'w');
  const stderrFd = fs.openSync(`${stderrFile}.part`, 'w');
  const child = spawn(process.execPath, codexArgv(codexJs, meta, last, mode), { cwd: ROOT });
  withLock(outdir, () => saveMeta(outdir, { ...JSON.parse(read(path.join(outdir, 'meta.json'))), workerPid: child.pid }));
  let finished = false;
  child.stdout.on('data', (d) => { if (!finished) fs.writeSync(eventsFd, d); });
  child.stderr.on('data', (d) => { if (!finished) fs.writeSync(stderrFd, d); });
  child.stdin.on('error', () => { /* the worker stopped reading; its exit says why */ });
  child.stdin.end(prompt);
  const finish = (status, failure) => {
    if (finished) return;
    finished = true;
    if (failure) fs.writeSync(stderrFd, `\n${failure}`);
    fs.closeSync(eventsFd);
    fs.closeSync(stderrFd);
    moveInto(`${eventsFile}.part`, eventsFile);
    moveInto(`${stderrFile}.part`, stderrFile);
    publishTurn(outdir, n, status);
  };
  child.on('error', (e) => finish(null, String(e)));
  child.on('close', (status) => finish(status));
}

// The end of a turn whose worker exited and whose events and stderr are in place: under the lock,
// meta.json, both reports, and exit-<n> last.
function publishTurn(outdir, n, status) {
  const scan = scanEvents(fileLines(path.join(outdir, `events-${n}.jsonl`)));
  withLock(outdir, () => {
    const current = JSON.parse(read(path.join(outdir, 'meta.json')));
    const done = {
      ...current,
      threadId: current.threadId || scan.threadId,
      // Each turn's file check is kept, so a resume's report still shows what earlier turns did.
      audit: [...(current.audit || []).filter((t) => t.turn !== n), { turn: n, lines: checkTurn(outdir, current, n) }],
    };
    saveMeta(outdir, done);
    publish(outdir, done, n, status, scan.errors);
    writeAtomic(path.join(outdir, `exit-${n}`), String(status ?? 1));
  });
}

// What the report needs from a turn's --json events, read one line at a time: the Codex thread id
// (run() and recovery share it: a turn that died after its events but before meta.json still has
// a thread to resume), and every error Codex reported, once each with a count. A speed the model
// doesn't advertise arrives as such an error (Codex drops it from the request and still exits 0).
function scanEvents(lines) {
  let threadId;
  const counts = new Map();
  for (const line of lines) {
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (!e || typeof e !== 'object') continue;
    if (!threadId && (e.type === 'thread.started' || e.thread_id)) threadId = e.thread_id || e.id;
    const message = e.type === 'error' ? e.message
      : e.type === 'item.completed' && e.item?.type === 'error' ? e.item.message
      : e.type === 'turn.failed' ? e.error?.message : undefined;
    if (typeof message !== 'string') continue;
    const text = message.replace(/\s+/g, ' ').trim().slice(0, 400);
    counts.set(text, (counts.get(text) || 0) + 1);
  }
  return { threadId, errors: [...counts].map(([text, count]) => (count > 1 ? `${text} (×${count})` : text)) };
}
const codexErrors = (stdout) => scanEvents(stdout.split('\n')).errors;

// A file's lines, read in chunks of CODEX_SUBAGENT_READ_CHUNK bytes (1 MiB): no more than a chunk
// and one line is held at a time, and a line longer than CODEX_SUBAGENT_LINE_CAP characters
// (16 Mi; no event the report needs is that long) is skipped. The variables exist for the tests.
function* fileLines(file) {
  const size = Number(process.env.CODEX_SUBAGENT_READ_CHUNK || 1 << 20);
  const cap = Number(process.env.CODEX_SUBAGENT_LINE_CAP || 1 << 24);
  const fd = fs.openSync(file, 'r');
  const decoder = new StringDecoder('utf8');
  const buffer = Buffer.alloc(size);
  let rest = '';
  let skipping = false;
  try {
    for (;;) {
      const got = fs.readSync(fd, buffer, 0, size, null);
      const parts = (rest + (got > 0 ? decoder.write(buffer.subarray(0, got)) : decoder.end())).split('\n');
      rest = parts.pop();
      for (const line of parts) {
        if (skipping) skipping = false;
        else yield line;
      }
      if (rest.length > cap) { rest = ''; skipping = true; }
      if (got === 0) break;
    }
    if (!skipping && rest) yield rest;
  } finally {
    fs.closeSync(fd);
  }
}

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// The run lock: a file named `lock` holding its holder's pid, created exclusively and deleted only
// by its holder (on return, or on exit). It is never taken over, so nothing but its holder can
// delete a live lock. A lock whose pid is gone (or that has held no pid for 5 s: a holder stopped
// between creating and filling it) is refused with its path, to be deleted by hand once no wait or
// resume is running on the brief. A live holder is waited for, up to a minute.
let heldLock;
process.on('exit', () => { if (heldLock) { try { fs.unlinkSync(heldLock); } catch { /* already gone */ } } });
function lockIsDead(file) {
  let text;
  let stat;
  try { text = read(file); stat = fs.statSync(file); } catch { return false; }
  const pid = Number(text);
  return Number.isSafeInteger(pid) && pid > 0 ? !alive(pid) : Date.now() - stat.mtimeMs > 5000;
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
      if (lockIsDead(file)) die(`${forward(file)} is left from a run that died; delete it if no wait or resume is running on this brief`);
      if (Date.now() > deadline) die(`${outdir} has been locked for a minute by another wait or resume (lock file: ${file}); only one driver may run on a brief at a time`);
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
  moveInto(tmp, file);
}
function moveInto(from, file) {
  for (let attempt = 0; ; attempt += 1) {
    try { fs.renameSync(from, file); return; } catch (e) {
      if (attempt >= 50 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e;
      sleep(20);
    }
  }
}
const saveMeta = (outdir, meta) => writeAtomic(path.join(outdir, 'meta.json'), JSON.stringify(meta, null, 2));

// Writes turn n's report to report-<n>.md and report.md, from meta and the run directory alone, so
// writing it again gives the same text. Returns it.
function publish(outdir, meta, n, status, errors) {
  const text = report(outdir, meta, n, status, errors);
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

// The snapshot a turn is judged against: the start's for turn 0, the resume handoff's after that.
const baseline = (outdir, n) => JSON.parse(read(path.join(outdir, n === 0 ? 'before.json' : `before-${n}.json`)));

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
// `existedBefore(rel)` answers from the turn's baseline snapshot; `stubbed` lists the allowed
// files that carried an @stub marker when they were granted.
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
  if (!stubbed.includes(rel)) return 'it carried no @stub marker when the brief started';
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
function mergeGrant(meta, grant, hasStub) {
  if (grant.length === 0) return meta;
  return {
    ...meta,
    allowed: [...new Set([...meta.allowed, ...grant])],
    stubbed: [...new Set([...meta.stubbed, ...grant.filter(hasStub)])],
    grants: [...(meta.grants || []), { turn: meta.turns, files: grant }],
  };
}

// The resume message as Codex gets it: the architect's answer, then the files it may now edit.
const resumePrompt = (message, grant) => (grant.length === 0 ? message : [
  message, '', '===== ALLOWED FILES ADDED FOR THIS TURN (you may now also create or edit these) =====', ...grant,
].join('\n'));

// The heading for a kept file check from an earlier turn.
const keptHeading = (t) => (t.died
  ? `## Turn ${t.turn}'s file check (kept; the turn died, so it was taken when that was found and may include later changes)`
  : `## Turn ${t.turn}'s file check (kept)`);

// The heading for turn n's own check, which says what its baseline was (see baseline()).
const ownHeading = (n) => (n === 0 ? '## Files changed since the brief started' : `## Files changed in turn ${n}, since the resume handoff`);

// `errors` is what scanEvents found in the turn's events.
function report(outdir, meta, n, status, errors) {
  const audit = meta.audit || [];
  const own = audit.find((t) => t.turn === n);
  const lines = own?.lines || [];
  const earlier = audit.filter((t) => t.turn < n).toSorted((p, q) => p.turn - q.turn);
  const tierDropped = errors.some((e) => /service tier .* will be omitted/i.test(e));
  const speed = meta.tier ? `, ${meta.tier}${tierDropped ? ' (dropped by Codex; see errors)' : ''}` : '';
  const lastFile = path.join(outdir, `last-${n}.md`);
  return [
    `# ${meta.briefId} (${meta.role}, ${meta.model}, ${meta.effort}${speed}) — turn ${n}, codex exit ${status}`,
    `Thread: ${meta.threadId || 'unknown'}`,
    ...(errors.length ? ['', '## Codex errors', ...errors.map((e) => `- ${e}`)] : []),
    '',
    ownHeading(n) + (own?.died ? ' (the turn died: checked when that was found, so it may include later changes)' : ''),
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

// Whether a process lives. On Linux an exited child its parent hasn't reaped (state Z, or X while
// being reaped) still answers signal 0, so /proc/<pid>/stat is read there: such a pid is gone.
const alive = (pid) => {
  try { process.kill(pid, 0); } catch { return false; }
  if (process.platform !== 'linux') return true;
  try {
    const stat = read(`/proc/${pid}/stat`);
    const state = stat.charAt(stat.lastIndexOf(')') + 2);
    return state !== 'Z' && state !== 'X';
  } catch { return true; }
};

// The run's state on disk. The pid is read before the exit file: run() writes exit-<n> before its
// process ends, so a gone pid with no exit file is a turn that died.
// The turn is running while its wrapper (pid) or its Codex worker (workerPid) lives; it died only
// when both are gone. A death already recorded for the current turn is final: a reused pid must
// not bring it back to life.
function runState(outdir) {
  const meta = JSON.parse(read(path.join(outdir, 'meta.json')));
  const living = [meta.pid, meta.workerPid].some((p) => Boolean(p) && alive(p));
  const done = fs.existsSync(path.join(outdir, `exit-${meta.turns}`));
  const recorded = (meta.audit || []).some((t) => t.turn === meta.turns && t.died);
  return { meta, done, died: !done && (recorded || (Boolean(meta.pid) && !living)) };
}

// Recovery: wait and resume both meet a turn that died. Each step below writes its result before
// the next step can overwrite anything, so a process stopped after any one write leaves a state
// the same step, run again, completes.

// A run directory written by the wrapper before this version has no `audit` or `stubbed` in its
// meta.json (start writes both into the first one). It is refused, and nothing in it is touched.
function refuseOldRun(meta) {
  if (!Array.isArray(meta.audit) || !Array.isArray(meta.stubbed)) {
    die(`${meta.briefId || 'this run'}: this run was started by the wrapper before this version; its report.md is intact; start a fresh brief`);
  }
  return meta;
}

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
  // The turn's events: published if run() got that far, else the .part it was streaming into.
  const eventsFile = [`events-${n}.jsonl`, `events-${n}.jsonl.part`].map((f) => path.join(outdir, f)).find((f) => fs.existsSync(f));
  const scan = eventsFile ? scanEvents(fileLines(eventsFile)) : { threadId: undefined, errors: [] };
  const prior = meta.audit.find((t) => t.turn === n);
  const withCheck = prior?.died ? meta : withDeadTurn(meta, prior ? prior.lines : checkTurn(outdir, meta, n));
  const next = { ...withCheck, threadId: withCheck.threadId || scan.threadId };
  if (JSON.stringify(next) !== JSON.stringify(meta)) saveMeta(outdir, next);
  publish(outdir, next, n, `none: pid ${meta.pid} gone, no exit file`, scan.errors);
  return next;
}

// The next turn's meta: the turn count moved, the wrapper starting it as its pid from the first
// write (wait would otherwise take the previous, dead pid for this turn's), and any grant merged.
const nextTurn = (meta, added, hasStubFn, pid) => mergeGrant({ ...meta, turns: meta.turns + 1, pid, workerPid: undefined }, added, hasStubFn);

// Where turn `want` stands (the current turn when `want` is undefined): `pending` when it hasn't
// been published yet (no meta.json, as at the very start, or meta.json still on an earlier turn,
// as while a resume takes its snapshot), `running`, `done`, or `died`. A later turn in meta.json
// means `want` is over, and its own audit entry says how it ended.
function turnState(outdir, want) {
  const metaFile = path.join(outdir, 'meta.json');
  if (!fs.existsSync(metaFile)) return { status: 'pending', n: want ?? 0 };
  const { meta, done, died } = runState(outdir);
  refuseOldRun(meta);
  const n = want ?? meta.turns;
  // For a pending turn, how the turn before it stands, when meta.json is on that one: done, its
  // death recorded, died with nothing recorded yet, or running.
  const recorded = meta.audit.some((t) => t.turn === meta.turns && t.died);
  const previous = done ? 'done' : recorded ? 'recorded' : died ? 'died' : 'running';
  if (meta.turns < n) return { meta, n, status: 'pending', previous: meta.turns === n - 1 ? previous : undefined };
  if (meta.turns > n) return { meta, n, over: true, status: meta.audit.some((t) => t.turn === n && t.died) ? 'died' : 'done' };
  return { meta, n, status: done ? 'done' : died ? 'died' : 'running' };
}

// Turn n's own report-<n>.md, or undefined when it doesn't exist. Never another turn's.
function reportFor(outdir, n) {
  const own = path.join(outdir, `report-${n}.md`);
  return fs.existsSync(own) ? read(own) : undefined;
}

// How long a turn may stay unpublished before wait gives up on it: longer than a resume's
// snapshot and handoff. The environment variable exists for the tests.
const publishGraceMs = () => 1000 * Number(process.env.CODEX_SUBAGENT_PUBLISH_GRACE_SECONDS || 120);

// When an unpublished turn's grace runs out, from what is on disk, so a series of short waits
// reaches it as one long one would. It counts from the run directory's mtime, which moves when a
// start or resume adds a file there (the lock, a handoff file) and never when a wait only looks;
// from the waiter's own start if the directory doesn't exist (its start refused before claiming
// it, and that start's own Bash task says why). While turn n-1 is still running, there is no grace.
function graceEnd(outdir, { previous }, started) {
  if (previous === 'running') return Infinity;
  let anchor;
  try { anchor = fs.statSync(outdir).mtimeMs; } catch { anchor = started; }
  return anchor + publishGraceMs();
}

// How long a wait must itself watch a turn pending before calling it late: longer than a cold
// start of the resume it races (Defender, or a box busy with tests). The variable is for the tests.
const minWatchMs = () => 1000 * Number(process.env.CODEX_SUBAGENT_MIN_WATCH_SECONDS || 10);

// Whether a live process holds the run lock: a start or resume is at work, so nothing is late. A
// lock older than its 60 s timeout plus the grace doesn't count (its pid may have been reused);
// for lateness only: such a lock is still never taken over.
const lockLive = (outdir) => {
  const file = path.join(outdir, 'lock');
  try {
    if (Date.now() - fs.statSync(file).mtimeMs > 60000 + publishGraceMs()) return false;
    const pid = Number(read(file));
    return pid > 0 && alive(pid);
  } catch { return false; }
};

// Exit codes: 0 the turn is done (its report printed); 2 refused (a run from the wrapper before
// this version, a lock left by a process that died, to be deleted by hand, or a lock held for a
// minute by another driver); 3 still running, or not published yet and within the grace; 4 it
// died (its kept file check printed); 5 not published within the grace; 6 it ended but no report
// for it exists. Each sets process.exitCode and returns: process.exit() can cut a long report short
// on a POSIX pipe (measured: 65,536 of 8,388,616 bytes reached a slow reader).
function wait(outdir, seconds, want) {
  const started = Date.now();
  const deadline = started + seconds * 1000;
  // A pending turn is watched for at least the minimum, whatever `seconds` says, so that a wait
  // can always reach exit 5.
  const until = (state) => (state.status === 'pending' ? Math.max(deadline, started + minWatchMs()) : deadline);
  const watched = () => Date.now() - started >= minWatchMs() && !lockLive(outdir);
  const late = (state) => state.status === 'pending' && watched() && Date.now() >= graceEnd(outdir, state, started);
  // Turn n-1 died and nothing recorded it, and no resume (which would record it) is at work.
  const previousDied = (state) => state.status === 'pending' && state.previous === 'died' && watched();
  let state = turnState(outdir, want);
  while (Date.now() < until(state) && !previousDied(state) && (state.status === 'running' || (state.status === 'pending' && !late(state)))) {
    sleep(1000);
    state = turnState(outdir, want);
  }
  if (previousDied(state)) {
    process.stdout.write(`${state.meta.briefId}: turn ${state.n - 1} died before turn ${state.n} was published (its processes are gone, with no exit file). Record it and read its file check with: ${waitCommand(outdir, state.n - 1)}\n`);
    process.exitCode = 4;
    return;
  }
  // A death is recorded under the run lock, with the turn re-read there: the turn may have been
  // recorded and moved on by a resume while this wait was looking.
  if (state.status === 'died' && !state.over) {
    state = withLock(outdir, () => {
      const now = turnState(outdir, want);
      if (now.status === 'died' && !now.over) recordDeath(outdir, now.meta);
      return turnState(outdir, want);
    });
  }
  const { meta, n } = state;
  const id = meta?.briefId || path.basename(path.resolve(outdir, '..'));
  if (state.status === 'pending') {
    const where = meta ? `the run is still at turn ${meta.turns}` : 'there is no meta.json yet';
    const over = late(state);
    process.stdout.write(over
      ? `${id}: turn ${n} was not published within ${publishGraceMs() / 1000} s (${where}): its start or resume refused or crashed before publishing it, or none was run. Read that Bash task's output.\n`
      : `${id}: turn ${n} hasn't started yet (${where}); call wait again\n`);
    process.exitCode = over ? 5 : 3;
    return;
  }
  if (state.status === 'running') { process.stdout.write(`${id}: still running (turn ${n})\n`); process.exitCode = 3; return; }
  const text = reportFor(outdir, n);
  if (text === undefined) { process.stdout.write(`${id}: turn ${n} ended, but no report exists for turn ${n}\n`); process.exitCode = 6; return; }
  if (state.status === 'died') {
    process.stdout.write(`${id}: died (turn ${n}; its processes were gone with no exit file). Its Bash task was killed; its file check is below and kept. Start a fresh brief, or resume if it has a thread id.\n\n${text}\n`);
    process.exitCode = 4;
    return;
  }
  process.stdout.write(text + '\n');
}

// The wait command for turn n, as the architect pastes it into Bash (Git Bash on Windows): run
// from the repository root, forward slashes, every path single-quoted. Only the platform's own
// separator is turned into `/`: on POSIX a backslash can be part of a directory's name.
const shellQuote = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
const forward = (p) => p.split(path.sep).join('/');
const waitCommand = (outdir, n) => `node ${shellQuote(forward(path.relative(ROOT, __filename)))} wait ${shellQuote(forward(path.resolve(outdir)))} 540 ${n}`;

// One repo-relative path per line, slashes forward.
const parseList = (text) => text.split(/\r?\n/).map((s) => s.trim().replace(/\\/g, '/')).filter(Boolean);
// The guard checks the marker before a write; afterwards an implemented body has dropped it.
const hasStub = (rel) => { try { return read(path.join(ROOT, rel)).includes('@stub'); } catch { return false; } };

module.exports = {
  findSiblings, TIERS, roleConfig, configError, buildPrompt, codexArgv, guardRefusal, fileLine, fileCheck, mergeGrant,
  resumePrompt, withDeadTurn, nextTurn, codexErrors, snapshot,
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
  const brief = read(briefFile);
  const allowed = parseList(read(allowedFile));
  // The run directory is claimed with a non-recursive mkdir, so a second start on it fails here,
  // before any file of the first is touched (one start per run directory).
  fs.mkdirSync(path.dirname(path.resolve(outdir)), { recursive: true });
  try { fs.mkdirSync(outdir); } catch (e) {
    if (e.code === 'EEXIST') die(`${outdir} already exists (one start per run directory). If it holds a meta.json, the brief was started: wait on it or resume it. If not, a start was stopped before publishing it: use a fresh directory`);
    throw e;
  }
  const briefId = (brief.match(/Brief\s+([TI]-[\w.-]+)/) || [])[1] || path.basename(outdir);
  const stubbed = allowed.filter(hasStub);
  // The baseline and the prompt first, then meta.json with this wrapper's pid, an empty audit and
  // the stubbed list: until meta.json exists, wait reports turn 0 as not started, and from then on
  // it has a pid to watch and can never be taken for the earlier wrapper's run.
  writeAtomic(path.join(outdir, 'before.json'), JSON.stringify(snapshot()));
  writeAtomic(path.join(outdir, 'prompt.md'), buildPrompt(role, workstream, brief, allowed, readDocs(role)));
  saveMeta(outdir, { briefId, role, workstream, model, effort, tier, allowed, stubbed, audit: [], turns: 0, pid: process.pid });
  process.stdout.write(`${briefId}: started on ${model} (${effort}${tier ? `, ${tier}` : ''}); wait with: ${waitCommand(outdir, 0)}\n`);
  launch(outdir, 'start', codexJs);
} else if (cmd === 'resume') {
  const [outdir, messageFile, addedFile] = a;
  if (!outdir || !messageFile) die('usage: resume <outdir> <message.md> [added.txt]');
  if (!fs.existsSync(path.join(outdir, 'meta.json'))) die(`${outdir} holds no meta.json. If the directory exists, its start was stopped before publishing the brief: start a fresh directory. If not, no brief was started there`);
  // The whole handoff runs under the run lock, taken first so that a wait looking now sees a resume
  // at work (the lock, and the directory's mtime, which it moves), with the turn re-read inside.
  // meta.json goes last: until it does, the previous turn is still the current one, and a resume
  // run again redoes the handoff files.
  let codexJs;
  const meta = withLock(outdir, () => {
    refuseOldRun(JSON.parse(read(path.join(outdir, 'meta.json'))));
    const message = read(messageFile);
    const added = addedFile ? parseList(read(addedFile)) : [];
    codexJs = codexOrDie();
    const { meta: saved, done, died } = runState(outdir);
    if (!done && !died) die(`${saved.briefId} is still running`);
    checkConfig(saved);
    const checked = died ? recordDeath(outdir, saved) : saved;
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
