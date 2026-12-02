#!/usr/bin/env node
// Renders a local HTML page (or a URL) in headless Chrome, Edge or Chromium and writes PNG
// screenshots an agent can open with the Read tool. It exists so the designer can look at
// what it drew before the owner does.
//
// It drives the browser over the DevTools protocol instead of `chrome --screenshot`, because
// the command-line screenshot can't be trusted for this (measured on Windows, Chrome,
// 2026-11-17): the window has a minimum width, so a "390px" shot is a crop of a wider
// layout, and the page follows the system's colour scheme whatever flag is passed. Here the
// viewport and `prefers-color-scheme` are set exactly, and the page can be put into a state
// first (`--eval`). No dependencies: Node 24 has WebSocket built in.
//
// usage: node .claude/skills/design-preview/render.cjs <page.html | url> [options]
//   --widths 390,1280     viewport widths, one set of shots per width (default 390,1280)
//   --height <px>         viewport height (default 844 at widths up to 600, else 800)
//   --themes light,dark   prefers-color-scheme values (default light,dark)
//   --eval <js>           run in the page after load and before the shot, to pick a screen
//                         or a state, e.g. --eval "document.querySelector('#screen').value='admin'"
//   --label <name>        added to the file names, to tell states apart (default: none)
//   --full                capture the whole page as viewport-height tiles (at most 8), not
//                         only the first screenful
//   --wait <ms>           settle time after load and after --eval (default 400)
//   --out <dir>           output folder (default node_modules/.cache/design-preview/<page>/,
//                         which git ignores; the system temp dir if there is no node_modules)
// Set DESIGN_BROWSER to a browser binary to skip the search.
//
// It prints one line per shot: the PNG's path, the viewport, and what it measured. A line
// with OVERFLOW-X means the page scrolls sideways, and names the elements that stick out
// past the viewport's right edge, the commonest bug in a page nobody has looked at. "past
// the right edge" without it means elements cross the edge but the page doesn't scroll:
// cut off, or inside a deliberate sideways scroller, so look. Console errors and failed
// requests are listed at the end. Exit 0 when every shot was written, 1 on a usage or
// browser error; overflow is reported, not an error.
'use strict';

const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const die = (message) => {
  console.error(`render: ${message}`);
  process.exit(1);
};

const parseArgs = (argv) => {
  const options = { widths: [390, 1280], themes: ['light', 'dark'], wait: 400, full: false };
  const rest = [...argv];
  while (rest.length > 0) {
    const arg = rest.shift();
    const value = () => (rest.length > 0 ? rest.shift() : die(`${arg} needs a value`));
    if (arg === '--widths') options.widths = value().split(',').map(Number);
    else if (arg === '--height') options.height = Number(value());
    else if (arg === '--themes') options.themes = value().split(',');
    else if (arg === '--eval') options.eval = value();
    else if (arg === '--label') options.label = value().replace(/[^A-Za-z0-9_-]/g, '-');
    else if (arg === '--wait') options.wait = Number(value());
    else if (arg === '--out') options.out = value();
    else if (arg === '--full') options.full = true;
    else if (arg.startsWith('--')) die(`unknown option ${arg}`);
    else if (options.page === undefined) options.page = arg;
    else die(`one page at a time (got ${options.page} and ${arg})`);
  }
  if (options.page === undefined) die('usage: render.cjs <page.html | url> [options]; see the file header');
  if (options.widths.some((w) => !Number.isInteger(w) || w < 200 || w > 4000)) die('--widths takes whole numbers from 200 to 4000');
  if (options.themes.some((t) => t !== 'light' && t !== 'dark')) die('--themes takes light and dark');
  return options;
};

