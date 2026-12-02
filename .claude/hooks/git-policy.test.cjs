// Tests for git-policy.cjs: which gh commands a sub-agent may run (issues #39 and #40), and the
// designer's one command (#41). Each case is the hook's own input on stdin; the exit status and
// stderr are asserted. Run from a shell whose `bash` is the one the hooks use (Git Bash on
// Windows):
//   node --test .claude/hooks/git-policy.test.cjs
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const HOOKS = ['guard-git.sh', 'git-policy.cjs', 'gh-policy.cjs', 'designer-policy.cjs', 'territory.cjs'];
const SCRIPT = '.claude/skills/design-preview/render.cjs';

// A fake project: the hooks under .claude/hooks, run from CLAUDE_PROJECT_DIR as in a session.
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'git-policy-test-'));
test.after(() => fs.rmSync(ROOT, { recursive: true, force: true }));
fs.mkdirSync(path.join(ROOT, '.claude', 'hooks'), { recursive: true });
HOOKS.forEach((f) => fs.copyFileSync(path.join(__dirname, f), path.join(ROOT, '.claude', 'hooks', f)));
const DESIGN = path.join(ROOT, 'contributions', 'in-progress', '2026-12-02-x', 'design');
fs.mkdirSync(DESIGN, { recursive: true });

// Runs the policy for one Bash command. `who` is an agent type, or 'main' for the main session.
function ask(who, command, { cwd = ROOT, id = `a-${who}`, through = 'node' } = {}) {
  const input = { tool_name: 'Bash', tool_input: { command }, cwd };
  if (who !== 'main') Object.assign(input, { agent_type: who }, id ? { agent_id: id } : {});
  const [cmd, args] = through === 'bash'
    ? ['bash', [path.join(ROOT, '.claude', 'hooks', 'guard-git.sh')]]
    : ['node', [path.join(ROOT, '.claude', 'hooks', 'git-policy.cjs')]];
  return spawnSync(cmd, args, { input: JSON.stringify(input), env: { ...process.env, CLAUDE_PROJECT_DIR: ROOT }, encoding: 'utf8' });
}
const allowed = (r, what) => assert.equal(r.status, 0, `${what}: ${r.stderr}`);
function refused(r, pattern, what) {
  assert.equal(r.status, 2, `${what} was allowed`);
  assert.match(r.stderr, /^guard-git: /, what);
  assert.match(r.stderr, pattern, `${what}: ${r.stderr}`);
}

test('#39: the read-only gh commands it lists are allowed to a sub-agent', () => {
  for (const command of ['gh --help', 'gh help issue', 'gh issue list --help', 'gh issue --help', 'gh pr -h',
    'gh issue create --help', 'gh project item-list --help', 'gh project item-list 3 --owner o --limit 1000 --format json']) {
    allowed(ask('architect', command), command);
  }
});

test('#40: a cancelled leading help flag no longer lets a gh command through', () => {
  for (const command of ['gh --help --help=false config get git_protocol', 'gh -h -h=false config get git_protocol',
    'gh --version config get git_protocol', 'gh --help --help=false issue close 3', 'gh -h -h=false issue close 3',
    'gh --help issue close 3', 'gh --version issue close 3']) {
    refused(ask('architect', command), /allowed only as the whole command/, command);
  }
});

