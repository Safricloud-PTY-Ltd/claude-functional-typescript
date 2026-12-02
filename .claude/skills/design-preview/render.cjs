#!/usr/bin/env node
// Renders a local HTML page (or a URL) in headless Chrome, Edge or Chromium and writes PNG
// screenshots an agent can open with the Read tool. It exists so the designer can look at
// what it drew before the owner does.
//
// usage: node .claude/skills/design-preview/render.cjs <page.html | url> [options]
//   --widths 390,1280     viewport widths, one set of shots per width (default 390,1280)
//   --height <px>         viewport height (default 844 at widths up to 600, else 800)
//   --themes light,dark   prefers-color-scheme values (default light,dark)
//   --eval <js>           run in the page after load and before the shot, to pick a screen
//                         or a state, e.g. --eval "document.querySelector('#screen').value='admin'"
//   --label <name>        added to the file names, to tell states apart: 1 to 100 letters,
//                         digits, - or _ (default: none)
//   --full                capture the whole page as viewport-height tiles (at most 8), not
//                         only the first screenful
//   --wait <ms>           settle time after load and after --eval (default 400)
//   --timeout <s>         the longest the page's load, an --eval or any other call while
//                         rendering may take before the run fails (default 30, at most 120).
//                         The browser's start gets at least 90s whatever this says (a cold
//                         first start took 51s), and closing it takes up to 9s more (3s to
//                         quit, 3s more, 3s once killed)
//   --out <dir>           output folder (default node_modules/.cache/design-preview/<page>-<hash>/,
//                         which git ignores; with no node_modules, a folder of this user's
//                         only in the temp folder, design-preview.shots[-<uid>]/<page>-<hash>/;
//                         <hash> is 8 hex of the page's real path or URL, so pages with one
//                         file name in two places never share a folder).
//                         Not for the designer: its Bash fence refuses --out.
//   --help                print this and exit
// At most 12 width-and-theme pairs a run; a width or theme given twice is rendered once.
// DESIGN_BROWSER set to a browser binary skips the search (for people and CI; a designer
// can't set it).
//
// It prints one line per shot: the PNG's path, the viewport, and what it measured. A line
// with OVERFLOW-X means the page scrolls sideways, and names the elements that stick out
// past the viewport's right edge, the commonest bug in a page nobody has looked at. "past
// the right edge" without it means elements cross the edge but the page doesn't scroll:
// cut off, or inside a deliberate sideways scroller, so look. Exceptions, console errors and
// failed requests are listed at the end. Exit 0 when every shot was written, 1 on a usage or
// browser error; overflow is reported, not an error.
//
// Why DevTools and not `chrome --screenshot` (measured on Windows, Chrome, 2026-11-17): the
// window has a minimum width, so a "390px" shot is a crop of a wider layout, and the page
// follows the system's colour scheme whatever flag is passed. Over DevTools the viewport and
// `prefers-color-scheme` are set exactly.
//
// It leaves no browser behind (issue #41; measured 2026-12-02, see SKILL.md). The protocol
// runs over a pipe, not a port, so a browser whose node process dies sees the pipe close and
// exits; on Windows node's job object ends it too. Every protocol call has a timeout, so a
// page or an --eval that never settles ends the run with an error (--timeout, 30s) instead of
// holding a browser open for good. A run whose parent process exits stops within a second.
// Profiles left by a run killed outright are swept by a later run once they are an hour old
// and their browser is gone, from a folder of their own (profiles.cjs) and nowhere else.
'use strict';

const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL, fileURLToPath } = require('node:url');
const { parseArgs, isUrl, isLocalPage } = require('./args.cjs');
const { isAlive, privateFolder, profileRoot, makeProfile, markBrowser, sweepProfiles } = require('./profiles.cjs');

const STALE_PROFILE_MS = 60 * 60 * 1000;
// How long a browser may take to answer at all. Not --timeout's business: a cold start on a
// machine that hasn't run this Chrome yet is slow, 51s once on Windows 11 here and over 30s
// for every browser in a GitHub windows-latest job (2026-12-02), against 1-3s warm. A browser
// that crashes or can't start its sandbox exits at once and fails sooner; only one that runs
// but never answers waits this long.
const STARTUP_TIMEOUT_MS = 90000;
const PARENT_POLL_MS = 1000;
const MAX_TILES = 8;
const NO_BROWSER = 'no Chrome, Edge or Chromium found; install one, or set DESIGN_BROWSER to its binary';

