// Tests for render.cjs: the browser search, the profile sweep, the command line, and real
// renders of a small page in whichever Chrome, Edge or Chromium the machine has. Its argument
// parser is args.cjs, tested in args.test.cjs.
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
  browserCandidates, findBrowser, pageName, shotsFolder, shotName, unsandboxedRefusal, UNSANDBOXED_ARGS, NO_BROWSER,
} = require('./render.cjs');
const { isAlive, rootPath, PROFILE_PREFIX } = require('./profiles.cjs');
const { parseArgs, MAX_LABEL } = require('./args.cjs');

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
    // Room for a cold browser's start (render.cjs allows it 90s) on top of the render itself.
    const child = spawn(process.execPath, [SCRIPT, ...args], { timeout: 150000, ...options });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (status) => resolve({ status, stdout, stderr }));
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


describe('pageName', () => {
  test('names shots after the file, or after a URL host and path', () => {
    assert.equal(pageName('contributions/in-progress/x/design/option-a.html'), 'option-a');
    assert.equal(pageName(path.join('work', 'design', 'Option B!.html')), 'Option-B');
    assert.equal(pageName('https://claude.ai/public/artifacts/abc-123'), 'claude-ai-public-artifacts-abc-123');
    assert.equal(pageName('https://example.com/'), 'example-com');
  });
});

describe('shotsFolder', () => {
  test('pages with one file name in two folders get two folders; one page spelled two ways gets one', (t) => {
    const dir = tempDir(t, 'shots-folder-test-');
    for (const effort of ['a', 'b']) {
      fs.mkdirSync(path.join(dir, effort));
      fs.writeFileSync(path.join(dir, effort, 'option-a.html'), '');
    }
    const a = shotsFolder(path.join(dir, 'a', 'option-a.html'));
    assert.match(a, /^option-a-[0-9a-f]{8}$/);
    assert.notEqual(a, shotsFolder(path.join(dir, 'b', 'option-a.html')));
    assert.equal(shotsFolder(path.join(dir, 'b', '..', 'a', 'option-a.html')), a);
    assert.equal(shotsFolder(pathToFileURL(path.join(dir, 'a', 'option-a.html')).href), a);
    // Same readable name, told apart only by the hash: the query is part of where a page is.
    const queue = shotsFolder('https://example.com/a?view=queue');
    const detail = shotsFolder('https://example.com/a?view=detail');
    assert.equal(queue.replace(/-[0-9a-f]{8}$/, ''), detail.replace(/-[0-9a-f]{8}$/, ''));
    assert.notEqual(queue, detail);
    assert.equal(shotsFolder('https://example.com/b/../a?view=queue'), queue);
  });

  test('a file: URL\'s query and fragment are part of the key; a plain path is its route-free URL', (t) => {
    const dir = tempDir(t, 'shots-folder-route-');
    const file = path.join(dir, 'proto.html');
    fs.writeFileSync(file, '');
    const url = pathToFileURL(file).href;
    const folders = [`${url}?view=queue`, `${url}?view=detail`, `${url}#queue`, `${url}#detail`, url].map(shotsFolder);
    assert.equal(new Set(folders).size, 5, folders.join(' '));
    assert.equal(shotsFolder(file), shotsFolder(url));
  });
});

