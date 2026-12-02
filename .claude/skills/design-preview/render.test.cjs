// Tests for render.cjs: its arguments, the browser search, the profile sweep, and real renders
// of a small page in whichever Chrome, Edge or Chromium the machine has.
//   node --test .claude/skills/design-preview/render.test.cjs
// With no browser the render tests skip, and say so. CI sets DESIGN_PREVIEW_REQUIRE_BROWSER=1,
// which turns a missing browser into a failure.
'use strict';
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { spawn, spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const {
  parseArgs, browserCandidates, findBrowser, sweepProfiles, pageName, unsandboxedRefusal, UNSANDBOXED_ARGS, PROFILE_PREFIX, NO_BROWSER,
} = require('./render.cjs');

const SCRIPT = path.join(__dirname, 'render.cjs');
const REQUIRE_BROWSER = process.env.DESIGN_PREVIEW_REQUIRE_BROWSER === '1';

const tempDir = (t, prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  return dir;
};
const run = (args, options = {}) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', timeout: 60000, ...options });
// The same, without blocking the event loop, so the render tests run side by side.
const render = (args, options = {}) =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], { timeout: 60000, ...options });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });

describe('parseArgs', () => {
  test('defaults to phone and desktop width, both themes, the first screenful', () => {
    assert.deepEqual(parseArgs(['page.html']), {
      page: 'page.html', widths: [390, 1280], themes: ['light', 'dark'], wait: 400, timeout: 30, full: false, help: false,
    });
  });

  test('reads every option, and makes the label safe for a file name', () => {
    const options = parseArgs(['p.html', '--widths', '320,768', '--height', '700', '--themes', 'dark', '--eval', 'go()',
      '--label', 'step 2/a', '--full', '--wait', '0', '--timeout', '5', '--out', 'shots']);
    assert.deepEqual(options, {
      page: 'p.html', widths: [320, 768], height: 700, themes: ['dark'], eval: 'go()', label: 'step-2-a',
      full: true, wait: 0, timeout: 5, out: 'shots', help: false,
    });
  });

  test('lets --eval take code that starts with dashes, and no other option', () => {
    assert.equal(parseArgs(['p.html', '--eval', '--i']).eval, '--i');
    assert.throws(() => parseArgs(['p.html', '--label', '--full']), /--label needs a value, not --full/);
  });

  test('--help needs no page', () => {
    assert.equal(parseArgs(['--help']).help, true);
  });

  for (const [args, message] of [
    [[], /usage: render\.cjs/],
    [['a.html', 'b.html'], /one page at a time/],
    [['a.html', '--bogus'], /unknown option --bogus/],
    [['a.html', '-x'], /unknown option -x/],
    [['a.html', '--widths'], /--widths needs a value/],
    [['a.html', '--widths', '100'], /--widths takes whole numbers from 200 to 4000/],
    [['a.html', '--widths', '390,wide'], /--widths takes whole numbers/],
    [['a.html', '--widths', '390.5'], /--widths takes whole numbers/],
    [['a.html', '--height', '50'], /--height takes a whole number from 200 to 4000/],
    [['a.html', '--themes', 'sepia'], /--themes takes light and dark/],
    [['a.html', '--wait', '-1'], /--wait takes whole milliseconds/],
    [['a.html', '--timeout', '0'], /--timeout takes whole seconds from 1 to 120/],
    [['a.html', '--timeout', '121'], /--timeout takes whole seconds/],
  ]) {
    test(`refuses ${JSON.stringify(args)} as a usage error`, () => {
      assert.throws(() => parseArgs(args), (error) => error.usage === true && message.test(error.message));
    });
  }
});

