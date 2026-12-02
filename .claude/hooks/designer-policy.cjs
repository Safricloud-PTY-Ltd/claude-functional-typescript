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
// project's copy, so one the designer wrote into its own folder isn't run.
//
// The arguments are read by the render script's own parser, .claude/skills/design-preview/
// args.cjs, loaded from the project, so the guard and the script can't disagree about which
// word is the page or a flag's value; if it can't be loaded, every command is refused. On what
// it parses, the designer's own limits: no --out (the one option that chooses where files go),
// no option this file doesn't list (one the script grows later is refused until it does), and a
// page on this machine only: a path or a file:/// URL, never a UNC path, a file: URL with a host,
// or another scheme (on Linux without user namespaces the browser runs unsandboxed).
//
// The main session runs the same check on a command a designer hands it to run:
//   node .claude/hooks/designer-policy.cjs --check < <file holding the one command>
'use strict';
const path = require('node:path');
const { fromShell, repoRelative } = require('./territory.cjs');

const SCRIPT = ['.claude', 'skills', 'design-preview', 'render.cjs'];
const PARSER = ['.claude', 'skills', 'design-preview', 'args.cjs'];
// The parsed options a designer's command may produce: every one of the script's but `out`.
const OPTIONS = new Set(['page', 'widths', 'height', 'themes', 'eval', 'label', 'wait', 'timeout', 'full', 'help']);
const FLAGS_SHOWN = '--widths --height --themes --eval --label --wait --timeout --full --help';
const SHAPE = '`node .claude/skills/design-preview/render.cjs <page> [--widths ..] [--height ..] [--themes ..] [--eval \'<js>\'] [--label ..] [--wait ..] [--timeout ..] [--full]`';
// Control characters other than tab: a newline would start a second command.
const CONTROL = /[\x00-\x08\x0a-\x1f\x7f]/;

const same = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);

// The refusal, with the reason it gives.
const designerFence = (reason) => `the designer runs one command in Bash, ${SHAPE}, and writes files with Edit and Write, never the shell. Refused: ${reason}.`;

// The render script's parser, from the project; null when it can't be loaded.
function loadParser(root) {
  try {
    const parser = require(path.resolve(fromShell(root), ...PARSER));
    return typeof parser.parseArgs === 'function' && typeof parser.isLocalPage === 'function' ? parser : null;
  } catch {
    return null;
  }
}

// A page on this machine: a path, or a file:/// URL. Not a UNC path (\\host\share, //host/share),
// a file: URL with a host (file://host/x, file:////host/x), or another scheme; a one-letter scheme
// is a Windows drive (C:).
function isLocal(page) {
  if (/^[\\/]{2}/.test(page)) return false;
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(page);
  if (!scheme || scheme[1].length === 1) return true;
  return /^file:\/\/\/(?![\\/])/i.test(page);
}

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
  // Both sides canonical (symlinks, .., 8.3 names): the cwd a process reports is the physical
  // path (/private/var/... on macOS), while the project directory comes as it was given.
  const script = repoRelative(root, words[1], cwd);
  if (script === null || !same(script, SCRIPT.join('/'))) return why(`${words[1]} is not this project's render script`);
  const args = words.slice(2);
  if (args.some((w) => /^--out(=|$)/.test(w))) return why('--out: shots go to the default folder, so no --out');
  const parser = loadParser(root);
  if (!parser) return why('the render script\'s parser, .claude/skills/design-preview/args.cjs, could not be loaded, so the guard can\'t read the arguments');
  const parsed = parser.parseArgs(args);
  if (!parsed || parsed.ok !== true) return why(`${parsed?.error ?? 'the arguments could not be read'}; the render script's flags here are ${FLAGS_SHOWN}`);
  const extra = Object.keys(parsed.options).filter((k) => !OPTIONS.has(k));
  if (extra.length) return why(`${extra.join(', ')}: an option this guard doesn't list; the render script's flags here are ${FLAGS_SHOWN}`);
  const { page } = parsed.options;
  if (page !== undefined && !(isLocal(page) && parser.isLocalPage(page))) return why(`${page}: the page is a file of yours (a path, or file:///), never a site, a UNC path or another host, which the browser may open without its sandbox`);
  return null;
}

module.exports = { designerRefusal, designerFence, isLocal };

// For the main session, which runs a designer's render commands for it: judges one command, read
// from stdin (a trailing newline dropped), exactly as the hook judges a designer's Bash. Prints
// `ok` and exits 0, or prints the reason on stderr and exits 2; exits 1 on a usage error.
if (require.main === module) {
  if (process.argv[2] !== '--check' || process.argv.length > 3) {
    process.stderr.write('usage: node .claude/hooks/designer-policy.cjs --check < <file holding one command>\n');
    process.exit(1);
  }
  const { tokenize } = require('./git-policy.cjs');
  const root = process.env.CLAUDE_PROJECT_DIR || process.cwd();
  const command = require('node:fs').readFileSync(0, 'utf8').replace(/\r?\n$/, '');
  let why;
  try {
    why = designerRefusal(command, tokenize(command), process.cwd(), root);
  } catch (e) {
    why = designerFence(e.message);
  }
  if (why) {
    process.stderr.write(`designer-policy: ${why}\n`);
    process.exit(2);
  }
  process.stdout.write('ok\n');
  process.exit(0);
}
