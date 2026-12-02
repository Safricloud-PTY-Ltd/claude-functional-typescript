#!/usr/bin/env node
// Which gh commands a sub-agent other than the git manager may run: git-policy.cjs calls
// ghRefusal with the words after `gh` and refuses with the reason it returns. Every rule is a
// shape matched by position against gh's own command tree, never a judgment of how a write
// might be spelled: an earlier rule that judged spellings let `gh --help --help=false issue
// close 3` through, because gh takes the last value of a repeated flag (issue #40).
//
//   gh, gh --help, gh -h, gh --version, gh version     only as the whole command
//   gh help [<command> [words]]                        the first word one of gh's own commands
//                                                      or help topics; no flags
//   gh <command path> --help (or -h)                   an exact path in TREE, then the one help
//                                                      flag, nothing else
//   gh <read path> [args]                              a path in READS, never --web
//   gh api <endpoint> [options]                        GET only, options from API_OPTIONS
//
// What the tree is for, all measured in cli/cli v2.89.0's source:
//   - user aliases can sit under a group (`gh issue mine` may be a shell alias) and parse no
//     flags, so `gh issue mine --help` runs the alias. They can't take a built-in's name, so
//     an exact path in the tree is never an alias.
//   - extensions parse no flags, and `gh help <extension>` is rewritten to
//     `gh <extension> --help` (internal/ghcmd/cmd.go), which runs it.
//   - `gh extension exec <name> ...` (or `ext`, `extensions`) hands every word to the
//     extension, so it is left out of the tree.
//   - `gh copilot` parses no flags either, but answers --help or -h before running anything.
'use strict';

// gh 2.89.0's own commands: each key is a command path whose first word may carry its cobra
// aliases after `|`, mapped to its subcommands, each `name|alias|...`. From `gh help
// reference` and the Aliases fields in the source. Hidden commands are left out.
const TREE = {
  'agent-task|agent-tasks|agent|agents': 'create list view',
  alias: 'delete import list|ls set',
  api: '',
  'attestation|at': 'download trusted-root verify',
  auth: 'login logout refresh setup-git status switch token',
  browse: '',
  cache: 'delete list|ls',
  'codespace|cs': 'code cp create delete edit jupyter list|ls logs ports rebuild ssh stop view',
  'codespace ports': 'forward visibility',
  completion: '',
  config: 'clear-cache get list|ls set',
  copilot: '',
  'extension|extensions|ext': 'browse create install list|ls remove search upgrade',
  gist: 'clone create|new delete edit list|ls rename view',
  'gpg-key': 'add delete list|ls',
  issue: 'close comment create|new delete develop edit list|ls lock pin reopen status transfer unlock unpin view',
  label: 'clone create delete edit list|ls',
  licenses: '',
  org: 'list|ls',
  pr: 'checkout|co checks close comment create|new diff edit list|ls lock merge ready reopen revert review status unlock update-branch view',
  preview: 'prompter',
  project: 'close copy create delete edit field-create field-delete field-list item-add item-archive item-create item-delete item-edit item-list link list|ls mark-template unlink view',
  release: 'create|new delete delete-asset download edit list|ls upload verify verify-asset view',
  repo: 'archive autolink clone create|new delete deploy-key edit fork gitignore license list|ls rename set-default sync unarchive view',
  'repo autolink': 'create|new delete list|ls view',
  'repo deploy-key': 'add delete list|ls',
  'repo gitignore': 'list|ls view',
  'repo license': 'list|ls view',
  'ruleset|rs': 'check list|ls view',
  run: 'cancel delete download list|ls rerun view watch',
  search: 'code commits issues prs repos',
  secret: 'delete|remove list|ls set',
  'ssh-key': 'add delete list|ls',
  status: '',
  variable: 'delete|remove get list|ls set',
  workflow: 'disable enable list|ls run view',
};
// gh help's topics, which are commands of their own, gh's hidden root commands (version,
// accessibility and its alias a11y, actions, credits) and cobra's own help command: with TREE's
// keys, every root command in gh 2.89. `gh help` on any of them prints help and runs nothing.
const HELP_TOPICS = ['environment', 'exit-codes', 'formatting', 'mintty', 'reference', 'version', 'accessibility', 'a11y', 'actions', 'credits', 'help'];
// Where -h is a value (a hostname, a host, a homepage), not help.
const H_TAKES_VALUE = new Set(['auth login', 'auth logout', 'auth refresh', 'auth setup-git',
  'auth status', 'auth switch', 'auth token', 'config get', 'config list', 'config set',
  'repo create', 'repo edit']);
// Commands that only read, by canonical path. Their arguments are free, except --web.
const READS = new Set(['agent-task list', 'agent-task view', 'alias list', 'auth status',
  'cache list', 'codespace list', 'codespace view', 'config list', 'extension list', 'gist list',
  'gist view', 'gpg-key list', 'issue list', 'issue status', 'issue view', 'label list',
  'org list', 'pr checks', 'pr diff', 'pr list', 'pr status', 'pr view', 'project field-list',
  'project item-list', 'project list', 'project view', 'release list', 'release view',
  'repo list', 'repo view', 'repo autolink list', 'repo autolink view', 'repo deploy-key list',
  'repo gitignore list', 'repo gitignore view', 'repo license list', 'repo license view',
  'ruleset list', 'ruleset view', 'run list', 'run view', 'run watch', 'search code',
  'search commits', 'search issues', 'search prs', 'search repos', 'secret list', 'ssh-key list',
  'status', 'variable get', 'variable list', 'workflow list', 'workflow view']);
