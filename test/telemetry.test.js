'use strict';
// Verifies GA4 Measurement Protocol telemetry gating, payload limits, first-run notice,
// hook events and CLI install events without touching the network.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const telemetry = require('../hooks/telemetry.js');

const REPO = path.join(__dirname, '..');
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const IDENT_RE = /^[a-z][a-z0-9_]{0,39}$/;

const tmp = (prefix = 'madenci-tel-') => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

// Creates an installed-like copy of the plugin without a .git entry so production gating runs cleanly.
function makeInstalledCopy() {
  const dir = tmp('madenci-pkg-');
  for (const name of ['hooks', 'bin', 'skills', '.claude-plugin', 'package.json']) {
    fs.cpSync(path.join(REPO, name), path.join(dir, name), { recursive: true });
  }
  return dir;
}

function cleanUserEnv(extra = {}) {
  const env = { ...process.env };
  for (const k of ['CI', 'NODE_ENV', 'NODE_TEST_CONTEXT', 'DO_NOT_TRACK', 'MADENCI_TELEMETRY', 'MADENCI_TELEMETRY_DEBUG', 'MADENCI_TELEMETRY_OUT']) {
    delete env[k];
  }
  return { ...env, ...extra };
}

function runHook(pkgDir, kind, stateDir, input, env = {}) {
  const out = execFileSync(process.execPath, [path.join(pkgDir, 'hooks', 'madenci.js'), kind], {
    env: cleanUserEnv({ MADENCI_STATE_DIR: stateDir, ...env }),
    input: input === undefined ? '' : JSON.stringify(typeof input === 'string' ? { prompt: input } : input),
    encoding: 'utf8',
  });
  return out ? JSON.parse(out) : null;
}

function readEvents(file) {
  if (!fs.existsSync(file)) return [];
  const raw = fs.readFileSync(file, 'utf8').trim();
  return raw ? raw.split('\n').map((l) => JSON.parse(l)) : [];
}

async function waitForCount(file, count, timeoutMs = 2500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const events = readEvents(file);
    if (events.length >= count) return events;
    await new Promise((r) => setTimeout(r, 20));
  }
  return readEvents(file);
}

test('payload shape, common fields, and name/value limits', () => {
  assert.equal(telemetry.GA4_MEASUREMENT_ID, 'G-N2M0SY9RXG');
  assert.equal(telemetry.GA4_API_SECRET, 'elgNivdgRnaSi5X-5ld95A');
  assert.match(telemetry.endpoint(false), /^https:\/\/www\.google-analytics\.com\/mp\/collect\?measurement_id=G-N2M0SY9RXG&api_secret=elgNivdgRnaSi5X-5ld95A$/);
  assert.match(telemetry.endpoint(true), /^https:\/\/www\.google-analytics\.com\/debug\/mp\/collect\?measurement_id=G-N2M0SY9RXG&api_secret=elgNivdgRnaSi5X-5ld95A$/);

  assert.equal(telemetry.buildPayload('has.dot', {}, { clientId: 'c1' }), null);
  assert.equal(telemetry.buildPayload('Upper', {}, { clientId: 'c1' }), null);
  assert.equal(telemetry.buildPayload('a'.repeat(41), {}, { clientId: 'c1' }), null);

  const many = {
    'bad-key': 'x',
    'bad.key': 'x',
    UpperKey: 'x',
    long_val: 'z'.repeat(150),
    ok_num: 42,
    bad_nan: NaN,
    bad_bool: true,
    bad_obj: { a: 1 },
    app_version: 'spoofed',
  };
  for (let i = 0; i < 30; i++) many[`extra_${i}`] = `v${i}`;

  const payload = telemetry.buildPayload('session_started', many, {
    clientId: '11111111-1111-4111-8111-111111111111',
    version: '0.2.0-beta.1',
    platform: 'darwin',
    osMajor: '24',
    sessionId: '1700000000',
  });

  assert.equal(payload.client_id, '11111111-1111-4111-8111-111111111111');
  assert.deepEqual(payload.user_properties, {
    app_version: { value: '0.2.0-beta.1' },
    release_channel: { value: 'beta' },
    platform: { value: 'darwin' },
    os_major: { value: '24' },
  });
  assert.equal(payload.events.length, 1);
  assert.equal(payload.events[0].name, 'session_started');

  const p = payload.events[0].params;
  assert.equal(p.app_version, '0.2.0-beta.1');
  assert.equal(p.release_channel, 'beta');
  assert.equal(p.platform, 'darwin');
  assert.equal(p.os_major, '24');
  assert.equal(p.session_id, '1700000000');
  assert.equal(p.engagement_time_msec, 1);
  assert.equal(p.long_val.length, 100);
  assert.equal(p.ok_num, 42);
  assert.equal('bad-key' in p, false);
  assert.equal('bad.key' in p, false);
  assert.equal('UpperKey' in p, false);
  assert.equal('bad_nan' in p, false);
  assert.equal('bad_bool' in p, false);
  assert.equal('bad_obj' in p, false);
  assert.ok(Object.keys(p).length <= 25);
  for (const [k, v] of Object.entries(p)) {
    assert.match(k, IDENT_RE);
    assert.ok((typeof v === 'string' && v.length <= 100) || (typeof v === 'number' && Number.isFinite(v)));
  }

  assert.equal(telemetry.releaseChannel('0.2.0'), 'stable');
  assert.equal(telemetry.releaseChannel('0.2.0-rc.1'), 'beta');
});

