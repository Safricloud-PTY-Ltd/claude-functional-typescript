---
name: codex-subagents
description: How an architect runs test-writer and implementor briefs on Codex (a GPT model via the Codex CLI) instead of Claude sub-agents, when CLAUDE.md's Sub-agents setting is `codex` — writing the brief and its allowed-files list, starting runs in the background, waiting, reading the file check, answering NEEDS/CLARIFY by resuming the same Codex session, and verifying. Use this for every test-writer or implementor brief when that setting is codex; with `claude`, start the Claude agents as usual.
---

# Codex sub-agents

When `CLAUDE.md`'s **Sub-agents** setting is `codex`, test-writers and implementors run on Codex (model, effort and speed per role: CLAUDE.md **Models**),
through `codex-subagent.cjs` in this directory. Architects stay Claude. Everything in your agent
file about briefs, phases, T-then-I, NEEDS/CLARIFY/BLOCKED answers, verification and commits
still holds; only the way a brief is dispatched changes.

## What is different from a Claude sub-agent

- **No hooks.** Codex runs outside `.claude/hooks/`: no territory write-guard, no file locks, no
  post-edit typecheck/lint. The wrapper replaces the guard with a **file check**: before each
  turn it hashes every tracked or unignored file (`git ls-files -co --exclude-standard`), and
  notes which allowed files carry an `@stub` marker. Ignored paths (`node_modules/`, `.env`,
  `.claude/settings.local.json`, `.claude/locks/`) are not hashed, so a write there never shows
  up; check them yourself if a run had reason to touch one. When the turn ends, it lists every
  changed file as `ok` (in the brief's allowed list), `REFUSED` (in the allowed
  list, but a write the role never makes, deletions included), or `CHECK` with its likely owner.
  It never reverts anything. For an implementor, `REFUSED` applies the role's rule: An
  implementor edits only an existing `.ts` or `.tsx` file under `packages/<pkg>/src/` that
  carries an `@stub` marker, and never a barrel (`index.ts`, `index.tsx`) or a `types.ts`,
  whatever it carries: those are the architect's. For a test-writer: only `*.test.ts(x)` and
  `*.test-d.ts(x)` files under a `src/` root, beside a contract that existed when the brief
  started.
- **It may spawn its own Codex sub-agents.** The scripts pass `-c features.multi_agent_v2=true`;
  on codex-cli 0.171.0 the 6.x models get the `spawn_agent` tools with or without it (measured
  2026-12-02). A child writes into this checkout, so the file check sees its writes and
  attributes them to the brief. The prompt tells the run to hand each child its allowed list and
  rules and to wait for them all. By the catalogue (`codex debug models`, not measured), children
  run at the model's `multi_agent_reasoning_effort`, `xhigh` for the 6.x models, whatever the
  brief's effort.
- **It can't commit.** Codex's sandbox keeps `.git` read-only, and the prompt forbids state-changing
  git. You commit, as before.
