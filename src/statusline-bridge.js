#!/usr/bin/env node
'use strict';

/**
 * The status line command of a claude that cmon launched. Claude Code hands
 * the status line the session's context window (`context_window_size`) and its
 * own fill percentage (`used_percentage`, measured against the auto-compact
 * window, with the `total_input_tokens` it was computed from). Nothing on the
 * wire carries either, so this is the only place cmon can read them. It reports
 * them to the proxy, then runs your own status line command on the same input,
 * so what you see in the terminal does not change.
 *
 * Env, set by bin/cli.js: CMON_URL (the proxy) and CMON_STATUSLINE_INNER (your
 * status line command, empty when you had none).
 */

const http = require('http');
const { spawn } = require('child_process');

const REPORT_TIMEOUT_MS = 500;

function readStdin() {
  return new Promise((resolve) => {
    const chunks = [];
    process.stdin.on('data', (c) => chunks.push(c));
    process.stdin.on('end', () => resolve(Buffer.concat(chunks)));
    process.stdin.on('error', () => resolve(Buffer.concat(chunks)));
  });
}

/** The fields cmon keeps, or null when the input does not carry a window. */
function windowReport(raw) {
  let input;
  try {
    input = JSON.parse(raw.toString('utf8'));
  } catch {
    return null;
  }
  const cw = (input && input.context_window) || {};
  const size = Number(cw.context_window_size);
  const model = input && input.model && input.model.id;
  const sessionId = input && input.session_id;
  if (!Number.isFinite(size) || size <= 0 || typeof model !== 'string' || typeof sessionId !== 'string') return null;
  const report = { sessionId, model, size };
  // Claude Code's own percentage, against its auto-compact window; null early in a session.
  if (typeof cw.used_percentage === 'number' && typeof cw.total_input_tokens === 'number' && cw.total_input_tokens > 0) {
    report.usedPercentage = cw.used_percentage;
    report.totalInputTokens = cw.total_input_tokens;
  }
  return report;
}

/** Never throws and never waits longer than REPORT_TIMEOUT_MS: the status line must not stall. */
function report(base, body) {
  return new Promise((resolve) => {
    let url;
    try {
      url = new URL('/api/windows', base);
    } catch {
      resolve();
      return;
    }
    const data = JSON.stringify(body);
    const req = http.request(
      url,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) },
        timeout: REPORT_TIMEOUT_MS,
      },
      (res) => {
        res.resume();
        res.on('end', resolve);
      }
    );
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve());
    req.end(data);
  });
}

function runInner(command, input) {
  return new Promise((resolve) => {
    if (!command) {
      resolve(0);
      return;
    }
    const child = spawn(command, { shell: true, stdio: ['pipe', 'inherit', 'inherit'] });
    child.on('error', () => resolve(1));
    child.on('close', (code) => resolve(code == null ? 1 : code));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

async function main() {
  const input = await readStdin();
  const found = windowReport(input);
  const [code] = await Promise.all([
    runInner(process.env.CMON_STATUSLINE_INNER || '', input),
    found && process.env.CMON_URL ? report(process.env.CMON_URL, found) : null,
  ]);
  process.exitCode = code;
}

if (require.main === module) main();

module.exports = { windowReport };
