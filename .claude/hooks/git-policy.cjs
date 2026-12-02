#!/usr/bin/env node
// What a shell command may do, by who runs it. Called by guard-git.sh for Bash, PowerShell and
// Monitor with the hook's JSON on stdin; exit 0 allows, exit 2 blocks with the reason on stderr.
// Deny by default:
//
//   PowerShell, or a tool the   refused to every sub-agent and to a designer: no reader here
//   guard doesn't know          can follow PowerShell's quoting and call operators, and
//                               sub-agents have Bash. The main session's is untouched
//   Monitor                     refused to a designer, test-writer and implementor; for other
//                               sub-agents its command is judged as Bash, and one without a
//                               command is refused
//   designer (a sub-agent, or   one command only: node .claude/skills/design-preview/render.cjs
//   a session started with      with the script's own flags, nothing chained, redirected or
//   `claude --agent designer`)  expanded, and no --out (designer-policy.cjs). Checked before
//                               anything else, with or without an agent_id
//   main session (no agent_id)  anything: the orchestrator, or a solo architect
//   git-manager (a sub-agent)   any git and any gh, but `git push` only in one shape: the
//                               checked-out effort branch (feat|fix|chore/<id>) under its own
//                               name (checkPush). The branch, the PR and CI are its job; main
//                               changes only by merging the PR
//   every other sub-agent       read-only git verbs (READ_ONLY below, without --output or grep's
//                               -O), `git -C <dir>` and `--no-pager` only as global options;
//                               read-only gh in the shapes gh-policy.cjs lists: help, reads by
//                               exact command path, GET-only `gh api`, each matched against gh
//                               2.89's own command tree. Only the git manager runs
//                               request-review.sh; others may name it to git or `bash -n`
//   test-writer, implementor    also, first, every word on an allowlist: their validation
//                               commands, readers, cd, and the git and gh above
//                               (worker-policy.cjs)
//   architect (a sub-agent)     also `git add` and `git commit`, with explicit paths, when
//                               every file git reports the command would stage or commit lies
//                               in the architect's own territory and in no other
//
// git and gh must run as plain commands: behind xargs, env, a shell -c string, eval, or a
// command substitution the guard can't read them, so it refuses. For the architect, the git
// manager and Explore it fences mistakes by cooperative agents; it is not a sandbox (`node -e`
// can run anything). The designer, test-writer and implementor get allowlists instead.
'use strict';
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { fromShell, repoRelative, load, refusal } = require('./territory.cjs');
const { ghRefusal } = require('./gh-policy.cjs');
const { designerRefusal, designerFence } = require('./designer-policy.cjs');
const { workerRefusal, workerFence, stripPwdFix } = require('./worker-policy.cjs');

// `archive` is not here: -o writes a file, and nothing in the workflow needs it.
const READ_ONLY = new Set(['status', 'diff', 'log', 'show', 'grep', 'blame', 'rev-parse', 'ls-files',
  'ls-tree', 'cat-file', 'describe', 'shortlog', 'merge-base', 'rev-list', 'show-ref',
  'for-each-ref', 'name-rev', 'check-ignore']);
const WORKERS = new Set(['test-writer', 'implementor']);
const LISTING = { branch: ['--show-current', '--list', '-l', '-a', '-r', '-v', '-vv', '--all'], remote: ['-v'] };
const WRAPPERS = new Set(['sh', 'bash', 'zsh', 'dash', 'eval', 'exec', 'xargs', 'env', 'command',
  'sudo', 'nice', 'nohup', 'time', 'timeout', 'pwsh', 'powershell', 'cmd', 'cmd.exe', 'find', 'parallel']);

// git's global options whose value can come as the next word; without this, `git --work-tree .
// push` would read `.` as the verb.
const GLOBAL_WITH_VALUE = new Set(['-c', '--git-dir', '--work-tree', '--namespace', '--config-env',
  '--super-prefix', '--attr-source', '--list-cmds']);

const isGit = (w) => /(^|[\\/])git(\.exe)?$/i.test(w);
const isGh = (w) => /(^|[\\/])gh(\.exe)?$/i.test(w);
const isTool = (w) => isGit(w) || isGh(w);

