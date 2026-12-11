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

/**
 * The context window Claude Code applies to a session, per model, as its status
 * line reported it: { "claude-opus-5-5": 400000 }. Empty for a session that
 * never reported one (launched without cmon's status line, or captured before
 * cmon read it); the window is then unknown.
 */
function getWindows(sessionId) {
  try {
    const parsed = JSON.parse(fs.readFileSync(windowsFile(sessionId), 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/** Returns the session's windows when this changed them, null when it did not. */
function recordWindow(sessionId, model, size) {
  const key = bareModel(model);
  const value = Number(size);
  if (!sessionId || !key || !Number.isFinite(value) || value <= 0) return null;
  const windows = getWindows(sessionId);
  if (windows[key] === value) return null;
  windows[key] = value;
  fs.mkdirSync(WINDOWS_DIR, { recursive: true });
  const file = windowsFile(sessionId);
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(windows));
  fs.renameSync(tmp, file);
  return windows;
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