describe('browserCandidates', () => {
  test('on Windows: Chrome, then Edge, then Chromium, in each program folder', () => {
    const env = { PROGRAMFILES: 'C:\\PF', 'PROGRAMFILES(X86)': 'C:\\PF86', LOCALAPPDATA: 'C:\\Local' };
    const found = browserCandidates({ platform: 'win32', env, home: 'C:\\Users\\me' });
    assert.equal(found[0], 'C:\\PF\\Google\\Chrome\\Application\\chrome.exe');
    assert.ok(found.includes('C:\\Local\\Google\\Chrome\\Application\\chrome.exe'));
    assert.ok(found.includes('C:\\PF86\\Microsoft\\Edge\\Application\\msedge.exe'));
    const edge = found.findIndex((p) => p.endsWith('msedge.exe'));
    assert.ok(found.findLastIndex((p) => p.includes('Google')) < edge);
    assert.ok(edge < found.findIndex((p) => p.includes('Chromium')));
  });

  test('on macOS: the app bundles in /Applications, then in the home folder', () => {
    const found = browserCandidates({ platform: 'darwin', env: {}, home: '/Users/me' });
    assert.deepEqual(found.slice(0, 2), [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Users/me/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    ]);
    assert.ok(found.includes('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'));
    assert.ok(found.includes('/Applications/Chromium.app/Contents/MacOS/Chromium'));
  });

  test('on Linux: Chrome itself, then PATH, Chromium after Chrome and Edge, snap only last', () => {
    const found = browserCandidates({ platform: 'linux', env: { PATH: '/usr/local/bin:/usr/bin:/snap/bin' }, home: '/home/me' });
    assert.equal(found[0], '/opt/google/chrome/chrome');
    assert.ok(found.includes('/usr/bin/google-chrome'));
    assert.ok(found.indexOf('/usr/bin/microsoft-edge') < found.indexOf('/usr/local/bin/chromium'));
    assert.equal(found.at(-1), '/snap/bin/chromium');
    assert.equal(found.filter((p) => p.startsWith('/snap/')).length, 1);
  });
});

describe('findBrowser', () => {
  const platform = 'linux';
  test('takes DESIGN_BROWSER when it exists', () => {
    assert.equal(findBrowser({ platform, env: { DESIGN_BROWSER: '/x/chrome' }, home: '/h', exists: (p) => p === '/x/chrome' }), '/x/chrome');
  });

  test('refuses a DESIGN_BROWSER that does not exist rather than searching', () => {
    assert.throws(() => findBrowser({ platform, env: { DESIGN_BROWSER: '/nope' }, home: '/h', exists: (p) => p !== '/nope' }), /DESIGN_BROWSER is set to \/nope, which does not exist/);
  });

  test('takes the first candidate that exists, and undefined when none does', () => {
    const env = { PATH: '/usr/bin' };
    assert.equal(findBrowser({ platform, env, home: '/h', exists: (p) => p === '/usr/bin/chromium' || p === '/snap/bin/chromium' }), '/usr/bin/chromium');
    assert.equal(findBrowser({ platform, env, home: '/h', exists: () => false }), undefined);
  });
});

describe('sweepProfiles', () => {
  test('removes only browser profiles older than the limit', (t) => {
    const dir = tempDir(t, 'sweep-test-');
    const make = (name, ageMs) => {
      fs.mkdirSync(path.join(dir, name, 'Default'), { recursive: true });
      fs.writeFileSync(path.join(dir, name, 'Default', 'Preferences'), '{}');
      const when = new Date(Date.now() - ageMs);
      fs.utimesSync(path.join(dir, name), when, when);
    };
    const hour = 60 * 60 * 1000;
    make(`${PROFILE_PREFIX}old`, 2 * hour);
    make(`${PROFILE_PREFIX}fresh`, 60 * 1000);
    make('design-preview', 2 * hour);
    make('someone-else-old', 2 * hour);
    assert.equal(sweepProfiles(dir, Date.now(), hour), 1);
    assert.deepEqual(fs.readdirSync(dir).sort(), ['design-preview', `${PROFILE_PREFIX}fresh`, 'someone-else-old']);
  });
});

describe('pageName', () => {
  test('names shots after the file, or after a URL host and path', () => {
    assert.equal(pageName('contributions/in-progress/x/design/option-a.html'), 'option-a');
    assert.equal(pageName(path.join('work', 'design', 'Option B!.html')), 'Option-B');
    assert.equal(pageName('https://claude.ai/public/artifacts/abc-123'), 'claude-ai-public-artifacts-abc-123');
    assert.equal(pageName('https://example.com/'), 'example-com');
  });
});

describe('without the sandbox', () => {
  test('only a local page may be rendered, never one from the network', () => {
    assert.equal(unsandboxedRefusal('design/option-a.html', 'running as root'), undefined);
    assert.equal(unsandboxedRefusal('file:///tmp/option-a.html', 'running as root'), undefined);
    for (const page of ['https://example.com/', 'http://127.0.0.1:8080/x.html', 'HTTPS://EXAMPLE.COM']) {
      assert.match(unsandboxedRefusal(page, 'running as root'), /^refused: .* is not a local file, .*\(running as root\)\. Pages from the network are never rendered unsandboxed\./);
    }
  });

  test('the browser gets no network, loopback and WebRTC included', () => {
    assert.ok(UNSANDBOXED_ARGS.includes('--no-sandbox'));
    assert.ok(UNSANDBOXED_ARGS.some((a) => a.startsWith('--proxy-server=')));
    assert.ok(UNSANDBOXED_ARGS.includes('--proxy-bypass-list=<-loopback>'));
    assert.ok(UNSANDBOXED_ARGS.includes('--force-webrtc-ip-handling-policy=disable_non_proxied_udp'));
  });
});

