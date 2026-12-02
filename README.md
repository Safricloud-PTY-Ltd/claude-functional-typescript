# claude-functional-typescript

A scaffold for building functional TypeScript with Claude Code, delivered by one command.

It is not a library and not an application. It is the harness — six agents, a set of write
and git guards, and five skills — that turns Claude Code into a team that writes contracts first,
tests second, and implementations last, in a codebase where failures are values and I/O is
kept at the edge.

## Quick start

In a new or existing project directory:

```bash
npx --allow-git=all github:Safricloud-PTY-Ltd/claude-functional-typescript
claude
```

That is the whole install. It writes `CLAUDE.md` and `.claude/` and touches nothing else.
npm 12 refuses git sources by default (`allow-git=none`); `--allow-git=all` opts this one
command in. Of its values (`all`, `none`, `root`) it is the only one that covers an `npx`
of a `github:` source. Older npm versions weren't tested with the flag. On Windows the
hooks need Git Bash, which Claude Code uses for its shell there.

```
npx --allow-git=all github:Safricloud-PTY-Ltd/claude-functional-typescript [directory] [--force]

  directory   Where to write. Defaults to the current directory.
  --force     Overwrite files that already exist. Without it they are left alone.
```

Re-running is safe: existing files are kept, and the report tells you how many were skipped.
Pass `--force` to pull in a newer version of the harness. It only ever touches the paths it
installed, so your `packages/` is never at risk — but note that `CLAUDE.md` is one of those paths,
and `--force` will overwrite the project description you filled in. Commit before you use it.
A re-run without `--force` only adds files that are new, so it never upgrades the guards: the
old `git-policy.cjs`, `guard-*.sh` and `settings.json` stay, and with them the old rules (for
example, no PowerShell fence and no matcher for it). Take guard changes with `--force`, then
restore your `CLAUDE.md` settings and description from git.

Requires **Node 24+**. The command has no dependencies and no build step, so it runs in a
few seconds.

## What lands in your project

```
CLAUDE.md                     your project's instructions to Claude — fill in the placeholders
.claude/
  settings.json               registers the hooks and makes orchestrator the default agent
  agents/                     orchestrator, git-manager, designer, architect, test-writer, implementor
  hooks/                      write guard, git and gh guard, territories, post-edit typecheck/lint/test
  skills/
    code-standards/           the rulebook: how every function, type, and test is written
    project-scaffold/         the toolchain, plus the configs it installs, in assets/
    pr-review/                Codex or Claude pull-request review on request, and the script that asks
    codex-subagents/          test-writers and implementors on Codex (GPT) instead of Claude, with a file check
    design-preview/           renders a page in headless Chrome so the designer looks before the owner does
```

Nothing else is copied. The scaffold's own working files — this README, `bin/`,
`package.json`, and any architect memory — stay here.

## How the workflow works

Six agents, defined in [.claude/agents/](.claude/agents/), with a deliberate split: one
coordinates, one keeps git, one designs what a user sees, one shapes the code per workstream,
two write.

- **orchestrator** is the session you talk to. It splits the ask into workstreams, gives
  each a **territory** — a set of files no other agent may write — and runs one architect
  per workstream, many at once, in one checkout on one branch. It keeps the shared files,
  brings you every architect's questions in one round, and routes the rare request that
  crosses territories.
- **git-manager** does all the git and GitHub work except architects' own commits: the
  branch, the archive, push, the PR, review threads, CI and the merge. One per effort,
  long-lived, reporting what git actually printed. With the **Project** setting on, it also
  keeps a GitHub Project for the repo: each effort is an issue, its workstreams are
  sub-issues, their tasks are sub-issues of those, and an issue that waits on a person is
  labelled `blocked-on-product-owner` or `blocked-on-dev-owner`.
- **designer** works before any plan when the ask adds or reshapes something a user sees.
  It asks you questions that narrow the direction, publishes three options as shareable
  pages with Claude Code's Artifact tool, and writes up the one you pick as a spec for the
  architect. It writes no product code.
- **architect** owns one workstream. It restates its part of the ask, reads the code, writes
  a review and a plan, and writes a **contract** — a signature, its JSDoc, and a stub body —
  for every function before any of them exist. It dispatches the other two, verifies what
  comes back, and commits its own files. It never writes a function body. For a small ask,
  `claude --agent architect` runs one solo.
- **test-writer** turns a contract into failing tests, working from the signature and JSDoc
  alone. If it cannot derive a test, that is a gap in the contract, and it says so rather
  than guessing.
- **implementor** writes one contract's body until its tests pass. It cannot change the
  signature, the JSDoc, or the tests, and it declares no functions of its own — a function
  it wants is a question back to the architect.

Work runs in phases: leaves first, then the functions that call them. Within a phase, agents
run in parallel because the architect gave them files that don't overlap. Tests are written
and confirmed red before any implementation starts, so a passing test is evidence.