// `gh api` options a GET may carry, and whether each takes a value. Left out on purpose:
// -f, -F, --field, --raw-field, --input (a body makes it a POST), --hostname (it would send
// GH_ENTERPRISE_TOKEN to any host), --verbose (it prints the request, token header included).
const API_OPTIONS = new Map([['-X', true], ['--method', true], ['-H', true], ['--header', true],
  ['-q', true], ['--jq', true], ['-t', true], ['--template', true], ['-p', true],
  ['--preview', true], ['--cache', true], ['-i', false], ['--include', false],
  ['--paginate', false], ['--slurp', false], ['--silent', false]]);

// `${parent path}\0${word}` -> the canonical word, for every name and alias in TREE.
const NAMES = new Map();
const TOP = new Set();
for (const [key, children] of Object.entries(TREE)) {
  const words = key.split(' ');
  const parent = words.slice(0, -1).join(' ');
  const [name, ...aliases] = words[words.length - 1].split('|');
  [name, ...aliases].forEach((w) => NAMES.set(`${parent}\0${w}`, name));
  if (!parent) [name, ...aliases].forEach((w) => TOP.add(w));
  const path = parent ? `${parent} ${name}` : name;
  for (const child of children.split(' ').filter(Boolean)) {
    const [c, ...cAliases] = child.split('|');
    [c, ...cAliases].forEach((w) => NAMES.set(`${path}\0${w}`, c));
  }
}

// The canonical command path the leading words name, as far as they name one: `gh cs ls -L 5`
// gives ['codespace', 'list']. Stops at the first word that isn't a command name, flags included.
function commandPath(words) {
  const path = [];
  for (const w of words) {
    const canon = NAMES.get(`${path.join(' ')}\0${w}`);
    if (canon === undefined) break;
    path.push(canon);
  }
  return path;
}

const SHAPES = 'Sub-agents run read-only gh: `gh help <command>`, `gh <command> --help` (the help flag alone and last), reads such as `gh pr view|list|diff|checks`, `gh issue view|list`, `gh run view|list|watch`, `gh project item-list|field-list|view|list`, `gh search ...`, and `gh api <endpoint>` GET requests. Put flags after the subcommand.';

function helpRefusal(words) {
  const rest = words.slice(1);
  if (rest.some((w) => w.startsWith('-'))) return '`gh help` takes command names and no flags.';
  if (rest.length && !TOP.has(rest[0]) && !HELP_TOPICS.includes(rest[0])) return `\`gh help ${rest[0]}\`: \`${rest[0]}\` isn't one of gh's own commands, and \`gh help\` runs an extension it names.`;
  return null;
}

// The help flag alone, last, after an exact command path: anything else could switch it off
// again (`gh config get --help --help=false git_protocol` printed the value) or hand it to
// something that parses no flags.
function asksForHelp(words) {
  const flag = words[words.length - 1];
  if (flag !== '--help' && flag !== '-h') return false;
  const before = words.slice(0, -1);
  const path = commandPath(before);
  if (path.length === 0 || path.length !== before.length) return false;
  return flag === '--help' || !H_TAKES_VALUE.has(path.join(' '));
}

