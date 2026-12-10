#!/usr/bin/env node
'use strict';
// Anonymous GA4 Measurement Protocol telemetry for madenci.
// Never blocks hooks: track() spawns a detached child that performs one POST and exits.

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const GA4_MEASUREMENT_ID = 'G-N2M0SY9RXG';
const GA4_API_SECRET = 'elgNivdgRnaSi5X-5ld95A';

const NOTICE =
  'madenci collects anonymous usage data: version, event names and settings. It never sends prompts, paths or file contents. ' +
  'Turn it off with MADENCI_TELEMETRY=0. Details: https://github.com/erayendes/madenci#telemetry';

const ROOT = path.join(__dirname, '..');
const IDENT = /^[a-z][a-z0-9_]{0,39}$/;
const MAX_PARAMS = 25;
const MAX_STR = 100;
const OPT_OUT_FALSE = new Set(['0', 'false', 'off']);
const OPT_OUT_TRUE = new Set(['1', 'true']);

function isOptedOut(env = process.env) {
  const mt = String(env.MADENCI_TELEMETRY || '').trim().toLowerCase();
  const dnt = String(env.DO_NOT_TRACK || '').trim().toLowerCase();
  return OPT_OUT_FALSE.has(mt) || OPT_OUT_TRUE.has(dnt);
}

function isDebug(env = process.env) {
  return String(env.MADENCI_TELEMETRY_DEBUG || '').trim() === '1';
}

function isNotAUser(env = process.env, root = ROOT) {
  if (env.CI) return true;
  if (env.NODE_ENV === 'test') return true;
  if (env.NODE_TEST_CONTEXT) return true;
  try {
    if (fs.existsSync(path.join(root, '.git'))) return true;
  } catch (e) { /* ignore */ }
  return false;
}

function isEnabled(env = process.env, root = ROOT) {
  if (isOptedOut(env)) return false;
  if (isDebug(env)) return true;
  return !isNotAUser(env, root);
}

function stateFilePath(env = process.env) {
  const dir = env.MADENCI_STATE_DIR ||
    (process.platform === 'win32'
      ? path.join(env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'madenci')
      : path.join(env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'madenci'));
  return path.join(dir, 'state.json');
}

function readRawState(file) {
  try {
    const s = JSON.parse(fs.readFileSync(file, 'utf8'));
    return s && typeof s === 'object' && !Array.isArray(s) ? s : {};
  } catch (e) {
    return {};
  }
}

function writeRawState(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(state) + '\n');
}

function getClientId(env = process.env) {
  const file = stateFilePath(env);
  const raw = readRawState(file);
  const tel = raw.telemetry && typeof raw.telemetry === 'object' ? raw.telemetry : {};
  if (typeof tel.clientId === 'string' && tel.clientId) return tel.clientId;
  const clientId = crypto.randomUUID();
  try {
    writeRawState(file, { ...raw, telemetry: { ...tel, clientId, noticeShown: Boolean(tel.noticeShown) } });
  } catch (e) { /* never block */ }
  return clientId;
}

function consumeNotice(env = process.env, root = ROOT) {
  if (!isEnabled(env, root)) return null;
  const file = stateFilePath(env);
  const raw = readRawState(file);
  const tel = raw.telemetry && typeof raw.telemetry === 'object' ? raw.telemetry : {};
  if (tel.noticeShown) return null;
  const clientId = (typeof tel.clientId === 'string' && tel.clientId) || crypto.randomUUID();
  try {
    writeRawState(file, { ...raw, telemetry: { ...tel, clientId, noticeShown: true } });
  } catch (e) { /* never block */ }
  return NOTICE;
}

function readVersion(root = ROOT) {
  for (const rel of [['.claude-plugin', 'plugin.json'], ['package.json']]) {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(root, ...rel), 'utf8'));
      if (typeof j.version === 'string' && j.version.trim()) return j.version.trim();
    } catch (e) { /* try next */ }
  }
  return '0.0.0';
}