Each piece of work gets an id (`<yyyy-mm-dd>-<slug>`) that names its branch and its directory
under `contributions/`, holding a review for you to read and a plan with the call graph and
the phases.

Pull requests open as drafts. With the **PR reviewer** setting at `codex`, `claude` or both,
the git manager requests a review round from each model, at the same time, when the PR opens
and after every push, up to 9 rounds per reviewer, and each reviewer posts its findings to the
PR itself. The review runs in the one checkout, never a worktree. When the loop ends under the
`pr-review` skill's stopping rule (a round brings nothing new, or only P3s that meet its
fences), the PR is marked ready, and CI runs once.

### The guards

Hooks in [.claude/hooks/](.claude/hooks/) enforce what prose cannot. They keep each architect
and its sub-agents inside their territory, give each file at most one owner per phase, let
architects commit only their own files, leave the rest of git and gh to the git manager (which
can never push to `main`), and run typecheck, lint, and the file's own colocated tests after every
single edit. An agent that strays gets stopped by
the harness rather than caught in review.

## The standards

The full rulebook is [code-standards](.claude/skills/code-standards/SKILL.md). The short
version:

- Small pure functions, one concept per file, the file named after its export.
- `core/` is pure and holds the logic; `shell/` holds the I/O behind explicit dependencies;
  `app/` is the composition root. `core/` may not import `shell/`.
- Failures are `Result` values from `neverthrow`, never exceptions. Error types are
  discriminated unions naming exactly the failures a function can produce.
- No `let`, no classes, no loops, no mutation, no `any`, no `null`, no default exports.
- Cross-domain imports go through a domain barrel via `#<domain>` subpath imports, so a
  domain's internals are unreachable from outside it.
- Tests come in three suites, told apart by file name. The normal suite (`*.test.ts`) runs in
  `pnpm check`, the pre-push hook and CI. Tests that wait on the real clock or need a raised
  timeout are slow tests (`*.slow.test.ts`), which only CI runs. Tests that assert on elapsed
  time or growth are perf tests (`*.perf.test.ts`), which run by hand only, so a test that
  depends on the machine can never refuse a push.

Every one of those is enforced by a tool — TypeScript, ESLint, dependency-cruiser, knip, or
Vitest — not by review. The [project-scaffold](.claude/skills/project-scaffold/SKILL.md)
skill installs that toolchain and documents which tool enforces which rule.

## Working on this repo

The scaffold is the product, so everything here is payload that will land in someone else's
project. Two things follow from that:

- **`bin/cli.mjs` is plain JavaScript on purpose.** npm installs this package under
  `node_modules`, where Node refuses to strip TypeScript types
  (`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`), so a `.ts` file cannot be a bin. Staying
  JavaScript keeps the command a single file with no build step and no dependencies.
- **`assets/gitignore` has no dot.** npm strips `.gitignore` out of every tarball it builds,
  so a dotted name would silently never reach anyone. The `project-scaffold` skill renames it
  on the way in, and `assets/gitattributes` beside it, which forces LF so the bash hooks
  survive a Windows checkout with `core.autocrlf`.
- **`.claude/hooks/hook-input.cjs` is CommonJS on purpose.** The scaffold's `package.json`
  (and this repo's) says `"type": "module"`; as a `.js` file it would load as ESM, `require`
  would be undefined, and every guard would fail closed, blocking all git and all sub-agent
  writes.
- **The hooks, the Codex and review scripts, the render script, the bootstrap and the asset
  configs have tests, run with node's own runner**: `node .github/scripts/run-tests.mjs` runs
  every tracked `*.test.cjs`/`*.test.mjs` under `.claude/`, `bin/` and `.github/`. Several spawn `bash`, so
  run them from the shell the hooks use. On Windows that is Git Bash: from PowerShell, `bash`
  can resolve to WSL's. CI (`.github/workflows/ci.yml`) runs them on Linux, macOS and Windows.

To test a change to the command before it is on `main`, install from the branch:

```bash
npx --allow-git=all github:Safricloud-PTY-Ltd/claude-functional-typescript#<branch> ../somewhere-empty
```

Architect memory lives in `.claude/agent-memory/` and is deliberately kept out of git here,
so this repo's notes never ship. In a project bootstrapped from the scaffold it is ordinary
committed content, shared with the team.

## Status

Early and moving. The harness and the standards are in use. A fresh bootstrap on Windows (a
downstream project, 2026-10-28) found six defects in the toolchain in
`project-scaffold/assets/` (issue #14). The fixed assets, copied into a separate scratch
Windows project, then passed `pnpm check` and coverage. CI now builds a project from these
assets on Linux, macOS and Windows whenever they change and weekly
(`.github/workflows/scaffold.yml`): its first commit through lefthook, `pnpm check` and
coverage. Stryker is still run by hand. Open work is tracked in
[issues](https://github.com/Safricloud-PTY-Ltd/claude-functional-typescript/issues).