const usageError = (message) => Object.assign(new Error(message), { usage: true });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Every place a browser is looked for, in order: Chrome, then Edge, then Chromium.
const browserCandidates = ({ platform, env, home }) => {
  if (platform === 'win32') {
    const bases = [env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.LOCALAPPDATA].filter(Boolean);
    return [['Google', 'Chrome'], ['Microsoft', 'Edge'], ['Chromium']].flatMap((vendor) =>
      bases.map((base) => path.win32.join(base, ...vendor, 'Application', vendor[0] === 'Microsoft' ? 'msedge.exe' : 'chrome.exe')));
  }
  if (platform === 'darwin') {
    return ['Google Chrome', 'Microsoft Edge', 'Chromium'].flatMap((app) =>
      ['/Applications', path.posix.join(home, 'Applications')].map((dir) => path.posix.join(dir, `${app}.app`, 'Contents', 'MacOS', app)));
  }
  // Snap's own directories are left off PATH and tried last: a snap browser has a private
  // /tmp and can't see the profile made for it. Ubuntu's /usr/bin/chromium-browser is a
  // wrapper that runs the snap, so Chromium comes after Chrome and Edge.
  const dirs = (env.PATH ?? '').split(':').filter((dir) => dir && !dir.startsWith('/snap/'));
  const onPath = (names) => names.flatMap((name) => dirs.map((dir) => path.posix.join(dir, name)));
  return ['/opt/google/chrome/chrome', ...onPath(['google-chrome', 'google-chrome-stable']),
    '/opt/microsoft/msedge/msedge', ...onPath(['microsoft-edge', 'microsoft-edge-stable']),
    ...onPath(['chromium', 'chromium-browser']), '/snap/bin/chromium'];
};

// The browser to use, or undefined when there is none. DESIGN_BROWSER wins, and must exist.
const findBrowser = ({ platform = process.platform, env = process.env, home = os.homedir(), exists = fs.existsSync } = {}) => {
  if (env.DESIGN_BROWSER) {
    if (!exists(env.DESIGN_BROWSER)) throw new Error(`DESIGN_BROWSER is set to ${env.DESIGN_BROWSER}, which does not exist`);
    return env.DESIGN_BROWSER;
  }
  return browserCandidates({ platform, env, home }).find((candidate) => exists(candidate));
};

// Where shots go unless --out says: node_modules/.cache/design-preview in the folder the
// command runs in, which git ignores; without node_modules, a private folder of this user's
// in the temp folder (on a shared /tmp, shots of unpublished pages must not be readable by
// others, and another user's folder must not be in the way); failing that, a fresh folder for
// this run alone. The printed paths say which.
const shotsRoot = () => {
  if (fs.existsSync('node_modules')) return path.join('node_modules', '.cache', 'design-preview');
  return privateFolder(os.tmpdir(), 'design-preview.shots') ?? fs.mkdtempSync(path.join(os.tmpdir(), 'design-preview-shots-'));
};

// The name the shots are filed under: the file's name, or the URL's host and path.
const pageName = (page) => {
  const slug = (text) => text.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'page';
  if (!isUrl(page)) return slug(path.basename(page).replace(/\.[^.]+$/, ''));
  const url = new URL(page);
  if (url.protocol === 'file:') return slug(path.basename(fileURLToPath(url)).replace(/\.[^.]+$/, ''));
  return slug(`${url.host}${url.pathname}`);
};

// The folder a page's shots go to by default: its readable name and a short hash of where it
// really is (a file's real path, or the URL), so two efforts' `option-a.html` never share a
// folder and one designer never opens the other's shots. The shots keep the readable name.
// A file: URL's ?query and #fragment pick a screen in a prototype, so they are part of the
// key: the browser is sent the whole URL. A plain path has none, and keys like the same file's
// route-free file: URL.
const shotsFolder = (page) => {
  const local = !isUrl(page) || /^file:/i.test(page);
  if (!local) return `${pageName(page)}-${shortHash(new URL(page).href, 8)}`;
  const url = isUrl(page) ? new URL(page) : undefined;
  const file = path.resolve(url ? fileURLToPath(url) : page);
  let source = file;
  try {
    source = fs.realpathSync.native(file);
  } catch {
    // A page that doesn't exist yet keeps its resolved path.
  }
  if (process.platform === 'win32') source = source.toLowerCase();
  return `${pageName(page)}-${shortHash(`${source}${url?.search ?? ''}${url?.hash ?? ''}`, 8)}`;
};

