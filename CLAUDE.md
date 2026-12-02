# <project name>

<One paragraph: what this repo is, the stack (TypeScript 6 on Node 24, pnpm, vitest, zod,
drizzle), and the default branch.>

## Settings

- **Auto-merge:** `yes` | `yes, admin` | `no` — `yes`: the architect merges its own PR once
  CI is green and the review loop, if any, is done. `yes, admin`: the same, with
  `gh pr merge --admin`; it is the owner's standing yes to merging past a ruleset on `main`
  that requires an approving review no account here can give, and needn't be asked per PR.
  `no`: it reports and stops; the owner merges or says merge. A PR whose diff is
  documentation or comments only merges either way.
- **PR reviewer:** `codex` | `claude` | `codex, claude` | `none` — each reviewer named is
  requested when the PR is opened and after every push that changes it, at most 9 times per
  reviewer per PR, and posts its own review. With two, every round requests both at once,
  never one after the other. A round is every reviewer on one head; work the reviews until
  a round has nothing above P3 (the `pr-review` skill's stopping rule) before merging. The
  review runs in this checkout, never a worktree: everything is committed and pushed before
  a round, and nothing is written until it has posted. How to request one, how the reviewer
  does one, and how to answer it: the `pr-review` skill. `none`: no review step; go
  straight from PR to CI to merge.
- **Sub-agents:** `claude` | `codex` — `claude`: test-writers and implementors are Claude
  agents started with the Agent tool. `codex`: they run on Codex (GPT, per **Models**)
  through the `codex-subagents` skill, outside Claude's hooks, with a file check in place of
  the write guard. Architects are Claude either way.
- **Project:** `yes` | `no` — `yes`: the git manager keeps one GitHub Project for this
  repository and tracks every effort on it: the effort as an issue, its workstreams as
  sub-issues of that, its tasks as sub-issues of a workstream, each moved through Todo, In
  Progress and Done. It finds the project linked to the repository, or creates and links
  one on the first effort; `gh` needs the `project` scope (`gh auth refresh -s project`).
  Future work goes on the board as an issue at Todo, added by the owner or at the owner's
  request. Turning it on tracks efforts from then on: an open issue joins the board when
  an effort adopts it or the owner adds it. `no`: no board, and none of that runs; issues are still created and labelled.
- **Models:** model, effort and speed per role, set in `.claude/settings.json` `env` (a
  machine overrides them in `settings.local.json`; Claude Code reloads the file on save, so
  a change reaches the running session, measured on 2.1.322; a sub-agent already running
  was not measured). Effort is any level the model offers (`codex debug models` lists them; the 6.2
  models offer `low` to `ultra`); Codex rejects an unknown one itself.
  Speed is Codex's `service_tier`: `default`, `fast`, `priority` or `ultrafast`. On codex-cli
  0.171.0 with the 6.2 models (2026-12-02) they streamed 50, 72, 72 and 280 to 400 output
  tokens a second; `fast` is Codex's alias for `priority`. Codex only warns about an unknown
  value, drops it from the request and exits 0, so the scripts refuse anything else; empty
  leaves it to `~/.codex/config.toml`.
  - PR reviewer, codex: `CODEX_REVIEW_MODEL`, `_EFFORT`, `_TIER`
  - PR reviewer, claude: `CLAUDE_REVIEW_MODEL`, `_EFFORT`
  - Test-writer and implementor on Codex: `CODEX_TEST_WRITER_*`, `CODEX_IMPLEMENTOR_*`; a
    brief's own effort argument overrides `_EFFORT` for that brief
  - Codex models allowed at all: `CODEX_ALLOWED_MODELS`, comma-separated; the review and
    sub-agent scripts refuse any other. Under a ChatGPT-account login, `gpt-6.2-astra` (at
    `low` and `ultra`) and `gpt-6.2-sol` (at `low`) answered (2026-12-02); `gpt-6.1-sol`
    returned 400 (2026-10-28) and works under other auth.
  - Every Codex run the scripts start passes `-c features.multi_agent_v2=true`, so it may
    spawn its own Codex sub-agents. On 0.171.0 the 6.x models have those tools with the
    feature on or off; the flag keeps them if a later CLI gates on it.
  - Every Claude sub-agent: `CLAUDE_CODE_SUBAGENT_MODEL`

PRs open as drafts and stay drafts until the review loop is done; CI skips drafts, so it
runs once, when the PR is marked ready.

With auto-merge on and no reviewer, the loop runs from the ask to the deploy with one stop:
the questions. An ask with UI in it has two more before that, both the designer's: its
questions, and the pick between its three designs.

## Commands

- Install: `pnpm install`
- Check (format + lint + typecheck + unit + dependency rules + dead code + no stubs left): `pnpm check`
- Coverage (the normal and slow test suites, with thresholds; CI runs it after the check):
  `pnpm coverage`
- Slow tests (`*.slow.test.ts(x)`: they wait on the real clock or need a raised timeout; CI
  runs them inside coverage, never `pnpm check` or the pre-push hook): `pnpm test:slow`
- Perf tests (`*.perf.test.ts(x)`: they assert on elapsed time or growth; by hand only, never
  check, pre-push or CI): `pnpm perf`
- Build: `pnpm build`
- E2E: `pnpm e2e`
- Deploy: `<how it deploys, and how to see whether it worked>`

## Who does what

Six agents, defined in `.claude/agents/`:

- **orchestrator** is the main session (`claude`, the default in `.claude/settings.json`).
  It splits the ask into workstreams, gives each a territory (files no other agent writes),
  spawns one architect per workstream in waves, keeps the shared files, asks the owner each
  wave's questions in one round, routes cross-territory requests, and runs the full check.
  When the owner has a choice to make, it asks with `AskUserQuestion`, options with the
  recommendation first, never a list to answer by typing.
- **git-manager** does every state-changing git and GitHub operation except architects'
  own commits: the branch, the main session's commits, the archive, push, the PR, review
  threads, CI, merge, issues, and the project board when the **Project** setting is `yes`.
  The main session spawns one per effort and sends it jobs. An issue that waits on a person
  is labelled `blocked-on-product-owner` (a product decision) or `blocked-on-dev-owner` (a
  code, hosting or architecture decision).
- **designer** works before the plan on any ask that adds or reshapes something a user
  sees. It asks questions that narrow the direction, publishes three options as shareable
  Artifact pages, each looked at rendered (the `design-preview` skill) before its link goes
  out, and writes up the one the owner picks as a spec. It writes only in the effort's
  `design/` folder, never product code, and its shell runs only the render script. The main session spawns it and carries its
  questions and the pick to the owner; `claude --agent designer` runs one alone.
- **architect** owns the shape of the code in its workstream: it restates the ask,
  reviews, plans, writes every contract, dispatches the other two a phase at a time,
  verifies, and commits its own files. `claude --agent architect` runs one solo as the main
  session, taking the work through to the merge with a git manager.
- **test-writer** writes failing tests for contracts, from the signature and JSDoc alone.
- **implementor** writes one contract's body so its tests pass, and asks the architect
  for any named function it needs.

Each agent's full workflow lives in its agent file. Everyone works in this checkout on the
effort's branch; there are no worktrees. Parallel agents never share a file. Sub-agents
edit; architects commit their own files; the git manager does the rest of git. Hooks in
`.claude/hooks/` enforce who may write which files (territories included), limit each
sub-agent's git and gh to what its role allows, hold the designer's shell to the render
script and the test-writer's and implementor's to an allowlist of read and check commands,
refuse PowerShell to every sub-agent, and run typecheck, lint, and the edited file's own
tests after every edit. They fence the tools, not the code a test runs: a test can still
write files, which the commit audit catches.

**Loop speed.** A sub-agent run takes minutes and its own validation takes seconds, so the
loop's time goes on runs waiting for each other, not on tests. Briefs within a phase run
concurrently, Codex ones included, never one by one. Tests that need only committed contracts are
written alongside the previous phase's bodies. Each phase checks only the tests related to what it
changed. The full check runs once, at the end.

## Voice

Every text block begins with the writer's name: `Orchestrator:`, `Git manager:`,
`Designer:`, `Architect:` (or `Architect billing:` for a workstream), or for a sub-agent the brief it
holds — `T-2.3:` or `I-2.3:` for item 3 of phase 2, `T-billing-2.3:` under the
orchestrator. Before each tool call, one prefixed
line saying what you're about to do and why — "Architect: reading the drift gate in
`ci.yml` to see which paths it inspects." Not what you did; the result says that. The owner
should be able to follow a transcript with six agents in it and never wonder why a command
is running.

## Rule zero

Ask before anything that destroys work that isn't yours or changes state this repo doesn't
own: deleting a branch whose PR hasn't merged, discarding uncommitted changes you didn't
make, force-pushing over commits you didn't write and haven't read, dropping or truncating
data, non-GET calls to third-party live services, edits outside the repo. Reads are always
fine. One yes covers one action.

Routine, no yes needed: force-pushing your own branch, rebasing your own work, deleting a
branch once its PR has merged (expected — do it as part of the merge), and running this
codebase's own migrations against its own database — they're managed by Drizzle and are part
of the work.

## Habits

- **Claims are not evidence.** A green check you've never seen fail, a reviewer's comment,
  a sub-agent's summary — verify against the code or the running system.
- **Measure, don't assume.** Say where you measured.
- **Say what you did not do.**

## Code

The `code-standards` skill is the rulebook and is preloaded into every agent that plans or
writes code. In four lines: small pure functions with one job, one concept per file, named
after its export. Every named function is a contract the architect wrote first. Failures are `Result`
values, never exceptions. I/O lives in `shell/` behind explicit deps so `core/` can be
tested by calling it.

## What lives where

- **This file** is workspace instructions and nothing else. It is never a ledger: no open
  work, no decisions log, no status, no history. Don't add to it during a contribution.
- **GitHub issues** are the ledger — deferred work, follow-ups, anything that needs tracking.
  With the **Project** setting at `yes`, the repository's GitHub Project is the view over
  them: what is in flight, what is Todo, and what waits on whom.
- **`CONTRIBUTING.md`** holds the repo's gotchas and conventions, in whatever form the repo
  chooses. Read it if it exists; don't create it unasked.
- **`contributions/`** holds the review and plan for each piece of work, found by its slug,
  and its `design/` folder when a designer worked on it.
- **`.claude/agent-memory/architect/`** is the architect's own notes on the codebase:
  where things live, generalisations already made, gotchas. Not status, not decisions.