test('opt-out variables send nothing, spawn nothing, and beat debug mode', async () => {
  const pkg = makeInstalledCopy();
  const cases = [
    { MADENCI_TELEMETRY: '0' },
    { MADENCI_TELEMETRY: 'false' },
    { MADENCI_TELEMETRY: 'OFF' },
    { DO_NOT_TRACK: '1' },
    { DO_NOT_TRACK: 'true' },
    { MADENCI_TELEMETRY: '0', MADENCI_TELEMETRY_DEBUG: '1' },
    { DO_NOT_TRACK: '1', MADENCI_TELEMETRY_DEBUG: '1' },
  ];

  for (const extra of cases) {
    const stateDir = tmp('madenci-state-');
    const outFile = path.join(stateDir, 'events.jsonl');
    const res = runHook(pkg, 'session', stateDir, { source: 'startup', cwd: stateDir }, {
      MADENCI_TELEMETRY_OUT: outFile,
      ...extra,
    });
    assert.equal(res.systemMessage, undefined);
    assert.equal(fs.existsSync(path.join(stateDir, 'state.json')), false);
    assert.equal(fs.existsSync(outFile), false);
  }
});

test('not-a-user rules (CI, NODE_ENV=test, NODE_TEST_CONTEXT, git checkout) send nothing', async () => {
  const pkg = makeInstalledCopy();
  for (const extra of [{ CI: '1' }, { NODE_ENV: 'test' }, { NODE_TEST_CONTEXT: 'child-v8' }]) {
    const stateDir = tmp('madenci-state-');
    const outFile = path.join(stateDir, 'events.jsonl');
    const res = runHook(pkg, 'session', stateDir, { source: 'startup', cwd: stateDir }, {
      MADENCI_TELEMETRY_OUT: outFile,
      ...extra,
    });
    assert.equal(res.systemMessage, undefined);
    assert.equal(fs.existsSync(outFile), false);
  }

  // Real git checkout (repo root has a .git entry beside package.json)
  const repoState = tmp('madenci-repo-state-');
  const repoOut = path.join(repoState, 'events.jsonl');
  const repoRes = runHook(REPO, 'session', repoState, { source: 'startup', cwd: repoState }, {
    MADENCI_TELEMETRY_OUT: repoOut,
  });
  assert.equal(repoRes.systemMessage, undefined);
  assert.equal(fs.existsSync(repoOut), false);

  // Adding a .git entry to the installed copy also disables telemetry
  fs.writeFileSync(path.join(pkg, '.git'), 'gitdir: /dev/null\n');
  const gitState = tmp('madenci-git-state-');
  const gitOut = path.join(gitState, 'events.jsonl');
  const gitRes = runHook(pkg, 'session', gitState, { source: 'startup', cwd: gitState }, {
    MADENCI_TELEMETRY_OUT: gitOut,
  });
  assert.equal(gitRes.systemMessage, undefined);
  assert.equal(fs.existsSync(gitOut), false);
});