const findBrowser = () => {
  const fromEnv = process.env.DESIGN_BROWSER;
  if (fromEnv) return fs.existsSync(fromEnv) ? fromEnv : die(`DESIGN_BROWSER is set to ${fromEnv}, which does not exist`);
  const win = [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA]
    .filter(Boolean)
    .flatMap((base) => [
      path.join(base, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(base, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(base, 'Chromium', 'Application', 'chrome.exe'),
    ]);
  const mac = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ];
  const fixed = [...win, ...mac].find((candidate) => fs.existsSync(candidate));
  if (fixed) return fixed;
  const names = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge'];
  for (const name of names) {
    const found = spawnSync('which', [name], { encoding: 'utf8' });
    if (found.status === 0 && found.stdout.trim()) return found.stdout.trim();
  }
  return die('no Chrome, Edge or Chromium found; install one or set DESIGN_BROWSER to its binary');
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const launch = async (browser) => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'design-preview-'));
  const child = spawn(
    browser,
    ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run',
      '--no-default-browser-check', '--disable-gpu', '--hide-scrollbars', '--disable-extensions', 'about:blank'],
    { stdio: 'ignore' },
  );
  const portFile = path.join(profile, 'DevToolsActivePort');
  for (let tries = 0; tries < 100 && !fs.existsSync(portFile); tries += 1) await sleep(100);
  if (!fs.existsSync(portFile)) {
    child.kill();
    die(`${browser} did not open a DevTools port within 10s`);
  }
  const [port, wsPath] = fs.readFileSync(portFile, 'utf8').trim().split('\n');
  const close = () => {
    child.kill();
    try {
      fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      // The browser can hold the profile for a moment after it is killed; the temp dir is the OS's to clear.
    }
  };
  return { url: `ws://127.0.0.1:${port}${wsPath}`, close };
};

const connect = (url) =>
  new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const pending = new Map();
    const listeners = new Set();
    let nextId = 1;
    socket.addEventListener('error', () => reject(new Error(`could not connect to ${url}`)));
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      if (message.id !== undefined && pending.has(message.id)) {
        const { done, fail } = pending.get(message.id);
        pending.delete(message.id);
        if (message.error) fail(new Error(message.error.message));
        else done(message.result);
      } else if (message.method) {
        listeners.forEach((listener) => listener(message));
      }
    });
    socket.addEventListener('open', () =>
      resolve({
        send: (method, params = {}, sessionId) =>
          new Promise((done, fail) => {
            const id = nextId;
            nextId += 1;
            pending.set(id, { done, fail });
            socket.send(JSON.stringify({ id, method, params, sessionId }));
          }),
        on: (listener) => listeners.add(listener),
        once: (method, timeoutMs) =>
          new Promise((done, fail) => {
            const timer = setTimeout(() => {
              listeners.delete(listener);
              fail(new Error(`timed out after ${timeoutMs}ms waiting for ${method}`));
            }, timeoutMs);
            const listener = (message) => {
              if (message.method !== method) return;
              clearTimeout(timer);
              listeners.delete(listener);
              done(message.params);
            };
            listeners.add(listener);
          }),
        close: () => socket.close(),
      }),
    );
  });

// Runs in the page: the layout's real size, and what sticks out past the right edge.
const MEASURE = `(() => {
  const vw = document.documentElement.clientWidth;
  const out = [];
  for (const el of document.querySelectorAll('body *')) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) continue;
    if (r.right > vw + 1 && r.left < vw) {
      const cls = typeof el.className === 'string' && el.className ? '.' + el.className.trim().split(/\\s+/).slice(0, 2).join('.') : '';
      out.push(el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + cls + ' (right ' + Math.round(r.right) + ')');
    }
  }
  return JSON.stringify({ vw, sw: document.documentElement.scrollWidth, sh: document.documentElement.scrollHeight, out: out.slice(0, 6), more: Math.max(0, out.length - 6) });
})()`;