const shortHash = (text, length) => createHash('sha256').update(text).digest('hex').slice(0, length);

// The settings that can change a shot's picture, with their defaults. Everything else the
// parser reads either can't change it or is in the name already: --timeout only decides
// whether a call fails, and a shot is written only once its calls have finished, so the
// picture doesn't depend on how long they were allowed (--wait is here: a page can change
// while it settles); --out is the folder itself; --widths and --themes are each shot's
// width and theme; --help renders nothing. The browser counts when DESIGN_BROWSER picks it.
const PICTURE_DEFAULTS = Object.freeze({ label: undefined, eval: undefined, height: undefined, wait: 400, full: false, browser: undefined });

// A shot's file name: `<page>[_<label>]-<width>-<theme>[-<hash>][-<tile>]`. Its identity is
// the hash, 8 hex of the canonical (key-sorted) JSON of every picture setting that isn't its
// default; with none, there is no hash. The rest is for people. So two different settings
// can't share a name, a label can't pass for a generated part, and a new picture setting
// joins the identity by joining PICTURE_DEFAULTS.
const shotName = (base, options, { width, theme, part, browser }) => {
  const settings = { ...options, browser };
  const changed = Object.keys(PICTURE_DEFAULTS).sort()
    .filter((key) => settings[key] !== undefined && settings[key] !== PICTURE_DEFAULTS[key])
    .map((key) => [key, settings[key]]);
  const hash = changed.length === 0 ? undefined : shortHash(JSON.stringify(changed), 8);
  return [`${base}${options.label === undefined ? '' : `_${options.label}`}`, width, theme, hash, part]
    .filter((piece) => piece !== undefined).join('-');
};

// The DevTools protocol over the browser's pipe: JSON messages ended by a NUL byte, written to
// its fd 3 and read from its fd 4. Every call times out; the browser exiting fails them all.
const connectPipe = (child, stderrTail, defaultTimeoutMs) => {
  const pending = new Map();
  const listeners = new Set();
  const waiters = new Set();
  let nextId = 1;
  let partial = [];
  let gone;
  const failAll = (error) => {
    gone ??= error;
    pending.forEach(({ fail }) => fail(gone));
    pending.clear();
    waiters.forEach((fail) => fail(gone));
  };
  const dispatch = (message) => {
    const waiting = message.id === undefined ? undefined : pending.get(message.id);
    if (waiting) {
      pending.delete(message.id);
      if (message.error) waiting.fail(new Error(`${waiting.method}: ${message.error.message}`));
      else waiting.done(message.result);
    } else if (message.method) {
      listeners.forEach((listener) => listener(message));
    }
  };
  child.on('error', (error) => failAll(new Error(`could not start the browser: ${error.message}`)));
  // Its last words on stderr say why it exited (a sandbox it can't use, say), and can arrive
  // just after the exit itself: wait for them briefly.
  child.on('exit', (code, signal) => {
    const report = () => failAll(new Error(`the browser exited (${signal ?? `code ${code}`})${stderrTail() ? `: ${stderrTail()}` : ''}`));
    if (child.stderr.readableEnded) return report();
    child.stderr.once('end', report);
    setTimeout(report, 300).unref();
  });
  child.stdio[3].on('error', () => {});
  // A screenshot arrives as megabytes of base64 in many chunks: each chunk is scanned once.
  child.stdio[4].on('data', (chunk) => {
    let start = 0;
    for (let end = chunk.indexOf(0); end !== -1; end = chunk.indexOf(0, start)) {
      partial.push(chunk.subarray(start, end));
      const text = Buffer.concat(partial).toString('utf8');
      partial = [];
      start = end + 1;
      dispatch(JSON.parse(text));
    }
    if (start < chunk.length) partial.push(chunk.subarray(start));
  });
  const send = (method, params = {}, { sessionId, timeoutMs = defaultTimeoutMs } = {}) =>
    new Promise((resolve, reject) => {
      if (gone) return reject(gone);
      const id = nextId;
      nextId += 1;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`${method} got no answer within ${timeoutMs / 1000}s`));
      }, timeoutMs);
      const settle = (fn) => (value) => {
        clearTimeout(timer);
        fn(value);
      };
      pending.set(id, { method, done: settle(resolve), fail: settle(reject) });
      child.stdio[3].write(`${JSON.stringify({ id, method, params, sessionId })}\0`);
    });
  // Waits for one event from one tab's session (a tab just closed can still send one). The
  // promise is marked handled at once, because a caller awaits it only after other calls: a
  // rejection in between must not crash the run past its finally.
  const once = (method, timeoutMs, sessionId) => {
    const waiting = new Promise((resolve, reject) => {
      const finish = (settle, value) => {
        clearTimeout(timer);
        listeners.delete(listener);
        waiters.delete(fail);
        settle(value);
      };
      const listener = (message) => {
        if (message.method === method && message.sessionId === sessionId) finish(resolve, message.params);
      };
      const fail = (error) => finish(reject, error);
      const timer = setTimeout(() => fail(new Error(`timed out after ${timeoutMs / 1000}s waiting for ${method}`)), timeoutMs);
      if (gone) return fail(gone);
      listeners.add(listener);
      waiters.add(fail);
    });
    waiting.catch(() => {});
    return waiting;
  };
  // on() returns a function that stops the listener.
  const on = (listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  return { send, once, on };
};