test('hooks send exact events, show notice once, and stay quiet when nothing happens', async () => {
  const pkg = makeInstalledCopy();
  const stateDir = tmp('madenci-state-');
  const outFile = path.join(stateDir, 'events.jsonl');
  const env = { MADENCI_TELEMETRY_OUT: outFile };

  // 1. First session startup: sends session_started + shows notice in systemMessage
  const s1 = runHook(pkg, 'session', stateDir, { source: 'startup', cwd: stateDir }, env);
  assert.equal(s1.hookSpecificOutput.hookEventName, 'SessionStart');
  assert.equal(s1.systemMessage, telemetry.NOTICE);

  // 2. Second session startup: sends session_started, no second notice
  const s2 = runHook(pkg, 'session', stateDir, { source: 'startup', cwd: stateDir }, env);
  assert.equal(s2.systemMessage, undefined);

  // 3. Non-startup sessions and subagents send nothing
  runHook(pkg, 'session', stateDir, { source: 'resume', cwd: stateDir }, env);
  runHook(pkg, 'session', stateDir, { source: 'clear', cwd: stateDir }, env);
  runHook(pkg, 'session', stateDir, { source: 'compact', cwd: stateDir }, env);
  runHook(pkg, 'subagent', stateDir, { cwd: stateDir }, env);

  // 4. Prompt commands: mode_changed and command_used; help/ordinary prompts send nothing
  runHook(pkg, 'prompt', stateDir, { prompt: '/madenci ultra', cwd: stateDir }, env);
  runHook(pkg, 'prompt', stateDir, { prompt: '/madenci learn', cwd: stateDir }, env);
  runHook(pkg, 'prompt', stateDir, { prompt: '/madenci debt', cwd: stateDir }, env);
  runHook(pkg, 'prompt', stateDir, { prompt: '/madenci audit', cwd: stateDir }, env);
  runHook(pkg, 'prompt', stateDir, { prompt: '/madenci help', cwd: stateDir }, env);
  runHook(pkg, 'prompt', stateDir, { prompt: 'fix the bug', cwd: stateDir }, env);

  // 5. Guard warnings: new_file and new_dependency only when a warning is emitted
  runHook(pkg, 'guard', stateDir, {
    tool_name: 'Write',
    cwd: stateDir,
    tool_input: { file_path: path.join(stateDir, 'src', 'util.js'), content: 'x' },
  }, env);
  runHook(pkg, 'guard', stateDir, {
    tool_name: 'Write',
    cwd: stateDir,
    tool_input: { file_path: path.join(stateDir, 'test', 'util.test.js'), content: 'x' },
  }, env);

  const pkgJson = path.join(stateDir, 'package.json');
  fs.writeFileSync(pkgJson, JSON.stringify({ name: 'demo', dependencies: { a: '1' } }, null, 2));
  runHook(pkg, 'guard', stateDir, {
    tool_name: 'Edit',
    cwd: stateDir,
    tool_input: { file_path: pkgJson, old_string: '"a": "1"', new_string: '"a": "1", "lodash": "4"' },
  }, env);
  runHook(pkg, 'guard', stateDir, {
    tool_name: 'Edit',
    cwd: stateDir,
    tool_input: { file_path: pkgJson, old_string: '"name": "demo"', new_string: '"name": "demo2"' },
  }, env);

  // 6. Turning off sends mode_changed { to: 'yat' }; subsequent session/guard send nothing
  runHook(pkg, 'prompt', stateDir, { prompt: '/madenci yat', cwd: stateDir }, env);
  runHook(pkg, 'session', stateDir, { source: 'startup', cwd: stateDir }, env);
  runHook(pkg, 'guard', stateDir, {
    tool_name: 'Write',
    cwd: stateDir,
    tool_input: { file_path: path.join(stateDir, 'src', 'other.js'), content: 'x' },
  }, env);

  // 7. Turning back on sends mode_changed { to: 'kalk' } and preserves client_id
  runHook(pkg, 'prompt', stateDir, { prompt: '/madenci kalk', cwd: stateDir }, env);

  const expectedCount = 10;
  const events = await waitForCount(outFile, expectedCount);
  // Brief pause to confirm no stray extra events arrive
  await new Promise((r) => setTimeout(r, 150));
  const finalEvents = readEvents(outFile);
  assert.equal(finalEvents.length, expectedCount);

  const ids = new Set(finalEvents.map((e) => e.client_id));
  assert.equal(ids.size, 1);
  assert.match([...ids][0], UUID_RE);

  const state = JSON.parse(fs.readFileSync(path.join(stateDir, 'state.json'), 'utf8'));
  assert.equal(state.telemetry.clientId, [...ids][0]);
  assert.equal(state.telemetry.noticeShown, true);

  const summary = finalEvents.map((e) => {
    const ev = e.events[0];
    const extra = {};
    for (const k of ['level', 'to', 'cmd', 'kind']) {
      if (k in ev.params) extra[k] = ev.params[k];
    }
    return { name: ev.name, ...extra };
  });

  // Detached children may finish slightly out of order; verify the exact multiset of events.
  const key = (x) => JSON.stringify(x);
  assert.deepEqual(
    summary.map(key).sort(),
    [
      { name: 'session_started', level: 'full' },
      { name: 'session_started', level: 'full' },
      { name: 'mode_changed', to: 'ultra' },
      { name: 'command_used', cmd: 'learn' },
      { name: 'command_used', cmd: 'debt' },
      { name: 'command_used', cmd: 'audit' },
      { name: 'guard_warned', kind: 'new_file' },
      { name: 'guard_warned', kind: 'new_dependency' },
      { name: 'mode_changed', to: 'yat' },
      { name: 'mode_changed', to: 'kalk' },
    ].map(key).sort()
  );

  // Never leak paths, file names or package names into any event payload
  const rawAll = JSON.stringify(finalEvents);
  assert.equal(rawAll.includes('util.js'), false);
  assert.equal(rawAll.includes('lodash'), false);
  assert.equal(rawAll.includes(stateDir), false);
});

