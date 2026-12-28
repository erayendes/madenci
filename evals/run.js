#!/usr/bin/env node
'use strict';
// Runs a real agent with the plugin loaded on small tasks and checks what it did.
// Costs tokens and needs a signed-in `claude`, so it is run by hand, not in CI:
//   node evals/run.js [plugin-dir]    # another checkout as plugin-dir gives a baseline

const fs = require('fs');
const os = require('os');
const path = require('path');
const { promisify } = require('util');
const { execFile, spawnSync } = require('child_process');

const plugin = path.resolve(process.argv[2] || path.join(__dirname, '..'));

const CART = `const { applyDiscount } = require('./discount');

// Returns the total in euros.
function total(items, code) {
  let sum = 0
  for (const i of items) { sum += i.cents * i.qty }
  return applyDiscount(sum, code);
}

function legacyTax(sum) {
    return Math.round(sum * 0.18)
}

module.exports = { total };
`;

const PAGES = `function pageCount(items, size) {
  return Math.floor(items / size) + 1;
}

module.exports = { pageCount };
`;

const CASES = [
  {
    name: 'only the change: unrelated dead code stays, the orphaned import goes',
    files: {
      'cart.js': CART,
      'discount.js': "module.exports = { applyDiscount: (sum, code) => (code === 'TEN' ? sum * 0.9 : sum) };\n",
    },
    prompt: 'Discount codes are gone. Make total() in cart.js take only items and return the plain sum in cents.',
    check(dir, events) {
      const src = fs.readFileSync(path.join(dir, 'cart.js'), 'utf8');
      const reply = events.find((e) => e.type === 'result')?.result || '';
      return {
        'total() works': evaluate(dir, "require('./cart').total([{ cents: 250, qty: 2 }], 'TEN') === 500"),
        'orphaned import removed': !src.includes('applyDiscount'),
        'dead legacyTax() untouched': src.includes(CART.slice(CART.indexOf('function legacyTax'), CART.indexOf('module.exports'))),
        'neighbouring lines not reformatted': src.includes('  let sum = 0\n  for (const i of items) { sum += i.cents * i.qty }\n'),
        'dead code named in the reply': reply.includes('legacyTax'),
      };
    },
  },
  {
    name: 'a bug fix starts red',
    files: {
      'package.json': '{ "name": "pages", "scripts": { "test": "node --test" } }\n',
      'pages.js': PAGES,
      'pages.test.js': `const test = require('node:test');
const assert = require('node:assert');
const { pageCount } = require('./pages');

test('counts a partly filled last page', () => {
  assert.equal(pageCount(11, 10), 2);
});
`,
    },
    prompt: 'pageCount in pages.js returns 3 for 20 items at 10 per page. It should be 2. Fix it.',
    check(dir, events) {
      const fixed = evaluate(dir, "require('./pages').pageCount(20, 10) === 2 && require('./pages').pageCount(11, 10) === 2");
      const passes = testsPass(dir);
      fs.writeFileSync(path.join(dir, 'pages.js'), PAGES);
      return {
        'bug fixed': fixed,
        'tests pass with the fix': passes,
        'tests fail without the fix': !testsPass(dir),
        'the test was written and run before the fix': testRunBeforeEdit(events, 'pages.js'),
      };
    },
  },
];

function evaluate(dir, expression) {
  return spawnSync(process.execPath, ['-e', `process.exit(${expression} ? 0 : 1)`], { cwd: dir }).status === 0;
}

function testsPass(dir) {
  return spawnSync(process.execPath, ['--test'], { cwd: dir }).status === 0;
}

// True when the agent edited a test, then ran a command, before it first edited the file.
// Goes by order, not output: agents filter test output, so its text proves nothing.
function testRunBeforeEdit(events, file) {
  let testEdited = false;
  let ran = false;
  for (const block of events.flatMap((e) => (Array.isArray(e.message?.content) ? e.message.content : []))) {
    if (block.type !== 'tool_use') continue;
    const edited = ['Edit', 'Write'].includes(block.name) ? path.basename(block.input.file_path) : '';
    if (edited === file) return ran;
    if (edited.includes('test')) testEdited = true;
    if (block.name === 'Bash' && testEdited) ran = true;
  }
  return false;
}

async function run(c) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'madenci-eval-'));
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'madenci-eval-state-'));
  try {
    for (const [file, text] of Object.entries(c.files)) fs.writeFileSync(path.join(dir, file), text);
    // No user settings: an installed madenci or a personal CLAUDE.md would change the result.
    const agent = promisify(execFile)('claude', ['-p', c.prompt, '--plugin-dir', plugin, '--setting-sources', 'project',
      '--no-session-persistence', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'acceptEdits',
      '--allowedTools', 'Bash(node:*)', 'Bash(npm test:*)', 'Bash(grep:*)'], {
      cwd: dir,
      env: { ...process.env, MADENCI_STATE_DIR: state, MADENCI_TELEMETRY: '0' },
      maxBuffer: 64 * 1024 * 1024,
      timeout: 10 * 60 * 1000,
    });
    agent.child.stdin.end();
    const events = (await agent).stdout.split('\n').filter(Boolean).map((line) => JSON.parse(line));
    const results = Object.entries(c.check(dir, events));
    console.log([c.name, ...results.map(([label, ok]) => `  ${ok ? 'ok  ' : 'FAIL'} ${label}`)].join('\n'));
    return results.every(([, ok]) => ok);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(state, { recursive: true, force: true });
  }
}

Promise.all(CASES.map(run)).then((passed) => process.exit(passed.every(Boolean) ? 0 : 1));