// Characters JavaScript's \s or a control code would treat as a break, which bash doesn't.
const UNSPLIT_CODES = [0x85, 0xa0, 0x1680, 0x180e, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff];
const isUnsplit = (c) => {
  const n = c.charCodeAt(0);
  return (n < 0x20 && n !== 0x09 && n !== 0x0a) || n === 0x7f || (n >= 0x2000 && n <= 0x200b) || UNSPLIT_CODES.includes(n);
};

class Refused extends Error {}
const refuse = (why) => { throw new Refused(why); };

// Shell words and operators. Quotes are honoured; redirections are dropped with their target.
function tokenize(s) {
  const out = [];
  let cur = null;
  let quoted = false;
  // What bash would still expand in the word: `bare` holds its unquoted characters (quoted or
  // escaped ones as \0), and `dollar` notes a $ outside single quotes.
  let bare = '';
  let dollar = false;
  const expands = () => dollar || /[*?[]/.test(bare) || /\{[^{}]*(,|\.\.)[^{}]*\}/.test(bare) || bare.startsWith('~');
  const reset = () => { cur = null; quoted = false; bare = ''; dollar = false; };
  const push = () => { if (cur !== null) out.push({ word: cur, quoted, expands: expands() }); reset(); };
  for (let i = 0; i < s.length;) {
    const c = s[i];
    if (c === "'") {
      const j = s.indexOf("'", i + 1);
      if (j < 0) refuse('an unterminated quote');
      cur = (cur ?? '') + s.slice(i + 1, j); bare += '\0'; quoted = true; i = j + 1; continue;
    }
    if (c === '"') {
      let j = i + 1;
      let buf = '';
      while (j < s.length && s[j] !== '"') {
        if (s[j] === '\\' && s[j + 1] === '\n') { j += 2; continue; }   // a line continuation: bash drops both
        if (s[j] === '\\' && j + 1 < s.length && '"\\$`'.includes(s[j + 1])) { buf += s[j + 1]; j += 2; continue; }
        if (s[j] === '`' || s.startsWith('$(', j)) refuse('a command substitution');
        if (s[j] === '$') dollar = true;
        buf += s[j]; j += 1;
      }
      if (j >= s.length) refuse('an unterminated quote');
      cur = (cur ?? '') + buf; bare += '\0'; quoted = true; i = j + 1; continue;
    }
    if (c === '\\' && s[i + 1] === '\n') { i += 2; continue; }   // a line continuation: the word goes on
    if (c === '\\' && i + 1 < s.length) { cur = (cur ?? '') + s[i + 1]; bare += '\0'; i += 2; continue; }
    if (c === '`' || s.startsWith('$(', i)) refuse('a command substitution');
    if (s.startsWith('<<', i)) refuse('a heredoc');
    if (s.startsWith('<(', i) || s.startsWith('>(', i)) refuse('a process substitution');
    // An unquoted < or > ends the word before it (`HEAD:main>log` is HEAD:main, redirected),
    // unless that word is all digits, which makes it the redirected descriptor.
    if ((c === '<' || c === '>' || (c === '&' && s[i + 1] === '>')) && cur !== null && !/^\d+$/.test(cur)) push();
    if (c === '#' && cur === null) { const j = s.indexOf('\n', i); i = j < 0 ? s.length : j; continue; }
    if (c === '\n') { push(); out.push({ op: ';' }); i += 1; continue; }
    // bash splits words on space, tab and newline only. Anything else that looks like a break
    // (U+00A0, a CR, a vertical tab) is part of the word to bash: reading it as a break would
    // let a `#` after it pass as a comment while bash runs what follows. So it is refused.
    if (isUnsplit(c)) refuse(`a control character, or a space bash doesn't split words on (U+${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}), outside quotes`);
    if (c === ' ' || c === '\t') { push(); i += 1; continue; }
    const redirect = cur === null || /^\d+$/.test(cur) ? /^(&>>?|<>|>\||>>?&?|<&?)/.exec(s.slice(i)) : null;
    if (redirect) {
      reset();
      // A copy of a descriptor (2>&1, <&0, >&-) needs >& or <& and a descriptor that is the
      // whole word: `>2`, `2>1` and `&>2` write the file 2 or 1, and bash reads `>&2out.txt` as
      // the file 2out.txt. A redirection leaves its target as the next word.
      const fd = redirect[0].endsWith('&') ? /^(\d+|-)(?=$|[ \t\n;&|()<>])/.exec(s.slice(i + redirect[0].length)) : null;
      out.push({ op: fd ? 'dup' : 'redirect' });
      i += redirect[0].length + (fd ? fd[0].length : 0); continue;
    }
    const op = ['&&', '||', ';', '|', '&', '(', ')'].find((o) => s.startsWith(o, i));
    if (op) { push(); out.push({ op }); i += op.length; continue; }
    if (c === '$') dollar = true;
    cur = (cur ?? '') + c; bare += c; i += 1;
  }
  push();
  return out;
}

// Every git or gh invocation in the command: { tool, dir, globals, verb, args, assigned }.
// For gh, verb is the group (`pr`) and args start at its subcommand.
function invocations(command, cwd) {
  const tokens = tokenize(command);
  const segments = [[]];
  for (let k = 0; k < tokens.length; k += 1) {
    const t = tokens[k];
    if (t.op === 'redirect') { k += 1; continue; }        // drop the redirection's target
    if (t.op === 'dup') continue;
    if (t.op) { segments.push([]); continue; }
    segments[segments.length - 1].push(t);
  }
  let dir = cwd;
  const found = [];
  for (const seg of segments) {
    let k = 0;
    while (k < seg.length && !seg[k].quoted && /^[A-Za-z_][A-Za-z0-9_]*=/.test(seg[k].word)) k += 1;
    const assigned = k > 0;
    if (k >= seg.length) continue;
    const head = seg[k].word;
    if (head === 'cd') {
      const to = seg[k + 1]?.word;
      if (to && to !== '-') dir = path.resolve(fromShell(dir), fromShell(to));
      continue;
    }
    if (!isTool(head)) {
      const rest = seg.slice(k + 1);
      if (rest.some((t) => !t.quoted && isTool(t.word))) refuse(`git or gh behind \`${head}\` (if the word is only text, quote it)`);
      if (WRAPPERS.has(path.basename(head).toLowerCase()) && rest.some((t) => /\b(git|gh)\b/.test(t.word))) refuse(`git or gh behind \`${head}\``);
      continue;
    }
    // The guard judges the words it sees; bash would hand git something else.
    if (seg.slice(k).some((t) => t.expands)) refuse('a shell expansion ($, a glob, a brace list or ~) in a git or gh command, which the guard can\'t see past; write the value literally (quote a glob meant for git)');
    if (isGh(head)) {
      found.push({ tool: 'gh', head, dir, globals: [], verb: seg[k + 1]?.word ?? '', args: seg.slice(k + 2).map((t) => t.word), words: seg.slice(k + 1).map((t) => t.word), assigned });
      continue;
    }
    let at = dir;
    const globals = [];
    let j = k + 1;
    while (j < seg.length && seg[j].word.startsWith('-')) {
      if (seg[j].word === '-C') { at = path.resolve(fromShell(at), fromShell(seg[j + 1]?.word ?? '.')); j += 2; continue; }
      globals.push(seg[j].word); j += 1;
      if (GLOBAL_WITH_VALUE.has(seg[j - 1].word)) { globals.push(seg[j]?.word ?? ''); j += 1; }
    }
    found.push({ tool: 'git', head, dir: at, globals, verb: seg[j]?.word ?? '', args: seg.slice(j + 1).map((t) => t.word), assigned });
  }
  return found;
}

// Split args into options and paths; `--` ends the options.
function split(args, takesValue) {
  const options = [];
  const paths = [];
  for (let k = 0; k < args.length; k += 1) {
    const a = args[k];
    if (a === '--') { paths.push(...args.slice(k + 1)); break; }
    if (a.startsWith('-') && a !== '-') {
      options.push(a);
      if (takesValue(a)) k += 1;
    } else paths.push(a);
  }
  return { options, paths };
}

function gitLines(dir, args) {
  const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  if (r.status !== 0) refuse(`the guard could not ask git which files \`git ${args.join(' ')}\` touches (${(r.stderr || '').trim().split('\n')[0]})`);
  return r.stdout.split('\n').map((l) => l.trim()).filter(Boolean);
}

function checkAffected(root, territories, agentId, verb, files) {
  const problems = [...new Set(files)]
    .map((f) => refusal(territories, 'architect', agentId, repoRelative(root, f)))
    .filter(Boolean);
  if (problems.length) {
    refuse(`\`git ${verb}\` would take in files outside your territory:\n  ${problems.slice(0, 5).join('\n  ')}${problems.length > 5 ? `\n  (and ${problems.length - 5} more)` : ''}\nName only your own files.`);
  }
}

// Every file under paths whose working copy, staged copy or untracked state differs from HEAD:
// what `git add -- paths` or `git commit -- paths` would stage, commit or unstage, as absolute
// paths. The staged set matters: a file another architect staged, whose working copy now
// matches HEAD, shows in no working-tree diff, yet naming it would overwrite that staged change.
// Git prints the paths relative to the repository's top level, which is not the project root
// when the project sits inside a larger repository (issue #12: a project at <repo>/web was
// checked as web/web/src/...). No fallback when the top level can't be read: joining onto the
// project root instead would bring that bug back silently. In a linked worktree the top level
// is the worktree, so its files fall outside the project and are refused.
function touched(dir, paths) {
  const top = gitLines(dir, ['rev-parse', '--show-toplevel'])[0];
  if (!top) refuse("the guard could not find the repository's top level (`git rev-parse --show-toplevel` printed nothing)");
  const unstaged = gitLines(dir, ['diff', '--name-only', 'HEAD', '--', ...paths]);
  const staged = gitLines(dir, ['diff', '--name-only', '--cached', 'HEAD', '--', ...paths]);
  const untracked = gitLines(dir, ['ls-files', '--full-name', '--others', '--exclude-standard', '--', ...paths]);
  return [...unstaged, ...staged, ...untracked].map((f) => path.join(top, f));
}

// A directory pathspec is checked here but read by git later: a sub-agent running outside the
// hooks (Codex) can write a new file into it in between, and the commit takes it. File paths
// close that race. Found 2026-10-11, when a directory commit swept in another territory's file.
function refuseDirectories(dir, paths, verb) {
  const dirs = paths.filter((p) => {
    try { return fs.statSync(path.resolve(dir, p)).isDirectory(); } catch { return false; }
  });
  if (dirs.length) refuse(`\`git ${verb}\` takes file paths, not directories (${dirs.join(', ')}): a directory is read when git runs, after this check, so a file written into it meanwhile would be taken too. List the files (\`git status --short -- <dir>\`).`);
}

function checkAdd(inv, root, territories, agentId) {
  const { options, paths } = split(inv.args, () => false);
  const bad = options.filter((o) => !['-v', '--verbose'].includes(o));
  if (bad.length) refuse(`\`git add\` takes explicit paths and no ${bad.join(' ')}: -A, -u, -f, -p and the rest reach past your own files.`);
  if (paths.length === 0) refuse('`git add` needs at least one path.');
  refuseDirectories(inv.dir, paths, 'add');
  checkAffected(root, territories, agentId, 'add', touched(inv.dir, paths));
}

function checkCommit(inv, root, territories, agentId) {
  const takesValue = (o) => o === '-m' || o === '--message' || /^-[qsvo]+m$/.test(o);
  const { options, paths } = split(inv.args, takesValue);
  const allowed = (o) => ['-q', '--quiet', '-s', '--signoff', '-v', '--verbose', '-o', '--only', '-m', '--message'].includes(o)
    || o.startsWith('--message=') || /^-[qsvo]*m.*$/.test(o) || /^-[qsvo]+$/.test(o);
  const bad = options.filter((o) => !allowed(o));
  if (bad.length) refuse(`\`git commit\` takes \`-m <msg> -- <paths>\` and no ${bad.join(' ')}: -a, -i, --amend, --fixup, -C and the rest commit more than the files you name, or rewrite history.`);
  if (paths.length === 0) refuse('`git commit` needs at least one path; with none it commits the whole shared index, other architects\' staged files included.');
  refuseDirectories(inv.dir, paths, 'commit');
  checkAffected(root, territories, agentId, 'commit', touched(inv.dir, paths));
}

// The git manager's one fence: main moves only by merging the PR. Rather than judge every way
// git can spell a destination (clusters, --repo, patterns, deletes, abbreviated refs like
// heads/main, config-driven mappings), the guard accepts one shape: the effort's own branch,
// checked out, pushed under its own name. Options come from a short list, spelled out; the
// remote is a plain name with no remote.<name>.push mapping; the one refspec is HEAD, @, or
// exactly the current branch; and the current branch is an effort branch, feat|fix|chore/<id>.
const PUSH_OPTIONS = new Set(['-u', '--set-upstream', '-q', '--quiet', '-v', '--verbose', '-n',
  '--dry-run', '--porcelain', '--force-with-lease', '--force-if-includes']);
const EFFORT_BRANCH = /^(feat|fix|chore)\/[A-Za-z0-9][A-Za-z0-9._-]*$/;
function checkPush(inv) {
  const shape = 'The git manager pushes one shape: `git push [-u] [--force-with-lease] origin <the checked-out effort branch>`.';
  const takesValue = (o) => o === '-o' || o === '--push-option';
  const { options, paths } = split(inv.args, takesValue);
  const allowed = (o) => PUSH_OPTIONS.has(o) || o === '-o' || o === '--push-option'
    || o.startsWith('--push-option=') || o === '--force-with-lease';
  const bad = options.filter((o) => !allowed(o));
  const tick = (x) => '`' + x + '`';
  if (bad.length) refuse(tick('git push ' + bad.join(' ')) + ': only ' + [...PUSH_OPTIONS].join(', ') + ' and -o, each spelled out on its own. ' + shape);
  if (paths.length !== 2) refuse(tick('git push') + ' takes a remote and one refspec. ' + shape);
  const [remote, refspec] = paths;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(remote)) refuse(tick(remote) + " isn't a plain remote name. " + shape);
  const configured = spawnSync('git', ['config', '--get-all', 'remote.' + remote + '.push'], { cwd: inv.dir, encoding: 'utf8' });
  const mapping = (configured.stdout || '').trim();
  if (mapping) refuse('remote.' + remote + '.push is configured (' + mapping.split('\n')[0] + "), so it can rewrite where a push lands. The main session decides about that config; the guard won't push through it.");
  const r = spawnSync('git', ['branch', '--show-current'], { cwd: inv.dir, encoding: 'utf8' });
  const current = (r.stdout || '').trim();
  if (r.status !== 0 || !EFFORT_BRANCH.test(current)) refuse('the checked-out branch is ' + (current ? tick(current) : 'detached or unknown') + ', not an effort branch (feat|fix|chore/<id>). main changes only by merging the PR. ' + shape);
  if (!['HEAD', '@', current].includes(refspec)) refuse(tick(refspec) + " isn't the checked-out branch, " + tick(current) + '. ' + shape);
}