- **It runs in the background**: start and resume it with the Bash tool's `run_in_background`,
  and it survives your tool call. It is not detached: a detached runner has no console to hand
  down, and on Windows a console window flashed on every brief; the foreground launcher ran a
  real brief with no window (2026-10-28). `wait` blocks up to nine minutes per call and can be
  called again. Always give it the turn you're waiting for: 0 after `start`, n after the n-th
  resume (the one that sent `answer-<n>.md`). The background `start` or `resume` may not have
  published its turn yet when `wait` begins; with the turn named, `wait` waits for that turn
  instead of reporting the previous one. Run the `wait with:` command that `start` and `resume`
  print exactly as printed: it is quoted for Bash with forward slashes. Its exit codes:
  - 0: the turn is done; its report follows.
  - 2: refused, with the reason: a run from the wrapper before this version (start a fresh
    brief), a lock left by a process that died (delete it by hand once no `wait` or `resume` is
    running on the brief), or a lock held for a minute by another driver (only one may run).
  - 3: still running (the wrapper or its Codex worker is alive), or not published yet; call
    `wait` again.
  - 4: the run's process died (its Bash task was killed) with no result. `wait` returns as soon
    as it sees the pid gone. It takes the dead turn's file check against that turn's baseline,
    keeps it in `meta.json` marked as died, writes it to `report.md` and `report-<n>.md`, and
    prints it. Resolve its lines as for any report before you start a fresh brief or resume.
    A resume keeps that check, and takes it itself if no `wait` saw the death. Taken after the
    death, it also holds anything that changed since, yours included. A dead turn 0 can be
    resumed only if Codex had started its thread (the id is recovered from the turn's events);
    otherwise start a fresh brief.
  - 4 also, while waiting on turn n: turn n-1 died and no `wait` recorded it. The message gives
    the `wait <n-1>` command that records it and prints its file check.
  - 5: the turn was not published within 120 s of the run directory's last change (a `start`'s
    claim or a `resume`'s handoff; a `wait` that only looks changes nothing), after this `wait`
    itself watched it pending for at least 10 s, with no live process holding the lock. A `wait`
    given fewer seconds still watches a pending turn for 10. Its `start` or `resume` refused (a
    model or speed not allowed, Codex not found, no thread id, still running) or crashed before
    publishing it. Read that Bash task's output.
  - 6: the turn ended, but no report exists for it.

  **One driver per run directory.** One `start` claims it (a second `start` on it is refused:
  "already started"). After that, `wait` and `resume` run one after the other, never two at
  once on the same run: resume only after `wait` has returned, and never two `wait`s on one run.
  `wait` and `resume` change `meta.json` only under a lock file in the run directory (`lock`,
  holding its holder's pid), which backs up that rule and is never taken over. If a process died
  holding it, the next `wait` or `resume` refuses with the lock's path ("left from a run that
  died"). Delete it by hand once no `wait` or `resume` is running on that brief. The state
  machine is written out at the top of `codex-subagent.cjs`'s recovery code.

  A run directory from the wrapper before this version (no `audit` or `stubbed` in its
  `meta.json`) is refused by `wait` and `resume`, and nothing in it is touched. Its `report.md`
  is intact; read it, then start a fresh brief.

## Dispatching a brief

1. Write the brief to `<scratchpad>/<workstream>/codex/<brief id>/in/brief.md`, in the usual format
   (`Brief T-<ws>-<phase>.<item> — …`, contract, files to write, files to read, invariants, exact
   validation commands). Name every file it may create or edit in `in/allowed.txt`, one
   repo-relative path per line. The run directory is `<scratchpad>/<workstream>/codex/<brief id>/run`.
   Don't create it: `start` claims it by creating it, and refuses one that already exists.
2. Start **one brief per Bash call**, and never chain several `start`s (or a `start` with
   anything else) in one command: the owner is asked to approve a compound Codex command even in
   bypass-permissions mode. **Run a phase's briefs concurrently**: start every T brief of the
   phase, one `start` per Bash call, back to back, then `wait` on each run in turn; the same for
   the I briefs. Concurrent briefs must never share a file (the file check attributes a change
   to the concurrent brief that was allowed it). A Codex run takes minutes, and its own
   validation seconds, so serial runs are where a loop's time goes: one effort's phase of four
   serial test-writer briefs took 18 minutes (2026-10-21).

   ```bash
   node .claude/skills/codex-subagents/codex-subagent.cjs start test-writer <ws> "<dir>/in/brief.md" "<dir>/in/allowed.txt" "<dir>/run"
   ```

   with `run_in_background: true` on that Bash call (`start` blocks until codex exits). Then,
   in its own Bash call:

   ```bash
   node .claude/skills/codex-subagents/codex-subagent.cjs wait "<dir>/run" 540 0   # turn 0; exit 3 = not done yet, call again
   ```

   Model, effort and speed come from the role's settings (CLAUDE.md **Models**); the 6th `start`
   argument overrides the effort for one brief (`high` for a brief you'd call hard). A model
   outside `CODEX_ALLOWED_MODELS` or a speed other than `default`, `fast`, `priority`,
   `ultrafast` is refused before anything starts. Use a Bash timeout of 600000 on `wait`.
3. Read the report: **Codex errors** if there are any (a speed the model doesn't offer shows here
   and in the header as dropped: Codex leaves it out of the request and still exits 0), then the
   **Files changed** list, then Codex's own report. Every `REFUSED` line is yours to resolve
   before you go on: the allowed list named a file the role may not write. Read the diff. A
   change to a barrel, a `types.ts` or a non-TS file is yours to make: redo it yourself if it's
   right, undo it with Edit if not, and resume the run telling it why. Every `CHECK` line too:
   - `allowed to concurrent brief …` — another of your own runs wrote it; confirm in that report.
   - `in <ws>'s territory` — almost always a sibling architect's agent; leave it.
   - `STRAY` (your territory, not allowed) or `RESERVE` — Codex wrote outside its brief. Read the
     diff. Keep it only if it's correct and you'd have allowed it (record a deviation); otherwise
     undo it with Edit (never `git checkout`), and resume the run telling it why.
4. **NEEDS / CLARIFY / BLOCKED**: answer exactly as you would a Claude sub-agent, then resume the
   same Codex session so it keeps its context:

   ```bash
   node $W resume "<dir>/run" "<dir>/in/answer-1.md" ["<dir>/in/added-1.txt"]   # the answer, as text
   node $W wait "<dir>/run" 540 1   # the turn this resume starts: 1 for answer-1, 2 for answer-2
   ```

   For a NEEDS you answer by creating a stub, write the stub (and dispatch and finish its T
   brief) first, then name the stub in `added-1.txt`, one path per line, to grant it from this
   turn on. Resume takes a fresh snapshot at that moment, so what you changed at handoff (the
   stub, its test, a fixed contract) isn't counted as the run's doing. The turn is then judged
   against that snapshot, with the grant in its allowed list: a granted file that carries
   `@stub` now is the implementor's to fill, and one it never received is `STRAY` as before.
   The grant is appended to the message Codex gets. Each turn's file check is kept, and the
   report shows the earlier ones under their own headings (`report-<n>.md` holds each turn's).

5. **Verify yourself, always**: run the brief's validation commands and, because no hook ran,
   `pnpm exec tsgo --noEmit | grep -F packages/<pkg>/src/<domain>/` and `pnpm exec eslint --max-warnings 0 <paths>`
   on the files it touched. Then the usual phase verification and your commit.

## Notes

- **Each run starts cold.** A standing rule told to one run is unknown to the next: put every
  permission the brief grants in the brief itself, every time. The one most often missed, the
  imports (four of nineteen implementor runs stopped on its absence), is now in every
  implementor's prompt: The implementor adds the imports its body needs, of functions and types
  that already exist, and lists each under Deviations in its report. It never changes the
  signature, the JSDoc or the tests, and adds no function: one that doesn't exist yet is a NEEDS.

- **Codex can read only inside this repo.** Its sandbox is the checkout: a path in another
  repository or in the scratchpad is unreadable, and the agent either asks or writes something
  plausible from the contract alone. Inline any outside fact a brief needs (a reference file's
  relevant part, a measured value) into the brief itself, verbatim. Gitignored files inside the
  repo (`private-fixtures/`, `.cache/`) are readable. A "run it against the real asset" check on
  anything outside the repo is yours to do by hand.

- Codex gets its role file (`.claude/agents/test-writer.md` or `implementor.md`), `CLAUDE.md`,
  the code-standards skill and your brief, in that order. Briefs must name every file to read,
  as before; it has no memory of earlier briefs.
- Never point two concurrent briefs at the same file.
- If `wait` reports `no final message`, read `run/stderr-<n>.log`; a quota or rate-limit error
  there means stop dispatching and report it to the orchestrator.
- Every artefact (prompt, events, report) stays in the run directory for the archive's sake;
  nothing of it is committed.