const waitForExit = (child, ms) =>
  new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve(true);
    const timer = setTimeout(() => resolve(false), ms);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve(true);
    });
  });

// Run by a detached node on Linux and macOS: argv is this run's process id and the browser's
// process group. Once the run is gone, it kills the whole group and exits; it also exits once
// the group is gone. A run killed outright can't close its browser, and Chrome on macOS left 4
// processes running 10s after its pipe closed (CI, 2026-12-02), so this doesn't rely on the pipe.
// A group id that isn't a positive whole number (process.kill(-0) would be its own group)
// makes it exit at once without signalling anything.
const WATCHDOG = `const [run, group] = process.argv.slice(1).map(Number);
if (!(Number.isSafeInteger(run) && run > 0 && Number.isSafeInteger(group) && group > 1)) process.exit(0);
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const timer = setInterval(() => {
  if (alive(-group) && alive(run)) return;
  clearInterval(timer);
  try { process.kill(-group, 'SIGKILL'); } catch {}
}, 500);`;

const isPosix = process.platform !== 'win32';

// Starts the browser on a fresh profile, in the private profile folder (profiles.cjs) when
// there is one, else in a folder of its own in the temp folder, which no sweep touches. On
// Linux and macOS the browser leads its own process group, watched by WATCHDOG; on Windows
// node's job object already ends it with the run. close() asks it to quit, kills it (its
// whole group on Linux and macOS) if it doesn't, and removes the profile; it is safe to call
// more than once.
const launch = ({ browserPath, timeoutMs, root }, extraArgs) => {
  const profile = root === undefined ? fs.mkdtempSync(path.join(os.tmpdir(), 'design-preview-')) : makeProfile(root);
  const args = ['--headless', '--remote-debugging-pipe', `--user-data-dir=${profile}`, '--no-first-run',
    '--no-default-browser-check', '--disable-gpu', '--hide-scrollbars', '--disable-extensions', '--mute-audio',
    '--disable-dev-shm-usage', '--disable-crash-reporter', ...extraArgs, 'about:blank'];
  const child = spawn(browserPath, args, { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'], detached: isPosix });
  if (root !== undefined && child.pid !== undefined) markBrowser(profile, child.pid);
  if (isPosix && child.pid > 1) {
    spawn(process.execPath, ['-e', WATCHDOG, String(process.pid), String(child.pid)], { detached: true, stdio: 'ignore' }).unref();
  }
  const kill = () => {
    try {
      if (isPosix && child.pid > 1) process.kill(-child.pid, 'SIGKILL');
      else child.kill('SIGKILL');
    } catch {
      // Already gone.
    }
  };
  let tail = '';
  child.stderr.on('data', (data) => {
    tail = `${tail}${data}`.slice(-1500);
  });
  const cdp = connectPipe(child, () => tail.trim(), timeoutMs);
  let closing;
  const close = () => {
    closing ??= (async () => {
      if (!(await waitForExit(child, 0))) {
        await cdp.send('Browser.close', {}, { timeoutMs: 3000 }).catch(() => {});
        if (!(await waitForExit(child, 3000))) {
          kill();
          await waitForExit(child, 3000);
        }
      }
      try {
        fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      } catch {
        // A profile still held is swept by a later run once it is stale.
      }
    })();
    return closing;
  };
  return { cdp, close, unsandboxed: extraArgs.includes('--no-sandbox') };
};

// A browser that dies before its first answer naming its sandbox or namespaces couldn't
// start its sandbox: a Linux that restricts the user namespaces it needs says "No usable
// sandbox" (Ubuntu 23.10+ does, though Google Chrome on the hosted ubuntu-latest runner
// started its sandbox, CI 2026-12-02), and Docker's default seccomp profile blocks them for a
// non-root user. There
// Alpine's Chromium 158 said "Failed to move to new namespace" and then, depending on a race,
// "setuid sandbox: failed to move to new namespaces" or "Failed to receive boot message from
// zygote" (measured 2026-12-02), so the first line is the one to match.
const SANDBOX_FAILURE = /sandbox|namespace/i;

// A browser without its sandbox gets no network either: every request goes to a proxy that
// isn't there, loopback included, and WebRTC may not go around it. So a local page that
// pulls in a remote script, image or frame can't put remote content in an unsandboxed
// browser; those requests fail and are listed as failed requests.
const NO_NETWORK = Object.freeze({ proxyServer: '127.0.0.1:9', proxyBypassList: '<-loopback>' });
const UNSANDBOXED_ARGS = ['--no-sandbox', `--proxy-server=${NO_NETWORK.proxyServer}`, `--proxy-bypass-list=${NO_NETWORK.proxyBypassList}`,
  '--force-webrtc-ip-handling-policy=disable_non_proxied_udp'];

// Why a page can't be rendered without the sandbox, or undefined when it can: only a local
// file may be, never a page from the network.
const unsandboxedRefusal = (page, reason) => {
  if (isLocalPage(page)) return undefined;
  return `refused: ${page} is not a local file, and the browser can only run without its sandbox here (${reason}). `
    + 'Pages from the network are never rendered unsandboxed. Save the page to a local .html file and render that '
    + 'path, or run as a non-root user on a machine where the Chrome sandbox starts.';
};

// Launches the browser and makes the first call, which proves it speaks the protocol and
// stops downloads (a page or an --eval must not save a file anywhere). On Linux, a browser
// that exits because its sandbox can't start is launched once more without it, and the run
// says so on stderr. A browser run as root starts without it: Chrome refuses root otherwise.
// Without the sandbox the network is off, and a page that isn't a local file is refused.
// onLaunch hears of each browser as it starts, so a run stopped mid-start can close it.
const start = async (setup, onLaunch) => {
  const { timeoutMs, page } = setup;
  const refuseUnsandboxed = (reason) => {
    const refusal = unsandboxedRefusal(page, reason);
    if (refusal !== undefined) throw new Error(refusal);
  };
  const attempt = async (extraArgs) => {
    const browser = launch(setup, extraArgs);
    onLaunch(browser);
    try {
      // A cold browser can take seconds to answer at all; that is its start, not the page's.
      await browser.cdp.send('Browser.setDownloadBehavior', { behavior: 'deny' }, { timeoutMs: Math.max(timeoutMs, STARTUP_TIMEOUT_MS) });
      return browser;
    } catch (error) {
      await browser.close();
      throw error;
    }
  };
  if (process.getuid?.() === 0) {
    refuseUnsandboxed('running as root');
    return attempt(UNSANDBOXED_ARGS);
  }
  try {
    return await attempt([]);
  } catch (error) {
    if (process.platform !== 'linux' || !SANDBOX_FAILURE.test(error.message)) throw error;
    refuseUnsandboxed('unprivileged user namespaces are restricted');
    console.error('render: note: the browser sandbox is unavailable on this machine (unprivileged user namespaces are restricted); rendering without it, with the network off');
    return attempt(UNSANDBOXED_ARGS);
  }
};

// Calls onGone once if the process that started this one exits. On POSIX that is the shell
// the Bash tool ran, so a killed shell stops the run within a second. Under Git Bash on
// Windows the parent is a bash stub that outlives a killed shell, so there the bound is the
// per-call timeout. Returns a function that stops watching.
const watchParent = (onGone) => {
  // process.ppid is read once at startup, not live, so the parent's own liveness is polled.
  const parent = process.ppid;
  // No parent to watch (0, or 1 when started by init or as a container's first process).
  if (!(parent > 1)) return () => {};
  const timer = setInterval(() => {
    if (isAlive(parent)) return;
    clearInterval(timer);
    onGone();
  }, PARENT_POLL_MS);
  timer.unref();
  return () => clearInterval(timer);
};

// Runs in the page: the layout's real size, what sticks out past the right edge, and whether
// the page has a viewport meta tag.
const MEASURE = `(() => {
  const vw = document.documentElement.clientWidth;
  const sw = document.documentElement.scrollWidth;
  // When the page scrolls sideways, an element wholly past the edge can be the cause, so it
  // counts; otherwise only one crossing the edge does (one wholly past it is just hidden).
  const overflowing = sw > vw + 1;
  const out = [];
  for (const el of document.querySelectorAll('body *')) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) continue;
    if (r.right > vw + 1 && (r.left < vw || overflowing)) {
      const cls = typeof el.className === 'string' && el.className ? '.' + el.className.trim().split(/\\s+/).slice(0, 2).join('.') : '';
      out.push(el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + cls + ' (right ' + Math.round(r.right) + ')');
    }
  }
  const meta = document.querySelector('meta[name="viewport" i]') !== null;
  return JSON.stringify({ vw, sw, sh: document.documentElement.scrollHeight, out: out.slice(0, 6), more: Math.max(0, out.length - 6), meta });
})()`;

// Collects exceptions, console errors and failed requests from the page's events.
const watchProblems = (cdp) => {
  const problems = new Set();
  const urls = new Map();
  const short = (url) => (url.length > 160 ? `${url.slice(0, 157)}...` : url);
  cdp.on(({ method, params }) => {
    if (method === 'Runtime.exceptionThrown') {
      problems.add(`exception: ${params.exceptionDetails.exception?.description ?? params.exceptionDetails.text}`);
    } else if (method === 'Runtime.consoleAPICalled' && params.type === 'error') {
      problems.add(`console.error: ${params.args.map((a) => a.value ?? a.description ?? '').join(' ')}`);
    } else if (method === 'Network.requestWillBeSent') {
      urls.set(params.requestId, params.request.url);
    } else if (method === 'Network.loadingFailed' && !params.canceled) {
      problems.add(`request failed: ${params.errorText} ${short(urls.get(params.requestId) ?? '')} (${params.type})`);
    } else if (method === 'Network.responseReceived' && params.response.status >= 400) {
      problems.add(`request failed: HTTP ${params.response.status} ${short(params.response.url)} (${params.type})`);
    }
  });
  return problems;
};

const describeOverflow = (measured) => {
  const past = `${measured.out.join(', ')}${measured.more ? ` and ${measured.more} more` : ''}`;
  if (measured.sw > measured.vw + 1) return `  OVERFLOW-X: page is ${measured.sw}px wide in a ${measured.vw}px viewport; sticking out: ${past}`;
  return measured.out.length > 0 ? `  past the right edge (cut off, unless inside a sideways scroller): ${past}` : '';
};

// Opens a fresh tab and returns a send bound to it, and a close for it.
// It also keeps the tab's main frame: the document it shows now (its loader, URL, and the URL
// it couldn't load, if it is an error page), and whether it is loading, so a navigation an
// --eval starts is followed to the document the shot will show.
const openTab = async (cdp, unsandboxed) => {
  // A context of its own: cookies and storage that one width and theme leaves can't change
  // how the next one looks. Downloads are denied per context, so again here; and without the
  // sandbox the dead proxy is given to the context itself, not left to the command line's.
  const { browserContextId } = await cdp.send('Target.createBrowserContext', unsandboxed ? NO_NETWORK : {});
  await cdp.send('Browser.setDownloadBehavior', { behavior: 'deny', browserContextId });
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank', browserContextId });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const send = (method, params, timeoutMs) => cdp.send(method, params, { sessionId, timeoutMs });
  const main = { frameId: undefined, loaderId: undefined, url: undefined, unreachable: undefined, loading: false };
  const stop = cdp.on((message) => {
    if (message.sessionId !== sessionId) return;
    const { method, params } = message;
    if (method === 'Page.frameNavigated' && !params.frame.parentId) {
      Object.assign(main, { frameId: params.frame.id, loaderId: params.frame.loaderId, url: params.frame.url, unreachable: params.frame.unreachableUrl });
    } else if (method === 'Page.frameStartedLoading' && (main.frameId === undefined || params.frameId === main.frameId)) {
      main.loading = true;
    } else if (method === 'Page.frameStoppedLoading' && params.frameId === main.frameId) {
      main.loading = false;
    }
  });
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Network.enable');
  const close = async () => {
    stop();
    await cdp.send('Target.closeTarget', { targetId }).catch(() => {});
    await cdp.send('Target.disposeBrowserContext', { browserContextId }).catch(() => {});
  };
  return { send, sessionId, main, close };
};

// Waits, up to timeoutMs, for the tab's main frame to finish a load it has started.
const settleMainFrame = async (main, timeoutMs) => {
  for (const end = Date.now() + timeoutMs; main.loading; await sleep(50)) {
    if (Date.now() > end) throw new Error(`the page was still loading after ${timeoutMs / 1000}s`);
  }
};

// Loads the page once per width and theme, puts it in its state, measures it, and writes the
// shots. Each width and theme gets a fresh tab, so each load is a whole new document: in a
// tab reused after an --eval that changed the URL's #fragment, going back to the page's own
// fragment would be a jump within the document, which fires no load event (review of #46).
// Returns whether every load had a viewport meta tag.
const shoot = async (cdp, { options, target, base, outDir, unsandboxed }) => {
  const documentStatus = new Map();
  cdp.on(({ method, params }) => {
    if (method === 'Network.responseReceived' && params.type === 'Document') documentStatus.set(params.requestId, params.response.status);
  });
  let meta = true;
  for (const width of options.widths) {
    for (const theme of options.themes) {
      const tab = await openTab(cdp, unsandboxed);
      try {
        meta = (await shootOne({ cdp, tab, documentStatus }, { options, target, base, outDir, width, theme })) && meta;
      } finally {
        await tab.close();
      }
    }
  }
  return meta;
};

// One width and theme in a fresh tab: load, state, measure, shots. Returns whether the page
// had a viewport meta tag.
const shootOne = async ({ cdp, tab, documentStatus }, { options, target, base, outDir, width, theme }) => {
  const { send } = tab;
  const height = options.height ?? (width <= 600 ? 844 : 800);
  // mobile: false lays the page out at exactly `width`. With mobile: true a page with no
  // viewport meta tag is laid out 980px wide and the shot is a crop of it, and an Artifact
  // page has no such tag in its file: its host adds one when it publishes.
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] });
  const loaded = cdp.once('Page.loadEventFired', options.timeout * 1000, tab.sessionId);
  const navigation = await send('Page.navigate', { url: target });
  // Otherwise the shot would be of the browser's error page, and the run would exit 0.
  if (navigation.errorText) throw new Error(`could not load ${target}: ${navigation.errorText}`);
  await loaded;
  const status = documentStatus.get(navigation.loaderId);
  if (status >= 400) throw new Error(`${target} answered HTTP ${status}`);
  const settle = async () => {
    await send('Runtime.evaluate', { expression: 'document.fonts.ready.then(() => true)', awaitPromise: true });
    await sleep(options.wait);
  };
  await settle();
  // The page itself may have navigated while it settled (a redirect), and an --eval may (a
  // click on a link, a location change). Before the --eval, so it acts on the document it
  // will be shot on, and again before the shot: wait out a navigation in progress, then
  // refuse an error page or one that answered 400 or more, and give a new document the same
  // settle the first one had. One not yet started isn't seen.
  let settled = navigation.loaderId;
  const checkLanded = async (who) => {
    await settleMainFrame(tab.main, options.timeout * 1000);
    if (tab.main.loaderId === navigation.loaderId) return;
    if (tab.main.unreachable) throw new Error(`${who} a page that could not be loaded: ${tab.main.unreachable}`);
    const landed = documentStatus.get(tab.main.loaderId);
    if (landed >= 400) throw new Error(`${who} ${tab.main.url}, which answered HTTP ${landed}`);
    if (tab.main.loaderId === settled) return;
    settled = tab.main.loaderId;
    await settle();
  };
  await checkLanded('the page went on to');
  if (options.eval !== undefined) {
    const ran = await send('Runtime.evaluate', { expression: options.eval, awaitPromise: true }).catch((error) => {
      throw new Error(`--eval did not settle: ${error.message}`);
    });
    if (ran.exceptionDetails) throw new Error(`--eval threw: ${ran.exceptionDetails.exception?.description ?? ran.exceptionDetails.text}`);
    await sleep(options.wait);
    await checkLanded('--eval left the page at');
  }
  const measured = JSON.parse((await send('Runtime.evaluate', { expression: MEASURE, returnByValue: true })).result.value);
  const pages = Math.max(1, Math.ceil(measured.sh / height));
  const tiles = options.full ? Math.min(MAX_TILES, pages) : 1;
  for (let tile = 0; tile < tiles; tile += 1) {
    const shot = await send('Page.captureScreenshot', {
      format: 'png',
      captureBeyondViewport: true,
      clip: { x: 0, y: tile * height, width, height, scale: 1 },
    });
    const name = shotName(base, options, {
      width, theme, part: tiles > 1 ? `part${tile + 1}of${tiles}` : undefined, browser: process.env.DESIGN_BROWSER || undefined,
    });
    const file = path.join(outDir, `${name}.png`);
    fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
    console.log(`${file.split(path.sep).join('/')}  ${width}x${height} ${theme}, page height ${measured.sh}px${describeOverflow(measured)}`);
  }
  if (options.full && pages > MAX_TILES) console.log(`  (page is taller than ${MAX_TILES} screens; the rest was not captured)`);
  return measured.meta;
};