// The designer's fence, before anything else: a session started with `claude --agent designer`
// has an agent_type and no agent_id.
function checkDesigner(input, command) {
  const root = process.env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd();
  let tokens;
  try {
    tokens = tokenize(command);
  } catch (e) {
    if (e instanceof Refused) refuse(designerFence(e.message));
    throw e;
  }
  const why = designerRefusal(command, tokens, input.cwd || root, root);
  if (why) refuse(why);
}

// The test-writer's and implementor's fence (worker-policy.cjs). Returns the command the git
// and gh rules then read: the same, less architect.md's leading `cd "$(pwd -W)"`.
function checkWorker(input, command) {
  const root = process.env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd();
  const rest = stripPwdFix(command);
  let tokens;
  try {
    tokens = tokenize(rest);
  } catch (e) {
    if (e instanceof Refused) refuse(workerFence(e.message));
    throw e;
  }
  const why = workerRefusal(rest, tokens, input.cwd || root, root);
  if (why) refuse(why);
  return rest;
}

// Commands that may name request-review.sh because they only read it: none of them runs a file
// it is handed (rg's --pre, sed's e and awk's system() do, so they aren't here). git and gh
// keep their own rules further down; node only runs tests or checks syntax. Bare names only:
// ./tools/grep is whatever program sits there.
const READS_SCRIPT = new Set(['git', 'gh', 'grep', 'cat', 'head', 'tail', 'wc', 'ls', 'diff', 'shellcheck']);
const readsScript = (words) => READS_SCRIPT.has(words[0])
  || (words[0] === 'node' && ['--test', '--check'].includes(words[1]))
  || (/^(ba)?sh$/.test(words[0]) && words[1] === '-n');

