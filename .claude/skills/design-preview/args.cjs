// The render script's command line, read in one place. render.cjs parses its arguments
// here, and the designer's Bash fence (.claude/hooks/designer-policy.cjs) reads a command
// with the same parser, so the two can never disagree about which word is the page or which
// word is a flag's value. No side effects: nothing is printed, nothing exits, nothing throws.
//
//   parseArgs(argv) -> { ok: true, options } | { ok: false, error }
//     argv     the words after the script's path, already split as a shell would split them
//     options  { page, widths, height?, themes, eval?, label?, wait, timeout, out?, full, help }
//     error    one sentence saying what is wrong, for a person or an agent to act on
//   FLAGS                   every flag, and whether it takes a value (the next word)
//   MAX_PAIRS               the most width-and-theme pairs one run renders (repeats count once)
//   MAX_LABEL               the longest --label (letters, digits, - and _ only)
//   isUrl(page)             the page is given as an http:, https: or file: URL
//   isLocalPage(page)       the page is a file on this machine: a path, or a file: URL
'use strict';

const FLAGS = Object.freeze({
  '--widths': Object.freeze({ takesValue: true }),
  '--height': Object.freeze({ takesValue: true }),
  '--themes': Object.freeze({ takesValue: true }),
  '--eval': Object.freeze({ takesValue: true }),
  '--label': Object.freeze({ takesValue: true }),
  '--wait': Object.freeze({ takesValue: true }),
  '--timeout': Object.freeze({ takesValue: true }),
  '--out': Object.freeze({ takesValue: true }),
  '--full': Object.freeze({ takesValue: false }),
  '--help': Object.freeze({ takesValue: false }),
  '-h': Object.freeze({ takesValue: false }),
});

// The most width-and-theme pairs one run renders: each loads the page in a fresh tab, about
// 0.4s a pair on the machine measured (Windows 11, Chrome 158), and up to --timeout each when
// a page is slow, times 8 tiles with --full. Twelve covers six widths in both themes and keeps
// a run well inside a Bash tool call's two minutes; more is a second run.
const MAX_PAIRS = 12;

// The longest label. A shot's file name is at most the page's name (60), the label, the width,
// theme, settings hash and tile (about 40) and .png: 100 keeps it well under the 255 bytes
// NTFS and ext4 allow, so a run never fails at the end on a name it could have refused first.
const MAX_LABEL = 100;
// Taken as given, never rewritten: rewriting made `a b` and `a/b` one label.
const LABEL = /^[A-Za-z0-9_-]+$/;

const isUrl = (page) => /^(https?|file):/i.test(page);
const unique = (list) => [...new Set(list)];
const isLocalPage = (page) => !isUrl(page) || /^file:/i.test(page);
const isWhole = (n, low, high) => Number.isInteger(n) && n >= low && n <= high;

// Reads each flag's value into the options; every value is a string here, checked below.
const read = (argv) => {
  const values = {};
  const pages = [];
  for (let at = 0; at < argv.length; at += 1) {
    const word = argv[at];
    if (word.startsWith('-')) {
      if (!Object.hasOwn(FLAGS, word)) return { error: `unknown option ${word}` };
      if (!FLAGS[word].takesValue) {
        values[word] = true;
        continue;
      }
      const value = argv[at + 1];
      if (value === undefined) return { error: `${word} needs a value` };
      // A value never starts with --, so `--eval --widths` is an error, not JavaScript.
      if (value.startsWith('--')) return { error: `${word} needs a value, not ${value}` };
      values[word] = value;
      at += 1;
    } else {
      pages.push(word);
    }
  }
  if (pages.length > 1) return { error: `one page at a time (got ${pages.join(' and ')})` };
  return { values, page: pages[0] };
};

const parseArgs = (argv) => {
  const { error, values, page } = read(argv);
  if (error !== undefined) return { ok: false, error };
  const options = {
    page,
    widths: unique((values['--widths'] ?? '390,1280').split(',').map(Number)),
    themes: unique((values['--themes'] ?? 'light,dark').split(',')),
    wait: Number(values['--wait'] ?? 400),
    timeout: Number(values['--timeout'] ?? 30),
    full: values['--full'] === true,
    help: values['--help'] === true || values['-h'] === true,
  };
  if (values['--height'] !== undefined) options.height = Number(values['--height']);
  if (values['--eval'] !== undefined) options.eval = values['--eval'];
  if (values['--label'] !== undefined) options.label = values['--label'];
  if (values['--out'] !== undefined) options.out = values['--out'];
  if (options.help) return { ok: true, options };
  const fail = (message) => ({ ok: false, error: message });
  if (page === undefined) return fail('usage: render.cjs <page.html | url> [options]; --help lists them');
  if (!options.widths.every((w) => isWhole(w, 200, 4000))) return fail('--widths takes whole numbers from 200 to 4000, comma-separated');
  if (options.height !== undefined && !isWhole(options.height, 200, 4000)) return fail('--height takes a whole number from 200 to 4000');
  if (!options.themes.every((t) => t === 'light' || t === 'dark')) return fail('--themes takes light and dark, comma-separated');
  if (!isWhole(options.wait, 0, 60000)) return fail('--wait takes whole milliseconds from 0 to 60000');
  if (!isWhole(options.timeout, 1, 120)) return fail('--timeout takes whole seconds from 1 to 120');
  if (options.label !== undefined && !(LABEL.test(options.label) && options.label.length <= MAX_LABEL)) {
    return fail(`--label takes 1 to ${MAX_LABEL} letters, digits, - or _`);
  }
  const pairs = options.widths.length * options.themes.length;
  if (pairs > MAX_PAIRS) return fail(`${pairs} width and theme pairs; a run renders at most ${MAX_PAIRS}: split it, or drop a theme`);
  return { ok: true, options };
};

module.exports = { parseArgs, FLAGS, MAX_PAIRS, MAX_LABEL, isUrl, isLocalPage };
