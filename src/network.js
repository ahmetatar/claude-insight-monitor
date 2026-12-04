'use strict';

/**
 * The exchange as a network event rather than a prompt.
 *
 * How long the model took to say anything, how fast it spoke once it started,
 * whether the SDK quietly retried first, and how much quota the account has
 * left — none of which is in the request or the response body. It lives in the
 * timing of the stream and in headers the client never shows you.
 */

const RATE_LIMIT_PREFIX = 'anthropic-ratelimit-';
const FIELDS = new Set(['limit', 'remaining', 'reset', 'status', 'utilization']);

/* What each window is called by people rather than by the header. Subscription
   (OAuth) traffic reports `unified-*` windows as a utilization fraction; API-key
   traffic reports per-minute buckets as limit/remaining. */
const WINDOW_LABELS = {
  '5h': '5-hour window',
  '7d': 'Weekly window',
  '7d-opus': 'Weekly · Opus',
  '7d-sonnet': 'Weekly · Sonnet',
  overage: 'Extra usage',
  requests: 'Requests / min',
  tokens: 'Tokens / min',
  'input-tokens': 'Input tokens / min',
  'output-tokens': 'Output tokens / min',
  'priority-input-tokens': 'Priority input / min',
  'priority-output-tokens': 'Priority output / min',
};

const STATUS_LABELS = {
  allowed: 'ok',
  allowed_warning: 'near limit',
  rejected: 'limit hit',
};

/* `five_hour` in the representative-claim header names the same window the
   `5h` headers describe. */
function claimKey(claim) {
  return String(claim || '')
    .toLowerCase()
    .replace(/five_hour/g, '5h')
    .replace(/seven_day/g, '7d')
    .replace(/_/g, '-');
}

/* Unified windows send the reset as unix seconds, the per-minute buckets as an
   RFC 3339 timestamp. Either way the page wants one absolute instant. */
function resetInstant(value) {
  if (value == null || value === '') return null;
  const text = String(value).trim();
  if (/^\d+(\.\d+)?$/.test(text)) {
    const n = Number(text);
    const msValue = n < 1e12 ? n * 1000 : n;
    return new Date(msValue).toISOString();
  }
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

/**
 * Turns `anthropic-ratelimit-unified-5h-utilization: 0.19` and
 * `anthropic-ratelimit-input-tokens-remaining: 39000` into one row per window,
 * each with the share used, when it resets, and whether it is the window that
 * is currently binding. Parsed by shape rather than from a fixed list, so a
 * window that did not exist when this was written still shows up.
 */
function parseRateLimits(headers) {
  const rows = new Map();
  let binding = null;
  for (const [key, value] of Object.entries(headers || {})) {
    const name = key.toLowerCase();
    if (!name.startsWith(RATE_LIMIT_PREFIX)) continue;
    const rest = name.slice(RATE_LIMIT_PREFIX.length);
    if (rest === 'unified-representative-claim') {
      binding = claimKey(value);
      continue;
    }
    const lastDash = rest.lastIndexOf('-');
    const field = lastDash === -1 ? rest : rest.slice(lastDash + 1);
    if (!FIELDS.has(field)) continue;
    const resource = lastDash === -1 ? rest : rest.slice(0, lastDash);
    const row = rows.get(resource) || { resource };
    row[field] = value;
    rows.set(resource, row);
  }

  /* The bare `unified-status`/`unified-reset` pair repeats whichever window is
     binding; listed beside the windows themselves it is a duplicate row. */
  const hasWindows = [...rows.keys()].some((r) => r.startsWith('unified-'));
  if (hasWindows) rows.delete('unified');

  const order = (w) => {
    const i = ['5h', '7d', '7d-opus', '7d-sonnet', 'overage'].indexOf(w);
    return i === -1 ? 99 : i;
  };

  return [...rows.values()].map((row) => {
    const window = row.resource.replace(/^unified-/, '');
    const limit = Number(row.limit);
    const remaining = Number(row.remaining);
    const utilization = Number(row.utilization);
    const counted = Number.isFinite(limit) && Number.isFinite(remaining) && limit > 0;
    let used = null;
    if (row.utilization != null && Number.isFinite(utilization)) used = utilization;
    else if (counted) used = (limit - remaining) / limit;

    return {
      resource: row.resource,
      window,
      label: WINDOW_LABELS[window] || window.replace(/-/g, ' '),
      status: row.status || null,
      statusLabel: row.status ? STATUS_LABELS[row.status] || row.status.replace(/_/g, ' ') : null,
      used,
      limit: counted ? limit : null,
      remaining: counted ? remaining : null,
      resetAt: resetInstant(row.reset),
      binding: binding != null && binding === window,
    };
  }).sort((a, b) => order(a.window) - order(b.window));
}

function analyzeNetwork(turn) {
  const timing = turn && turn.timing;
  const headers = (turn && turn.response && turn.response.headers) || {};
  const client = (turn && turn.client) || {};

  const ttfbMs = timing && timing.ttfbMs != null ? timing.ttfbMs : null;
  const durationMs = timing && timing.durationMs != null ? timing.durationMs : null;
  /* Everything after the first byte: the part the model spent generating, as
     opposed to the wait before it began. Mixing the two makes a slow queue look
     like a slow model. */
  const streamMs = ttfbMs != null && durationMs != null ? Math.max(0, durationMs - ttfbMs) : null;

  const outputTokens = Number((turn && turn.response && turn.response.usage && turn.response.usage.output_tokens) || 0);
  /* A response that lands in one burst (buffered upstream, or tiny) leaves a
     stream of a few milliseconds, and dividing by it yields tens of thousands
     of tok/s. Below half a second the rate is not measurable, so it is left out. */
  const tokensPerSecond = streamMs && streamMs >= 500 && outputTokens ? outputTokens / (streamMs / 1000) : null;

  const status = turn && turn.status;
  const error = (turn && turn.response && turn.response.error) || null;

  return {
    recorded: Boolean(timing),
    ttfbMs,
    durationMs,
    streamMs,
    tokensPerSecond,
    bytes: (turn && turn.bytes) || null,
    /* Non-zero means the SDK already failed this request at least once and
       retried without telling anyone. */
    retryCount: client.retryCount != null ? client.retryCount : null,
    status,
    error,
    requestId: headers['request-id'] || null,
    retryAfter: headers['retry-after'] || null,
    rateLimits: parseRateLimits(headers),
  };
}

module.exports = { analyzeNetwork, parseRateLimits };