// Only the git manager requests a review round. A segment that names the script passes only
// when its command reads it (READS_SCRIPT, `node --test`, `bash -n`), so the architect whose
// territory holds it can stage, grep, test and syntax-check it; anything else that names it,
// an environment prefix included, is refused.
function checkReviewRequest(command) {
  if (!/request-review\.sh/.test(command)) return;
  const why = 'requesting a review round posts to GitHub, so it is the git manager\'s job. Ask the orchestrator in a report.';
  let tokens;
  try { tokens = tokenize(command); } catch { refuse(why); }
  const segments = [[]];
  tokens.forEach((t) => { if (t.op && t.op !== 'dup' && t.op !== 'redirect') segments.push([]); else if (!t.op) segments[segments.length - 1].push(t); });
  for (const seg of segments) {
    const words = seg.map((t) => t.word);
    if (words.some((w) => /request-review\.sh/.test(w)) && !readsScript(words)) refuse(why);
  }
}

// git grep's options that take a value: short ones end a cluster (the rest of the word, or the
// next word, is the value: `-eOrderId` searches for OrderId), long ones take the next word.
const GREP_SHORT_VALUED = 'efABCm';
const GREP_LONG_VALUED = new Set(['--regexp', '--file', '--after-context', '--before-context', '--context', '--max-count', '--max-depth', '--threads']);

