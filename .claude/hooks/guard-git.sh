#!/usr/bin/env bash
# PreToolUse hook on every Bash, PowerShell and Monitor call (git and gh can hide behind cd, a
# pipe or a wrapper, so there is no `if` filter). The policy lives in git-policy.cjs:
#   - the main session is untouched;
#   - PowerShell is refused to every sub-agent and to a designer;
#   - a designer runs only the render script;
#   - a test-writer or implementor runs only its validation commands and readers;
#   - the git manager runs git and gh with one fence around main;
#   - an architect also gets `add` and `commit` on files in its own territory;
#   - every other sub-agent gets read-only git and gh.
#
# The main session's path is bash and grep alone, so a broken policy never blocks it: input
# that is a hook's (it names hook_event_name) and carries no agent_id and no designer
# agent_type is allowed before node runs. grep must answer "no match" (1), not fail (2). Past
# that, this wrapper fails closed: anything but a clean allow or a reasoned block is a block.
set -u

input=$(cat)
grep -q '"agent_id"[[:space:]]*:' <<<"$input"; has_id=$?
grep -q '"agent_type"[[:space:]]*:[[:space:]]*"designer"' <<<"$input"; designer=$?
if [[ "$has_id" == 1 && "$designer" == 1 && "$input" == *'"hook_event_name"'* ]]; then
  exit 0
fi

root="${CLAUDE_PROJECT_DIR:-$PWD}"
node "$root/.claude/hooks/git-policy.cjs" <<<"$input"
status=$?
case "$status" in
  0|2) exit "$status" ;;
  *)   echo "guard-git: the git policy failed to run (exit $status); command blocked" >&2; exit 2 ;;
esac
