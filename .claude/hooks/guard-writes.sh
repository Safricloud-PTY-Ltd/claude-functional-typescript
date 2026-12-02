#!/usr/bin/env bash
# PreToolUse hook on Edit|Write|NotebookEdit. Decides who may write which file. A notebook's path
# (tool_input.notebook_path) is judged like any other file's.
#
#   main session (no agent_id)  unrestricted: the orchestrator, or a solo architect
#   architect (a sub-agent)     only inside the territory that names its agent id, and inside
#                               no other territory; outside the repo, only inside the folder
#                               its territory registers with a `scratch <path>` line
#   test-writer                 only *.test.ts(x) / *.test-d.ts(x) under packages/<pkg>/src/ (or
#                               src/ in a repo bootstrapped before the workspace layout), beside
#                               an existing contract (<base>.ts or <base>.tsx); a slow or perf
#                               test (<base>.slow.test.ts, <base>.perf.test.ts) sits beside the
#                               same contract
#   implementor                 only an existing .ts or .tsx file under packages/<pkg>/src/ (or
#                               src/, as above) that carries an @stub marker, or one it already
#                               holds; never a barrel (index.ts, index.tsx) or a types.ts,
#                               whatever it carries, and never tests or new files
#   test-writer, implementor    also inside exactly one territory, whenever any territory exists
#   any file                    at most one sub-agent owner per phase (.claude/locks; an
#                               architect releases its own locks before each phase,
#                               SessionStart clears them all)
#
#   git-manager                 nothing: it changes files only through git. Its session can
#                               still list Edit and Write (they appeared once the type
#                               loaded, though its file grants neither), so it's refused here
#   designer                    only inside contributions/in-progress/<id>/design/; never product
#                               code, and nothing outside the repo. Any effort's design folder
#                               passes: one effort is live at a time, and the guard isn't told
#                               which. A session started with `claude --agent designer` (an
#                               agent_type, no agent_id) is fenced the same way
#
# Explore and other sub-agents follow the normal permission flow. Territories, and the canonical
# repo-relative path (.. and symlinks resolved), come from territory.cjs, which the git guard
# shares.
#
# This guard sees Edit, Write and NotebookEdit only. Writes through a shell are the git guard's:
# a designer's Bash runs only the render script, a test-writer's or implementor's only its
# validation commands and readers, and nobody's PowerShell but the main session's. That can't
# stop code the tests run (vitest runs test and implementation code, which can write any file),
# and an architect's or Explore's Bash is fenced for git and gh only.
#
# Exit 2 blocks the write and hands the message to the agent as the reason.
# Fails closed: if the input can't be parsed, the write is blocked.
set -u

# Windows hands us C:\a\b; bash wants /c/a/b. Same path, one spelling, before any comparison.
norm() {
  local p="${1//\\//}"
  if command -v cygpath >/dev/null 2>&1; then cygpath -u "$p"; else printf '%s\n' "$p"; fi
}

root=$(norm "${CLAUDE_PROJECT_DIR:-$PWD}")
fields=$(node "$root/.claude/hooks/hook-input.cjs" agent_id agent_type tool_name tool_input.file_path tool_input.notebook_path 2>/dev/null) \
  || { echo "guard-writes: could not parse hook input; write blocked" >&2; exit 2; }
{ read -r agent_id; read -r agent_type; read -r tool; read -r file; read -r notebook; } <<<"$fields"
path="${file:-$notebook}"

# The main session writes anywhere; a session started as the designer does not.
[[ -z "$agent_id" && "$agent_type" != designer ]] && exit 0
if [[ -z "$path" ]]; then
  [[ "$tool" == NotebookEdit ]] && { echo "guard-writes: a NotebookEdit with no path the guard can read; write blocked" >&2; exit 2; }
  exit 0
fi
if [[ "$agent_type" == git-manager ]]; then
  echo "guard-writes: the git manager edits no files (asked for $path). Content changes belong to the main session or an architect; report what you need." >&2
  exit 2
fi
case "$agent_type" in
  architect|implementor|test-writer|designer) ;;
  *) exit 0 ;;
esac

deny() { printf 'guard-writes: %s\n' "$1" >&2; exit 2; }