test('#40: per-command help counts only as the one flag, last, after an exact command path', () => {
  for (const command of [
    'gh config get --help --help=false git_protocol', 'gh issue close 3 --help --help=false',
    'gh label create effort -h -h=false', 'gh pr merge 3 --help=false --help', 'gh issue close 3 --help --comment done',
    'gh issue close 3 --help 4', 'gh issue close 3 --help',
    // extension exec parses no flags; its group answers to ext and extensions too.
    'gh extension exec my-ext --help', 'gh ext exec my-ext --help', 'gh extensions exec --help',
    'gh extension exec my-ext issue close 3 --help',
    // Aliases and extensions parse no flags, and an alias can sit under a group.
    'gh my-alias --help', 'gh co --help', 'gh issue mine --help', 'gh copilot -- --help',
    // -h is a value under these, so it isn't help (under the reads auth status and config list
    // it is allowed as the read it is).
    'gh auth login -h', 'gh auth logout -h', 'gh config get -h', 'gh config set -h', 'gh repo create -h', 'gh repo new -h', 'gh repo edit -h',
  ]) refused(ask('architect', command), /changes GitHub state|can't tell/, command);
});

test('help in every allowed shape, for every sub-agent that is not the git manager', () => {
  const shapes = ['gh', 'gh -h', 'gh --version', 'gh version', 'gh help', 'gh help issue create', 'gh help environment',
    'gh help ext', 'gh copilot --help', 'gh auth -h', 'gh auth status --help', 'gh repo create --help', 'gh cs ls --help',
    'gh repo autolink list --help', 'gh codespace ports forward -h', 'gh ext list --help', 'gh api --help', 'gh pr co -h'];
  for (const who of ['architect', 'test-writer', 'implementor', 'Explore']) {
    for (const command of shapes) allowed(ask(who, command), `${who}: ${command}`);
  }
});

test('gh help runs nothing but gh help: its first word must be one of gh\'s own commands', () => {
  refused(ask('architect', 'gh help my-ext'), /isn't one of gh's own commands/, 'an extension');
  refused(ask('architect', 'gh help issue --help=false'), /no flags/, 'a flag');
});

test('reads by exact command path are allowed, with their arguments', () => {
  for (const command of ['gh pr view 3', 'gh pr view 3 --comments', 'gh pr ls', 'gh pr diff 3', 'gh pr checks 3 --watch',
    'gh issue view 39 --json title,body,comments', 'gh run watch 5', 'gh run list --workflow ci', 'gh project field-list 3 --owner o',
    'gh project view 3 --owner o', 'gh search issues guard --repo o/r', 'gh status', 'gh auth status', 'gh auth status --active',
    'gh repo gitignore list', 'gh variable get NAME', 'gh cs ls', 'gh release view v1',
    'gh api repos/o/r/pulls/3/comments', "gh api 'repos/{owner}/{repo}/pulls/3/comments'", 'gh api -X GET search/issues --paginate --jq .items',
    'gh api --method=GET user', "gh api -H 'Accept: application/vnd.github.raw' repos/o/r/contents/x",
    "gh api --header='accept: text/plain' user", 'gh api repos/o/r -XGET -i --silent --cache 1h']) {
    allowed(ask('architect', command), command);
  }
});

test('commands that change GitHub, run another program or open a browser stay refused', () => {
  for (const command of ['gh issue create --title x', 'gh issue new', 'gh issue close 3', 'gh pr merge 3', 'gh pr comment 3 --body x',
    'gh pr checkout 3', 'gh pr co 3', 'gh project item-add 3 --owner o --url u', 'gh project item-edit --id x', 'gh label create x',
    'gh run rerun 5', 'gh workflow run ci', 'gh release download v1', 'gh repo clone o/r', 'gh secret set X', 'gh extension install o/x',
    'gh auth token', 'gh auth login', 'gh config get git_protocol', 'gh browse', 'gh copilot list', 'gh copilot -p hi', 'gh my-ext list',
    // A flag before the subcommand: gh would read view as -R's value and run merge.
    'gh pr -R o/r merge 3', 'gh pr -R o/r view 3', 'gh -R o/r pr view 3']) {
    refused(ask('architect', command), /changes GitHub state|can't tell/, command);
  }
  for (const command of ['gh pr view 3 --web', 'gh issue view 3 -cw', 'gh repo view -w', 'gh pr list --web=true', 'gh search prs x -w']) {
    refused(ask('architect', command), /opens a browser/, command);
  }
  for (const command of ['gh auth status --show-token', 'gh auth status -t', 'gh auth status -at']) {
    refused(ask('architect', command), /prints the token/, command);
  }
});

test('gh api: GET only, its options spelled out one by one from a short list', () => {
  const cases = [
    ['gh api -X POST repos/o/r/issues', /method POST/],
    ['gh api --method=DELETE repos/o/r/git/refs/heads/x', /method DELETE/],
    // Combined short flags slipped past the old -X and -f checks.
    ['gh api -iXDELETE repos/o/r/git/refs/heads/x', /only GET options/],
    ['gh api -iX DELETE repos/o/r/git/refs/heads/x', /only GET options/],
    ['gh api repos/o/r/issues -if body=x', /only GET options/],
    ['gh api repos/o/r/issues -f title=x', /only GET options/],
    ['gh api repos/o/r/issues -F title=x', /only GET options/],
    ['gh api repos/o/r/issues --raw-field=title=x', /only GET options/],
    ['gh api repos/o/r/issues --input body.json', /only GET options/],
    ['gh api --paginate=false user', /only GET options/],
    ['gh api --verbose user', /only GET options/],
    ['gh api --hostname evil.example user', /only GET options/],
    ['gh api graphql', /can run mutations/],
    ['gh api /graphql', /can run mutations/],
    ['gh api https://evil.example/x', /not a URL/],
    ["gh api -H 'X-HTTP-Method-Override: DELETE' repos/o/r", /only Accept/],
    ['gh api repos/o/r user', /one endpoint/],
    ['gh api', /needs an endpoint/],
    ['gh api user --jq', /needs a value/],
  ];
  for (const [command, pattern] of cases) refused(ask('implementor', command), pattern, command);
});

test('the git manager and the main session run any gh', () => {
  for (const command of ['gh issue close 3', 'gh --help --help=false issue close 3', 'gh api -X POST repos/o/r/issues -f title=x']) {
    allowed(ask('git-manager', command), command);
    allowed(ask('main', command), command);
  }
});

const render = `node ${SCRIPT}`;
const page = 'contributions/in-progress/2026-12-02-x/design/option-a.html';

test('#41: a designer runs the render script, quoted --eval included, as a sub-agent or alone', () => {
  const commands = [
    `${render} ${page}`,
    `${render} ${page} --widths 390,1280 --themes light,dark --height 900 --label admin --wait 800 --full`,
    `${render} ${page} --eval "document.querySelector('#screen').click()" --label screen-2`,
    `${render} ${page} --eval 'document.body.dataset.state = "$open"'`,
    `${render} https://example.com/a --widths 390`,
    `${render} --help`,
    `node ./${SCRIPT} ${page}`,
    `node "${path.join(ROOT, ...SCRIPT.split('/'))}" ${page}`,
    `  ${render} ${page}  # the default widths`,
  ];
  for (const command of commands) {
    allowed(ask('designer', command), command);
    allowed(ask('designer', command, { id: null }), `alone: ${command}`);
  }
});

test('#41: everything else a designer runs is refused, with the reason and the one shape', () => {
  const cases = [
    // The breach #41's comment records: a shell write the write guard never saw.
    ['sed -i s/old/new/ contributions/in-progress/2026-12-02-x/design/design.md', /is not that command/],
    ['ls', /is not that command/], ['git status', /is not that command/], ['cat design.md', /is not that command/],
    ['node -e "require(\'fs\').writeFileSync(\'x\', \'y\')"', /is not that command|render script/],
    [`node --require ./x.cjs ${SCRIPT} ${page}`, /render script/],
    [`node ${page.replace('option-a.html', '')}.claude/skills/design-preview/render.cjs ${page}`, /render script/],
    ['node render.cjs page.html', /render script/],
    ['node', /is not that command/], ['', /is not that command/], [`nodejs ${SCRIPT} ${page}`, /is not that command/],
    [`bash -c "${render} ${page}"`, /is not that command/], [`env DESIGN_BROWSER=/bin/sh ${render} ${page}`, /is not that command/],
    [`DESIGN_BROWSER=/bin/sh ${render} ${page}`, /environment variable/],
    [`NODE_OPTIONS=--require=./x.cjs ${render} ${page}`, /environment variable/],
    // Chained, piped, backgrounded, grouped or redirected.
    [`${render} ${page}; rm -rf x`, /operator/], [`${render} ${page} && echo done`, /operator/],
    [`${render} ${page} || true`, /operator/], [`${render} ${page} | tail`, /operator/], [`${render} ${page} &`, /operator/],
    [`${render} ${page} > shots.txt`, /operator/], [`${render} ${page} 2>&1`, /operator/], [`${render} ${page} >>log`, /operator/],
    [`(${render} ${page})`, /operator/], [`{ ${render} ${page}; }`, /operator/], [`${render} ${page} <<EOF\nx\nEOF`, /heredoc/],
    [`${render} ${page}\nrm -rf x`, /control character/], [`${render} ${page}\rrm x`, /control character/],
    // Expanded after the guard read it.
    [`${render} ${page} --eval "$(cat x.js)"`, /command substitution/], [`${render} ${page} --eval \`id\``, /command substitution/],
    [`${render} ${page} --eval "$HOME"`, /expand/], [`${render} $PAGE`, /expand/], [`${render} *.html`, /expand/],
    [`${render} {a,b}.html`, /expand/], [`${render} ~/x.html`, /expand/], [`${render} ${page} --eval $'\\x41'`, /expand/],
    [`${render} ${page} --eval <(cat x)`, /process substitution/],
    // Where files go, and flags the guard doesn't list.
    [`${render} ${page} --out /tmp/shots`, /no --out/], [`${render} ${page} --out=/tmp/shots`, /no --out/],
    [`${render} ${page} --eval --out`, /no --out/], [`${render} ${page} -o x`, /flags here are/], [`${render} ${page} --browser /bin/sh`, /flags here are/],
  ];
  for (const [command, pattern] of cases) {
    refused(ask('designer', command), pattern, JSON.stringify(command));
    refused(ask('designer', command, { id: null }), /the designer runs one command in Bash/, `alone: ${JSON.stringify(command)}`);
  }
});

test('#41: the script path resolves against the hook\'s cwd, so a copy in the design folder is not run', () => {
  refused(ask('designer', `${render} option-a.html`, { cwd: DESIGN }), /render script/, 'from the design folder');
  allowed(ask('designer', `node ../../../../${SCRIPT} option-a.html`, { cwd: DESIGN }), 'climbing to the real script');
});

test('#41: the fence is the designer\'s alone', () => {
  for (const who of ['main', 'architect', 'implementor', 'Explore']) allowed(ask(who, 'sed -n 1p design.md && ls | head'), who);
});

test('Windows: the script may be named in Git Bash\'s /c/... spelling', { skip: process.platform !== 'win32' }, () => {
  const shell = path.join(ROOT, ...SCRIPT.split('/')).replace(/^([A-Za-z]):\\/, (_, d) => `/${d.toLowerCase()}/`).split('\\').join('/');
  allowed(ask('designer', `node ${shell} ${page}`), shell);
});

test('the bash wrapper passes the policy\'s verdicts through', () => {
  allowed(ask('designer', `${render} ${page}`, { through: 'bash' }), 'designer render');
  refused(ask('designer', 'ls', { through: 'bash' }), /the designer runs one command/, 'designer ls');
  allowed(ask('architect', 'gh issue create --help', { through: 'bash' }), 'architect help');
  refused(ask('architect', 'gh --help --help=false issue close 3', { through: 'bash' }), /whole command/, 'architect #40');
  allowed(ask('main', 'gh issue close 3', { through: 'bash' }), 'main session');
});