describe('shotName', () => {
  const parsed = (argv) => {
    const result = parseArgs(['p.html', ...argv]);
    assert.equal(result.ok, true, result.error);
    return result.options;
  };
  const name = (argv, { width = 390, theme = 'light', part, browser } = {}) => shotName('p', parsed(argv), { width, theme, part, browser });

  test('default settings give a readable name with no hash; a label is readable too', () => {
    assert.equal(name([]), 'p-390-light');
    assert.equal(name([], { part: 'part2of3' }), 'p-390-light-part2of3');
    assert.match(name(['--label', 'tab2']), /^p_tab2-390-light-[0-9a-f]{8}$/);
  });

  test('the review\'s pairs differ: --wait 0 and 2000; --label h700 and --height 700', () => {
    assert.notEqual(name(['--wait', '0']), name(['--wait', '2000']));
    assert.notEqual(name(['--label', 'h700']), name(['--height', '700']));
  });

  test('changing any setting that can change the picture changes the name; --timeout and --out do not', () => {
    const variants = [[], ['--label', 'a'], ['--label', 'b'], ['--label', 'a', '--wait', '0'], ['--eval', 'go(1)'],
      ['--eval', 'go(2)'], ['--eval', 'go(1)', '--label', 'a'], ['--height', '700'], ['--height', '701'], ['--wait', '0'],
      ['--wait', '2000'], ['--full'], ['--full', '--height', '700']];
    const names = [...variants.map((argv) => name(argv)), name([], { browser: '/a/chrome' }), name([], { browser: '/b/chrome' })];
    assert.equal(new Set(names).size, names.length, names.join('\n'));
    for (const argv of variants) {
      assert.equal(name([...argv, '--timeout', '5']), name(argv), argv.join(' '));
      assert.equal(name([...argv, '--out', 'elsewhere']), name(argv), argv.join(' '));
    }
  });

  test('the longest name a run can make fits a 255-byte file name', () => {
    const base = pageName(`${'x'.repeat(300)}.html`);
    const options = parsed(['--label', 'y'.repeat(MAX_LABEL), '--eval', 'z', '--height', '4000', '--wait', '60000', '--full']);
    const longest = `${shotName(base, options, { width: 4000, theme: 'light', part: 'part8of8', browser: '/b' })}.png`;
    assert.ok(Buffer.byteLength(longest) <= 255, `${Buffer.byteLength(longest)} bytes`);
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
// A local HTTP server for one test, closed after it; unref'd, server and sockets, so a failing
// run can't keep the test process alive. Returns its base URL.
const serve = async (t, handler) => {
  const server = http.createServer(handler);
  server.on('connection', (socket) => socket.unref());
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  server.unref();
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${server.address().port}`;
};
// The URL of a page that answers 404.
const missingPage = async (t) => `${await serve(t, (request, response) => {
  response.writeHead(404, { 'content-type': 'text/html' }).end('<p>not here</p>');
})}/missing`;
// Whether a run went without the browser's sandbox (as root, or after the fallback).
const ranUnsandboxed = (r) => process.getuid?.() === 0 || /sandbox is unavailable/.test(r.stderr);

// The shot paths a run printed, in order: the first word of each line that is a PNG path. The
// printed paths are the run's shots, whatever settings (DESIGN_BROWSER among them) added to
// their names.
const printedShots = (stdout) => stdout.split('\n').map((line) => line.split('  ')[0])
  .filter((first) => !first.startsWith(' ') && first.endsWith('.png'));
// The printed shot at a width and theme.
const shotAt = (stdout, width, theme) => printedShots(stdout).find((shot) => path.basename(shot).includes(`-${width}-${theme}`));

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

// One render at a time: a GitHub windows-latest runner starting a dozen cold Chromes at once
// had none answer within 30s (CI, 2026-12-02), and a render's own start is not under test.
describe('a real render', { skip: SKIP, concurrency: false }, () => {
  test('a browser was found', (t) => {
    assert.equal(searchError, undefined);
    assert.notEqual(browser, undefined, NO_BROWSER);
    // So a CI log says which binary the renders used.
    t.diagnostic(`browser: ${browser}`);
  });

  test('shoots at the exact width and height, in each theme, and reports overflow and page problems', async (t) => {
    const { page, out } = setupPage(t);
    const r = await render([page, '--widths', '390,1280', '--out', out]);
    assert.equal(r.status, 0, r.stderr);
    const lines = r.stdout.split('\n');
    for (const [width, height] of [[390, 844], [1280, 800]]) {
      for (const [theme, colour] of [['light', LIGHT], ['dark', DARK]]) {
        const file = shotAt(r.stdout, width, theme);
        assert.ok(file, `no shot printed for ${width} ${theme}`);
        assert.equal(path.dirname(path.resolve(file)), path.resolve(out));
        const shot = readPng(file);
        assert.deepEqual([shot.width, shot.height], [width, height], file);
        assertColour(shot.topLeft, colour, `${width} ${theme}`);
        const line = lines.find((l) => l.startsWith(file));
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
    // One colour per viewport-height band (844px at 390 wide), so each tile shows its own band.
    const bands = [[255, 0, 0], [0, 255, 0], [0, 0, 255]];
    const gradient = bands.map((rgb, i) => `rgb(${rgb.join(', ')}) ${i * 844}px ${(i + 1) * 844}px`).join(', ');
    const state = `document.querySelector('#wide').remove(); document.body.style.cssText = 'background: linear-gradient(${gradient}); height: 2000px'`;
    const r = await render([page, '--widths', '390', '--themes', 'light', '--eval', state, '--label', 'tall', '--full', '--out', out, '--wait', '0']);
    assert.equal(r.status, 0, r.stderr);
    const tiles = fs.readdirSync(out).sort();
    assert.equal(tiles.length, 3, tiles.join(' '));
    tiles.forEach((tile, i) => assert.match(tile, new RegExp(`^fixture_tall-390-light-[0-9a-f]{8}-part${i + 1}of3\\.png$`)));
    tiles.forEach((tile, i) => assertColour(readPng(path.join(out, tile)).topLeft, bands[i], `tile ${i + 1}`));
    assert.doesNotMatch(r.stdout, /OVERFLOW-X/);
  });

  test('names an element that sits wholly past the right edge as what makes the page scroll sideways', async (t) => {
    const { page, out } = setupPage(t);
    fs.writeFileSync(page, FIXTURE.replace('<p>Fixture page.</p>', '<div id="offscreen" style="position:absolute; left:420px; top:0; width:50px; height:20px"></div>')
      .replace(/<div id="wide"[^>]*>wide<\/div>/, ''));
    const r = await render([page, '--widths', '390', '--themes', 'light', '--out', out, '--wait', '0']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /OVERFLOW-X: page is 470px wide in a 390px viewport; sticking out: div#offscreen \(right 470\)/);
  });

  test('two different pages with the same file name get separate shot folders, and readable shot names', async (t) => {
    const { dir } = setupPage(t);
    const work = path.join(dir, 'work');
    fs.mkdirSync(work);
    const pages = ['effort-1', 'effort-2'].map((effort) => {
      fs.mkdirSync(path.join(dir, effort));
      const page = path.join(dir, effort, 'option-a.html');
      fs.writeFileSync(page, FIXTURE);
      return page;
    });
    const env = { ...process.env, TMP: dir, TEMP: dir, TMPDIR: dir };
    const shots = [];
    for (const page of pages) {
      const r = await render([page, '--widths', '390', '--themes', 'light'], { env, cwd: work });
      assert.equal(r.status, 0, r.stderr);
      shots.push(r.stdout.split('\n')[0].split('  ')[0]);
    }
    assert.notEqual(path.dirname(shots[0]), path.dirname(shots[1]), shots.join(' and '));
    // Readable; a hash follows only when a setting (DESIGN_BROWSER, say) is not its default.
    for (const shot of shots) assert.match(path.basename(shot), /^option-a-390-light(-[0-9a-f]{8})?\.png$/);
    assert.ok(shots.every((shot) => fs.existsSync(shot)));
  });

  test('two runs of one page with different --eval and no --label write different shots', async (t) => {
    const { page, out } = setupPage(t);
    const printed = [];
    for (const state of ["document.body.style.background = 'rgb(255, 0, 0)'", "document.body.style.background = 'rgb(0, 0, 255)'"]) {
      const r = await render([page, '--widths', '390', '--themes', 'light', '--eval', state, '--out', out, '--wait', '0']);
      assert.equal(r.status, 0, r.stderr);
      printed.push(r.stdout.split('\n')[0].split('  ')[0]);
    }
    assert.notEqual(printed[0], printed[1]);
    assertColour(readPng(printed[0]).topLeft, [255, 0, 0], 'first state');
    assertColour(readPng(printed[1]).topLeft, [0, 0, 255], 'second state');
  });

  test('with no node_modules, shots go to a private folder of this user\'s in the temp folder', async (t) => {
    const { dir, page } = setupPage(t);
    const work = path.join(dir, 'work');
    fs.mkdirSync(work);
    const env = { ...process.env, TMP: dir, TEMP: dir, TMPDIR: dir };
    const r = await render([page, '--widths', '390', '--themes', 'light'], { env, cwd: work });
    assert.equal(r.status, 0, r.stderr);
    const uid = process.getuid?.();
    const shots = path.join(dir, uid === undefined ? 'design-preview.shots' : `design-preview.shots-${uid}`);
    const printed = r.stdout.split('\n')[0].split('  ')[0];
    assert.equal(path.dirname(path.dirname(path.resolve(printed))), shots);
    assert.match(path.basename(path.dirname(printed)), /^fixture-[0-9a-f]{8}$/);
    assert.match(path.basename(printed), /^fixture-390-light(-[0-9a-f]{8})?\.png$/);
    assert.ok(fs.existsSync(printed));
    if (process.platform !== 'win32') assert.equal(fs.statSync(shots).mode & 0o077, 0);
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

  test('an --eval that never settles fails at --timeout and leaves no browser and no profile behind', async (t) => {
    const { dir, page, out } = setupPage(t);
    const env = { ...process.env, TMP: dir, TEMP: dir, TMPDIR: dir };
    // Someone else's hour-old entries with the old profile prefix, beside the profile folder:
    // the run's sweep must not touch them.
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    fs.mkdirSync(path.join(dir, 'design-preview-notes'));
    fs.writeFileSync(path.join(dir, 'design-preview-notes.txt'), 'mine');
    for (const name of ['design-preview-notes', 'design-preview-notes.txt']) fs.utimesSync(path.join(dir, name), old, old);
    const r = await render([page, '--widths', '390', '--themes', 'light', '--eval', 'new Promise(() => {})', '--timeout', '2', '--out', out], { env });
    assert.equal(r.status, 1);
    // The message names the 2s that --timeout set: that is the bound this test is about. The
    // run's whole time also holds the browser's start (slow on a cold machine) and its close,
    // so no wall-clock bound is asserted on it.
    assert.match(r.stderr, /render: --eval did not settle: Runtime\.evaluate got no answer within 2s/);
    assert.equal(browserProcesses(path.basename(dir)), 0);
    assert.deepEqual(fs.readdirSync(rootPath(dir)).filter((n) => n.startsWith(PROFILE_PREFIX)), []);
    assert.ok(fs.existsSync(path.join(dir, 'design-preview-notes')) && fs.existsSync(path.join(dir, 'design-preview-notes.txt')));
  });

  test('a hash-routed page whose --eval changes the fragment renders in both themes', async (t) => {
    const { dir, out } = setupPage(t);
    fs.writeFileSync(path.join(dir, 'routed.html'), FIXTURE.replace('<body>', '<body><section id="overview">o</section><section id="details">d</section>'));
    const page = `${pathToFileURL(path.join(dir, 'routed.html')).href}#overview`;
    const r = await render([page, '--widths', '390', '--eval', "location.hash = 'details'", '--timeout', '5', '--out', out, '--wait', '0']);
    assert.equal(r.status, 0, r.stderr);
    const shots = printedShots(r.stdout);
    assert.equal(shots.length, 2, r.stdout);
    for (const [shot, theme] of shots.map((s, i) => [s, ['light', 'dark'][i]])) {
      assert.match(path.basename(shot), new RegExp(`^routed-390-${theme}-[0-9a-f]{8}\\.png$`));
      assert.ok(fs.existsSync(shot), shot);
    }
  });

  test('an HTTP error on the page itself fails the run with its status', async (t) => {
    const { out } = setupPage(t);
    const server = http.createServer((request, response) => {
      response.writeHead(request.url === '/broken' ? 500 : 404, { 'content-type': 'text/html' }).end('<p>error page</p>');
    });
    server.on('connection', (socket) => socket.unref());
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    server.unref();
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    for (const [route, status] of [['/missing', 404], ['/broken', 500]]) {
      const url = `http://127.0.0.1:${server.address().port}${route}`;
      const r = await render([url, '--widths', '390', '--themes', 'light', '--out', out, '--wait', '0']);
      assert.equal(r.status, 1, `${route}: ${r.stdout}`);
      // Where the browser can't have its sandbox, a page from the network is refused first.
      assert.match(r.stderr, new RegExp(`render: (${url.replace(/[.]/g, '\\.')} answered HTTP ${status}|refused: )`), route);
    }
  });

  test('an --eval that takes the page to an HTTP error fails the run with its status', async (t) => {
    const { page, out } = setupPage(t);
    const url = await missingPage(t);
    const r = await render([page, '--widths', '390', '--themes', 'light', '--eval', `location.href = '${url}'`, '--out', out]);
    assert.equal(r.status, 1, r.stdout);
    // Without the sandbox the network is off, so there the page can't be loaded at all.
    assert.match(r.stderr, new RegExp(`render: (--eval left the page at ${url.replace(/[.]/g, '\\.')}, which answered HTTP 404|--eval left the page at a page that could not be loaded: ${url.replace(/[.]/g, '\\.')})`));
  });

  test('a page that sends itself to an HTTP error while it settles fails the run, with no --eval', async (t) => {
    const { page, out } = setupPage(t);
    const url = await missingPage(t);
    fs.writeFileSync(page, FIXTURE.replace("console.error('fixture-boom');", `setTimeout(() => { location.href = '${url}'; }, 50);`));
    const r = await render([page, '--widths', '390', '--themes', 'light', '--out', out]);
    assert.equal(r.status, 1, r.stdout);
    // Without the sandbox the network is off, so there the page can't be loaded at all.
    const escaped = url.replace(/[.]/g, '\\.');
    assert.match(r.stderr, new RegExp(`render: (the page went on to ${escaped}, which answered HTTP 404|the page went on to a page that could not be loaded: ${escaped})`));
  });

  test('each width and theme starts with empty storage, whatever ran before it', async (t) => {
    const { page, out } = setupPage(t);
    // Red on a first visit, blue once it has been here before.
    const state = "if (localStorage.getItem('seen')) { document.body.style.background = 'rgb(0, 0, 255)'; } else { localStorage.setItem('seen', '1'); document.cookie = 'seen=1'; document.body.style.background = 'rgb(255, 0, 0)'; }";
    fs.writeFileSync(page, FIXTURE.replace("console.error('fixture-boom');", state));
    const r = await render([page, '--widths', '390,1280', '--themes', 'light,dark', '--out', out]);
    assert.equal(r.status, 0, r.stderr);
    const shots = printedShots(r.stdout);
    assert.equal(shots.length, 4, r.stdout);
    for (const shot of shots) assertColour(readPng(shot).topLeft, [255, 0, 0], path.basename(shot));
  });

  test('an --eval runs on the page a navigation during the settle lands on, once that page has settled too', async (t) => {
    const { page, out } = setupPage(t);
    // The destination answers 200 after 1s, red, and marks itself ready 200ms after its load.
    // The --eval paints it blue if it is ready, yellow if it acts on a page still settling.
    const base = await serve(t, (request, response) => {
      setTimeout(() => response.writeHead(200, { 'content-type': 'text/html' })
        .end('<!doctype html><html><head><meta name="viewport" content="width=device-width"><style>html, body { margin: 0; background: rgb(255, 0, 0); }</style></head>'
          + "<body>second<script>addEventListener('load', () => setTimeout(() => { document.body.dataset.ready = '1'; }, 200));</script></body></html>"), 1000);
    });
    // After its own load, so the run's load wait is over and the navigation lands in the settle.
    fs.writeFileSync(page, FIXTURE.replace("console.error('fixture-boom');",
      `addEventListener('load', () => setTimeout(() => { location.href = '${base}/second'; }, 50));`));
    const state = "document.body.style.background = document.body.dataset.ready ? 'rgb(0, 0, 255)' : 'rgb(255, 255, 0)'";
    const r = await render([page, '--widths', '390', '--themes', 'light', '--eval', state, '--out', out]);
    if (ranUnsandboxed(r)) {
      // No network without the sandbox: the destination can't be loaded, and the run says so.
      assert.equal(r.status, 1, r.stdout);
      assert.match(r.stderr, /render: the page went on to a page that could not be loaded/);
      return;
    }
    assert.equal(r.status, 0, r.stderr);
    assertColour(readPng(printedShots(r.stdout)[0]).topLeft, [0, 0, 255], 'the landed page in the --eval state');
  });

  test('cookies never carry from one width and theme to the next either', async (t) => {
    const { out } = setupPage(t);
    let carried = 0;
    // Red: set its cookie and could read it back, with none before. Blue: one carried over.
    // Green: couldn't set one at all, so the test would prove nothing.
    const script = "const had = document.cookie.includes('seen=1'); document.cookie = 'seen=1; path=/';"
      + " const set = document.cookie.includes('seen=1');"
      + " document.documentElement.style.background = !set ? 'rgb(0, 255, 0)' : had ? 'rgb(0, 0, 255)' : 'rgb(255, 0, 0)';";
    const base = await serve(t, (request, response) => {
      // The page's own request only: the browser asks for /favicon.ico after the page has set
      // its cookie, in the same visit.
      if (request.url === '/visit' && (request.headers.cookie ?? '').includes('seen=1')) carried += 1;
      response.writeHead(200, { 'content-type': 'text/html' })
        .end(`<!doctype html><html><head><meta name="viewport" content="width=device-width"><style>html, body { margin: 0; }</style></head><body><script>${script}</script></body></html>`);
    });
    const r = await render([`${base}/visit`, '--widths', '390,1280', '--themes', 'light,dark', '--out', out]);
    if (/render: refused: /.test(r.stderr)) {
      // Without the sandbox a page from the network is refused; the storage test covers it.
      t.diagnostic('a URL page is refused here (no sandbox), so cookies were checked only for the refusal');
      assert.equal(r.status, 1);
      return;
    }
    assert.equal(r.status, 0, r.stderr);
    const shots = printedShots(r.stdout);
    assert.equal(shots.length, 4, r.stdout);
    for (const shot of shots) assertColour(readPng(shot).topLeft, [255, 0, 0], path.basename(shot));
    assert.equal(carried, 0, 'a request arrived with a cookie from an earlier width or theme');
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
    // So a CI log says whether this machine needed the sandbox fallback.
    t.diagnostic(unsandboxed ? 'the browser ran without its sandbox here' : 'the browser ran with its sandbox here');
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

  // A browser that ignores its pipe closing and has a helper process, as Chrome on macOS did
  // in CI: the watchdog, not the browser, must end both when the run is killed outright.
  test('a run killed outright takes down a browser that ignores its closed pipe, helpers included',
    { skip: process.platform === 'win32' ? 'Linux and macOS: on Windows node\'s job object ends the browser' : false }, async (t) => {
      const { dir, page, out } = setupPage(t);
      const fake = path.join(dir, 'fake-browser.sh');
      fs.writeFileSync(fake, [
        '#!/bin/sh',
        'for a in "$@"; do case "$a" in --user-data-dir=*) dir="${a#--user-data-dir=}";; esac; done',
        // Each pid file appears whole (written aside, then renamed), never empty.
        'sleep 300 &',
        'echo $! > "$dir/helper.tmp" && mv "$dir/helper.tmp" "$dir/helper.pid"',
        'echo $$ > "$dir/browser.tmp" && mv "$dir/browser.tmp" "$dir/browser.pid"',
        'exec sleep 301',
      ].join('\n'), { mode: 0o755 });
      const env = { ...process.env, TMP: dir, TEMP: dir, TMPDIR: dir, DESIGN_BROWSER: fake };
      const child = spawn(process.execPath, [SCRIPT, page, '--widths', '390', '--themes', 'light', '--out', out], { env, stdio: 'ignore' });
      // The fake's two pids, or undefined until both are there as positive whole numbers. Only
      // such a pair is ever signalled: a pid of 0 or below would signal a whole process group,
      // the test runner's own included (an empty file reads as 0).
      const isPid = (pid) => Number.isSafeInteger(pid) && pid > 1;
      const pids = () => {
        const root = rootPath(dir);
        const profile = fs.existsSync(root) ? fs.readdirSync(root).find((n) => n.startsWith(PROFILE_PREFIX)) : undefined;
        const read = (name) => Number(fs.readFileSync(path.join(root, profile, name), 'utf8').trim());
        try {
          const pair = profile === undefined ? [] : [read('browser.pid'), read('helper.pid')];
          return pair.length === 2 && pair.every(isPid) ? pair : undefined;
        } catch {
          return undefined;
        }
      };
      let started;
      assert.ok(await until(() => (started = pids()) !== undefined, 10000), 'the fake browser never started');
      t.after(() => started.filter(isPid).forEach((pid) => { try { process.kill(pid, 'SIGKILL'); } catch {} }));
      // Both alive first, so the check after the kill can't pass on a helper that says "gone".
      assert.ok(started.every(isAlive), `not running before the kill: ${started.filter((pid) => !isAlive(pid)).join(', ')}`);
      child.kill('SIGKILL');
      assert.ok(await until(() => !started.some(isAlive), 5000), `still running: ${started.filter(isAlive).join(', ')}`);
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
