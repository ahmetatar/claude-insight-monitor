'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

/**
 * One store per machine, not per working directory — the CLI is installed
 * globally, so `cmon` must see the same captures wherever it runs.
 * Override with CMON_HOME when you want a project-local store.
 */
const RUNTIME_DIR = process.env.CMON_HOME
  ? path.resolve(process.env.CMON_HOME)
  : path.join(os.homedir(), '.cmon');
const CAPTURES_DIR = path.join(RUNTIME_DIR, 'captures');
const WINDOWS_DIR = path.join(RUNTIME_DIR, 'windows');

function ensureDirs() {
  fs.mkdirSync(CAPTURES_DIR, { recursive: true });
}

function safeId(sessionId) {
  return String(sessionId || 'unknown').replace(/[^a-zA-Z0-9._-]/g, '_');
}

function sessionFile(sessionId) {
  return path.join(CAPTURES_DIR, `${safeId(sessionId)}.jsonl`);
}

function windowsFile(sessionId) {
  return path.join(WINDOWS_DIR, `${safeId(sessionId)}.json`);
}

/* Claude Code's model id can carry an alias suffix such as "[1m]" that never
   reaches the wire; captured requests name the bare model. */
function bareModel(model) {
  return String(model || '').replace(/\[[^\]]*\]$/, '').trim();
}

/** In-memory cache: sessionId -> array of turn records (loaded lazily, appended live). */
const cache = new Map();

function loadSession(sessionId) {
  if (cache.has(sessionId)) return cache.get(sessionId);
  const file = sessionFile(sessionId);
  const turns = [];
  if (fs.existsSync(file)) {
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    for (const line of lines) {
      try {
        turns.push(JSON.parse(line));
      } catch {
        // skip malformed line
      }
    }
  }
  cache.set(sessionId, turns);
  return turns;
}

function listSessions() {
  ensureDirs();
  const files = fs.existsSync(CAPTURES_DIR) ? fs.readdirSync(CAPTURES_DIR) : [];
  return files
    .filter((f) => f.endsWith('.jsonl'))
    .map((f) => {
      const sessionId = f.slice(0, -'.jsonl'.length);
      const turns = loadSession(sessionId);
      const last = turns[turns.length - 1];
      return {
        sessionId,
        turnCount: turns.length,
        lastActiveAt: last ? last.timestamp : null,
      };
    })
    .sort((a, b) => (b.lastActiveAt || '').localeCompare(a.lastActiveAt || ''));
}

function appendTurn(sessionId, turn) {
  ensureDirs();
  const turns = loadSession(sessionId); // load prior turns before writing this one
  fs.appendFileSync(sessionFile(sessionId), JSON.stringify(turn) + '\n');
  turns.push(turn);
  return turn;
}

/**
 * Drop a session for good: its capture file AND its cache entry. Removing only
 * the file would leave `loadSession` serving the stale in-memory copy, and the
 * session would reappear on the next append.
 * Returns false when there was nothing to delete.
 */
function deleteSession(sessionId) {
  ensureDirs();
  const file = sessionFile(sessionId);
  const existed = fs.existsSync(file);
  if (existed) fs.rmSync(file);
  fs.rmSync(windowsFile(sessionId), { force: true });
  cache.delete(sessionId);
  return existed;
}

/* Bounds the per-session file; a session reports once per distinct context size. */
const MAX_USAGE_POINTS = 5000;

/**
 * What Claude Code's status line said about a session's context:
 *   models: { "claude-opus-5-5": 1000000 }   context_window_size, per model
 *   usage:  { "24619": 6 }                   used_percentage, keyed by the
 *                                            total_input_tokens it was computed from
 * used_percentage is Claude Code's own figure, measured against its auto-compact
 * window (400K by default on 1M models), which the status line does not report;
 * keying it by token count lets the UI show it on the turn it belongs to. Both
 * are empty for a session that never reported (launched without cmon's status
 * line, or captured before cmon read it).
 */
function getWindows(sessionId) {
  let parsed = null;
  try {
    parsed = JSON.parse(fs.readFileSync(windowsFile(sessionId), 'utf8'));
  } catch {
    /* none yet */
  }
  if (!parsed || typeof parsed !== 'object') return { models: {}, usage: {} };
  // The first format was the models map alone.
  if (!parsed.models) return { models: parsed, usage: {} };
  return { models: parsed.models || {}, usage: parsed.usage || {} };
}

/** Returns the session's record when this report changed it, null when it did not. */
function recordWindow(sessionId, { model, size, totalInputTokens, usedPercentage } = {}) {
  const key = bareModel(model);
  const value = Number(size);
  if (!sessionId || !key || !Number.isFinite(value) || value <= 0) return null;
  const record = getWindows(sessionId);
  let changed = false;
  if (record.models[key] !== value) {
    record.models[key] = value;
    changed = true;
  }
  const tokens = Number(totalInputTokens);
  const pct = Number(usedPercentage);
  if (totalInputTokens != null && usedPercentage != null && tokens > 0 && Number.isFinite(pct)) {
    const k = String(Math.round(tokens));
    if (record.usage[k] !== pct) {
      record.usage[k] = pct;
      changed = true;
      const keys = Object.keys(record.usage);
      for (const old of keys.slice(0, Math.max(0, keys.length - MAX_USAGE_POINTS))) delete record.usage[old];
    }
  }
  if (!changed) return null;
  fs.mkdirSync(WINDOWS_DIR, { recursive: true });
  const file = windowsFile(sessionId);
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(record));
  fs.renameSync(tmp, file);
  return record;
}

function getTurns(sessionId) {
  ensureDirs();
  return loadSession(sessionId);
}

function countAllTurns() {
  return listSessions().reduce((sum, s) => sum + s.turnCount, 0);
}

module.exports = {
  RUNTIME_DIR,
  CAPTURES_DIR,
  ensureDirs,
  listSessions,
  appendTurn,
  deleteSession,
  getTurns,
  getWindows,
  recordWindow,
  bareModel,
  countAllTurns,
};
