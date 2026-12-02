---
name: design-preview
description: Renders a local HTML page or a URL in headless Chrome, Edge or Chromium and writes PNG screenshots an agent can open with the Read tool, at exact viewport widths and in light and dark, with horizontal overflow, console errors and failed requests reported. Use this whenever a designer has written or changed a page and before any link to it goes to the owner, and whenever any agent needs to see what a page it wrote looks like.
---

# Design preview

A page nobody has looked at has bugs its source doesn't show: a row that scrolls sideways on
a phone, text over a photo that can't be read in one theme, a state that never appears.
`render.cjs` lets an agent look. It needs Node 24 and one of Chrome, Edge or Chromium, and
nothing else.

```bash
node .claude/skills/design-preview/render.cjs <page.html | url> [options]
```

With no options it writes four PNGs of the first screenful: 390px and 1280px wide, light and
dark. It prints each file's path with what it measured. Open each one with the Read tool,
which shows images.

An option's value is the next word (`--widths 390`, not `--widths=390`) and never starts with
`--`. `args.cjs` holds this grammar, and the designer's Bash fence reads commands with it too.
Each width and theme is loaded in a fresh tab in a browser context of its own, so every
combination starts as a first visit: a page whose `--eval` changes the URL's `#fragment`
loads afresh, and `localStorage` and cookies that one leaves are gone for the next (tested
with a page that looks different on a second visit).

| Option | What it does |
| :-- | :-- |
| `--widths 390,1280` | One set of shots per viewport width, 200 to 4000. At most 12 width-and-theme pairs a run (six widths in both themes); a width or theme given twice is rendered once. |
| `--height <px>` | Viewport height. Default 844 up to 600px wide, else 800. |
| `--themes light,dark` | `prefers-color-scheme` values to render. |
| `--eval "<js>"` | Runs in the page after load, before the shot. Use it to pick a screen or a state in a prototype that has several. JavaScript with a `$` in it goes in single quotes. |
| `--label <name>` | Added to the file names, to tell states apart by a name you can read: 1 to 100 letters, digits, `-` or `_`. |
| `--full` | The whole page as viewport-height tiles (at most 8), not just the first screenful. |
| `--wait <ms>` | Settle time after load and after `--eval`. Default 400. |
| `--timeout <s>` | The longest the page's load, an `--eval` or any other call while rendering may take before the run fails. Default 30, at most 120. The browser's start gets at least 90s whatever this says (a cold first start took 51s), and closing it takes up to 9s more. |
| `--help` | Prints the options. |
| `--out <dir>` | Output folder. Not for the designer: its Bash fence refuses it. |

`DESIGN_BROWSER`, set to a browser binary, skips the search. It is for people and CI; a
designer can't set it, because its fence refuses an environment prefix.

**The designer** runs this script and nothing else through Bash, as one simple command on a
local page with the options above except `--out`; a hook holds it to that shape and refuses
a URL as the page (`designer.md`, **Looking at a page**). The main session (the
orchestrator, or a solo architect) and architects may also render a URL where the browser
has its sandbox, and use `--out` and `DESIGN_BROWSER`. Test-writers and implementors can't
run the script: the hooks allow their Bash no `node`.

## Where the shots go