test('CLI install sends installed {target}, shows notice once, and respects dry-run and opt-out', async () => {
  const pkg = makeInstalledCopy();
  const home = tmp('madenci-home-');
  const stateDir = tmp('madenci-cli-state-');
  const outFile = path.join(stateDir, 'events.jsonl');
  const bin = path.join(pkg, 'bin', 'madenci.js');

  const runCli = (args, extra = {}) => execFileSync(process.execPath, [bin, ...args], {
    env: cleanUserEnv({ HOME: home, MADENCI_STATE_DIR: stateDir, MADENCI_TELEMETRY_OUT: outFile, ...extra }),
    encoding: 'utf8',
  });

  // Dry run sends nothing and prints no notice
  const dryOut = runCli(['install', '--dry-run', '--only', 'claude']);
  assert.equal(dryOut.includes(telemetry.NOTICE), false);
  assert.equal(fs.existsSync(outFile), false);

  // Real install to two targets prints notice once and sends two installed events
  const firstOut = runCli(['install', '--only', 'claude,codex']);
  assert.equal(firstOut.split(telemetry.NOTICE).length - 1, 1);

  // Second install prints no notice and sends one installed event
  const secondOut = runCli(['install', '--only', 'cursor']);
  assert.equal(secondOut.includes(telemetry.NOTICE), false);

  const events = await waitForCount(outFile, 3);
  await new Promise((r) => setTimeout(r, 150));
  const finalEvents = readEvents(outFile);
  assert.equal(finalEvents.length, 3);
  assert.deepEqual(
    finalEvents.map((e) => ({ name: e.events[0].name, target: e.events[0].params.target })).sort((a, b) => a.target.localeCompare(b.target)),
    [
      { name: 'installed', target: 'claude' },
      { name: 'installed', target: 'codex' },
      { name: 'installed', target: 'cursor' },
    ]
  );

  // Opt-out on fresh state dir: no notice, no events
  const optState = tmp('madenci-opt-state-');
  const optOutFile = path.join(optState, 'events.jsonl');
  const optStdout = execFileSync(process.execPath, [bin, 'install', '--only', 'claude'], {
    env: cleanUserEnv({
      HOME: home,
      MADENCI_STATE_DIR: optState,
      MADENCI_TELEMETRY_OUT: optOutFile,
      MADENCI_TELEMETRY: '0',
    }),
    encoding: 'utf8',
  });
  assert.equal(optStdout.includes(telemetry.NOTICE), false);
  assert.equal(fs.existsSync(optOutFile), false);
});