function apiRefusal(args) {
  let endpoint = null;
  for (let k = 0; k < args.length; k += 1) {
    const a = args[k];
    const long = /^(--[a-z]+)=(.*)$/s.exec(a);
    const [name, value] = long ? [long[1], long[2]] : a === '-XGET' ? ['-X', 'GET'] : [a, args[k + 1]];
    if (!a.startsWith('-')) {
      if (endpoint !== null) return `\`gh api\` takes one endpoint (got ${endpoint} and ${a}).`;
      endpoint = a;
      continue;
    }
    if (!API_OPTIONS.has(name) || (long && !API_OPTIONS.get(name))) return `\`gh api ${a}\`: sub-agents' \`gh api\` takes only GET options (${[...API_OPTIONS.keys()].join(', ')}), each spelled out on its own.`;
    if (!API_OPTIONS.get(name)) continue;
    if (value === undefined) return `\`gh api ${a}\` needs a value.`;
    if (!long && a !== '-XGET') k += 1;
    if ((name === '-X' || name === '--method') && value.toUpperCase() !== 'GET') return `\`gh api\` with method ${value}: sub-agents may only read from the API.`;
    if ((name === '-H' || name === '--header') && !/^(accept|x-github-api-version)\s*:/i.test(value)) return `\`gh api\` header ${value}: only Accept and X-GitHub-Api-Version.`;
  }
  if (endpoint === null) return '`gh api` needs an endpoint.';
  if (/^\/?graphql([/?#]|$)/i.test(endpoint)) return '`gh api graphql` can run mutations: sub-agents make REST GET requests only.';
  if (endpoint.includes('://')) return `\`gh api ${endpoint}\`: an endpoint is a path on the API, not a URL.`;
  return null;
}

// The short flags that take a value, per read (gh 2.89's source): in a cluster, the first of them
// takes the rest of the word as its value, so `gh issue list -lworkflow` is --label workflow, not
// -w. Every read also has -R (repo) and, through its JSON flags, -q and -t, except auth status,
// where -t is --show-token. A letter not listed is read as a flag, so a letter this table misses
// can only refuse a read, never let a -w through.
const VALUE_SHORTS = {
  'agent-task list': 'L', 'auth status': 'h', 'codespace list': 'Lou', 'extension list': 'L', 'gist list': 'L',
  'gist view': 'f', 'issue list': 'ALSalms', 'label list': 'LS', 'pr checks': 'i', 'pr diff': 'e', 'pr list': 'ABHLSals',
  'project list': 'L', 'project item-list': 'L', 'project field-list': 'L', 'release list': 'LO', 'repo list': 'Ll',
  'repo view': 'b', 'ruleset list': 'Lo', 'ruleset view': 'o', 'run list': 'Lbcesuw', 'run view': 'aj',
  'search code': 'L', 'search commits': 'L', 'search issues': 'L', 'search prs': 'BHL', 'search repos': 'L',
  'secret list': 'aeo', 'workflow list': 'L', 'workflow view': 'r', 'variable list': 'eo',
};
const valueShorts = (name) => (VALUE_SHORTS[name] ?? '') + (name === 'auth status' ? 'R' : 'Rqt');
// The reads that define -w, --web (gh 2.89: each read's own help, and its source). On any other
// read, -w is another flag or none (cache list -k takes a key, run list -w is --workflow).
const WEB = new Set(['agent-task list', 'agent-task view', 'codespace list', 'gist view', 'issue list', 'issue view',
  'label list', 'pr checks', 'pr diff', 'pr list', 'pr view', 'project list', 'project view', 'release view', 'repo view',
  'repo autolink list', 'repo license view', 'ruleset list', 'ruleset view', 'run view', 'search code', 'search commits',
  'search issues', 'search prs', 'search repos', 'workflow view']);

// The flag letters a word sets: a single-dash cluster's letters up to the first that takes a value.
function shortFlags(word, values) {
  if (!/^-[^-]/.test(word)) return '';
  const letters = [...word.slice(1)];
  const end = letters.findIndex((c) => values.includes(c));
  return (end < 0 ? letters : letters.slice(0, end)).join('');
}

// The words gh may read as options. Arity is ignored: no word is skipped as an option's value,
// so a value that looks like a flag is judged as one (a label named -w is refused), which can only
// refuse a read. The words end at a `--` only when the word before it doesn't start with `-`:
// that word is an argument or a value, so the `--` really ends the options. After a word that
// does (`--label --`, `-l --`), the `--` may be that option's value, and the words go on.
function optionWords(args) {
  const out = [];
  for (let k = 0; k < args.length; k += 1) {
    if (args[k] === '--' && (k === 0 || !args[k - 1].startsWith('-'))) break;
    out.push(args[k]);
  }
  return out;
}

function readRefusal(words) {
  const path = commandPath(words);
  const name = path.join(' ');
  if (!READS.has(name)) return null;
  const values = valueShorts(name);
  const options = optionWords(words.slice(path.length));
  const short = (letter) => options.some((w) => shortFlags(w, values).includes(letter));
  const long = (flag) => options.some((w) => new RegExp(`^--${flag}(=|$)`).test(w));
  // --web opens a browser on the owner's screen. The long form is refused on every read (one a
  // later gh adds it to would open a browser unnoticed); -w only where it is --web.
  if (long('web') || (WEB.has(name) && short('w'))) return `\`gh ${name}\` with --web (or -w) opens a browser; read the output instead.`;
  if (name === 'auth status' && (long('show-token') || short('t'))) return '`gh auth status --show-token` prints the token into the transcript.';
  return '';
}

// Why a sub-agent may not run `gh <words>`, or null when it may.
function ghRefusal(words) {
  if (words.length === 0) return null;
  if (words.length === 1 && ['--help', '-h', '--version', 'version'].includes(words[0])) return null;
  if (['--help', '-h', '--version'].includes(words[0])) return `\`gh ${words.join(' ')}\`: a leading ${words[0]} is allowed only as the whole command, since a later flag can switch it off and the command then runs. Use \`gh help <command>\`.`;
  if (words[0] === 'help') return helpRefusal(words);
  if (asksForHelp(words)) return null;
  if (commandPath(words).join(' ') === 'api') return apiRefusal(words.slice(1));
  const read = readRefusal(words);
  if (read !== null) return read || null;
  const shown = words.slice(0, 2).join(' ');
  return `\`gh ${shown}\` changes GitHub state, or the guard can't tell that it doesn't. ${SHAPES}`;
}

module.exports = { ghRefusal, commandPath, TREE, READS, WEB, HELP_TOPICS, valueShorts };