// What a sub-agent's read-only git may not carry: --output (diff, log and show write the file it
// names; git takes any unambiguous prefix, so --outp= too) and grep's -O (it runs the pager it
// names). Option values are skipped, so a pattern is never read as an option.
function checkReadArgs(inv, allowedHere) {
  const grep = inv.verb === 'grep';
  const writes = (a) => refuse(`\`git ${inv.verb} ${a}\` writes a file or runs a program. ${allowedHere}`);
  for (let k = 0; k < inv.args.length; k += 1) {
    const a = inv.args[k];
    if (a === '--') return;
    if (a.startsWith('--')) {
      const name = a.split('=')[0];
      if (name.length >= 4 && ('--output'.startsWith(name) || '--open-files-in-pager'.startsWith(name))) writes(a);
      if (grep && GREP_LONG_VALUED.has(name) && !a.includes('=')) k += 1;
      continue;
    }
    if (!grep || !a.startsWith('-') || a === '-') continue;
    for (let j = 1; j < a.length; j += 1) {
      if (a[j] === 'O') writes(a);
      if (GREP_SHORT_VALUED.includes(a[j])) { if (j === a.length - 1) k += 1; break; }
    }
  }
}

const SHELL_TOOLS = new Set(['Bash', 'Monitor']);

function decide(input) {
  const tool = input.tool_name ?? 'Bash';
  const agentType = input.agent_type ?? '';
  const agentId = input.agent_id;
  const fenced = Boolean(agentId) || agentType === 'designer';
  // PowerShell has no reader here, and its quoting and call operators (& 'g'+'it', iex,
  // Start-Process) make one a losing game; sub-agents have Bash. An unknown tool is refused too.
  if (!SHELL_TOOLS.has(tool)) {
    if (fenced) refuse(`${tool === 'PowerShell' ? 'PowerShell' : `the ${tool} tool`} is the main session's: sub-agents run commands through Bash, where the guard can read them.`);
    return;
  }
  if (tool === 'Monitor' && fenced) {
    if (agentType === 'designer' || WORKERS.has(agentType)) refuse(`Monitor is not the ${agentType}'s: it runs its brief's commands through Bash.`);
    if (typeof input.tool_input?.command !== 'string') refuse('a Monitor with no command the guard can read is the main session\'s.');
  }
  const raw = input.tool_input?.command ?? '';
  if (agentType === 'designer') { checkDesigner(input, raw); return; }
  if (!agentId) return;
  const command = WORKERS.has(agentType) ? checkWorker(input, raw) : raw;
  if (agentType !== 'git-manager') checkReviewRequest(command);
  if (!/\b(git|gh)\b/.test(command)) return;
  const root = process.env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd();
  const cwd = input.cwd || root;
  const architect = agentType === 'architect';
  const manager = agentType === 'git-manager';
  const allowedHere = manager
    ? 'The git manager runs any git and gh, but main changes only by merging the PR, no remote ref is deleted, and a force push takes --force-with-lease.'
    : architect
    ? 'An architect runs read-only git and gh, plus `git add -- <paths>` and `git commit -m <msg> -- <paths>` on its own files. The branch, the working tree, the remote, the PR and CI belong to the git manager; ask the orchestrator in a report.'
    : 'Sub-agents edit; the architect commits. Read-only git (status, diff, log, show, grep, blame) and read-only gh (views, lists, diffs, checks, help) are fine. Put what you changed in your report.';
  let found;
  try {
    found = invocations(command, cwd);
  } catch (e) {
    if (e instanceof Refused) refuse(`${e.message} in a command that mentions git: run git as a plain command so the guard can read it. ${allowedHere}`);
    throw e;
  }
  // A push is judged against the branch and config as they are now, so nothing may run before
  // or beside it in the same call: `git switch main && git push origin HEAD` would change the
  // branch after the check.
  if (manager && found.some((inv) => inv.tool === 'git' && inv.verb === 'push')
    && tokenize(command).some((t) => t.op && t.op !== 'redirect' && t.op !== 'dup')) {
    refuse('`git push` runs alone in its own call, with nothing chained before or after it (&&, ;, |, a newline), so the guard checks the branch the push will actually use.');
  }
  for (const inv of found) {
    // A path (./tools/git, /usr/local/bin/gh) is whatever program sits there, given git's or
    // gh's permissions by its name. Sub-agents run them by bare name, from PATH.
    if (!manager && inv.head !== inv.tool) refuse(`\`${inv.head}\`: run ${inv.tool} by its bare name, not a path, so the guard knows which program runs. ${allowedHere}`);
    if (inv.tool === 'gh') {
      if (manager) continue;
      // GH_HOST, GH_ENTERPRISE_TOKEN, GH_DEBUG and the like change where gh goes and what it
      // prints, round the shapes gh-policy checks (it refuses --hostname for that reason).
      if (inv.assigned) refuse(`\`gh\` with environment variables set in front of it: run it plainly. ${allowedHere}`);
      const why = ghRefusal(inv.words);
      if (why) refuse(`${why} ${allowedHere}`);
      continue;
    }
    if (manager) {
      if (inv.verb === 'push') {
        const extra = inv.globals.filter((g) => g !== '--no-pager');
        if (extra.length || inv.assigned) refuse(`\`git push\` runs plainly: no ${extra.length ? extra.join(' ') : 'environment variables'} in front of it, since config set there can redirect the push.`);
        checkPush(inv);
      }
      continue;
    }
    const extra = inv.globals.filter((g) => !['--no-pager'].includes(g));
    if (extra.length) refuse(`\`git ${extra.join(' ')}\`: only -C and --no-pager are allowed before the verb. ${allowedHere}`);
    if (READ_ONLY.has(inv.verb)) { checkReadArgs(inv, allowedHere); continue; }
    if (LISTING[inv.verb] && inv.args.every((a) => LISTING[inv.verb].includes(a))) continue;
    if (architect && (inv.verb === 'add' || inv.verb === 'commit')) {
      if (inv.assigned) refuse(`\`git ${inv.verb}\` with environment variables set in front of it: run it plainly.`);
      const territories = load(root);
      const own = refusal(territories, 'architect', agentId, null);
      if (own && own.startsWith('no territory')) refuse(own);
      (inv.verb === 'add' ? checkAdd : checkCommit)(inv, fromShell(root), territories, agentId);
      continue;
    }
    refuse(`\`git ${inv.verb || '(no verb)'}\` is not allowed here. ${allowedHere}`);
  }
}

if (require.main === module) {
  try {
    decide(JSON.parse(fs.readFileSync(0, 'utf8')));
    process.exit(0);
  } catch (e) {
    process.stderr.write(`guard-git: ${e instanceof Refused ? e.message : `could not check this command (${e.message}); blocked`}\n`);
    process.exit(2);
  }
}

module.exports = { tokenize, invocations, decide };