const printHelp = () => {
  const header = fs.readFileSync(__filename, 'utf8').split('\n').slice(1);
  console.log(header.slice(0, header.findIndex((line) => !line.startsWith('//'))).map((line) => line.replace(/^\/\/ ?/, '')).join('\n'));
};

const main = async (argv) => {
  const parsed = parseArgs(argv);
  if (!parsed.ok) throw usageError(parsed.error);
  const { options } = parsed;
  if (options.help) return printHelp();
  if (!isUrl(options.page) && !fs.existsSync(options.page)) throw usageError(`${options.page} does not exist`);
  const browserPath = findBrowser();
  if (browserPath === undefined) throw new Error(NO_BROWSER);
  const target = isUrl(options.page) ? options.page : pathToFileURL(path.resolve(options.page)).href;
  const base = pageName(options.page);
  const outDir = path.resolve(options.out ?? path.join(shotsRoot(), shotsFolder(options.page)));
  fs.mkdirSync(outDir, { recursive: true });
  const root = profileRoot(os.tmpdir());
  if (root !== undefined) sweepProfiles(root, Date.now(), STALE_PROFILE_MS);

  // Set up before the browser starts, so that a run stopped while it starts closes it too.
  let browser;
  const stop = (code, reason) => {
    console.error(`render: ${reason}; closing the browser`);
    (browser ? browser.close() : Promise.resolve()).finally(() => process.exit(code));
  };
  [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]].forEach(([signal, code]) => process.once(signal, () => stop(code, `got ${signal}`)));
  const unwatch = watchParent(() => stop(1, 'the process that started this run has exited'));
  let meta;
  let problems;
  try {
    await start({ browserPath, timeoutMs: options.timeout * 1000, page: options.page, root }, (launched) => {
      browser = launched;
    });
    problems = watchProblems(browser.cdp);
    meta = await shoot(browser.cdp, { options, target, base, outDir, unsandboxed: browser.unsandboxed });
  } finally {
    unwatch();
    await browser?.close();
  }
  if (!meta) {
    console.log('note: the page has no viewport meta tag. An Artifact page gets one from its host; a page served on its own needs one, or phones lay it out 980px wide.');
  }
  console.log(problems.size === 0 ? 'no console errors or failed requests' : `page problems (${problems.size}):\n  ${[...problems].join('\n  ')}`);
};

module.exports = {
  browserCandidates, findBrowser, pageName, shotsFolder, shotName, unsandboxedRefusal, UNSANDBOXED_ARGS, NO_BROWSER,
};

if (require.main === module) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`render: ${error.message}`);
    process.exitCode = 1;
  });
}