const main = async () => {
  const options = parseArgs(process.argv.slice(2));
  const isUrl = /^(https?|file):/i.test(options.page);
  if (!isUrl && !fs.existsSync(options.page)) die(`${options.page} does not exist`);
  const target = isUrl ? options.page : pathToFileURL(path.resolve(options.page)).href;
  const base = isUrl ? 'page' : path.basename(options.page).replace(/\.[^.]+$/, '');
  const cacheRoot = fs.existsSync('node_modules') ? path.join('node_modules', '.cache') : os.tmpdir();
  const outDir = path.resolve(options.out ?? path.join(cacheRoot, 'design-preview', base));
  fs.mkdirSync(outDir, { recursive: true });

  const browser = await launch(findBrowser());
  const problems = [];
  try {
    const cdp = await connect(browser.url);
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    const send = (method, params) => cdp.send(method, params, sessionId);
    cdp.on((message) => {
      if (message.method === 'Runtime.exceptionThrown') {
        problems.push(`exception: ${message.params.exceptionDetails.exception?.description ?? message.params.exceptionDetails.text}`);
      } else if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
        problems.push(`console.error: ${message.params.args.map((a) => a.value ?? a.description ?? '').join(' ')}`);
      } else if (message.method === 'Network.loadingFailed' && !message.params.canceled) {
        problems.push(`request failed: ${message.params.errorText} (${message.params.type})`);
      }
    });
    await send('Page.enable');
    await send('Runtime.enable');
    await send('Network.enable');

    for (const width of options.widths) {
      const height = options.height ?? (width <= 600 ? 844 : 800);
      for (const theme of options.themes) {
        // mobile: false lays the page out at exactly `width`. With mobile: true a page with no
        // viewport meta tag is laid out 980px wide and the shot is a crop of it, and an
        // Artifact page has no such tag in its file: its host adds one when it publishes.
        await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
        await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] });
        const loaded = cdp.once('Page.loadEventFired', 20000);
        await send('Page.navigate', { url: target });
        await loaded;
        await send('Runtime.evaluate', { expression: 'document.fonts.ready.then(() => true)', awaitPromise: true });
        await sleep(options.wait);
        if (options.eval) {
          const ran = await send('Runtime.evaluate', { expression: options.eval, awaitPromise: true });
          if (ran.exceptionDetails) throw new Error(`--eval threw: ${ran.exceptionDetails.exception?.description ?? ran.exceptionDetails.text}`);
          await sleep(options.wait);
        }
        const measured = JSON.parse((await send('Runtime.evaluate', { expression: MEASURE, returnByValue: true })).result.value);
        const tiles = options.full ? Math.min(8, Math.ceil(measured.sh / height)) : 1;
        for (let tile = 0; tile < tiles; tile += 1) {
          const shot = await send('Page.captureScreenshot', {
            format: 'png',
            captureBeyondViewport: true,
            clip: { x: 0, y: tile * height, width, height, scale: 1 },
          });
          const name = [base, options.label, width, theme, tiles > 1 ? `part${tile + 1}of${tiles}` : undefined].filter(Boolean).join('-');
          const file = path.join(outDir, `${name}.png`);
          fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
          const past = `${measured.out.join(', ')}${measured.more ? ` and ${measured.more} more` : ''}`;
          const overflow = measured.sw > measured.vw + 1
            ? `  OVERFLOW-X: page is ${measured.sw}px wide in a ${measured.vw}px viewport; sticking out: ${past}`
            : measured.out.length > 0
              ? `  past the right edge (cut off, unless inside a sideways scroller): ${past}`
              : '';
          console.log(`${file.split(path.sep).join('/')}  ${width}x${height} ${theme}, page height ${measured.sh}px${overflow}`);
        }
        if (options.full && Math.ceil(measured.sh / height) > 8) console.log(`  (page is taller than 8 screens; the rest was not captured)`);
      }
    }
    cdp.close();
  } finally {
    browser.close();
  }
  if (!isUrl && !/<meta[^>]+name=["']?viewport["'\s>]/i.test(fs.readFileSync(options.page, 'utf8'))) {
    console.log('note: the file has no viewport meta tag. An Artifact page gets one from its host; a page served on its own needs one, or phones lay it out 980px wide.');
  }
  const unique = [...new Set(problems)];
  console.log(unique.length === 0 ? 'no console errors or failed requests' : `page problems (${unique.length}):\n  ${unique.join('\n  ')}`);
};

main().catch((error) => die(error.message));
