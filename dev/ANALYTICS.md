# Analytics — madenci

## Stack and transport

- **Protocol:** Google Analytics 4 Measurement Protocol (`POST https://www.google-analytics.com/mp/collect`).
- **Module:** `hooks/telemetry.js` (dependency-free CommonJS, Node >= 18).
- **Constants:**
  - `GA4_MEASUREMENT_ID = "G-N2M0SY9RXG"`
  - `GA4_API_SECRET`: the constant in `hooks/telemetry.js`
- **Non-blocking delivery:** `track(name, params)` builds the payload, base64-encodes it, spawns a detached child (`process.execPath hooks/telemetry.js send <base64>`, `stdio: 'ignore'`, `detached: true`, `child.unref()`), and returns immediately. The child runs one `fetch` with `AbortSignal.timeout(1500)`, swallows all errors, and exits 0.
- **State and identity:** `client_id` is a random UUID (`crypto.randomUUID()`) stored under `telemetry.clientId` in the existing state file (`~/.config/madenci/state.json`, `%APPDATA%\madenci\state.json` on Windows, or `$MADENCI_STATE_DIR/state.json`). First-run notice visibility is stored in `telemetry.noticeShown` in the same file.
- **First-run notice:** shown once per machine when telemetry is enabled — in Claude Code via the hook JSON `systemMessage` field on the first `session_started` event that sends, or to stdout on `npx madenci install`. Never shown when telemetry is disabled.

## Common parameters and limits

Every event payload has the shape `{ client_id, user_properties, events: [{ name, params }] }`.

| Parameter | Type | Value / Rule |
|---|---|---|
| `app_version` | string | Plugin version read from `.claude-plugin/plugin.json` (fallback `package.json`). |
| `release_channel` | string | `"beta"` if `app_version` contains `"-"`, else `"stable"`. |
| `platform` | string | `process.platform` (`darwin`, `linux`, `win32`, etc.). |
| `os_major` | string | Major component of `os.release()`. |
| `session_id` | string | Unix timestamp in seconds as a string. |
| `engagement_time_msec` | number | `1` |

`user_properties` carries `app_version`, `release_channel`, `platform`, and `os_major` (each as `{ value }`).

Validation enforced in `buildPayload()`:
- Event and parameter names must match `^[a-z][a-z0-9_]{0,39}$` (snake_case, max 40 chars, no dots).
- Parameter values must be strings (truncated to max 100 chars) or finite numbers.
- At most 25 parameters per event (common parameters are always preserved).
- Free text, prompts, file paths, file names, dependency names, project names, and personal data are never collected.

## Gating and environment variables

| Variable / Condition | Effect |
|---|---|
| `MADENCI_TELEMETRY=0 \| false \| off` | Disables telemetry completely (wins over everything, including debug). No state write, no spawn, no notice. |
| `DO_NOT_TRACK=1 \| true` | Disables telemetry completely (wins over everything, including debug). No state write, no spawn, no notice. |
| `CI` (any non-empty value) | Treated as non-user; telemetry disabled. |
| `NODE_ENV=test` | Treated as non-user; telemetry disabled. |
| `NODE_TEST_CONTEXT` (set by `node --test`) | Treated as non-user; telemetry disabled. |
| `.git` entry beside `package.json` | Local git checkout; telemetry disabled. |
| `MADENCI_TELEMETRY_DEBUG=1` | Lifts only the non-user rules (never overrides opt-out). Sends synchronously to `https://www.google-analytics.com/debug/mp/collect` and prints `validationMessages` to stderr. |
| `MADENCI_TELEMETRY_OUT=<path>` | Test-only sink for `hooks/telemetry.js send`. Appends each JSON payload as a line to `<path>` instead of calling `fetch`. Does not override opt-out or non-user gating rules. |

## Event dictionary

| Event | Trigger | Parameters (allowed values) | Purpose & metric / funnel |
|---|---|---|---|
| `session_started` | `SessionStart` hook (`hooks/madenci.js`) with `source === "startup"` and `state.on === true` | `level`: `lite` \| `full` \| `ultra` *(note: madenci has no `lang` setting)* | Measures active plugin usage and level distribution. Serves **weekly retention** (weekly `session_started`). |
| `mode_changed` | `UserPromptSubmit` hook (`hooks/madenci.js`) when `/madenci` changes state | `to`: `kalk` \| `yat` \| `lite` \| `full` \| `ultra` | Tracks activation, level changes, and deactivation. `to: yat` serves as the **churn signal**. |
| `command_used` | `UserPromptSubmit` hook (`hooks/madenci.js`) when a report command is invoked | `cmd`: `learn` \| `debt` \| `audit` | Measures **feature adoption** of one-shot report commands. |
| `guard_warned` | `PreToolUse` hook (`hooks/madenci.js`) only when a warning is emitted | `kind`: `new_file` \| `new_dependency` | Measures **guard trigger frequency** by warning category without leaking paths or package names. |
| `installed` | CLI `npx madenci install` (`bin/madenci.js`) per installed target (not `--dry-run`) | `target`: `claude` \| `codex` \| `antigravity` \| `gemini` \| `cursor` \| `agents` | Measures **acquisition / installation funnel** across supported agent targets. |

## Events intentionally not sent

- `SubagentStart` hooks send nothing.
- `SessionStart` hooks with `source` of `resume`, `clear`, `compact`, or missing `source` send nothing.
- `SessionStart` and `PreToolUse` hooks when `madenci` is off (`state.on === false`) send nothing.
- `PreToolUse` (`guard`) runs that emit no warning send nothing.
- `UserPromptSubmit` runs for `/madenci help`, unknown subcommands, or ordinary prompts send nothing.
- CLI `install --dry-run`, `uninstall`, `where`, `learn`, and `help` send nothing.