describe('the command line', () => {
  test('exits 1 with the reason on a usage error', () => {
    const r = run(['--bogus']);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /^render: unknown option --bogus/);
  });

  test('exits 1 when the page does not exist', () => {
    const r = run(['no-such-page.html']);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /render: no-such-page\.html does not exist/);
  });

  test('exits 1 when DESIGN_BROWSER names nothing', () => {
    const r = run([SCRIPT], { env: { ...process.env, DESIGN_BROWSER: path.join(os.tmpdir(), 'no-such-browser') } });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /DESIGN_BROWSER is set to .*no-such-browser, which does not exist/);
  });

  test('--help prints the usage and every option', () => {
    const r = run(['--help']);
    assert.equal(r.status, 0);
    for (const option of ['--widths', '--height', '--themes', '--eval', '--label', '--full', '--wait', '--timeout', '--out']) {
      assert.match(r.stdout, new RegExp(`^  ${option} `, 'm'));
    }
  });
});

// --- Real renders -------------------------------------------------------------------------

let browser;
let searchError;
try {
  browser = findBrowser();
} catch (error) {
  searchError = error;
}
const SKIP = browser === undefined && searchError === undefined && !REQUIRE_BROWSER
  ? `${NO_BROWSER} (set DESIGN_PREVIEW_REQUIRE_BROWSER=1 to make this a failure)`
  : false;

const LIGHT = [240, 224, 208];
const DARK = [16, 32, 48];
const FIXTURE = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>fixture</title>
<style>
  html, body { margin: 0; }
  body { background: rgb(${LIGHT}); color: rgb(${DARK}); font: 16px sans-serif; }
  @media (prefers-color-scheme: dark) { body { background: rgb(${DARK}); color: rgb(${LIGHT}); } }
  #wide { width: 600px; height: 40px; background: #c33; }
  @media (min-width: 700px) { #wide { width: 100%; } }
</style></head>
<body><p>Fixture page.</p><div id="wide" class="row hero extra">wide</div><img src="missing-image.png" alt="">
<script>console.error('fixture-boom');</script></body></html>
`;

// Width, height and the top-left pixel of a PNG. The first pixel of the first row comes out
// of every PNG filter unchanged (its left and upper neighbours are zero), so it needs no
// unfiltering.
const readPng = (file) => {
  const png = fs.readFileSync(file);
  assert.equal(png.subarray(1, 4).toString('latin1'), 'PNG', file);
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  const idat = [];
  for (let at = 8; at < png.length;) {
    const length = png.readUInt32BE(at);
    if (png.subarray(at + 4, at + 8).toString('latin1') === 'IDAT') idat.push(png.subarray(at + 8, at + 8 + length));
    at += 12 + length;
  }
  return { width, height, topLeft: [...zlib.inflateSync(Buffer.concat(idat)).subarray(1, 4)] };
};
const assertColour = (actual, expected, label) => {
  assert.ok(actual.every((c, i) => Math.abs(c - expected[i]) <= 2), `${label}: rgb(${actual}) is not rgb(${expected})`);
};

const setupPage = (t) => {
  const dir = tempDir(t, 'render-test-');
  fs.writeFileSync(path.join(dir, 'fixture.html'), FIXTURE);
  return { dir, page: path.join(dir, 'fixture.html'), out: path.join(dir, 'out') };
};

// Browser processes whose command line carries the marker (the run's private temp folder,
// which the profile path and so the browser's command line include). The render's own node
// process carries it too, in its arguments, and is left out by its script name.
const browserProcesses = (marker) => {
  if (process.platform === 'win32') {
    const ps = spawnSync('powershell.exe', ['-NoProfile', '-Command',
      `@(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*${marker}*' -and $_.Name -notmatch '^(node|powershell)' }).Count`], { encoding: 'utf8' });
    return Number(ps.stdout.trim());
  }
  // -ww: piped, ps cuts each line at 80 columns, and the marker sits near column 80.
  const ps = spawnSync('ps', ['-A', '-ww', '-o', 'args='], { encoding: 'utf8' });
  return ps.stdout.split('\n').filter((line) => line.includes(marker) && !line.includes('render.cjs')).length;
};
const until = async (check, ms) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return check();
};

