#!/usr/bin/env node
// The designer's Bash fence. git-policy.cjs calls designerRefusal for every Bash command a
// designer runs, as a sub-agent or as a session started with `claude --agent designer`, and
// refuses with the reason it returns. A designer writes files with Edit and Write, which the
// write guard fences to its design folder; its shell is for looking at what it drew, so it gets
// exactly one shape:
//
//   node .claude/skills/design-preview/render.cjs <page> [--widths|--height|--themes|--eval|
//                                                 --label|--wait|--timeout <value>] [--full] [--help]
//
// one simple command: no environment prefix (DESIGN_BROWSER=x would choose the program the
// script runs), no ; && || | & ( ), no redirection, no newline or other control character, and
// no word bash would rewrite after the guard has read it ($ outside single quotes, a glob, a
// brace list, a leading ~). The tokenizer the guard shares with git-policy already refuses
// backquotes, $( ), heredocs and process substitution. The script path must resolve to this
// project's copy, so one the designer wrote into its own folder isn't run. The page is local:
// a path or a file: URL, never http(s) or another scheme, since on Linux without user
// namespaces the script runs the browser unsandboxed. Every word that
// starts with - must be one of the script's flags above, wherever it stands: --out (the one
// flag that chooses where files go) and any flag the script grows later are refused until this
// list names them.
'use strict';
const path = require('node:path');
const { fromShell } = require('./territory.cjs');

const SCRIPT = ['.claude', 'skills', 'design-preview', 'render.cjs'];
const FLAGS = new Set(['--widths', '--height', '--themes', '--eval', '--label', '--wait', '--timeout', '--full', '--help', '-h']);
const SHAPE = '`node .claude/skills/design-preview/render.cjs <page> [--widths ..] [--height ..] [--themes ..] [--eval \'<js>\'] [--label ..] [--wait ..] [--timeout ..] [--full]`';
// Control characters other than tab: a newline would start a second command.
const CONTROL = /[\x00-\x08\x0a-\x1f\x7f]/;

const same = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);

// The flags that take the next word as their value.
const VALUED = new Set(['--widths', '--height', '--themes', '--eval', '--label', '--wait', '--timeout']);

// The words that aren't flags or flag values: the page, as the render script reads it.
function pages(args) {
  return args.filter((w, k) => !w.startsWith('-') && !(k > 0 && VALUED.has(args[k - 1])));
}

// The refusal, with the reason it gives.
const designerFence = (reason) => `the designer runs one command in Bash, ${SHAPE}, and writes files with Edit and Write, never the shell. Refused: ${reason}.`;

// Why the designer may not run this command, or null when it may. tokens come from
// git-policy's tokenize(command); cwd is the hook's cwd, root the project directory.
function designerRefusal(command, tokens, cwd, root) {
  const why = designerFence;
  if (CONTROL.test(command)) return why('a newline or another control character');
  if (tokens.some((t) => t.op)) return why('an operator (; && || | & or a parenthesis) or a redirection; run the script alone, with nothing chained, piped or redirected');
  if (tokens.some((t) => t.expands)) return why('a word the shell would expand ($ outside single quotes, a glob, a brace list or a leading ~); put --eval\'s JavaScript in single quotes');
  const words = tokens.map((t) => t.word);
  if (words.length > 0 && !tokens[0].quoted && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) return why('an environment variable in front of the command');
  if (words[0] !== 'node' || words.length < 2) return why(`\`${words.slice(0, 2).join(' ')}\` is not that command`);
  const script = path.resolve(fromShell(cwd), fromShell(words[1]));
  if (!same(script, path.resolve(fromShell(root), ...SCRIPT))) return why(`${words[1]} is not this project's render script`);
  const unknown = words.slice(2).filter((w) => w.startsWith('-') && !FLAGS.has(w));
  if (unknown.length) return why(`${unknown.join(' ')}: the render script's flags here are ${[...FLAGS].join(' ')}${unknown.some((w) => /^--out(=|$)/.test(w)) ? '; shots go to the default folder, so no --out' : ''}`);
  const remote = pages(words.slice(2)).find((w) => { const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(w); return scheme && scheme[1].length > 1 && scheme[1].toLowerCase() !== 'file'; });
  if (remote) return why(`${remote}: the page is a file of yours (a path, or file:), never a site, which the browser may open without its sandbox`);
  return null;
}

module.exports = { designerRefusal, designerFence };
