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

| Option | What it does |
| :-- | :-- |
| `--widths 390,1280` | One set of shots per viewport width. |
| `--height <px>` | Viewport height. Default 844 up to 600px wide, else 800. |
| `--themes light,dark` | `prefers-color-scheme` values to render. |
| `--eval "<js>"` | Runs in the page after load, before the shot. Use it to pick a screen or a state in a prototype that has several. |
| `--label <name>` | Added to the file names, so shots of different states don't overwrite each other. |
| `--full` | The whole page as viewport-height tiles (at most 8), not just the first screenful. |
| `--wait <ms>` | Settle time after load and after `--eval`. Default 400. |
| `--out <dir>` | Output folder. Default `node_modules/.cache/design-preview/<page>/`, which git ignores. |

Set `DESIGN_BROWSER` to a browser binary to skip the search.

## Reading the output

- **`OVERFLOW-X`**: the page scrolls sideways. The line names the elements that stick out
  past the viewport's right edge. On a phone this is nearly always a bug.
- **`past the right edge`** without `OVERFLOW-X`: elements cross the edge but the page
  doesn't scroll. They are cut off, or they sit in a deliberate sideways scroller. Look at
  the shot to tell which.
- **`page problems`**: exceptions, `console.error` calls and failed requests.
- **`note: the file has no viewport meta tag`**: expected for an Artifact page, whose host
  adds one. A page served on its own needs the tag.

The numbers find what a glance misses, and a glance finds what the numbers can't: contrast,
hierarchy, a truncated label, a state that looks wrong. Do both.

## What a review covers

Every screen and every state the page has, at phone and desktop width. Both themes for at
least the main screens. `--full` wherever the first screenful doesn't show the whole screen.
A prototype with a screen or state switcher needs one run per screen and state, each with
its own `--eval` and `--label`.

## Why it drives the browser over DevTools

`chrome --headless --screenshot --window-size=390,844` can't be trusted for this (measured
on Windows, Chrome, 2026-11-17). The window has a minimum width, so the "390px" shot is a
crop of a wider layout and shows overflow that isn't there. And the page follows the
system's colour scheme whatever flag is passed. Over the DevTools protocol the viewport and
the colour scheme are set exactly. The script lays the page out at exactly the width asked
for (`mobile: false`), because an Artifact page has no viewport tag in its file and would
otherwise be laid out 980px wide.

Not measured: macOS and Linux (the browser search covers both, untested), and Edge.