describe('a real render', { skip: SKIP, concurrency: true }, () => {
  test('a browser was found', () => {
    assert.equal(searchError, undefined);
    assert.notEqual(browser, undefined, NO_BROWSER);
  });

  test('shoots at the exact width and height, in each theme, and reports overflow and page problems', async (t) => {
    const { page, out } = setupPage(t);
    const r = await render([page, '--widths', '390,1280', '--out', out, '--wait', '100']);
    assert.equal(r.status, 0, r.stderr);
    const lines = r.stdout.split('\n');
    for (const [width, height] of [[390, 844], [1280, 800]]) {
      for (const [theme, colour] of [['light', LIGHT], ['dark', DARK]]) {
        const file = path.join(out, `fixture-${width}-${theme}.png`);
        const shot = readPng(file);
        assert.deepEqual([shot.width, shot.height], [width, height], file);
        assertColour(shot.topLeft, colour, `${width} ${theme}`);
        const line = lines.find((l) => l.includes(`fixture-${width}-${theme}.png`));
        assert.ok(line, `no line for ${width} ${theme}`);
        if (width === 390) assert.match(line, /OVERFLOW-X: page is 600px wide in a 390px viewport; sticking out: div#wide\.row\.hero \(right 600\)/);
        else assert.doesNotMatch(line, /OVERFLOW-X|past the right edge/);
      }
    }
    assert.match(r.stdout, /console\.error: fixture-boom/);
    assert.match(r.stdout, /request failed: .*missing-image\.png/);
    assert.doesNotMatch(r.stdout, /viewport meta tag/);
  });

  test('--eval puts the page in a state, --label names it, and --full tiles a tall page', async (t) => {
    const { page, out } = setupPage(t);
    const state = "document.querySelector('#wide').remove(); document.body.style.cssText = 'background: rgb(0, 255, 0); height: 2000px'";
    const r = await render([page, '--widths', '390', '--themes', 'light', '--eval', state, '--label', 'tall', '--full', '--out', out, '--wait', '0']);
    assert.equal(r.status, 0, r.stderr);
    const tiles = fs.readdirSync(out).sort();
    assert.deepEqual(tiles, ['fixture-tall-390-light-part1of3.png', 'fixture-tall-390-light-part2of3.png', 'fixture-tall-390-light-part3of3.png']);
    assertColour(readPng(path.join(out, tiles[0])).topLeft, [0, 255, 0], 'tile 1');
    assert.doesNotMatch(r.stdout, /OVERFLOW-X/);
  });

  test('notes a page with no viewport meta tag', async (t) => {
    const { page, out } = setupPage(t);
    fs.writeFileSync(page, FIXTURE.replace(/<meta name="viewport"[^>]*>/, ''));
    const r = await render([page, '--widths', '1280', '--themes', 'light', '--out', out, '--wait', '0']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /note: the page has no viewport meta tag/);
  });

  test('fails, and says why, when --eval throws or the page cannot be loaded', async (t) => {
    const { dir, page, out } = setupPage(t);
    const [threw, missing] = await Promise.all([
      render([page, '--widths', '390', '--themes', 'light', '--eval', "throw new Error('nope')", '--out', out]),
      render([pathToFileURL(path.join(dir, 'gone.html')).href, '--out', out]),
    ]);
    assert.equal(threw.status, 1);
    assert.match(threw.stderr, /render: --eval threw: Error: nope/);
    assert.doesNotMatch(threw.stderr, /node:internal|Unhandled/, 'node crashed instead of reporting');
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /render: could not load file:.*gone\.html: net::ERR_FILE_NOT_FOUND/);
  });

  test('an --eval that never settles fails at --timeout and leaves no browser behind', async (t) => {
    const { dir, page, out } = setupPage(t);
    const env = { ...process.env, TMP: dir, TEMP: dir, TMPDIR: dir };
    const started = Date.now();
    const r = await render([page, '--widths', '390', '--themes', 'light', '--eval', 'new Promise(() => {})', '--timeout', '2', '--out', out], { env });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /render: --eval did not settle: Runtime\.evaluate got no answer within 2s/);
    assert.ok(Date.now() - started < 20000, `took ${Date.now() - started}ms`);
    assert.equal(browserProcesses(path.basename(dir)), 0);
    assert.deepEqual(fs.readdirSync(dir).filter((n) => n.startsWith(PROFILE_PREFIX)), []);
  });

  test('a server that never answers fails the run at --timeout, without a crash', async (t) => {
    const { dir, out } = setupPage(t);
    // Unref'd, server and sockets, so that a failing run can't keep the test process alive.
    const server = http.createServer(() => {});
    server.on('connection', (socket) => socket.unref());
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    server.unref();
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    const env = { ...process.env, TMP: dir, TEMP: dir, TMPDIR: dir };
    const r = await render([`http://127.0.0.1:${server.address().port}/`, '--widths', '390', '--themes', 'light', '--timeout', '2', '--out', out], { env });
    assert.equal(r.status, 1);
    // The last line is the reason, and there is no crash. Where the browser can't have its
    // sandbox (root, or a restricted machine), a page from the network is refused instead.
    assert.match(r.stderr, /render: (Page\.navigate got no answer within 2s|timed out after 2s waiting for Page\.loadEventFired|refused: http:\S+ is not a local file, .*)\n$/);
    assert.doesNotMatch(r.stderr, /node:internal|Unhandled|\n\s+at /);
    assert.equal(browserProcesses(path.basename(dir)), 0);
  });

  test('a local page reaches the network only while the browser has its sandbox', async (t) => {
    const { page, out } = setupPage(t);
    let requests = 0;
    const server = http.createServer((request, response) => {
      requests += 1;
      response.writeHead(404).end();
    });
    server.on('connection', (socket) => socket.unref());
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    server.unref();
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    const remote = `http://127.0.0.1:${server.address().port}/remote.png`;
    fs.writeFileSync(page, FIXTURE.replace('missing-image.png', remote));
    const r = await render([page, '--widths', '390', '--themes', 'light', '--out', out, '--wait', '100']);
    assert.equal(r.status, 0, r.stderr);
    const unsandboxed = process.getuid?.() === 0 || /sandbox is unavailable/.test(r.stderr);
    if (unsandboxed) {
      assert.equal(requests, 0, 'an unsandboxed browser reached the network');
      assert.match(r.stdout, new RegExp(`request failed: \\S+ ${remote.replace(/[.]/g, '\\.')}`));
    } else {
      assert.ok(requests > 0, 'a sandboxed browser never asked for the remote image');
      assert.match(r.stdout, new RegExp(`request failed: HTTP 404 ${remote.replace(/[.]/g, '\\.')}`));
    }
  });

  test('a run killed outright leaves no browser behind', async (t) => {
    const { dir, page, out } = setupPage(t);
    const env = { ...process.env, TMP: dir, TEMP: dir, TMPDIR: dir };
    const child = spawn(process.execPath, [SCRIPT, page, '--widths', '390', '--themes', 'light', '--eval', 'new Promise(() => {})', '--out', out], { env, stdio: 'ignore' });
    const marker = path.basename(dir);
    assert.ok(await until(() => browserProcesses(marker) > 0, 20000), 'the browser never started');
    child.kill('SIGKILL');
    assert.ok(await until(() => browserProcesses(marker) === 0, 10000), `${browserProcesses(marker)} browser processes outlived the run`);
  });

  const posixOnly = process.platform === 'win32'
    ? 'POSIX only: on Windows the parent is node or a bash stub (measured by hand, see SKILL.md)'
    : false;
  test('a run whose parent exits stops itself and leaves no browser behind', { skip: posixOnly }, async (t) => {
    const { dir, page, out } = setupPage(t);
    const env = { ...process.env, TMP: dir, TEMP: dir, TMPDIR: dir };
    const log = path.join(dir, 'stderr.txt');
    const quote = (s) => `'${s.replace(/'/g, `'\\''`)}'`;
    const command = [process.execPath, SCRIPT, page, '--widths', '390', '--themes', 'light', '--eval', 'new Promise(() => {})', '--out', out].map(quote).join(' ');
    spawnSync('sh', ['-c', `${command} 2>${quote(log)} & sleep 3; exit 0`], { env, stdio: 'ignore' });
    const stopped = () => fs.existsSync(log) && /the process that started this run has exited/.test(fs.readFileSync(log, 'utf8'));
    assert.ok(await until(stopped, 20000), `the run did not stop itself: ${fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : 'no stderr'}`);
    assert.ok(await until(() => browserProcesses(path.basename(dir)) === 0, 10000), 'browser processes outlived the run');
  });
});