if [[ "$agent_type" == designer ]]; then
  # territory.cjs gives the canonical repo-relative path (.. and symlinks resolved, empty outside
  # the repo); territories themselves don't fence a designer, whose folder is in the reserve.
  verdict=$(node "$root/.claude/hooks/territory.cjs" "$agent_id" "$agent_type" "$path" 2>/dev/null) \
    || deny "could not resolve the path; write blocked."
  { read -r rel; } <<<"$verdict"
  [[ "$rel" =~ ^contributions/in-progress/[^/]+/design/ ]] \
    || deny "the designer writes only inside contributions/in-progress/<id>/design/ (asked for ${rel:-$path}). Product code, tokens and components are the architect's, built from your spec; put what you need changed in your report."
  exit 0
fi

verdict=$(node "$root/.claude/hooks/territory.cjs" "$agent_id" "$agent_type" "$path" 2>/dev/null) \
  || deny "could not read the territories; write blocked."
{ read -r rel; read -r why; } <<<"$verdict"
[[ "$why" == ok ]] || deny "$why"
[[ "$agent_type" == architect ]] && exit 0
[[ -n "$rel" ]] || deny "$agent_type may only write inside the repository (asked for $path)."
path="$root/$rel"

# Both roots: a repo bootstrapped before the workspace layout keeps src/ and takes this guard
# on its next `--force` upgrade (PR #22 review, round 1).
[[ "$rel" =~ ^(packages/[^/]+/)?src/ ]] || deny "$agent_type may only write under packages/<pkg>/src/, or src/ in a repo bootstrapped before the workspace layout (asked for $rel). Put the need in your report."

is_test=0
case "$rel" in *.test.ts|*.test-d.ts|*.test.tsx|*.test-d.tsx) is_test=1 ;; esac

if [[ "$agent_type" == test-writer ]]; then
  (( is_test )) || deny "test-writer writes only *.test.ts(x) and *.test-d.ts(x) files (asked for $rel)."
  # The contract sits beside the test as <base>.ts or <base>.tsx: a .tsx test may cover a .ts
  # contract (a hook tested with JSX) or a .tsx one (a component). Strip the test suffix in steps,
  # then the suite: lineTotal.slow.test.ts and lineTotal.perf.test.ts test lineTotal.ts.
  base="${rel%x}"; base="${base%.ts}"; base="${base%.test-d}"; base="${base%.test}"
  base="${base%.slow}"; base="${base%.perf}"
  [[ -f "$root/$base.ts" || -f "$root/$base.tsx" ]] || deny "no contract at $base.ts or $base.tsx for $rel. Tests go beside an existing contract; report CLARIFY if the brief points elsewhere."
else
  (( is_test )) && deny "implementor does not edit tests (asked for $rel). A test that contradicts the contract is a BLOCKED report."
  # By name, before the lock below: a held lock would skip the @stub check, and a barrel or
  # types.ts can carry a @stub (a constructor's) and still be the architect's.
  rule='An implementor edits only an existing `.ts` or `.tsx` file under `packages/<pkg>/src/` that carries an `@stub` marker, and never a barrel (`index.ts`, `index.tsx`) or a `types.ts`, whatever it carries: those are the architect'"'"'s.'
  case "$rel" in
    */index.ts|*/index.tsx|*/types.ts) deny "$rel is the architect's. $rule Report the change you need under Needs." ;;
    *.ts|*.tsx) ;;
    *) deny "$rel is not a .ts or .tsx file. $rule Report the change you need under Needs." ;;
  esac
  [[ -f "$path" ]] || deny "implementor does not create files (asked for $rel). Report the function you need under Needs."
fi

lockdir="$root/.claude/locks"
mkdir -p "$lockdir"
lock="$lockdir/${rel//\//__}"

if [[ -f "$lock" ]]; then
  [[ "$(cat "$lock")" == "$agent_id" ]] || deny "$rel is owned by another agent this phase. Report the overlap under Blocked on."
  exit 0
fi

if [[ "$agent_type" == implementor ]] && ! grep -q '@stub' "$path"; then
  deny "$rel has no @stub marker, so it is not open for implementation. Implemented files, barrels, and types are the architect's."
fi

printf '%s' "$agent_id" > "$lock"
exit 0