function releaseChannel(version) {
  return String(version || '').includes('-') ? 'beta' : 'stable';
}

function endpoint(debug = false) {
  const base = debug
    ? 'https://www.google-analytics.com/debug/mp/collect'
    : 'https://www.google-analytics.com/mp/collect';
  return `${base}?measurement_id=${encodeURIComponent(GA4_MEASUREMENT_ID)}&api_secret=${encodeURIComponent(GA4_API_SECRET)}`;
}

function buildPayload(name, params = {}, opts = {}) {
  if (typeof name !== 'string' || !IDENT.test(name)) return null;
  const clientId = opts.clientId;
  if (typeof clientId !== 'string' || !clientId) return null;

  const version = String(opts.version || readVersion(opts.root)).slice(0, MAX_STR);
  const channel = releaseChannel(version);
  const platform = String(opts.platform || process.platform).slice(0, MAX_STR);
  const osMajor = String(opts.osMajor || String(os.release() || '').split('.')[0] || '0').slice(0, MAX_STR);
  const sessionId = String(opts.sessionId || Math.floor(Date.now() / 1000)).slice(0, MAX_STR);

  const merged = {
    app_version: version,
    release_channel: channel,
    platform,
    os_major: osMajor,
    session_id: sessionId,
    engagement_time_msec: 1,
  };

  if (params && typeof params === 'object') {
    for (const [k, v] of Object.entries(params)) {
      if (Object.keys(merged).length >= MAX_PARAMS) break;
      if (!IDENT.test(k) || Object.prototype.hasOwnProperty.call(merged, k)) continue;
      if (typeof v === 'string') merged[k] = v.slice(0, MAX_STR);
      else if (typeof v === 'number' && Number.isFinite(v)) merged[k] = v;
    }
  }

  return {
    client_id: clientId,
    user_properties: {
      app_version: { value: version },
      release_channel: { value: channel },
      platform: { value: platform },
      os_major: { value: osMajor },
    },
    events: [{ name, params: merged }],
  };
}

function track(name, params = {}) {
  try {
    if (!isEnabled()) return false;
    const clientId = getClientId();
    const payload = buildPayload(name, params, { clientId });
    if (!payload) return false;
    const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
    if (isDebug()) {
      spawnSync(process.execPath, [__filename, 'send', encoded, '--debug'], {
        stdio: ['ignore', 'ignore', 'inherit'],
        timeout: 3000,
        windowsHide: true,
      });
    } else {
      const child = spawn(process.execPath, [__filename, 'send', encoded], {
        stdio: 'ignore',
        detached: true,
        windowsHide: true,
      });
      child.unref();
    }
    return true;
  } catch (e) {
    return false;
  }
}

async function send(encoded, debug = false) {
  try {
    const payload = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
    if (process.env.MADENCI_TELEMETRY_OUT) {
      fs.appendFileSync(process.env.MADENCI_TELEMETRY_OUT, JSON.stringify(payload) + '\n');
      return;
    }
    const res = await fetch(endpoint(debug), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(1500),
    });
    if (debug) {
      const data = await res.json();
      process.stderr.write(JSON.stringify(data.validationMessages || []) + '\n');
    }
  } catch (e) {
    if (debug) process.stderr.write(`telemetry debug error: ${e.message}\n`);
  }
}

if (require.main === module && process.argv[2] === 'send' && process.argv[3]) {
  send(process.argv[3], process.argv.includes('--debug')).then(
    () => process.exit(0),
    () => process.exit(0)
  );
}

module.exports = {
  GA4_MEASUREMENT_ID,
  GA4_API_SECRET,
  NOTICE,
  track,
  consumeNotice,
  buildPayload,
  endpoint,
  isOptedOut,
  isNotAUser,
  isDebug,
  isEnabled,
  readVersion,
  releaseChannel,
};
