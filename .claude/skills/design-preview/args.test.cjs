// Tests for args.cjs, the render script's command line, which the designer's Bash fence reads
// with the same parser.
//   node --test .claude/skills/design-preview/args.test.cjs
'use strict';
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { parseArgs, FLAGS, MAX_PAIRS, MAX_LABEL, isUrl, isLocalPage } = require('./args.cjs');

const options = (argv) => {
  const parsed = parseArgs(argv);
  assert.equal(parsed.ok, true, parsed.error);
  return parsed.options;
};

describe('parseArgs', () => {
  test('defaults to phone and desktop width, both themes, the first screenful', () => {
    assert.deepEqual(parseArgs(['page.html']), {
      ok: true,
      options: { page: 'page.html', widths: [390, 1280], themes: ['light', 'dark'], wait: 400, timeout: 30, full: false, help: false },
    });
  });

  test('reads every option', () => {
    assert.deepEqual(options(['p.html', '--widths', '320,768', '--height', '700', '--themes', 'dark', '--eval', 'go()',
      '--label', 'step-2_a', '--full', '--wait', '0', '--timeout', '5', '--out', 'shots']), {
      page: 'p.html', widths: [320, 768], height: 700, themes: ['dark'], eval: 'go()', label: 'step-2_a',
      full: true, wait: 0, timeout: 5, out: 'shots', help: false,
    });
  });

  test('the page may come anywhere among the options', () => {
    assert.equal(options(['--widths', '390', 'p.html', '--full']).page, 'p.html');
  });

  test('a value never starts with --, so a flag after a flag is never its value', () => {
    // Review thread on #46: read as --eval's value, `--widths` let the URL become the page
    // for one reader and a value for the other. Now it is an error for both.
    assert.deepEqual(parseArgs(['p.html', '--eval', '--widths', 'https://example.com']), {
      ok: false, error: '--eval needs a value, not --widths',
    });
    assert.deepEqual(parseArgs(['p.html', '--label', '--full']), { ok: false, error: '--label needs a value, not --full' });
  });

  test('repeated widths and themes are rendered once, in the order first given', () => {
    const { widths, themes } = options(['p.html', '--widths', '390,1280,390', '--themes', 'dark,light,dark']);
    assert.deepEqual(widths, [390, 1280]);
    assert.deepEqual(themes, ['dark', 'light']);
  });

  test(`at most ${MAX_PAIRS} width-and-theme pairs, refused before anything runs`, () => {
    const widths = (n) => Array.from({ length: n }, (_, i) => 320 + i * 10).join(',');
    assert.equal(parseArgs(['p.html', '--widths', widths(MAX_PAIRS / 2)]).ok, true);
    assert.equal(parseArgs(['p.html', '--widths', widths(MAX_PAIRS), '--themes', 'light']).ok, true);
    assert.deepEqual(parseArgs(['p.html', '--widths', widths(MAX_PAIRS / 2 + 1)]), {
      ok: false, error: `${MAX_PAIRS + 2} width and theme pairs; a run renders at most ${MAX_PAIRS}: split it, or drop a theme`,
    });
  });

  test(`a label is 1 to ${MAX_LABEL} letters, digits, - or _, taken as given, never rewritten`, () => {
    const refused = { ok: false, error: `--label takes 1 to ${MAX_LABEL} letters, digits, - or _` };
    assert.deepEqual(parseArgs(['p.html', '--label', '']), refused);
    assert.deepEqual(parseArgs(['p.html', '--label', 'step 2/a']), refused);
    assert.deepEqual(parseArgs(['p.html', '--label', 'x'.repeat(MAX_LABEL + 1)]), refused);
    assert.equal(options(['p.html', '--label', 'x'.repeat(MAX_LABEL)]).label.length, MAX_LABEL);
    assert.equal(options(['p.html', '--label', 'Tab_2-a']).label, 'Tab_2-a');
  });

  test('a value may start with a single dash', () => {
    assert.equal(options(['p.html', '--eval', '-1']).eval, '-1');
  });

  test('--help and -h need no page', () => {
    assert.equal(options(['--help']).help, true);
    assert.equal(options(['-h']).help, true);
  });

  for (const [argv, message] of [
    [[], /^usage: render\.cjs/],
    [['a.html', 'b.html'], /^one page at a time \(got a\.html and b\.html\)$/],
    [['a.html', '--bogus'], /^unknown option --bogus$/],
    [['a.html', '-x'], /^unknown option -x$/],
    [['a.html', '--widths=390'], /^unknown option --widths=390$/],
    [['a.html', '--constructor'], /^unknown option --constructor$/],
    [['a.html', '--widths'], /^--widths needs a value$/],
    [['a.html', '--widths', '100'], /^--widths takes whole numbers from 200 to 4000/],
    [['a.html', '--widths', '390,wide'], /^--widths takes whole numbers/],
    [['a.html', '--widths', '390.5'], /^--widths takes whole numbers/],
    [['a.html', '--height', '50'], /^--height takes a whole number from 200 to 4000$/],
    [['a.html', '--themes', 'sepia'], /^--themes takes light and dark/],
    [['a.html', '--wait', '-1'], /^--wait takes whole milliseconds/],
    [['a.html', '--timeout', '0'], /^--timeout takes whole seconds from 1 to 120$/],
    [['a.html', '--timeout', '121'], /^--timeout takes whole seconds/],
  ]) {
    test(`returns an error for ${JSON.stringify(argv)}, and throws nothing`, () => {
      const parsed = parseArgs(argv);
      assert.equal(parsed.ok, false);
      assert.match(parsed.error, message);
    });
  }
});

describe('FLAGS', () => {
  test('lists every flag, and which take a value', () => {
    assert.deepEqual(Object.fromEntries(Object.entries(FLAGS).map(([flag, { takesValue }]) => [flag, takesValue])), {
      '--widths': true, '--height': true, '--themes': true, '--eval': true, '--label': true, '--wait': true,
      '--timeout': true, '--out': true, '--full': false, '--help': false, '-h': false,
    });
    assert.ok(Object.isFrozen(FLAGS) && Object.values(FLAGS).every(Object.isFrozen));
  });
});

describe('isUrl and isLocalPage', () => {
  test('a path or a file: URL is local; http: and https: are URLs that are not', () => {
    for (const page of ['design/option-a.html', 'C:\\work\\a.html', 'file:///tmp/a.html', 'FILE:///tmp/a.html']) {
      assert.equal(isLocalPage(page), true, page);
    }
    for (const page of ['https://example.com/', 'http://127.0.0.1:8080/', 'HTTPS://EXAMPLE.COM']) {
      assert.equal(isUrl(page), true, page);
      assert.equal(isLocalPage(page), false, page);
    }
    assert.equal(isUrl('design/option-a.html'), false);
  });
});