`node_modules/.cache/design-preview/<page>-<hash>/`, under the directory the command runs
in, which git ignores. Without `node_modules`, a folder only this user can open in the temp
folder, `design-preview.shots[-<uid>]/<page>-<hash>/` (made 0700 and refused if it is anyone
else's; failing that, a fresh folder for the run), so shots of unpublished pages aren't
readable by others on a shared `/tmp`. `<page>` is the file's name, or a URL's host and
path. `<hash>` is 8 hex characters of where the page really is: its real path with a
`file:` URL's `?query` and `#fragment`, or its URL. So two efforts' `option-a.html` never
share a folder, and neither do two screens of one prototype picked by its URL.

A shot is named `<page>[_<label>]-<width>-<theme>[-<hash>][-partNofM].png`. Its identity is
`<hash>`: 8 hex of every setting that can change the picture and isn't at its default
(`--label`, `--eval`, `--height`, `--wait`, `--full`, and `DESIGN_BROWSER`). A run with
none of them changed has no hash. So two runs with different settings never write one file,
whatever the label says; the rest of the name is for people, and `--label` is the readable
way to tell states apart. Not in it: `--timeout` (it only decides whether a call fails, and a
shot is written only once its calls have finished), `--out` (the folder itself), and
`--widths` and `--themes` (each shot's own width and theme are in the name). A label is 1 to
100 letters, digits, `-` or `_`, taken as given; anything else is refused, never rewritten.
The paths printed by a run are its shots; the folder may also hold older shots of the same
page, from an earlier run with more widths. Two runs with exactly the same page and settings
at the same time write the same paths, so run them one after another.

## Reading the output

- **`OVERFLOW-X`**: the page scrolls sideways. The line names the elements that stick out
  past the viewport's right edge, and how far. On a phone this is nearly always a bug. The
  shot is cut at the viewport, so it shows something reaching the edge but not how far past
  it the page runs: the line is the evidence, not the picture.
- **`past the right edge`** without `OVERFLOW-X`: elements cross the edge but the page
  doesn't scroll. They are cut off, or they sit in a deliberate sideways scroller. Look at
  the shot to tell which.
- **`page problems`**: exceptions, `console.error` calls, and failed requests with their URL,
  HTTP errors included.
- **`note: the page has no viewport meta tag`**: expected for an Artifact page, whose host
  adds one. A page served on its own needs the tag.
- **`render: note: the browser sandbox is unavailable`** (Linux only): the machine doesn't let
  Chrome's sandbox start, so the run went ahead without it, as it always does when run as
  root. Seen in a container as a non-root user, where Docker's seccomp blocks the user
  namespaces the sandbox needs. Ubuntu 23.10 and later restrict those namespaces too, yet
  Google Chrome on the hosted ubuntu-latest runner started its sandbox and no note appeared
  (CI, 2026-12-02; why it could, not measured). A browser
  without its sandbox gets no network: anything the page loads from the network, localhost
  included, shows as a failed request, and the shots show the page without it. A page that
  is a URL rather than a local file is refused there, with `render: refused: ...`: pages from
  the network are never rendered unsandboxed.
- **Exit 1 with `render: <reason>`**: no shot from that run can be trusted. All of these end
  here, with the reason on stderr:
  - a page that can't be loaded, or that answers with an HTTP status of 400 or more;
  - an `--eval` that throws or never settles (`--timeout`);
  - a navigation, by the page itself while it settles or by an `--eval`, to a page that
    can't be loaded or that answers 400 or more (`the page went on to …`, `--eval left the
    page at …`);
  - a page still loading `--timeout` after its settle;
  - no browser found.

  The navigation checks, before an `--eval` and again before the shot, cover loads already
  in progress when the last wait ends. A later navigation can change what a screenshot
  shows, including between tiles of a full-page capture.

The numbers find what a glance misses, and a glance finds what the numbers can't: contrast,
hierarchy, a truncated label, a state that looks wrong. Do both.

## What a review covers

Every screen and every state the page has, at phone and desktop width. Both themes for at
least the main screens. `--full` wherever the first screenful doesn't show the whole screen.
A prototype with a screen or state switcher needs one run per screen and state, each with
its own `--eval` and `--label`.

## It leaves no browser behind

Each run starts its own headless browser on a fresh profile, in a folder of its own under the
temp folder (`design-preview.profiles`, with the user id on Linux and macOS), and closes
it, and the profile, when it ends. A run that is killed or hangs ends the same way:

- The protocol runs over a pipe, so a browser whose node process dies can see the pipe close
  and exit. That isn't relied on: on Linux and macOS the browser leads its own process group,
  and a small watchdog kills the whole group, helpers included, within a second of the run's
  node process dying (Chrome on macOS left 4 processes 10s after its pipe closed, in CI). On
  Windows, node's job object ends the browser with the run.
- Every browser call has a timeout (`--timeout`), so a hung page or `--eval` fails the run
  instead of holding a browser open.
- A run whose parent process exits stops within a second. On Linux and macOS the parent is
  the shell that ran the command. Under Git Bash on Windows it is bash itself only when bash
  runs the command alone (the table's first row). Claude Code's Bash tool wraps every
  command, so there the parent is a bash stub that outlives a killed shell, and the timeout
  is the bound, as in the table's second row.
- A profile left by a run killed outright is removed by a later run once it is an hour old
  and the processes its marker names are gone. The sweep looks only in that folder, and
  touches nothing else in the temp folder.

Measured on 2026-12-02, Windows 11, Node 24.19, counting browser processes by the private
temp folder in their command lines. The run under test hung in `--eval`, the worst case.

| Killed from outside | The script from #41 | This script |
| :-- | :-- | :-- |
| the shell that ran it, as its only command | 12 browser processes and node, for good | none within a second |
| the shell that ran it, in a `;` batch | 12 and node, for good | none at 35s (the 30s timeout) |
| node itself, or the whole process tree | none | none |

The #41 script also left its 5.8 MB profile behind after every normal Windows run; this one
left none in more than 30.

## Why it drives the browser over DevTools

`chrome --headless --screenshot --window-size=390,844` can't be trusted for this (measured
on Windows, Chrome, 2026-11-17). The window has a minimum width, so the "390px" shot is a
crop of a wider layout and shows overflow that isn't there. And the page follows the
system's colour scheme whatever flag is passed. Over the DevTools protocol the viewport and
the colour scheme are set exactly. The script lays the page out at exactly the width asked
for (`mobile: false`), because an Artifact page has no viewport tag in its file and would
otherwise be laid out 980px wide. A `100vh` hero is one viewport tall in the shots, `--full`
tiles included (measured, Chrome 158).

## Measured, and not

`render.test.cjs` renders a fixture page in whatever browser the machine has, and checks exact
widths, both themes, overflow with its culprit, a console error, a failed request, `--eval`,
`--full`, a page that can't be loaded, a server that never answers, an `--eval` that never
settles, node killed outright, (Linux and macOS only) a parent that exits, and that a page
reaches the network only while the browser has its sandbox. Without a
browser those tests skip and say so; with `DESIGN_PREVIEW_REQUIRE_BROWSER=1` a missing
browser fails them, which is how CI runs them. The shell-killed rows of the table, the
`100vh` behaviour and the profile count were measured by hand, not by the tests.

- **Measured:** Windows 11 with Chrome 158 and Edge 158; Linux in an Alpine container with
  Chromium 158, as root and as a non-root user (the sandbox retry), with every test passing in
  every run of the final script (seven in a row). There, without the sandbox, a local page's
  request to a local server never arrived, and a test that checks it went red when the
  proxy flags were taken out.
- **Measured in CI** (GitHub-hosted runners, runs 46954611046 and 46958284586, 2026-12-02):
  every test, the real renders included, passed with `DESIGN_PREVIEW_REQUIRE_BROWSER=1`, and
  every runner used Google Chrome with its sandbox (the suite's own diagnostics say so):
  - ubuntu-latest: `/opt/google/chrome/chrome`, sandboxed: the fallback didn't run;
  - macos-latest: `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`;
  - windows-latest: `C:\Program Files\Google\Chrome\Application\chrome.exe`.

  Earlier runs found two things since fixed: macOS left 4 browser processes when a run was
  killed outright (the watchdog), and windows-latest started a dozen cold browsers at once
  and none answered within 30s (serial tests, and the 90s start).
- **Not measured:** Ubuntu's own `chromium-browser`, a snap, tried last: a snap browser has
  a private `/tmp`. Edge on Linux or macOS. And the sandbox fallback on a real Ubuntu 23.10+
  desktop; it has run only in a container, where Docker's seccomp blocks the sandbox.
