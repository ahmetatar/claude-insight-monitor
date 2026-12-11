'use strict';

/* CSS carries the theme for everything drawn by the browser; these are the
   colours only JavaScript can hand to Chart.js and the SVG gauge. They are
   mutated in place rather than rebound, so every render site keeps reading
   the same object after a theme switch. */
const THEME_KEY = 'cmon:theme';

let DARK = document.documentElement.classList.contains('dark');

const PALETTES = {
  dark: {
    ink: '#EEEAF2', dim: '#A3A5C2', edge: '#23274B', panel: '#0E1024', accent: '#E3C07A',
    ember: '#E8907E', signal: '#7FB8FF', warn: '#FF9F5A', danger: '#FF5E6C',
    track: 'rgba(190,200,255,0.10)', grid: 'rgba(227,192,122,0.06)',
  },
  light: {
    ink: '#15162B', dim: '#5C5E78', edge: '#DCD8E2', panel: '#FFFEFB', accent: '#9A7424',
    ember: '#B9573F', signal: '#2F64C8', warn: '#B4621A', danger: '#C2343C',
    track: 'rgba(21,22,43,0.11)', grid: 'rgba(90,70,30,0.07)',
  },
};

const THEME = {};

const SERIES = [
  { key: 'input_tokens', label: 'input', dark: '#8C97AD', light: '#5F6A82', color: '' },
  { key: 'cache_creation_input_tokens', label: 'cache write', dark: '#E8907E', light: '#B9573F', color: '' },
  { key: 'cache_read_input_tokens', label: 'cache read', dark: '#E3C07A', light: '#9A7424', color: '' },
  { key: 'output_tokens', label: 'output', dark: '#F4EFE6', light: '#3A3550', color: '' },
];

/* Everything the model had to read this turn — the three input-side series. */
const CONTEXT_KEYS = ['input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'];

const GROUP_COLORS = { 'System prompt': '', Messages: '', 'Tool definitions': '' };

function applyPalette() {
  Object.assign(THEME, PALETTES[DARK ? 'dark' : 'light']);
  for (const s of SERIES) s.color = DARK ? s.dark : s.light;
  GROUP_COLORS['System prompt'] = SERIES[1].color;
  GROUP_COLORS.Messages = SERIES[0].color;
  GROUP_COLORS['Tool definitions'] = SERIES[2].color;
}

applyPalette();

const MONO = '"JetBrains Mono", ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, monospace';

const state = {
  sessions: [],
  sessionId: null,
  turns: [],
  /* What Claude Code's status line reported for this session; see contextReading. */
  windows: { models: {}, usage: {} },
  turnIndex: -1,
  /* True once the user picks a turn other than the newest one: live turns keep
     streaming in, but the selection stays put instead of jumping to the tail. */
  pinned: false,
  /* A live turn arrived while the inspector was open; show it on close. */
  followPending: false,
  /* sessionId whose delete button is armed — the second click is the one that
     actually deletes, so a stray click can never drop a capture. */
  pendingDelete: null,
  /* Set when a delete came back without a verdict, so the row can say so
     instead of quietly pretending the capture is gone. */
  deleteError: null,
  breakdownOpen: false,
  breakdownFilter: '',
  /* Exact section counts, keyed `sessionId#turnIndex`. Only ever filled by an
     explicit click, because producing one spends the user's quota. */
  measurements: {},
  measuring: null,
  measureError: null,
  /* Time machine: which turn to diff against, and replay results keyed the same
     way as measurements. Replays are never persisted — an experiment is not
     something the session did. */
  diffTarget: null,
  replayChanges: { model: null, tools: 'all', system: 'keep' },
  replays: {},
  replaying: null,
  replayError: null,
  /* Session-wide statistics, fetched separately: facts about the whole session
     rather than things that belong on every turn. */
  tools: null,
  topology: null,
  /* Cards rise in once per session, not on every turn change — clicking
     through the ribbon should feel like turning a dial, not reloading. */
  intro: true,
};

let historyChart = null;

const el = (id) => document.getElementById(id);

/* ----------------------------------------------------------------- icons */

/* Markup for one sprite symbol. Icons are referenced rather than inlined so a
   row rendered a hundred times costs a hundred <use> elements, not a hundred
   copies of the path data. */
function icon(name, cls = '') {
  return `<svg class="ico ${cls}" aria-hidden="true"><use href="#i-${name}" /></svg>`;
}

/* Buttons carry an icon beside their label, so the label lives in a <span> and
   swapping it must not take the icon with it. */
function setLabel(button, text) {
  const span = button.querySelector('span');
  if (span) span.textContent = text;
  else button.textContent = text;
}

function getLabel(button) {
  const span = button.querySelector('span');
  return span ? span.textContent : button.textContent;
}

async function fetchJson(url) {
  const res = await fetch(url);
  return res.json();
}

function relativeTime(iso) {
  if (!iso) return '—';
  const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 5) return 'just now';
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
}

function compactNum(n) {
  if (n == null) return '—';
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(1) + 'M';
  if (n >= 1_000) return (n / 1_000).toFixed(1) + 'K';
  return String(n);
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/* ------------------------------------------------------------ readouts */

/* Big numbers roll from the value last shown to the new one, so a live turn
   arriving reads as the instrument moving rather than the page reloading. The
   last value is keyed by slot, not by element: every render rebuilds the DOM. */
const lastShown = new Map();
const REDUCED_MOTION = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

function countUp(node, key, to, format) {
  if (!node) return;
  const from = lastShown.has(key) ? lastShown.get(key) : 0;
  lastShown.set(key, to);
  if (REDUCED_MOTION || from === to || !Number.isFinite(to)) {
    node.textContent = format(to);
    return;
  }
  const start = performance.now();
  const span = 700;
  const step = (now) => {
    const t = Math.min(1, (now - start) / span);
    const eased = 1 - Math.pow(1 - t, 3);
    node.textContent = format(from + (to - from) * eased);
    if (t < 1 && node.isConnected) requestAnimationFrame(step);
    else node.textContent = format(to);
  };
  requestAnimationFrame(step);
}

/* Animate every `[data-count]` under a root: the cell carries the number and
   names the formatter, so render code stays string templates. */
const FORMATS = {
  compact: (v) => compactNum(Math.round(v)),
  money: (v) => money(v),
  pct0: (v) => `${Math.round(v)}%`,
  pct: (v) => `${v < 10 && v > 0 ? v.toFixed(1) : Math.round(v)}%`,
  ms: (v) => ms(v),
};

function animateCounts(root, prefix) {
  if (!root) return;
  root.querySelectorAll('[data-count]').forEach((node, i) => {
    const to = Number(node.dataset.count);
    const format = FORMATS[node.dataset.fmt] || FORMATS.compact;
    countUp(node, `${prefix}:${node.dataset.key || i}`, to, format);
  });
}

/* A trend line small enough to sit under a number: area, line, and a lit dot
   on the newest point. Purely a shape — the number above it carries the value. */
let sparkSeq = 0;
function sparkline(values, color, { height = 40 } = {}) {
  const clean = values.map((v) => (Number.isFinite(v) ? v : 0));
  if (clean.length < 2) return '';
  const w = 200;
  const h = height;
  const max = Math.max(...clean);
  const min = Math.min(0, ...clean);
  const span = max - min || 1;
  const pts = clean.map((v, i) => [
    (i / (clean.length - 1)) * w,
    h - 4 - ((v - min) / span) * (h - 10),
  ]);
  const line = pts.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`).join('');
  const area = `${line}L${w},${h}L0,${h}Z`;
  const id = `spark-${++sparkSeq}`;
  const [lx, ly] = pts[pts.length - 1];
  return `<svg class="kpi-spark" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" aria-hidden="true">
    <defs><linearGradient id="${id}" x1="0" x2="0" y1="0" y2="1">
      <stop offset="0%" stop-color="${color}" stop-opacity="${DARK ? 0.38 : 0.22}" />
      <stop offset="100%" stop-color="${color}" stop-opacity="0" />
    </linearGradient></defs>
    <path d="${area}" fill="url(#${id})" />
    <path d="${line}" fill="none" stroke="${color}" stroke-width="1.6" vector-effect="non-scaling-stroke"
      style="${DARK ? `filter:drop-shadow(0 0 4px ${color})` : ''}" />
    <circle cx="${lx.toFixed(1)}" cy="${ly.toFixed(1)}" r="2.4" fill="${color}" vector-effect="non-scaling-stroke" />
  </svg>`;
}

/* "resets in 2h 14m · 16:00" from an absolute instant. A capture is read
   later than it was taken, so a reset already behind us says so plainly. */
function untilText(iso) {
  if (!iso) return null;
  const at = new Date(iso);
  const diff = at.getTime() - Date.now();
  const abs = Math.abs(diff);
  const mins = Math.round(abs / 60_000);
  const span =
    mins < 60
      ? `${mins}m`
      : mins < 48 * 60
      ? `${Math.floor(mins / 60)}h ${String(mins % 60).padStart(2, '0')}m`
      : `${Math.floor(mins / 1440)}d ${Math.floor((mins % 1440) / 60)}h`;
  const sameDay = at.toDateString() === new Date().toDateString();
  const clock = at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const when = sameDay
    ? clock
    : abs < 6 * 86_400_000
    ? `${at.toLocaleDateString([], { weekday: 'short' })} ${clock}`
    : at.toLocaleDateString([], { day: 'numeric', month: 'short' });
  return diff > 0 ? `resets in ${span} · ${when}` : `reset ${span} ago · ${when}`;
}

function median(values) {
  const sorted = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  return sorted.length ? sorted[Math.floor(sorted.length / 2)] : null;
}

function usageOf(turn) {
  return (turn && turn.response && turn.response.usage) || {};
}

function callOf(turn) {
  return (turn && turn.call) || null;
}

/* Claude Code multiplexes several conversations onto one session id: the agent
   loop, its subagents, and short background calls with their own far smaller
   context. Charting them on one line produced a sawtooth that read as the
   window collapsing and refilling. The proxy classifies each call from what it
   sends; the fallback covers captures recorded before it did. */
function isSideChain(turn) {
  const call = callOf(turn);
  if (call) return call.group !== 'main';
  if (turn && turn.agentId) return true;
  return (((turn && turn.request && turn.request.tools) || []).length) === 0;
}

/* The main conversation, each turn tagged with its position in the full list so
   the chart can still address turns by their real number. */
function mainChain() {
  return state.turns.map((turn, index) => ({ turn, index })).filter((p) => !isSideChain(p.turn));
}

function contextTokens(turn) {
  const u = usageOf(turn);
  return CONTEXT_KEYS.reduce((sum, k) => sum + Number(u[k] || 0), 0);
}

/* What Claude Code's status line said about this session (src/statusline-bridge.js);
   nothing on the wire carries either figure:
   - models: the context window per model (context_window_size), e.g. 1M.
   - usage: Claude Code's own used_percentage, keyed by the input tokens it was
     computed from. It is measured against the auto-compact window (400K by
     default on 1M models), which is why it reads higher than tokens / window.
   A turn shows Claude Code's percentage when one was reported for its token
   count, else tokens / window, else tokens alone: the UI never guesses a size. */
function bareModel(model) {
  return String(model || '').replace(/\[[^\]]*\]$/, '').trim();
}

function contextLimit(turn) {
  const size = Number(state.windows.models[bareModel(turn && turn.request && turn.request.model)]);
  return Number.isFinite(size) && size > 0 ? size : null;
}

function contextReading(turn) {
  const used = contextTokens(turn);
  const window = contextLimit(turn);
  const reported = state.windows.usage[String(used)];
  if (used && typeof reported === 'number' && Number.isFinite(reported)) {
    return {
      used,
      window,
      pct: reported,
      basis: 'compact',
      // The ring is drawn on the same scale as the number in its middle.
      scale: reported > 0 ? (used * 100) / reported : window,
      format: Number.isInteger(reported) ? FORMATS.pct0 : FORMATS.pct,
    };
  }
  if (window) return { used, window, pct: (used / window) * 100, basis: 'window', scale: window, format: FORMATS.pct };
  return { used, window: null, pct: null, basis: null, scale: null, format: FORMATS.pct };
}

/* --------------------------------------------------------------- data */

async function loadSessions() {
  state.sessions = await fetchJson('/api/sessions');
  renderSessionList();
  if (!state.sessionId && state.sessions.length) {
    selectSession(state.sessions[0].sessionId);
  } else if (!state.sessions.length) {
    renderDetail();
  }
}

/* Tool stats go stale as a live session runs, but they change slowly and cost a
   full re-read of the session to compute — so a burst of turns coalesces into
   one refresh instead of one per turn. */
let toolRefreshTimer = null;
function scheduleToolRefresh(sessionId) {
  clearTimeout(toolRefreshTimer);
  toolRefreshTimer = setTimeout(async () => {
    await loadSessionStats(sessionId);
    if (state.sessionId === sessionId) {
      renderTools();
      renderThreads();
      balanceDash();
    }
  }, 2000);
}

async function loadSessionStats(sessionId) {
  const [tools, topology] = await Promise.all([
    fetchJson(`/api/sessions/${encodeURIComponent(sessionId)}/tools`).catch(() => null),
    fetchJson(`/api/sessions/${encodeURIComponent(sessionId)}/topology`).catch(() => null),
  ]);
  // A failed fetch simply leaves its card hidden.
  state.tools = tools;
  state.topology = topology;
}

async function selectSession(sessionId) {
  state.sessionId = sessionId;
  state.tools = null;
  state.topology = null;
  const [turns, windows] = await Promise.all([
    fetchJson(`/api/sessions/${encodeURIComponent(sessionId)}/turns`),
    fetchJson(`/api/sessions/${encodeURIComponent(sessionId)}/windows`).catch(() => ({})),
  ]);
  state.turns = turns;
  state.windows = windows && windows.models ? windows : { models: {}, usage: {} };
  loadSessionStats(sessionId).then(() => {
    if (state.sessionId === sessionId) {
      renderTools();
      renderThreads();
      balanceDash();
    }
  });
  state.turnIndex = state.turns.length - 1;
  state.pinned = false;
  state.intro = true;
  renderSessionList();
  renderDetail();
}

function selectTurn(i) {
  state.measureError = null;
  state.replayError = null;
  state.diffTarget = null;
  if (i < 0 || i >= state.turns.length) return;
  state.turnIndex = i;
  /* Picking the newest turn is how you get back to following the tail. */
  state.pinned = i !== state.turns.length - 1;
  renderDetail();
}

/* A live turn arrived while the user is pinned to an older one: refresh only the
   parts that describe the session as a whole. The detail panes and the drawer
   belong to the pinned turn and must survive untouched. */
function renderLiveTail() {
  if (!state.turns[state.turnIndex]) return;
  renderRibbon();
  renderKpis();
  renderHistory();
}

/* -------------------------------------------------------- session rail */

async function deleteSession(sessionId) {
  const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE' });

  /* Only a JSON body from the delete route counts as an answer. A bare 404 is
     what the static handler returns for a route it does not know — which is
     exactly what a server running from before this endpoint existed replies —
     and treating that as "already gone" made the row vanish while the capture
     stayed on disk, only to return on the next refresh. */
  const body = await res.json().catch(() => null);
  if (!body || typeof body.deleted !== 'boolean') {
    throw new Error(`DELETE /api/sessions returned ${res.status} with no verdict — is the proxy running the current build?`);
  }

  state.pendingDelete = null;
  state.sessions = state.sessions.filter((s) => s.sessionId !== sessionId);

  if (state.sessionId === sessionId) {
    /* The open session just went away — fall back to the newest survivor. */
    if (state.sessions.length) {
      await selectSession(state.sessions[0].sessionId);
    } else {
      state.sessionId = null;
      state.turns = [];
      state.windows = { models: {}, usage: {} };
      state.turnIndex = -1;
      state.pinned = false;
      renderDetail();
    }
  }
  renderSessionList();
  refreshTurnCount();
}

function renderSessionList() {
  const ul = el('session-list');
  if (!state.sessions.length) {
    ul.innerHTML = `<li class="px-3 py-2 text-[12.5px] leading-relaxed text-ink/75 dark:text-ink-dk/75">
      No sessions yet. Send a prompt through the proxy to see it here.</li>`;
    return;
  }
  ul.innerHTML = '';
  for (const s of state.sessions) {
    const active = s.sessionId === state.sessionId;
    const li = document.createElement('li');
    li.className = 'session-row';
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'session-card';
    card.dataset.active = String(active);
    /* The title Claude Code gave the session says what it was about; the id
       only says which file it is. The id stays, small, for telling two
       untitled sessions apart. */
    const shortId = String(s.sessionId).slice(0, 8);
    card.title = s.sessionId;
    card.innerHTML = `
      <span class="block text-[13px] leading-snug truncate ${
        active ? 'text-ink dark:text-ink-dk font-semibold' : 'text-ink/85 dark:text-ink-dk/85 font-medium'
      }">${escapeHtml(s.title || 'Untitled session')}</span>
      <span class="mt-1.5 flex items-center gap-2 font-mono text-[10.5px] tabular-nums text-dim dark:text-dim-dk">
        <span class="${active ? 'text-accent dark:text-accent-dk' : ''}">${escapeHtml(shortId)}</span>
        <span class="opacity-50">/</span>
        <span>${s.turnCount} turn${s.turnCount === 1 ? '' : 's'}</span>
        <span class="ml-auto">${escapeHtml(relativeTime(s.lastActiveAt))}</span>
      </span>`;
    card.onclick = () => {
      state.pendingDelete = null;
      state.deleteError = null;
      selectSession(s.sessionId);
    };

    const armed = state.pendingDelete === s.sessionId;
    const failed = state.deleteError && state.deleteError.sessionId === s.sessionId;
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'session-del';
    del.dataset.armed = String(armed || failed);
    del.innerHTML = failed
      ? 'failed'
      : armed
        ? `${icon('trash', 'ico-xs')}delete?`
        : icon('trash', 'ico-xs');
    del.title = failed
      ? state.deleteError.message
      : armed
        ? 'Click again to delete this session for good'
        : 'Delete this session';
    del.onclick = (ev) => {
      ev.stopPropagation(); // never let the row-select fire underneath
      if (armed) {
        deleteSession(s.sessionId).catch((err) => {
          console.error(err);
          state.pendingDelete = null;
          state.deleteError = { sessionId: s.sessionId, message: err.message };
          renderSessionList();
        });
      } else {
        state.pendingDelete = s.sessionId;
        renderSessionList();
      }
    };

    li.appendChild(card);
    li.appendChild(del);
    ul.appendChild(li);
  }
}

/* --------------------------------------------------------------- detail */

function renderDetail() {
  const container = el('detail');
  /* The rebuild briefly empties the page; without this the browser clamps
     the scroll to the top and a live turn yanks the reader away. */
  const scrollY = window.scrollY;
  /* The theme switch lives in the ribbon while a session is open; park it
     back in its dock before the ribbon is torn down, or it goes with it. */
  el('theme-dock').appendChild(el('theme-switch'));
  state.followPending = false;
  container.style.minHeight = `${container.offsetHeight}px`;
  container.innerHTML = '';
  closeDrawer(); // its content belongs to the turn being replaced

  if (historyChart) {
    historyChart.destroy();
    historyChart = null;
  }

  const turn = state.turns[state.turnIndex];
  if (!turn) {
    container.style.minHeight = '';
    container.appendChild(el('tpl-empty').content.cloneNode(true));
    return;
  }

  container.appendChild(el('tpl-detail').content.cloneNode(true));
  el('theme-slot').appendChild(el('theme-switch'));
  container.classList.toggle('intro', state.intro);
  state.intro = false;

  renderRibbon();
  renderKpis();
  renderGauge(turn);
  renderStats(turn);
  renderCalls();
  renderCache(turn);
  renderThinking(turn);
  renderNetwork(turn);
  renderHistory();
  renderTrajectory();
  renderBreakdown(turn);
  renderTools();
  renderThreads();
  renderPrompt(turn);
  renderMeasure();
  renderMachine(turn);
  wireExportButtons(turn);
  renderJson(el('json-view'), { request: turn.request, response: turn.response });

  wireCards();
  balanceDash();
  container.style.minHeight = '';
  window.scrollTo(0, scrollY);

  el('json-expand').onclick = () => container.querySelectorAll('.json-view details').forEach((d) => (d.open = true));
  el('json-collapse').onclick = () => container.querySelectorAll('.json-view details').forEach((d, i) => (d.open = i === 0));
}

/* ------------------------------------------------------- card collapsing */

/* On a board of eleven panels, the ones you are not reading are noise. Each
   card's title block is its own collapse control, and which cards are folded
   survives a reload — the layout you arrived at is the layout you keep. */
const COLLAPSE_KEY = 'cmon:collapsed-cards';

function loadCollapsed() {
  try {
    const raw = JSON.parse(localStorage.getItem(COLLAPSE_KEY) || '[]');
    return new Set(Array.isArray(raw) ? raw : []);
  } catch {
    return new Set();
  }
}

const collapsedCards = loadCollapsed();

function saveCollapsed() {
  try {
    localStorage.setItem(COLLAPSE_KEY, JSON.stringify([...collapsedCards]));
  } catch {
    /* private mode, a full quota — the fold state is not worth failing over */
  }
}

function setCardCollapsed(card, collapsed, persist = false) {
  card.dataset.collapsed = String(collapsed);
  const toggle = card.querySelector('.card-toggle');
  if (toggle) toggle.setAttribute('aria-expanded', String(!collapsed));
  if (persist) {
    if (collapsed) collapsedCards.add(card.id);
    else collapsedCards.delete(card.id);
    saveCollapsed();
  }
  /* Chart.js measures its canvas on creation. A chart drawn while its card was
     folded has no size to measure, so it has to be told to look again. */
  if (!collapsed && historyChart && card.contains(historyChart.canvas)) historyChart.resize();
}

/* Cards that share a row on the board. Half of them only exist for some
   sessions — a session with one thread has no Threads card — and a lone card
   next to a hole reads as something failed to load, so it takes the full row
   instead. */
const DASH_PAIRS = [
  ['history-card', 'network-card'],
  ['calls-card', 'threads-card'],
  ['cache-card', 'thinking-card'],
  ['tools-card', 'prompt-card'],
];

function setSpan(card, full) {
  if (!card.dataset.span) {
    card.dataset.span = [...card.classList].find((c) => c.startsWith('col-')) || 'col-12';
  }
  card.classList.remove('col-4', 'col-5', 'col-6', 'col-7', 'col-12');
  card.classList.add(full ? 'col-12' : card.dataset.span);
}

function balanceDash() {
  for (const [aId, bId] of DASH_PAIRS) {
    const a = el(aId);
    const b = el(bId);
    if (!a || !b) continue;
    setSpan(a, b.hidden);
    setSpan(b, a.hidden);
  }
  /* Panel numbers follow what is on screen, so they stay a clean 01…NN
     whichever cards this session has. */
  let n = 0;
  for (const card of document.querySelectorAll('#detail .card')) {
    const toggle = card.querySelector('.card-toggle');
    if (!toggle) continue;
    let idx = toggle.querySelector('.card-idx');
    if (!idx) {
      idx = document.createElement('span');
      idx.className = 'card-idx';
      toggle.insertBefore(idx, toggle.querySelector('h3'));
    }
    idx.textContent = card.hidden ? '' : String(++n).padStart(2, '0');
  }
}

function wireCards() {
  const cards = [...document.querySelectorAll('#detail .card')];
  for (const card of cards) {
    const toggle = card.querySelector('.card-toggle');
    if (!toggle) continue;
    setCardCollapsed(card, collapsedCards.has(card.id));
    toggle.onclick = () => setCardCollapsed(card, card.dataset.collapsed !== 'true', true);
  }

  const all = el('cards-toggle-all');
  if (!all) return;
  const sync = () => {
    const visible = [...document.querySelectorAll('#detail .card')].filter((c) => !c.hidden);
    const anyOpen = visible.some((c) => c.dataset.collapsed !== 'true');
    setLabel(all, anyOpen ? 'Collapse all' : 'Expand all');
    all.querySelector('use').setAttribute('href', anyOpen ? '#i-collapse' : '#i-expand');
    all.title = anyOpen ? 'Collapse every card' : 'Expand every card';
  };
  all.onclick = () => {
    const visible = [...document.querySelectorAll('#detail .card')].filter((c) => !c.hidden);
    const collapse = visible.some((c) => c.dataset.collapsed !== 'true');
    for (const card of visible) setCardCollapsed(card, collapse, true);
    sync();
  };
  sync();
}

/* --------------------------------------------------------- turn ribbon */

function renderRibbon() {
  const ribbon = el('ribbon');
  const max = Math.max(1, ...state.turns.map(contextTokens));

  ribbon.innerHTML = '';
  state.turns.forEach((t, i) => {
    const tokens = contextTokens(t);
    const bar = document.createElement('button');
    bar.type = 'button';
    bar.className = 'ribbon-bar';
    bar.dataset.active = String(i === state.turnIndex);
    bar.dataset.side = String(isSideChain(t));
    if (!tokens) bar.dataset.error = 'true';
    const fill = document.createElement('span');
    fill.className = 'ribbon-fill';
    fill.style.height = `${Math.max(3, (tokens / max) * 34)}px`;
    bar.appendChild(fill);
    const call = callOf(t);
    bar.dataset.kind = call ? call.id : '';
    bar.title = `#${i + 1} · ${compactNum(tokens)} ctx tokens${call ? ` · ${call.label}` : ''}`;
    bar.onclick = () => selectTurn(i);
    ribbon.appendChild(bar);
  });

  const active = ribbon.children[state.turnIndex];
  if (active) active.scrollIntoView({ block: 'nearest', inline: 'nearest' });

  const turn = state.turns[state.turnIndex];
  const time = turn.timestamp ? new Date(turn.timestamp).toLocaleTimeString() : '—';
  el('ribbon-title').innerHTML = `Turn <span class="text-accent dark:text-accent-dk">${state.turnIndex + 1}</span><span class="text-dim dark:text-dim-dk font-normal"> / ${state.turns.length}</span>`;
  const session = state.sessions.find((s) => s.sessionId === state.sessionId);
  el('ribbon-session').textContent = (session && session.title) || 'Turns';
  const follow = el('turn-follow');
  follow.hidden = !state.pinned;
  follow.onclick = () => selectTurn(state.turns.length - 1);
  const call = callOf(turn);
  el('ribbon-meta').textContent = [
    time,
    turn.request?.model || 'unknown model',
    call ? call.label : null,
    turn.status && turn.status >= 400 ? `HTTP ${turn.status}` : null,
  ]
    .filter(Boolean)
    .join(' · ');

  const prev = el('turn-prev');
  const next = el('turn-next');
  prev.disabled = state.turnIndex <= 0;
  next.disabled = state.turnIndex >= state.turns.length - 1;
  prev.onclick = () => selectTurn(state.turnIndex - 1);
  next.onclick = () => selectTurn(state.turnIndex + 1);
}

/* --------------------------------------------------------- context gauge */

const GAUGE_R = 78;
const GAUGE_C = 2 * Math.PI * GAUGE_R;

function renderGauge(turn) {
  const svg = el('gauge');
  const usage = usageOf(turn);
  const reading = contextReading(turn);
  const { used } = reading;
  const limit = reading.scale;

  const ns = 'http://www.w3.org/2000/svg';
  const make = (name, attrs) => {
    const node = document.createElementNS(ns, name);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
    return node;
  };
  svg.innerHTML = `<defs>
    <filter id="gauge-glow" x="-30%" y="-30%" width="160%" height="160%">
      <feGaussianBlur stdDeviation="${DARK ? 3.2 : 1.2}" result="b" />
      <feMerge><feMergeNode in="b" /><feMergeNode in="SourceGraphic" /></feMerge>
    </filter>
  </defs>`;

  /* A bezel of ticks, one per 2% of the window, every tenth one longer: the
     dial can be read by eye without the number in the middle. */
  const ticks = make('g', {});
  for (let i = 0; i < 50; i++) {
    const angle = (i / 50) * Math.PI * 2;
    const major = i % 5 === 0;
    const r1 = major ? 90 : 92.5;
    const r2 = 96;
    const lit = limit ? i / 50 < used / limit : false;
    ticks.appendChild(
      make('line', {
        x1: 100 + r1 * Math.cos(angle),
        y1: 100 + r1 * Math.sin(angle),
        x2: 100 + r2 * Math.cos(angle),
        y2: 100 + r2 * Math.sin(angle),
        stroke: lit ? THEME.accent : THEME.dim,
        'stroke-opacity': lit ? 0.9 : major ? 0.45 : 0.22,
        'stroke-width': major ? 1.4 : 1,
        'stroke-linecap': 'round',
      })
    );
  }
  svg.appendChild(ticks);

  svg.appendChild(make('circle', { cx: 100, cy: 100, r: GAUGE_R, fill: 'none', stroke: THEME.track, 'stroke-width': 12 }));
  svg.appendChild(make('circle', { cx: 100, cy: 100, r: GAUGE_R - 12, fill: 'none', stroke: THEME.track, 'stroke-width': 1, 'stroke-dasharray': '2 4' }));

  let offset = 0;
  for (const s of CONTEXT_KEYS.map((k) => SERIES.find((x) => x.key === k))) {
    const value = Number(usage[s.key] || 0);
    if (!value || !limit) continue;
    const frac = Math.min(1, value / limit);
    const len = frac * GAUGE_C;
    const arc = make('circle', {
      cx: 100,
      cy: 100,
      r: GAUGE_R,
      fill: 'none',
      stroke: s.color,
      'stroke-width': 12,
      'stroke-linecap': 'round',
      'stroke-dasharray': `${Math.max(0, len - 2)} ${GAUGE_C}`,
      'stroke-dashoffset': -offset,
      filter: 'url(#gauge-glow)',
    });
    arc.innerHTML = `<title>${escapeHtml(s.label)}: ${compactNum(value)}</title>`;
    svg.appendChild(arc);
    offset += len;
  }

  const pctNode = el('gauge-pct');
  const shown = used && reading.pct != null;
  pctNode.classList.toggle('is-empty', !shown);
  if (shown) countUp(pctNode, 'gauge', reading.pct, reading.format);
  else pctNode.textContent = '—';
  const window = reading.window;
  el('gauge-cap').textContent =
    reading.basis === 'compact'
      ? `${compactNum(used)}${window ? ` · ${FORMATS.pct((used / window) * 100)} of ${compactNum(window)}` : ''}`
      : window
        ? `${compactNum(used)} / ${compactNum(window)}`
        : `${compactNum(used)} tokens`;
  const model = turn.request?.model || 'unknown model';
  el('context-sub').textContent =
    reading.basis === 'compact'
      ? `${model} · % of Claude Code's auto-compact window${window ? ` · ${compactNum(window)} window` : ''}`
      : window
        ? `${model} · % of the ${compactNum(window)} window`
        : `${model} · window not reported`;
}

/* ------------------------------------------------------------ stat tiles */

function renderStats(turn) {
  const usage = usageOf(turn);
  const root = el('usage-stats');
  root.innerHTML = SERIES.map((s) => {
    const v = usage[s.key];
    return `
      <div class="usage-cell min-w-0" style="--c:${s.color}">
        <dt class="flex items-center gap-2 font-mono text-[11px] uppercase tracking-[0.14em] text-dim dark:text-dim-dk">
          <span class="truncate">${escapeHtml(s.label)}</span>
        </dt>
        <dd class="m-0 mt-3 text-[34px] font-semibold tracking-[-0.04em] tabular-nums leading-none num ${
          v == null ? 'is-empty' : ''
        }" ${v == null ? '' : `data-count="${Number(v)}" data-key="${s.key}"`}>${v == null ? '—' : compactNum(v)}</dd>
      </div>`;
  }).join('');
  animateCounts(root, 'usage');
}

/* ----------------------------------------------------------------- tools */

/* Tool definitions render at the front of the prompt, so every one of them is
   re-sent on every turn of the session whether the model calls it or not. That
   makes an unused tool a fixed line item rather than a harmless extra. */
function renderTools() {
  const card = el('tools-card');
  const data = state.tools;
  if (!data || !data.tools.length) {
    card.hidden = true;
    return;
  }
  card.hidden = false;

  const { totals } = data;
  el('tools-sub').textContent = `${data.tools.length} tools · ${compactNum(totals.definitionTokens)} tokens of definitions`;

  const max = Math.max(1, ...data.tools.map((t) => t.definitionTokens));
  el('tools-rows').innerHTML = data.tools
    .map((tool) => {
      const unused = tool.calls === 0;
      return `
      <div class="stat-row" ${unused ? 'style="opacity:.55"' : ''}>
        <div class="min-w-0 flex items-center gap-2.5">
          <span class="font-mono text-[12px] truncate" title="${escapeHtml(tool.name)}">${escapeHtml(tool.name)}</span>
          ${
            unused
              ? '<span class="font-mono text-[11.5px] uppercase tracking-[0.1em] text-dim dark:text-dim-dk shrink-0">never called</span>'
              : `<span class="font-mono text-[11.5px] tabular-nums shrink-0" style="color:var(--signal)">×${tool.calls}</span>`
          }
        </div>
        <div class="font-mono text-[12px] tabular-nums text-right shrink-0">
          ${compactNum(tool.definitionTokens)}
          ${tool.resultTokens ? `<span class="text-dim dark:text-dim-dk">· ${compactNum(tool.resultTokens)} back</span>` : ''}
        </div>
        <div class="stat-share"><span style="width:${((tool.definitionTokens / max) * 100).toFixed(1)}%;background:${
          unused ? 'color-mix(in srgb, var(--dim) 55%, transparent)' : 'var(--signal)'
        }"></span></div>
      </div>`;
    })
    .join('');

  const share = totals.definitionTokens > 0 ? totals.unusedTokens / totals.definitionTokens : 0;
  const lines = [
    `${totals.unusedCount} of ${data.tools.length} tools were never called — ${compactNum(
      totals.unusedTokens
    )} tokens (${Math.round(share * 100)}% of the definitions) re-sent on every turn`,
  ];
  if (totals.promptCost > 0) {
    lines.push(
      `definitions account for ≈${money(totals.attributedCost)} of the ${money(
        totals.promptCost
      )} this session spent on prompts`
    );
  }
  if (totals.resultTokens) lines.push(`${compactNum(totals.resultTokens)} tokens came back as tool results`);
  lines.push(
    data.churn.length
      ? `the tool list changed on ${data.churn.length} turn${
          data.churn.length === 1 ? '' : 's'
        } — each change invalidates the whole cache`
      : 'the tool list never changed, so it stayed cacheable all session'
  );

  el('tools-foot').innerHTML = lines
    .map((line) => `<div class="foot-line">${line}</div>`)
    .join('');
}

/* --------------------------------------------------------- system prompt */

/* "System prompt: 3.6K tokens" is a number you can do nothing with. Each section
   is there because something is switched on, so sizing them separately turns the
   number into a decision about what to turn off. */
function renderPrompt(turn) {
  const card = el('prompt-card');
  const prompt = turn.prompt;
  if (!prompt || !prompt.sections.length) {
    card.hidden = true;
    return;
  }
  card.hidden = false;

  el('prompt-sub').textContent = `${compactNum(prompt.systemTokens)} tokens · ${prompt.sections.length} sections${
    prompt.reminderTokens ? ` · ${compactNum(prompt.reminderTokens)} in reminders` : ''
  }`;

  const ranked = [...prompt.sections].sort((a, b) => b.tokens - a.tokens);
  el('prompt-sections').innerHTML = ranked
    .map(
      (section) => `
      <div class="stat-row">
        <div class="min-w-0 flex items-center gap-2.5">
          <span class="text-[13.5px] font-semibold tracking-tight truncate">${escapeHtml(section.label)}</span>
          ${
            section.state
              ? `<span class="font-mono text-[11.5px] uppercase tracking-[0.1em]" style="color:var(--warn)">${section.state}</span>`
              : ''
          }
        </div>
        <div class="font-mono text-[12px] tabular-nums text-right shrink-0">
          ${compactNum(section.tokens)}
          <span class="text-dim dark:text-dim-dk">· ${Math.round(section.share * 100)}%</span>
        </div>
        <div class="stat-share"><span style="width:${(section.share * 100).toFixed(1)}%;background:var(--accent)"></span></div>
      </div>`
    )
    .join('');

  const wrap = el('prompt-reminders-wrap');
  if (!prompt.reminders.length) {
    wrap.hidden = true;
  } else {
    wrap.hidden = false;
    el('prompt-reminders').innerHTML = prompt.reminders
      .map(
        (reminder) => `
        <div class="stat-row">
          <div class="min-w-0 flex items-center gap-2.5">
            <span class="font-mono text-[11.5px] truncate">${escapeHtml(reminder.kind)}</span>
            ${reminder.count > 1 ? `<span class="font-mono text-[11.5px] text-dim dark:text-dim-dk tabular-nums">×${reminder.count}</span>` : ''}
          </div>
          <div class="font-mono text-[12px] tabular-nums text-right shrink-0">${compactNum(reminder.tokens)}</div>
        </div>`
      )
      .join('');
  }

  renderPromptChanges();
}

/* A prompt that changes mid-session changes behaviour and invalidates the cache
   from that point on, and it does both silently. */
function renderPromptChanges() {
  const changes = state.turns
    .map((turn, index) => ({ turn, index, changed: (turn.prompt && turn.prompt.changed) || [] }))
    .filter((x) => x.changed.length)
    .filter((x) => {
      const call = callOf(x.turn);
      return !call || call.group === 'main' || call.group === 'subagent';
    });

  const foot = el('prompt-foot');
  if (!changes.length) {
    foot.innerHTML =
      '<div class="foot-line">unchanged across every turn of this session</div>';
    return;
  }

  const chips = changes
    .slice(-14)
    .map(
      (x) =>
        `<button type="button" class="ghost-btn tabular-nums" data-turn="${x.index}" title="${escapeHtml(
          x.changed.map((c) => `${c.label} ${c.state}`).join(' · ')
        )}">#${x.index + 1}</button>`
    )
    .join('');

  foot.innerHTML = `
    <div class="flex flex-col gap-3">
      <div class="foot-line">the system prompt changed on ${
        changes.length
      } turn${changes.length === 1 ? '' : 's'} — each one also ends the cached prefix there</div>
      <div class="flex flex-wrap gap-2">${chips}</div>
    </div>`;

  foot.querySelectorAll('[data-turn]').forEach((button) => {
    button.onclick = () => selectTurn(Number(button.dataset.turn));
  });
}

/* --------------------------------------------------------------- threads */

/* A subagent is a whole conversation of its own — its own window, its own tool
   set, its own bill — that exists to hand a few hundred tokens back to the
   conversation that spawned it. Turn by turn that is invisible. */
function renderThreads() {
  const card = el('threads-card');
  const data = state.topology;
  /* A session with one thread is just a conversation; the card would be a
     one-row restatement of everything else on the page. */
  if (!data || data.threads.length < 2) {
    card.hidden = true;
    return;
  }
  card.hidden = false;

  const { totals } = data;
  el('threads-sub').textContent = `${totals.threads} threads · ${totals.subagents} subagent${
    totals.subagents === 1 ? '' : 's'
  }`;

  const max = Math.max(1, ...data.threads.map((t) => t.billedTokens));
  el('threads-rows').innerHTML = data.threads
    .map((thread) => {
      // Show the id whole and let the cell truncate it — a fixed slice cuts
      // exactly where agent ids differ from each other.
      const label = thread.kind === 'conversation' ? 'the conversation' : `subagent ${thread.id}`;
      const spawn = thread.spawn
        ? `spawned by ${escapeHtml(thread.spawn.toolName)} at turn #${thread.spawn.turnIndex + 1}${
            thread.spawn.reportTokens != null ? ` · reported back ${compactNum(thread.spawn.reportTokens)} tokens` : ''
          }`
        : thread.kind === 'subagent'
        ? 'no spawning call found before it started'
        : `${thread.toolCount} tools · peak ${compactNum(thread.peakContextTokens)} context tokens`;

      return `
      <button type="button" class="stat-row text-left w-full" data-turn="${thread.firstTurnIndex}">
        <div class="min-w-0 flex items-center gap-2.5">
          <span class="dot" style="background:${
            thread.kind === 'subagent' ? 'var(--signal)' : 'var(--accent)'
          }"></span>
          <span class="text-[13.5px] font-semibold tracking-tight truncate">${escapeHtml(label)}</span>
          <span class="font-mono text-[11.5px] text-dim dark:text-dim-dk tabular-nums shrink-0">${thread.turns} turn${
            thread.turns === 1 ? '' : 's'
          }</span>
        </div>
        <div class="font-mono text-[12px] tabular-nums text-right shrink-0">${money(thread.cost)}</div>
        <div class="font-mono text-[11.5px] text-dim dark:text-dim-dk truncate">${spawn}</div>
        <div class="font-mono text-[11.5px] text-dim dark:text-dim-dk tabular-nums text-right shrink-0">${compactNum(
          thread.billedTokens
        )} in · ${compactNum(thread.outputTokens)} out</div>
        <div class="stat-share"><span style="width:${((thread.billedTokens / max) * 100).toFixed(1)}%;background:${
          thread.kind === 'subagent' ? 'var(--signal)' : 'var(--accent)'
        }"></span></div>
      </button>`;
    })
    .join('');

  el('threads-rows')
    .querySelectorAll('[data-turn]')
    .forEach((button) => {
      button.onclick = () => selectTurn(Number(button.dataset.turn));
    });

  const lines = [];
  if (totals.subagents) {
    const ratio = totals.reportedTokens > 0 ? Math.round(totals.subagentBilledTokens / totals.reportedTokens) : null;
    lines.push(
      `subagents spent ${compactNum(totals.subagentBilledTokens)} tokens (${money(totals.subagentCost)}, ${
        totals.totalCost > 0 ? Math.round((totals.subagentCost / totals.totalCost) * 100) : 0
      }% of the session) to report back ${compactNum(totals.reportedTokens)}${
        ratio ? ` — ${ratio}× what the conversation ever saw` : ''
      }`
    );
  }
  lines.push('which call spawned which thread is inferred from ordering, not stated on the wire');
  el('threads-foot').innerHTML = lines
    .map((line) => `<div class="foot-line">${line}</div>`)
    .join('');
}

/* ---------------------------------------------------------- time machine */

/* Every other card measures what happened. This one compares two turns you
   choose, and re-sends one with something changed — the only way to answer a
   question a capture cannot, like whether the 58 never-called tools mattered. */

function replayKey(index) {
  return `${state.sessionId}#${index}`;
}

function renderMachine(turn) {
  const card = el('machine-card');
  if (!turn || !turn.request) {
    card.hidden = true;
    return;
  }
  card.hidden = false;

  el('machine-sub').textContent = `turn ${state.turnIndex + 1} of ${state.turns.length}`;
  renderDiffControls();
  renderReplayControls(turn);
}

/* ---- compare ---- */

function renderDiffControls() {
  const select = el('diff-target');
  const current = state.turns[state.turnIndex];
  const chainKind = callOf(current) ? callOf(current).id : null;

  /* Only turns of the same kind are worth diffing: a security check against an
     agent turn is two unrelated prompts, and the diff would be the whole body. */
  const candidates = state.turns
    .map((t, index) => ({ t, index }))
    .filter(({ t, index }) => index !== state.turnIndex && (!chainKind || (callOf(t) && callOf(t).id === chainKind)));

  if (!candidates.length) {
    select.innerHTML = '<option value="">nothing comparable in this session</option>';
    select.disabled = true;
    el('diff-result').hidden = true;
    el('diff-status').textContent = '';
    return;
  }
  select.disabled = false;

  const earlier = candidates.filter((c) => c.index < state.turnIndex);
  const fallback = earlier.length ? earlier[0].index : candidates[0].index;
  const chosen = state.diffTarget != null && candidates.some((c) => c.index === state.diffTarget) ? state.diffTarget : fallback;

  select.innerHTML = candidates
    .map(
      ({ index }) =>
        `<option value="${index}"${index === chosen ? ' selected' : ''}>turn #${index + 1}${
          index === fallback ? ' — first of this kind' : ''
        }</option>`
    )
    .join('');
  select.onchange = () => {
    state.diffTarget = Number(select.value);
    loadDiff();
  };

  state.diffTarget = chosen;
  loadDiff();
}

async function loadDiff() {
  const a = state.diffTarget;
  const b = state.turnIndex;
  const status = el('diff-status');
  const panel = el('diff-result');
  if (a == null || a === b) {
    panel.hidden = true;
    return;
  }

  status.textContent = 'comparing…';
  try {
    const diff = await fetchJson(
      `/api/sessions/${encodeURIComponent(state.sessionId)}/diff?a=${a}&b=${b}`
    );
    // The selection can move while a fetch is in flight.
    if (state.diffTarget !== a || state.turnIndex !== b) return;
    status.textContent = `#${a + 1} → #${b + 1}`;
    renderDiff(diff, a, b);
  } catch (err) {
    status.textContent = err.message;
    panel.hidden = true;
  }
}

function delta(before, after) {
  const change = after - before;
  const sign = change > 0 ? '+' : change < 0 ? '−' : '';
  return `${compactNum(before)} → ${compactNum(after)}${change ? ` (${sign}${compactNum(Math.abs(change))})` : ''}`;
}

function renderDiff(diff, a, b) {
  const panel = el('diff-result');
  if (!diff) {
    panel.hidden = true;
    return;
  }
  panel.hidden = false;

  const rows = [];

  const m = diff.messages;
  const messageNotes = [];
  if (m.appended) messageNotes.push(`${m.appended} appended (+${compactNum(m.appendedTokens)})`);
  if (m.dropped) messageNotes.push(`${m.dropped} dropped (−${compactNum(m.droppedTokens)})`);
  if (m.edited.length) messageNotes.push(`${m.edited.length} edited in place`);
  messageNotes.push(`${m.common} shared from the start`);
  rows.push(['messages', delta(m.tokensBefore, m.tokensAfter), messageNotes.join(' · ')]);

  const t = diff.tools;
  const toolNotes = [];
  if (t.added.length) toolNotes.push(`added ${t.added.map((x) => x.key).join(', ')}`);
  if (t.removed.length) toolNotes.push(`removed ${t.removed.map((x) => x.key).join(', ')}`);
  if (t.changed.length) toolNotes.push(`${t.changed.length} definitions rewritten`);
  rows.push([
    'tool definitions',
    delta(t.tokensBefore, t.tokensAfter),
    toolNotes.length ? toolNotes.join(' · ') : `unchanged, ${t.countAfter} tools`,
  ]);

  const sys = diff.system;
  const sysNotes = [];
  if (sys.added.length) sysNotes.push(`added ${sys.added.map((x) => x.key).join(', ')}`);
  if (sys.removed.length) sysNotes.push(`removed ${sys.removed.map((x) => x.key).join(', ')}`);
  if (sys.changed.length) sysNotes.push(`rewritten: ${sys.changed.map((x) => x.key).join(', ')}`);
  rows.push(['system prompt', delta(sys.tokensBefore, sys.tokensAfter), sysNotes.length ? sysNotes.join(' · ') : 'unchanged']);

  if (diff.models.before !== diff.models.after) {
    rows.push(['model', `${escapeHtml(diff.models.before || '—')} → ${escapeHtml(diff.models.after || '—')}`, 'a model switch invalidates the cache outright']);
  }

  panel.innerHTML = rows
    .map(
      ([label, value, note]) => `
      <div class="stat-row">
        <div class="min-w-0 font-mono text-[12px] truncate">${escapeHtml(label)}</div>
        <div class="font-mono text-[12px] tabular-nums text-right shrink-0">${value}</div>
        <div class="font-mono text-[11.5px] text-dim dark:text-dim-dk truncate" title="${escapeHtml(note)}">${escapeHtml(note)}</div>
      </div>`
    )
    .join('');
}

/* ---- replay ---- */

function renderReplayControls(turn) {
  const modelSelect = el('replay-model');
  /* Offer the models this session actually used rather than a hardcoded list —
     it stays right as models come and go. */
  const models = [...new Set(state.turns.map((t) => t.request && t.request.model).filter(Boolean))];
  const chosen = state.replayChanges.model || '';
  modelSelect.innerHTML = [
    `<option value=""${chosen ? '' : ' selected'}>as captured (${escapeHtml(turn.request.model || '—')})</option>`,
    ...models
      .filter((model) => model !== turn.request.model)
      .map((model) => `<option value="${escapeHtml(model)}"${chosen === model ? ' selected' : ''}>${escapeHtml(model)}</option>`),
  ].join('');

  el('replay-tools').value = state.replayChanges.tools || 'all';
  el('replay-system').value = state.replayChanges.system || 'keep';

  for (const [id, field] of [
    ['replay-model', 'model'],
    ['replay-tools', 'tools'],
    ['replay-system', 'system'],
  ]) {
    el(id).onchange = () => {
      state.replayChanges = { ...state.replayChanges, [field]: el(id).value || null };
    };
  }

  const key = replayKey(state.turnIndex);
  const busy = state.replaying === key;
  const button = el('replay-btn');
  button.disabled = busy;
  setLabel(button, busy ? 'replaying…' : 'Replay');
  button.onclick = () => replayCurrentTurn();

  el('replay-note').textContent =
    'sends one real request and spends quota · output capped at 4K tokens · the reply is not recorded';

  renderReplayResult();
}

async function replayCurrentTurn() {
  const key = replayKey(state.turnIndex);
  if (state.replaying) return;
  state.replaying = key;
  state.replayError = null;
  renderReplayControls(state.turns[state.turnIndex]);

  try {
    const response = await fetch(
      `/api/sessions/${encodeURIComponent(state.sessionId)}/turns/${state.turnIndex}/replay`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(state.replayChanges),
      }
    );
    const body = await response.json();
    if (!response.ok) throw new Error(body.message || body.error || `HTTP ${response.status}`);
    state.replays[key] = body;
  } catch (err) {
    state.replayError = err.message;
  } finally {
    state.replaying = null;
    renderReplayControls(state.turns[state.turnIndex]);
  }
}

function replaySide(side) {
  const usage = side.usage || {};
  const billed =
    Number(usage.input_tokens || 0) +
    Number(usage.cache_read_input_tokens || 0) +
    Number(usage.cache_creation_input_tokens || 0);
  return {
    model: side.model || '—',
    tools: side.toolCount ? `${side.toolCount}` : 'none',
    prompt: compactNum(side.promptTokensEstimate),
    billed: billed ? compactNum(billed) : '—',
    output: usage.output_tokens != null ? compactNum(usage.output_tokens) : '—',
    cost: side.cost ? money(side.cost.actual) : '—',
    stop: side.stopReason || '—',
    calls: side.toolCalls.length ? side.toolCalls.join(', ') : 'none',
  };
}

function renderReplayResult() {
  const panel = el('replay-result');
  if (state.replayError) {
    panel.hidden = false;
    panel.innerHTML = `<div class="font-mono text-[11.5px]" style="color:var(--danger)">${escapeHtml(state.replayError)}</div>`;
    return;
  }

  const result = state.replays[replayKey(state.turnIndex)];
  if (!result) {
    panel.hidden = true;
    return;
  }
  panel.hidden = false;

  const original = replaySide(result.original);
  const replay = replaySide(result.replay);
  const rows = [
    ['model', original.model, replay.model],
    ['tools sent', original.tools, replay.tools],
    ['prompt (est)', original.prompt, replay.prompt],
    ['billed in', original.billed, replay.billed],
    ['output', original.output, replay.output],
    ['cost', original.cost, replay.cost],
    ['stop reason', original.stop, replay.stop],
    ['tools called', original.calls, replay.calls],
  ];

  panel.innerHTML = `
    <div class="compare-grid">
      <div class="head">&nbsp;</div><div class="head">as captured</div><div class="head">replayed</div>
      ${rows
        .map(
          ([label, a, b]) => `
        <div class="font-mono text-[11.5px] text-dim dark:text-dim-dk truncate">${escapeHtml(label)}</div>
        <div class="font-mono text-[12px] tabular-nums truncate" title="${escapeHtml(String(a))}">${escapeHtml(String(a))}</div>
        <div class="font-mono text-[12px] tabular-nums truncate" title="${escapeHtml(String(b))}">${escapeHtml(String(b))}</div>`
        )
        .join('')}
    </div>
    ${
      result.replay.text
        ? `<div class="mt-7">
            <div class="label-eyebrow mb-3">What it said this time</div>
            <div class="font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap max-h-[260px] overflow-auto scroll-pad">${escapeHtml(
              result.replay.text
            )}</div>
          </div>`
        : ''
    }`;
}

/* ---- export ---- */

/* The captured request as something you can run: the fastest way from "this turn
   went wrong" to a reproduction outside the harness. */
function requestAsCurl(turn) {
  const headers = [
    `-H 'content-type: application/json'`,
    `-H 'anthropic-version: 2023-06-01'`,
    `-H "x-api-key: $ANTHROPIC_API_KEY"`,
  ];
  const beta = turn.request && turn.request.anthropicBeta;
  if (beta) headers.push(`-H 'anthropic-beta: ${beta}'`);

  return [
    `curl https://api.anthropic.com/v1/messages \\`,
    ...headers.map((h) => `  ${h} \\`),
    `  -d @- <<'JSON'`,
    JSON.stringify(requestBodyOf(turn), null, 2),
    `JSON`,
  ].join('\n');
}

/* Only the fields that are part of a request: the capture also carries the
   parsed beta list and the headers we kept, which the API would reject. */
function requestBodyOf(turn) {
  const source = turn.request || {};
  const body = {};
  for (const field of [
    'model',
    'max_tokens',
    'system',
    'tools',
    'messages',
    'thinking',
    'output_config',
    'tool_choice',
    'stop_sequences',
    'metadata',
    'temperature',
    'top_p',
    'top_k',
  ]) {
    if (source[field] != null) body[field] = source[field];
  }
  return body;
}

function wireExportButtons(turn) {
  const copy = async (button, text) => {
    const original = getLabel(button);
    try {
      await navigator.clipboard.writeText(text);
      setLabel(button, 'Copied');
    } catch {
      setLabel(button, 'Failed');
    }
    setTimeout(() => setLabel(button, original), 1400);
  };
  el('copy-curl').onclick = (e) => copy(e.currentTarget, requestAsCurl(turn));
  el('copy-request').onclick = (e) => copy(e.currentTarget, JSON.stringify(requestBodyOf(turn), null, 2));
}

/* --------------------------------------------------------- exact counting */

/* Every token figure in the breakdown is `chars / 4`, because the API reports
   usage in aggregate and never per section. count_tokens will answer exactly,
   for a price — so this only ever runs when asked. */
function measureKey(index) {
  return `${state.sessionId}#${index}`;
}

function renderMeasure() {
  const button = el('measure-btn');
  const panel = el('measure-result');
  if (!button || !panel) return;

  const key = measureKey(state.turnIndex);
  const result = state.measurements[key];
  const busy = state.measuring === key;

  button.disabled = busy;
  setLabel(button, busy ? 'measuring…' : result ? 'measured' : 'Measure exactly');
  button.onclick = () => measureCurrentTurn();

  if (state.measureError) {
    panel.hidden = false;
    panel.innerHTML = `<div class="font-mono text-[11.5px]" style="color:var(--danger)">${escapeHtml(state.measureError)}</div>`;
    return;
  }
  if (!result) {
    panel.hidden = true;
    return;
  }
  panel.hidden = false;

  const rows = [
    ['system prompt', result.estimated.system, result.exact.system],
    ['messages', result.estimated.messages, result.exact.messages],
    ['tool definitions', result.estimated.tools, result.exact.tools],
    ['request overhead', null, result.exact.baseline],
    ['total', result.estimated.total, result.exact.total],
  ];

  const off = result.ratio != null ? Math.round((result.ratio - 1) * 100) : null;
  panel.innerHTML = `
    <div class="label-eyebrow mb-4">Measured with count_tokens</div>
    <div class="flex flex-col">
      ${rows
        .map(
          ([label, estimated, exact]) => `
        <div class="stat-row">
          <div class="min-w-0 font-mono text-[12px] truncate">${escapeHtml(label)}</div>
          <div class="font-mono text-[12px] tabular-nums text-right shrink-0">
            ${compactNum(exact)}
            ${estimated != null ? `<span class="text-dim dark:text-dim-dk">· est ${compactNum(estimated)}</span>` : ''}
          </div>
        </div>`
        )
        .join('')}
    </div>
    <div class="mt-5 font-mono text-[12.5px] leading-relaxed text-ink/75 dark:text-ink-dk/75">
      ${
        off == null
          ? ''
          : `the chars/4 estimate was ${off === 0 ? 'exact' : `${off > 0 ? 'under' : 'over'} by ${Math.abs(off)}%`} on this request · ${result.charsPerToken.toFixed(
              2
            )} chars per token${result.cached ? ' · cached' : ` · ${result.calls} count_tokens calls`}
    </div>`
      }`;
}

async function measureCurrentTurn() {
  const key = measureKey(state.turnIndex);
  if (state.measurements[key] || state.measuring) return;
  state.measuring = key;
  state.measureError = null;
  renderMeasure();

  try {
    const response = await fetch(
      `/api/sessions/${encodeURIComponent(state.sessionId)}/turns/${state.turnIndex}/count`,
      { method: 'POST' }
    );
    const body = await response.json();
    if (!response.ok) throw new Error(body.message || body.error || `HTTP ${response.status}`);
    state.measurements[key] = body;
  } catch (err) {
    state.measureError = err.message;
  } finally {
    state.measuring = null;
    renderMeasure();
  }
}

/* --------------------------------------------------------------- network */

function ms(value) {
  if (value == null) return '—';
  if (value < 1000) return `${Math.round(value)}ms`;
  return `${(value / 1000).toFixed(value < 10_000 ? 2 : 1)}s`;
}

function bytes(value) {
  if (value == null) return '—';
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / 1024 / 1024).toFixed(1)} MB`;
}

/* Latency splits in two and the halves mean different things: the wait before
   the first byte is queueing and prompt processing, everything after it is
   generation. Averaged together, a slow queue reads as a slow model. */
function renderNetwork(turn) {
  const card = el('network-card');
  const net = turn.network;
  if (!net || !net.recorded) {
    card.hidden = true;
    return;
  }
  card.hidden = false;

  /* The request id is only useful when quoting a turn to support, so it rides
     along as a tooltip instead of taking the card's subtitle. */
  const sub = el('network-sub');
  sub.textContent = [
    net.status ? `HTTP ${net.status}` : null,
    net.retryCount ? `after ${net.retryCount} SDK retr${net.retryCount === 1 ? 'y' : 'ies'}` : 'first attempt',
  ]
    .filter(Boolean)
    .join(' · ');
  sub.title = net.requestId ? `request id ${net.requestId}` : '';

  /* Each figure is read against the session's median: "4.1s to first byte"
     means nothing until you know the usual is 1.2s. */
  const measured = state.turns.filter((t) => t.network && t.network.recorded).map((t) => t.network);
  const medTtfb = median(measured.map((n) => n.ttfbMs));
  const medRate = median(measured.map((n) => n.tokensPerSecond).filter(Boolean));
  const versus = (value, typical) => {
    if (value == null || !typical || measured.length < 3) return null;
    const ratio = value / typical;
    if (ratio > 1.15) return `${ratio.toFixed(1)}× session median`;
    if (ratio < 0.87) return `${(1 / ratio).toFixed(1)}× faster than median`;
    return 'about the session median';
  };

  const cells = [
    ['first byte', net.ttfbMs, 'ms', versus(net.ttfbMs, medTtfb) || 'queue + prompt processing'],
    [
      'generating',
      net.streamMs,
      'ms',
      net.tokensPerSecond
        ? `${net.tokensPerSecond.toFixed(1)} tok/s${medRate && measured.length >= 3 ? ` · median ${medRate.toFixed(0)}` : ''}`
        : null,
    ],
    ['total', net.durationMs, 'ms', null],
    ['sent', net.bytes ? net.bytes.request : null, 'bytes', net.bytes ? `${bytes(net.bytes.response)} back` : null],
  ];
  const root = el('network-stats');
  root.innerHTML = cells
    .map(
      ([label, value, unit, sub]) => `
      <div class="min-w-0">
        <dt class="font-mono text-[11px] uppercase tracking-[0.14em] text-dim dark:text-dim-dk truncate">${escapeHtml(label)}</dt>
        <dd class="m-0 mt-3 text-[23px] font-semibold tracking-[-0.035em] tabular-nums leading-none num ${value == null ? 'is-empty' : ''}"
          ${unit === 'ms' && value != null ? `data-count="${value}" data-fmt="ms" data-key="${label}"` : ''}>${escapeHtml(
          unit === 'ms' ? ms(value) : bytes(value)
        )}</dd>
        ${sub ? `<div class="mt-2 font-mono text-[11px] leading-snug text-dim dark:text-dim-dk">${escapeHtml(sub)}</div>` : ''}
      </div>`
    )
    .join('');
  animateCounts(root, 'net');

  renderRateLimits(net);
  renderNetworkFoot(net);
}

/* The subscription windows as a person reads them: how much of each is used,
   which one is the binding limit right now, when it refills, and how much of
   it this session has eaten. The raw headers carry the same facts as a
   fraction, a claim name and a unix timestamp. */
function limitColour(used) {
  if (used == null) return 'var(--dim)';
  if (used >= 0.9) return 'var(--danger)';
  if (used >= 0.7) return 'var(--warn)';
  return 'var(--signal)';
}

/* How far a window moved during this session: the earliest turn up to the
   selected one that reports the same window with the same reset instant, so a
   window that rolled over mid-session is not counted as negative usage. */
function sessionDelta(row) {
  if (row.used == null || !row.resetAt) return null;
  for (let i = 0; i <= state.turnIndex; i++) {
    const net = state.turns[i] && state.turns[i].network;
    const match = net && net.rateLimits && net.rateLimits.find((r) => r.resource === row.resource);
    if (match && match.used != null && match.resetAt === row.resetAt) {
      return { delta: row.used - match.used, fromTurn: i };
    }
  }
  return null;
}

function renderRateLimits(net) {
  const wrap = el('network-limits-wrap');
  const rows = (net.rateLimits || []).filter((r) => r.used != null || r.status);
  if (!rows.length) {
    wrap.hidden = true;
    return;
  }
  wrap.hidden = false;

  const subscription = rows.some((r) => r.resource.startsWith('unified-'));
  el('network-limits-note').textContent = subscription
    ? 'subscription windows · as of this turn'
    : 'API rate limits · as of this turn';

  el('network-limits').innerHTML = rows
    .map((row) => {
      const used = row.used == null ? null : Math.max(0, Math.min(1, row.used));
      const colour = row.status === 'rejected' ? 'var(--danger)' : limitColour(used);
      const pct = used == null ? null : Math.round(used * 100);
      const delta = sessionDelta(row);
      const notes = [];
      if (row.limit != null) notes.push(`${compactNum(row.remaining)} of ${compactNum(row.limit)} left`);
      if (delta && delta.fromTurn < state.turnIndex) {
        const pts = Math.round(delta.delta * 100);
        if (pts >= 1) notes.push(`+${pts}% during this session`);
        else if (row.used > 0) notes.push('<1% during this session');
      }
      const reset = untilText(row.resetAt);
      if (reset) notes.push(reset);

      const statusTone = row.status === 'rejected' ? 'var(--danger)' : row.status === 'allowed_warning' ? 'var(--warn)' : null;
      return `
      <div class="limit-row">
        <div class="flex items-center gap-2.5 min-w-0">
          <span class="text-[14px] font-semibold tracking-tight truncate">${escapeHtml(row.label)}</span>
          ${
            row.binding
              ? '<span class="tag" style="color:var(--accent)" title="The window Anthropic reports as the one currently limiting you">binding</span>'
              : ''
          }
          ${statusTone ? `<span class="tag" style="color:${statusTone}">${escapeHtml(row.statusLabel)}</span>` : ''}
          <span class="ml-auto text-[22px] font-semibold tracking-[-0.03em] tabular-nums leading-none" style="color:${colour}">${
            pct == null ? '—' : `${pct}<span class="text-[13px] opacity-70">%</span>`
          }</span>
        </div>
        ${
          used == null
            ? ''
            : `<div class="limit-track"><span style="width:${(used > 0 ? Math.max(used * 100, 0.8) : 0).toFixed(1)}%;background:${colour};box-shadow:0 0 12px -1px ${colour}"></span></div>`
        }
        ${notes.length ? `<div class="mt-2.5 font-mono text-[11px] text-dim dark:text-dim-dk">${notes.map(escapeHtml).join(' · ')}</div>` : ''}
      </div>`;
    })
    .join('');
}

function renderNetworkFoot(net) {
  const measured = state.turns.filter((t) => t.network && t.network.recorded);
  const lines = [];

  const ttfbs = measured.map((t) => t.network.ttfbMs).filter((v) => v != null).sort((a, b) => a - b);
  const rates = measured.map((t) => t.network.tokensPerSecond).filter((v) => v).sort((a, b) => a - b);
  if (ttfbs.length) {
    const median = ttfbs[Math.floor(ttfbs.length / 2)];
    const slowest = ttfbs[ttfbs.length - 1];
    lines.push(
      `${measured.length} measured turns · median first byte ${ms(median)} · slowest ${ms(slowest)}${
        rates.length ? ` · median ${rates[Math.floor(rates.length / 2)].toFixed(1)} tok/s` : ''
      }`
    );
  }

  /* A retry the SDK handled is invisible everywhere else: the request succeeded,
     so nothing surfaces except a count on a header. */
  const retried = measured.filter((t) => t.network.retryCount > 0);
  const failed = state.turns.filter((t) => t.status && t.status >= 400);
  if (retried.length || failed.length) {
    const parts = [];
    if (retried.length)
      parts.push(`${retried.length} turn${retried.length === 1 ? '' : 's'} arrived after an SDK retry`);
    if (failed.length) {
      const codes = [...new Set(failed.map((t) => t.status))].sort();
      parts.push(`${failed.length} failed (HTTP ${codes.join(', ')})`);
    }
    lines.push(parts.join(' · '));
  } else if (measured.length) {
    lines.push('no retries and no failed requests in this session');
  }

  if (net.error) {
    lines.push(`this turn: ${escapeHtml(net.error.type || 'error')}${net.retryAfter ? ` · retry after ${escapeHtml(String(net.retryAfter))}s` : ''}`);
  }

  el('network-foot').innerHTML = lines
    .map((line) => `<div class="foot-line">${line}</div>`)
    .join('');
}

/* -------------------------------------------------------------- thinking */

const BLOCK_LABEL = {
  thinking: 'thinking',
  redacted_thinking: 'redacted thinking',
  text: 'text',
  tool_use: 'tool call',
  server_tool_use: 'server tool',
};

/* Thinking is billed as output but is not the answer, so a turn's output count
   says nothing about how much of it anyone reads. */
function renderThinking(turn) {
  const card = el('thinking-card');
  const thinking = turn.thinking;
  if (!thinking) {
    card.hidden = true;
    return;
  }
  card.hidden = false;

  const pct = Math.round(thinking.ratio * 100);
  el('thinking-sub').textContent = thinking.outputTokens
    ? `${compactNum(thinking.thinkingTokens)} of ${compactNum(thinking.outputTokens)} output tokens · ${pct}%`
    : 'no output recorded';

  el('thinking-shape').innerHTML = thinking.shape.length
    ? thinking.shape
        .map(
          (type, i) =>
            `${i ? '<span class="font-mono text-[11.5px] text-dim dark:text-dim-dk">→</span>' : ''}<span class="pill"${
              type.includes('thinking') ? ' style="color:var(--signal);border-color:currentColor"' : ''
            }>${escapeHtml(BLOCK_LABEL[type] || type)}</span>`
        )
        .join('')
    : '<span class="font-mono text-[11.5px] text-dim dark:text-dim-dk">no content blocks</span>';

  el('thinking-meter').style.width = `${Math.min(100, pct)}%`;
  el('thinking-meter').style.background = 'var(--signal)';

  el('thinking-note').innerHTML = thinkingNote(thinking);
  renderThinkingFoot(thinking);
}

function thinkingNote(thinking) {
  const lines = [];
  if (!thinking.blocks.length) {
    lines.push('This turn returned no thinking blocks — with adaptive thinking that is the model deciding the task did not need any.');
  } else if (thinking.display === 'omitted') {
    lines.push(
      `${thinking.blocks.length} thinking block${
        thinking.blocks.length === 1 ? '' : 's'
      } came back with empty text: the raw reasoning is never returned, only a signature. The tokens were still generated and still billed.`
    );
  } else {
    lines.push(`${thinking.blocks.length} thinking blocks came back as readable summaries.`);
  }

  const config = thinking.config;
  if (config && config.recorded) {
    const parts = describeThinkingConfig(config);
    lines.push(parts.length ? `Requested with ${parts.join(', ')}.` : 'The request asked for no thinking configuration.');
  } else {
    lines.push('This capture predates recording the thinking and effort parameters, so what was requested is unknown.');
  }
  return lines.join(' ');
}

/* `{"type":"enabled","budget_tokens":31999}` is the wire format, not an answer
   to "how was this turn told to think". */
function describeThinkingConfig(config) {
  const parts = [];
  const t = config.thinking;
  if (t && typeof t === 'object') {
    if (t.type === 'adaptive') parts.push('<b class="font-semibold">adaptive thinking</b> (the model decides how much)');
    else if (t.type === 'disabled') parts.push('<b class="font-semibold">thinking off</b>');
    else if (t.type === 'enabled') {
      parts.push(
        t.budget_tokens
          ? `<b class="font-semibold">thinking on</b>, budget ${compactNum(t.budget_tokens)} tokens`
          : '<b class="font-semibold">thinking on</b>'
      );
    } else if (t.type) parts.push(`thinking ${escapeHtml(String(t.type))}`);
    if (t.display) parts.push(`reasoning display “${escapeHtml(String(t.display))}”`);
  }
  if (config.effort) parts.push(`<b class="font-semibold">${escapeHtml(config.effort)}</b> effort`);
  const budget = config.taskBudget;
  if (budget && typeof budget === 'object') {
    const amount = budget.total ?? budget.tokens ?? budget.budget_tokens ?? null;
    parts.push(amount != null ? `a task budget of ${compactNum(Number(amount))} tokens` : 'a task budget');
  }
  return parts;
}

/* Signatures are the part that keeps costing after the turn ends: every thinking
   block is replayed into every later request, and the signature is all of it. */
function renderThinkingFoot(thinking) {
  const chain = state.turns.filter((t) => !isSideChain(t) && t.thinking);
  const thought = chain.filter((t) => t.thinking.thinkingTokens > 0).length;
  const thinkingTokens = chain.reduce((sum, t) => sum + t.thinking.thinkingTokens, 0);
  const outputTokens = chain.reduce((sum, t) => sum + t.thinking.outputTokens, 0);

  const lines = [];
  if (chain.length) {
    lines.push(
      `${thought} of ${chain.length} conversation turns thought · ${compactNum(thinkingTokens)} of ${compactNum(
        outputTokens
      )} output tokens (${outputTokens ? Math.round((thinkingTokens / outputTokens) * 100) : 0}%)`
    );
  }
  if (thinking.echoedBlocks) {
    lines.push(
      `${thinking.echoedBlocks} thinking blocks are replayed in this request, carrying ≈${compactNum(
        thinking.echoedSignatureTokens
      )} tokens of signature nobody can read`
    );
  }

  el('thinking-foot').innerHTML = lines
    .map((line) => `<div class="foot-line">${line}</div>`)
    .join('');
}

/* ------------------------------------------------------------ trajectory */

const SHAPE_LABEL = {
  edit: 'edited in place',
  branch: 'replayed from an earlier point',
  compaction: 'compacted',
  reset: 'history replaced',
};

/* Where the window is heading, and every point where the harness changed the
   transcript underneath the model. Both are invisible in the usage numbers:
   growth because it is a trend, edits because a rewritten message costs the same
   as the one it replaced. */
function renderTrajectory() {
  const foot = el('history-foot');
  const points = mainChain();
  const lines = [];

  if (points.length > 1) {
    const window = points.slice(-12);
    const first = contextTokens(window[0].turn);
    const last = contextTokens(window[window.length - 1].turn);
    const perTurn = (last - first) / (window.length - 1);
    const limit = contextLimit(window[window.length - 1].turn);
    const headroom = limit ? limit - last : null;
    const latest = contextReading(window[window.length - 1].turn);
    /* Claude Code compacts before the window is full, and does not say where;
       its own percentage is the honest pointer to how close that is. */
    const compactNote =
      latest.basis === 'compact' ? ` · Claude Code: ${latest.format(latest.pct)} of its auto-compact window` : '';

    if (headroom == null) {
      lines.push(
        perTurn > 0
          ? `growing ≈${compactNum(Math.round(perTurn))} tokens per turn · window not reported, so no headroom`
          : `not growing over the last ${window.length} turns · window not reported, so no headroom`
      );
    } else if (perTurn > 0) {
      const turnsLeft = Math.floor(headroom / perTurn);
      lines.push(
        `growing ≈${compactNum(Math.round(perTurn))} tokens per turn · ≈${compactNum(turnsLeft)} turns of headroom below the ${compactNum(limit)} window${compactNote}`
      );
    } else {
      lines.push(`not growing over the last ${window.length} turns · ${compactNum(headroom)} tokens of headroom${compactNote}`);
    }
  }

  /* Only the conversations. A background classifier's single message growing
     between calls is how those calls work, not the transcript being edited
     underneath a model, and there are enough of them to bury the real ones. */
  const changed = state.turns
    .map((turn, index) => ({ turn, index, history: turn.history, call: callOf(turn) }))
    .filter((x) => x.history && x.history.shape !== 'append' && x.history.shape !== 'first')
    .filter((x) => !x.call || x.call.group === 'main' || x.call.group === 'subagent');

  const reclaimed = changed.reduce((sum, x) => sum + (x.history.tokensReclaimed || 0), 0);
  const shapes = changed.reduce((acc, x) => {
    acc[x.history.shape] = (acc[x.history.shape] || 0) + 1;
    return acc;
  }, {});

  if (changed.length) {
    const parts = Object.entries(shapes).map(([shape, n]) => `${n} turn${n === 1 ? '' : 's'} ${SHAPE_LABEL[shape] || shape}`);
    lines.push(
      `conversation history: ${parts.join(' · ')}${
        reclaimed ? ` · ≈${compactNum(reclaimed)} tokens the model can no longer see` : ''
      }`
    );
  }

  const chips = changed
    .slice(-14)
    .map(
      (x) =>
        `<button type="button" class="ghost-btn tabular-nums" data-turn="${x.index}" title="${escapeHtml(
          describeHistory(x.history)
        )}">#${x.index + 1}</button>`
    )
    .join('');

  foot.innerHTML = `
    <div class="flex flex-col gap-3">
      ${lines
        .map((line) => `<div class="foot-line">${line}</div>`)
        .join('')}
      ${chips ? `<div class="flex flex-wrap gap-2">${chips}</div>` : ''}
    </div>`;

  foot.querySelectorAll('[data-turn]').forEach((button) => {
    button.onclick = () => selectTurn(Number(button.dataset.turn));
  });
}

function describeHistory(history) {
  const parts = [SHAPE_LABEL[history.shape] || history.shape];
  if (history.removed) parts.push(`${history.removed} message${history.removed === 1 ? '' : 's'} dropped`);
  for (const edit of history.edits.slice(0, 4)) {
    parts.push(`message[${edit.index}] (${edit.role}) ${edit.kind} ${compactNum(edit.tokensBefore)}→${compactNum(edit.tokensAfter)}`);
  }
  if (history.edits.length > 4) parts.push(`+${history.edits.length - 4} more`);
  return parts.join(' · ');
}

/* ----------------------------------------------------------------- calls */

/* A third of the requests in a session can be background classifiers that never
   touch the conversation. They are invisible in a per-turn view and invisible on
   the bill; this is the one place they are counted. */
const GROUP_COLOR = {
  main: 'var(--accent)',
  subagent: 'var(--signal)',
  background: 'color-mix(in srgb, var(--dim) 55%, transparent)',
  meta: 'color-mix(in srgb, var(--dim) 30%, transparent)',
};

function billedTokens(turn) {
  const u = usageOf(turn);
  return Number(u.input_tokens || 0) + Number(u.cache_read_input_tokens || 0) + Number(u.cache_creation_input_tokens || 0);
}

function renderCalls() {
  const card = el('calls-card');
  const classified = state.turns.filter((t) => callOf(t));
  if (!classified.length) {
    card.hidden = true;
    return;
  }
  card.hidden = false;

  const kinds = new Map();
  for (const turn of state.turns) {
    const call = callOf(turn);
    if (!call) continue;
    let row = kinds.get(call.id);
    if (!row) {
      row = { ...call, count: 0, tokensIn: 0, tokensOut: 0, cost: 0, models: new Set() };
      kinds.set(call.id, row);
    }
    row.count += 1;
    row.tokensIn += billedTokens(turn);
    row.tokensOut += Number(usageOf(turn).output_tokens || 0);
    row.cost += turn.cache && turn.cache.cost ? turn.cache.cost.actual : 0;
    if (turn.request && turn.request.model) row.models.add(turn.request.model);
  }

  const rows = [...kinds.values()].sort((a, b) => b.cost - a.cost || b.count - a.count);
  const totalCost = rows.reduce((sum, r) => sum + r.cost, 0);
  const totalCalls = rows.reduce((sum, r) => sum + r.count, 0);

  el('calls-sub').textContent = `${totalCalls} calls · ${rows.length} kind${rows.length === 1 ? '' : 's'}`;

  el('calls-rows').innerHTML = rows
    .map((r) => {
      const share = totalCost > 0 ? r.cost / totalCost : 0;
      return `
      <div class="stat-row">
        <div class="min-w-0 flex items-center gap-2.5">
          <span class="dot" style="background:${GROUP_COLOR[r.group] || GROUP_COLOR.background}"></span>
          <span class="text-[13.5px] font-semibold tracking-tight truncate">${escapeHtml(r.label)}</span>
          <span class="font-mono text-[11.5px] text-dim dark:text-dim-dk tabular-nums shrink-0">×${r.count}</span>
        </div>
        <div class="font-mono text-[12px] tabular-nums text-right shrink-0">
          ${money(r.cost)}
          <span class="text-dim dark:text-dim-dk">· ${Math.round(share * 100)}%</span>
        </div>
        <div class="font-mono text-[11.5px] text-dim dark:text-dim-dk truncate">
          ${escapeHtml(r.note)} · ${[...r.models].join(', ') || '—'}
        </div>
        <div class="font-mono text-[11.5px] text-dim dark:text-dim-dk tabular-nums text-right shrink-0">
          ${compactNum(r.tokensIn)} in · ${compactNum(r.tokensOut)} out
        </div>
        <div class="stat-share"><span style="width:${(share * 100).toFixed(1)}%;background:${GROUP_COLOR[r.group] || GROUP_COLOR.background}"></span></div>
      </div>`;
    })
    .join('');

  const background = rows.filter((r) => r.group === 'background' || r.group === 'meta');
  const bgCalls = background.reduce((sum, r) => sum + r.count, 0);
  const bgCost = background.reduce((sum, r) => sum + r.cost, 0);
  const versions = [...new Set(state.turns.map((t) => callOf(t) && callOf(t).ccVersion).filter(Boolean))];

  el('calls-foot').innerHTML = `
      <div class="foot-line">${bgCalls} of ${totalCalls} calls run beside the conversation${
        totalCost > 0 ? `, costing ${money(bgCost)} (${Math.round((bgCost / totalCost) * 100)}%)` : ''
      }</div>
      ${versions.length ? `<div class="foot-line">Claude Code ${versions.map(escapeHtml).join(', ')}</div>` : ''}`;
}

/* ----------------------------------------------------------------- cache */

const VERDICT_LABEL = { hit: 'prefix hit', partial: 'partial hit', miss: 'miss', cold: 'cold start' };

function money(v) {
  if (v == null) return '—';
  if (v >= 1) return `$${v.toFixed(2)}`;
  if (v >= 0.01) return `$${v.toFixed(3)}`;
  return `$${v.toFixed(4)}`;
}

function duration(ms) {
  if (ms == null) return '—';
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m`;
  return `${(ms / 3_600_000).toFixed(1)}h`;
}

/* The usage numbers say what the cache did; this says why. A rewrite caused by a
   changed block is something you can go and fix, an expired TTL is not, and the
   two are indistinguishable from the token counts alone. */
function cacheExplanation(c) {
  const cause = c.cause;
  if (c.verdict === 'cold') return 'First turn of this conversation — there was no prefix to reuse yet.';
  if (c.verdict === 'hit') {
    return c.divergence
      ? 'Everything the previous turn had cached was byte-identical. The only difference is past the last breakpoint, which was never cached.'
      : 'The whole prefix matched the previous turn, byte for byte.';
  }
  if (!cause) return '';
  if (cause.type === 'ttl-expiry') {
    return `Nothing was reused, and the prefix had not changed — ${duration(c.elapsedMs)} idle since the previous turn, past the ${cause.ttl} TTL.`;
  }
  if (cause.type === 'prefix-drift') {
    const what = c.divergence && c.divergence.reason === 'removed'
      ? `<b class="font-semibold">${escapeHtml(cause.unit || '')}</b> was dropped from the history`
      : `<b class="font-semibold">${escapeHtml(cause.unit || '')}</b> changed`;
    return `${what}, inside the region the previous turn had cached. Roughly <b class="font-semibold tabular-nums">${compactNum(cause.tokensInvalidated)}</b> cached tokens had to be written again.`;
  }
  return 'Nothing was reused, and the prefix is unchanged — the entry was evicted upstream.';
}

function renderCache(turn) {
  const card = el('cache-card');
  const c = turn.cache;
  if (!c) {
    card.hidden = true;
    return;
  }
  card.hidden = false;

  const ttl = c.ttl ? `${c.ttl} TTL` : 'no breakpoints';
  el('cache-sub').textContent = `${c.breakpoints.length} breakpoint${c.breakpoints.length === 1 ? '' : 's'} · ${ttl}`;

  el('cache-verdict').innerHTML = `
    <div class="flex items-center gap-3 flex-wrap">
      <span class="verdict" data-v="${c.verdict}">${escapeHtml(VERDICT_LABEL[c.verdict] || c.verdict)}</span>
      ${c.elapsedMs != null ? `<span class="pill">${duration(c.elapsedMs)} since previous turn</span>` : ''}
    </div>
    <p class="text-[13px] leading-relaxed text-ink/75 dark:text-ink-dk/75 max-w-[74ch]">${cacheExplanation(c)}</p>`;

  renderCacheStrip(turn, c);
  renderCacheCost(c);
  renderCacheSession();
}

/* The prefix drawn in token space — how far the cached region reached, where the
   breakpoints sat, and where the first difference landed relative to them. */
function renderCacheStrip(turn, c) {
  const total = Math.max(1, c.approxTokens || (turn.breakdown && turn.breakdown.totalApproxTokens) || 1);
  const pct = (t) => `${Math.min(100, Math.max(0, (t / total) * 100))}%`;
  const cachedUpTo = c.breakpoints.length ? c.breakpoints[c.breakpoints.length - 1].approxTokensUpTo : 0;

  const marks = c.breakpoints
    .map((b) => `<span class="cache-tick" style="left:${pct(b.approxTokensUpTo)}" title="breakpoint · ${escapeHtml(b.label)} · ${compactNum(b.approxTokensUpTo)} tokens in"></span>`)
    .join('');
  const breakMark =
    c.divergence && c.divergence.invalidating
      ? `<span class="cache-break" style="left:${pct(c.divergence.tokensBefore || 0)}" title="first difference · ${escapeHtml(c.divergence.label)}"></span>`
      : '';

  el('cache-strip').innerHTML =
    `<span class="cache-fill" style="width:${pct(cachedUpTo)}"></span>${marks}${breakMark}`;

  const dot = (color, text) =>
    `<span class="flex items-center gap-2 font-mono text-[11.5px] text-dim dark:text-dim-dk"><span class="w-1.5 h-1.5 rounded-full inline-block" style="background:${color}"></span>${text}</span>`;
  el('cache-strip-legend').innerHTML = [
    dot('color-mix(in srgb, var(--accent) 45%, transparent)', `cached prefix ≈${compactNum(cachedUpTo)} of ${compactNum(total)} tokens`),
    c.breakpoints.length ? dot('var(--accent)', `${c.breakpoints.length} breakpoint${c.breakpoints.length === 1 ? '' : 's'}`) : '',
    c.divergence && c.divergence.invalidating
      ? dot('var(--danger)', `first difference at ${escapeHtml(c.divergence.label)}`)
      : '',
  ]
    .filter(Boolean)
    .join('');
}

function renderCacheCost(c) {
  const cost = c.cost;
  const cells = [
    ['this turn', cost ? money(cost.actual) : '—', null],
    ['if nothing cached', cost ? money(cost.withoutCache) : '—', 'cached tokens billed as fresh input'],
    ['saved', cost ? `${Math.round(cost.savedPct * 100)}%` : '—', cost ? money(cost.saved) : null],
    ['written / read', `${compactNum(c.usage.write)} / ${compactNum(c.usage.read)}`, c.usage.write1h ? `${compactNum(c.usage.write1h)} at 1h TTL` : null],
  ];
  el('cache-cost').innerHTML = cells
    .map(
      ([label, value, sub]) => `
      <div class="min-w-0">
        <dt class="font-mono text-[11.5px] uppercase tracking-[0.12em] text-dim dark:text-dim-dk truncate">${escapeHtml(label)}</dt>
        <dd class="m-0 mt-2.5 text-[26px] font-semibold tracking-[-0.035em] tabular-nums leading-none">${value}</dd>
        ${sub ? `<div class="mt-2 font-mono text-[11.5px] text-dim dark:text-dim-dk">${escapeHtml(sub)}</div>` : ''}
      </div>`
    )
    .join('');
}

/* Per-turn cache behaviour only reads as good or bad against the session it sits
   in: one big write is the price of admission, twenty of them is a leak. */
function renderCacheSession() {
  const analysed = state.turns.map((t) => t.cache).filter(Boolean);
  const tally = analysed.reduce((acc, c) => {
    acc[c.verdict] = (acc[c.verdict] || 0) + 1;
    return acc;
  }, {});
  const actual = analysed.reduce((sum, c) => sum + (c.cost ? c.cost.actual : 0), 0);
  const uncached = analysed.reduce((sum, c) => sum + (c.cost ? c.cost.withoutCache : 0), 0);
  const rewritten = analysed.reduce((sum, c) => sum + (c.cause && c.cause.tokensInvalidated ? c.cause.tokensInvalidated : 0), 0);

  const counts = ['hit', 'partial', 'miss', 'cold']
    .filter((v) => tally[v])
    .map((v) => `${tally[v]} ${VERDICT_LABEL[v]}`)
    .join(' · ');

  el('cache-session').innerHTML = `
      <div class="foot-line">session: ${counts || '—'}</div>
      <div class="foot-line">${money(actual)} spent, ${money(uncached)} without cache${
        uncached > actual ? ` — the cache saved ${Math.round((1 - actual / uncached) * 100)}%` : ''
      }</div>
      ${rewritten ? `<div class="foot-line">≈${compactNum(rewritten)} tokens rewritten after a prefix change</div>` : ''}`;
}

/* ------------------------------------------------------ session at a glance */

/* Cost gets champagne so it never reads as the brass cache-read series. */
const COST_COLOR = () => (DARK ? '#F0DDB0' : '#7A5A14');

function kpiTile({ label, color, value, fmt, key, display, sub, spark }) {
  const counted = Number.isFinite(value);
  return `
    <div class="kpi" style="--kpi:${color}">
      <div class="kpi-label"><span class="dot"></span><span class="label-eyebrow truncate">${escapeHtml(label)}</span></div>
      <div class="kpi-value num ${counted || display ? '' : 'is-empty'}" ${
        counted ? `data-count="${value}" data-fmt="${fmt}" data-key="${key}"` : ''
      }>${display != null ? escapeHtml(display) : counted ? escapeHtml(FORMATS[fmt](value)) : '—'}</div>
      <div class="kpi-sub" title="${escapeHtml(sub || '')}">${escapeHtml(sub || '')}</div>
      ${spark || '<div class="h-4"></div>'}
    </div>`;
}

/* Five vital signs of the whole session — independent of which turn is
   selected, so they stay put while you click through the ribbon. */
function renderKpis() {
  const root = el('kpis');
  if (!root) return;
  const turns = state.turns;
  const main = mainChain().map((p) => p.turn);
  const tiles = [];

  /* Cost — at API list price. Subscription traffic is not billed per token,
     so this is what the same work would cost on an API key. */
  const priced = turns.filter((t) => t.cache && t.cache.cost);
  if (priced.length) {
    const spent = priced.reduce((sum, t) => sum + t.cache.cost.actual, 0);
    const without = priced.reduce((sum, t) => sum + t.cache.cost.withoutCache, 0);
    let running = 0;
    const cumulative = turns.map((t) => (running += t.cache && t.cache.cost ? t.cache.cost.actual : 0));
    const subscription = turns.some((t) => t.client && t.client.authType === 'oauth');
    tiles.push({
      label: subscription ? 'Cost at API price' : 'Session cost',
      color: COST_COLOR(),
      value: spent,
      fmt: 'money',
      key: 'spend',
      sub: without > spent ? `cache saved ${money(without - spent)} (${Math.round((1 - spent / without) * 100)}%)` : 'no cache savings yet',
      spark: sparkline(cumulative, COST_COLOR()),
    });
  }

  /* Context — where the conversation's window stands now, and its slope. */
  if (main.length) {
    const last = main[main.length - 1];
    const reading = contextReading(last);
    const { used } = reading;
    const window = main.slice(-12);
    const perTurn =
      window.length > 1 ? (contextTokens(window[window.length - 1]) - contextTokens(window[0])) / (window.length - 1) : 0;
    const slope = perTurn > 0 ? ` · +${compactNum(Math.round(perTurn))}/turn` : '';
    tiles.push({
      label: 'Context now',
      color: THEME.ember,
      value: reading.pct != null ? reading.pct : used,
      fmt: reading.pct == null ? 'compact' : reading.format === FORMATS.pct0 ? 'pct0' : 'pct',
      key: 'ctx',
      sub:
        reading.basis === 'compact'
          ? `of auto-compact · ${compactNum(used)}${reading.window ? ` of ${compactNum(reading.window)}` : ''}${slope}`
          : reading.window
            ? `${compactNum(used)} of ${compactNum(reading.window)}${slope}`
            : `tokens · window not reported${slope}`,
      spark: sparkline(main.map(contextTokens), THEME.ember),
    });
  }

  /* Cache — the share of everything read that came out of the cache. */
  const totals = turns.reduce(
    (acc, t) => {
      const u = usageOf(t);
      acc.read += Number(u.cache_read_input_tokens || 0);
      acc.all += billedTokens(t);
      return acc;
    },
    { read: 0, all: 0 }
  );
  if (totals.all) {
    const analysed = turns.filter((t) => t.cache);
    const hits = analysed.filter((t) => t.cache.verdict === 'hit' || t.cache.verdict === 'partial').length;
    tiles.push({
      label: 'Read from cache',
      color: SERIES[2].color,
      value: (totals.read / totals.all) * 100,
      fmt: 'pct',
      key: 'cache',
      sub: analysed.length ? `${hits} of ${analysed.length} turns reused the prefix` : `${compactNum(totals.read)} tokens`,
      spark: sparkline(
        main.map((t) => {
          const all = billedTokens(t);
          return all ? Number(usageOf(t).cache_read_input_tokens || 0) / all : 0;
        }),
        SERIES[2].color
      ),
    });
  }

  /* Latency — the typical wait before the first token. */
  const nets = turns.map((t) => t.network).filter((n) => n && n.recorded);
  const medTtfb = median(nets.map((n) => n.ttfbMs));
  if (medTtfb != null) {
    const rate = median(nets.map((n) => n.tokensPerSecond).filter(Boolean));
    const slowest = Math.max(...nets.map((n) => n.ttfbMs || 0));
    tiles.push({
      label: 'Median first byte',
      color: SERIES[3].color,
      value: medTtfb,
      fmt: 'ms',
      key: 'ttfb',
      sub: [rate ? `${rate.toFixed(0)} tok/s` : null, `slowest ${ms(slowest)}`].filter(Boolean).join(' · '),
      spark: sparkline(nets.map((n) => n.ttfbMs || 0), SERIES[3].color),
    });
  }

  /* Plan — the binding subscription window as of the newest turn. */
  const withLimits = turns.filter((t) => t.network && t.network.rateLimits && t.network.rateLimits.some((r) => r.used != null));
  if (withLimits.length) {
    const latest = withLimits[withLimits.length - 1].network.rateLimits.filter((r) => r.used != null);
    const row = latest.find((r) => r.binding) || latest.reduce((a, b) => (b.used > a.used ? b : a));
    const trend = withLimits.map((t) => {
      const match = t.network.rateLimits.find((r) => r.resource === row.resource);
      return match && match.used != null ? match.used : 0;
    });
    const tone = row.used >= 0.9 ? THEME.danger : row.used >= 0.7 ? THEME.warn : THEME.signal;
    tiles.push({
      label: row.label,
      color: tone,
      value: row.used * 100,
      fmt: 'pct0',
      key: `plan-${row.resource}`,
      sub: [row.binding ? 'binding limit' : 'most used', untilText(row.resetAt)].filter(Boolean).join(' · '),
      spark: sparkline(trend, tone),
    });
  } else {
    const side = turns.length - main.length;
    tiles.push({
      label: 'API calls',
      color: THEME.accent,
      value: turns.length,
      fmt: 'compact',
      key: 'calls',
      sub: `${main.length} conversation · ${side} side`,
      spark: '',
    });
  }

  root.innerHTML = tiles.map(kpiTile).join('');
  el('kpi-wrap').hidden = !tiles.length;
  animateCounts(root, 'kpi');
}

/* ---------------------------------------------------------- history chart */

/* Redraws the trend from scratch — Chart.js keeps a live handle on the canvas,
   so the old instance has to go before a new one can claim it. */
function renderHistory() {
  const points = mainChain();
  const side = state.turns.length - points.length;
  el('history-sub').textContent =
    `${points.length} turn${points.length === 1 ? '' : 's'} in session` +
    (side ? ` · ${side} side call${side === 1 ? '' : 's'} excluded` : '');
  if (historyChart) {
    historyChart.destroy();
    historyChart = null;
  }
  renderHistoryChart(points);
}

function renderHistoryChart(points) {
  const canvas = el('history-canvas');
  if (!canvas || typeof Chart === 'undefined') return;

  const turns = points.map((p) => p.turn);
  const labels = points.map((p) => `#${p.index + 1}`);
  /* Each series fades from its colour into nothing, so four overlapping areas
     stay legible instead of muddying into one brown band. */
  const fade = (color) => (ctx) => {
    const area = ctx.chart.chartArea;
    if (!area) return color + '22';
    const g = ctx.chart.ctx.createLinearGradient(0, area.top, 0, area.bottom);
    g.addColorStop(0, color + (DARK ? '55' : '33'));
    g.addColorStop(1, color + '00');
    return g;
  };
  const selected = points.findIndex((p) => p.index === state.turnIndex);
  const datasets = SERIES.map((s) => ({
    label: s.label,
    data: turns.map((t) => Number(usageOf(t)[s.key] || 0)),
    borderColor: s.color,
    backgroundColor: fade(s.color),
    pointBackgroundColor: s.color,
    pointBorderColor: THEME.panel,
    pointBorderWidth: 2,
    pointRadius: (ctx) => (turns.length === 1 || ctx.dataIndex === selected ? 3.5 : 0),
    pointHoverRadius: 5,
    borderWidth: 1.75,
    tension: 0.35,
    fill: true,
  }));

  /* Lines drawn as light in the dark theme, and a vertical rule at the turn
     the rest of the page is describing. */
  const glow = {
    id: 'glow',
    beforeDatasetDraw(chart, args) {
      const ctx = chart.ctx;
      ctx.save();
      ctx.shadowColor = args.meta.dataset.options.borderColor;
      ctx.shadowBlur = DARK ? 12 : 0;
    },
    afterDatasetDraw(chart) {
      chart.ctx.restore();
    },
  };
  const marker = {
    id: 'marker',
    afterDatasetsDraw(chart) {
      const active = chart.tooltip && chart.tooltip.getActiveElements && chart.tooltip.getActiveElements();
      const index = active && active.length ? active[0].index : selected;
      if (index < 0) return;
      const meta = chart.getDatasetMeta(0);
      const point = meta && meta.data[index];
      if (!point) return;
      const { ctx, chartArea } = chart;
      ctx.save();
      const g = ctx.createLinearGradient(0, chartArea.top, 0, chartArea.bottom);
      g.addColorStop(0, THEME.accent + '00');
      g.addColorStop(0.5, THEME.accent + (active && active.length ? 'aa' : '77'));
      g.addColorStop(1, THEME.accent + '00');
      ctx.strokeStyle = g;
      ctx.lineWidth = 1;
      ctx.setLineDash(active && active.length ? [] : [3, 3]);
      ctx.beginPath();
      ctx.moveTo(point.x, chartArea.top);
      ctx.lineTo(point.x, chartArea.bottom);
      ctx.stroke();
      ctx.restore();
    },
  };

  historyChart = new Chart(canvas, {
    type: 'line',
    data: { labels, datasets },
    plugins: [glow, marker],
    options: {
      animation: { duration: 700, easing: 'easeOutQuart' },
      layout: { padding: { left: 4, right: 8, top: 6 } },
      responsive: true,
      maintainAspectRatio: false,
      interaction: { mode: 'index', intersect: false },
      onClick: (_evt, items) => {
        const point = items.length && points[items[0].index];
        if (point) selectTurn(point.index);
      },
      plugins: {
        legend: {
          position: 'bottom',
          align: 'start',
          labels: {
            color: THEME.dim,
            font: { family: MONO, size: 11.5 },
            boxWidth: 8,
            boxHeight: 8,
            usePointStyle: true,
            pointStyle: 'circle',
            padding: 18,
          },
        },
        tooltip: {
          backgroundColor: DARK ? 'rgba(10,11,28,0.94)' : 'rgba(255,254,251,0.97)',
          titleColor: THEME.accent,
          bodyColor: THEME.ink,
          borderColor: THEME.accent + '55',
          borderWidth: 1,
          padding: 12,
          cornerRadius: 9,
          displayColors: true,
          usePointStyle: true,
          titleFont: { family: MONO, size: 11.5 },
          bodyFont: { family: MONO, size: 11.5 },
          callbacks: {
            title: (items) => `turn ${items[0]?.label ?? ''}`,
            label: (item) => ` ${item.dataset.label}: ${compactNum(item.parsed.y)}`,
          },
        },
      },
      scales: {
        x: {
          grid: { display: false },
          border: { color: THEME.edge },
          ticks: { color: THEME.dim, font: { family: MONO, size: 11.5 }, maxRotation: 0, autoSkipPadding: 24 },
        },
        y: {
          beginAtZero: true,
          grid: { color: THEME.grid, drawTicks: false },
          border: { display: false },
          ticks: { color: THEME.dim, font: { family: MONO, size: 11.5 }, padding: 10, callback: (v) => compactNum(v) },
        },
      },
    },
  });
}

/* ------------------------------------------------------------ breakdown */

function groupSections(sections) {
  const groups = [
    { name: 'System prompt', match: (l) => l === 'system prompt', chars: 0, count: 0 },
    { name: 'Messages', match: (l) => l.startsWith('message['), chars: 0, count: 0 },
    { name: 'Tool definitions', match: (l) => l.startsWith('tool:'), chars: 0, count: 0 },
  ];
  for (const s of sections) {
    const g = groups.find((g) => g.match(s.label));
    if (g) {
      g.chars += s.chars;
      g.count += 1;
    }
  }
  return groups.filter((g) => g.count > 0);
}

function renderBreakdown(turn) {
  const breakdown = turn.breakdown;
  const barEl = el('composition-bar');
  const legendEl = el('composition-legend');
  const detailEl = el('breakdown-detail');

  el('breakdown-sub').textContent = breakdown ? `~${compactNum(breakdown.totalApproxTokens)} tok estimated from the request body` : '';

  if (!breakdown || !breakdown.sections.length) {
    barEl.innerHTML = '';
    legendEl.innerHTML = '';
    detailEl.innerHTML = '<p class="text-[12.5px] leading-relaxed text-ink/75 dark:text-ink-dk/75">No request body captured for this turn.</p>';
    return;
  }

  const groups = groupSections(breakdown.sections);
  const total = Math.max(1, groups.reduce((sum, g) => sum + g.chars, 0));

  barEl.innerHTML = groups
    .map((g) => {
      const color = GROUP_COLORS[g.name] || THEME.dim;
      const pct = (g.chars / total) * 100;
      return `<span class="comp-seg" style="width:${pct}%;background:${color}" title="${escapeHtml(g.name)} — ${pct.toFixed(
        1
      )}%"></span>`;
    })
    .join('');

  legendEl.innerHTML = groups
    .map((g) => {
      const color = GROUP_COLORS[g.name] || THEME.dim;
      const pct = (g.chars / total) * 100;
      return `
        <div class="min-w-0">
          <div class="flex items-center gap-2 min-w-0">
            <span class="w-1.5 h-1.5 rounded-full inline-block shrink-0" style="background:${color}"></span>
            <span class="text-[12.5px] font-semibold truncate">${escapeHtml(g.name)}</span>
            <span class="ml-auto font-mono text-[11.5px] tabular-nums text-dim dark:text-dim-dk">${pct.toFixed(0)}%</span>
          </div>
          <div class="mt-2.5 text-[21px] font-semibold tracking-[-0.03em] tabular-nums leading-none">${compactNum(
            Math.round(g.chars / 4)
          )}<span class="ml-1 text-[11.5px] font-normal text-dim dark:text-dim-dk">tok</span></div>
          <div class="mt-1.5 font-mono text-[11.5px] text-dim dark:text-dim-dk">${g.count} item${g.count === 1 ? '' : 's'}</div>
        </div>`;
    })
    .join('');

  /* ---- expandable per-section list --------------------------------- */

  detailEl.innerHTML = '';

  /* The list underneath is the only way into the per-section inspector, and it
     used to hide behind a ▸ that read as punctuation. It now says what it holds
     and what clicking does, before anything is hovered. */
  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'disclosure';
  toggle.setAttribute('aria-expanded', String(state.breakdownOpen));
  toggle.innerHTML = `
    ${icon('chevron-right', 'chev')}
    ${icon('list', 'ico-xs')}
    <span class="disclosure-label">${breakdown.sections.length} individual sections — open any of them</span>
    <span class="disclosure-hint">${state.breakdownOpen ? 'hide' : 'show'}</span>`;
  detailEl.appendChild(toggle);

  const panel = document.createElement('div');
  panel.className = `mt-5 ${state.breakdownOpen ? '' : 'hidden'}`;

  const filterWrap = document.createElement('div');
  filterWrap.className = 'relative mb-5';
  filterWrap.innerHTML = `<span class="absolute left-3 top-1/2 -translate-y-1/2 text-dim dark:text-dim-dk pointer-events-none">${icon(
    'search',
    'ico-xs'
  )}</span>`;

  const filterInput = document.createElement('input');
  filterInput.type = 'text';
  filterInput.placeholder = 'Filter sections — e.g. "tool: Bash"';
  filterInput.value = state.breakdownFilter;
  filterInput.className =
    'w-full pl-9 pr-3 py-2 rounded-lg border border-edge dark:border-edge-dk bg-panel dark:bg-panel-dk font-mono text-[11.5px] text-ink dark:text-ink-dk placeholder:text-dim dark:placeholder:text-dim-dk focus:outline-none focus:border-accent dark:focus:border-accent-dk';
  filterWrap.appendChild(filterInput);

  const rowsEl = document.createElement('div');
  rowsEl.className = 'flex flex-col gap-2 max-h-[420px] overflow-y-auto scroll-pad';

  function colorFor(label) {
    if (label === 'system prompt') return GROUP_COLORS['System prompt'];
    if (label.startsWith('tool:')) return GROUP_COLORS['Tool definitions'];
    return GROUP_COLORS.Messages;
  }

  function renderRows() {
    const sorted = [...breakdown.sections].sort((a, b) => b.chars - a.chars);
    const filter = state.breakdownFilter.toLowerCase();
    const filtered = filter ? sorted.filter((s) => s.label.toLowerCase().includes(filter)) : sorted;
    const maxChars = Math.max(1, ...sorted.map((s) => s.chars));

    rowsEl.innerHTML = '';
    if (!filtered.length) {
      rowsEl.innerHTML = '<p class="text-[12.5px] text-ink/75 dark:text-ink-dk/75">No sections match.</p>';
      return;
    }
    for (const s of filtered) {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'section-row min-w-0';
      row.innerHTML = `
        <div class="flex items-baseline gap-3 mb-1.5 min-w-0">
          <span class="font-mono text-[11.5px] text-dim dark:text-dim-dk truncate" title="${escapeHtml(s.label)}">${escapeHtml(
        s.label
      )}</span>
          <span class="ml-auto font-mono text-[11.5px] tabular-nums whitespace-nowrap">${compactNum(s.approxTokens)} tok</span>
          <span class="row-chevron self-center">${icon('chevron-right', 'ico-xs')}</span>
        </div>
        <div class="meter"><span style="width:${(s.chars / maxChars) * 100}%;background:${colorFor(s.label)}"></span></div>`;
      row.onclick = () => openDrawer(s, breakdown);
      rowsEl.appendChild(row);
    }
  }
  renderRows();

  filterInput.oninput = () => {
    state.breakdownFilter = filterInput.value;
    renderRows();
  };

  panel.append(filterWrap, rowsEl);
  detailEl.appendChild(panel);

  toggle.onclick = () => {
    state.breakdownOpen = !state.breakdownOpen;
    toggle.setAttribute('aria-expanded', String(state.breakdownOpen));
    toggle.querySelector('.disclosure-hint').textContent = state.breakdownOpen ? 'hide' : 'show';
    panel.classList.toggle('hidden', !state.breakdownOpen);
  };
}

/* ------------------------------------------------------ section drawer */

/* Sections only carry a label + size. Everything worth reading — a tool's
   description and schema, a message's content blocks — lives in the captured
   request, so resolve back into it. `kind`/`index` come from newer captures;
   older ones fall back to parsing the label. */
function resolveSection(section) {
  const req = (state.turns[state.turnIndex] || {}).request || {};
  const label = section.label;
  let kind = section.kind;
  let index = section.index;

  if (!kind) {
    if (label === 'system prompt') kind = 'system';
    else if (/^message\[(\d+)\]/.test(label)) {
      kind = 'message';
      index = Number(label.match(/^message\[(\d+)\]/)[1]);
    } else if (label.startsWith('tool: ')) kind = 'tool';
  }

  if (kind === 'system') return { kind, data: req.system };
  if (kind === 'message') return { kind, index, data: (req.messages || [])[index] };
  if (kind === 'tool') {
    const tools = req.tools || [];
    const name = label.startsWith('tool: ') ? label.slice(6) : null;
    const data = tools[index] && (!name || (tools[index].name || '(unnamed)') === name)
      ? tools[index]
      : tools.find((t) => (t.name || '(unnamed)') === name);
    return { kind, data };
  }
  return { kind: 'unknown', data: null };
}

function block(title, node, opts = {}) {
  const wrap = document.createElement('div');
  wrap.className = 'min-w-0';

  const head = document.createElement('div');
  head.className = 'flex items-center gap-3 mb-2.5';
  head.innerHTML = `<span class="label-eyebrow">${escapeHtml(title)}</span>`;

  const right = document.createElement('div');
  right.className = 'ml-auto flex items-center gap-1.5';
  head.appendChild(right);

  if (opts.chips) {
    for (const c of opts.chips) {
      const chip = document.createElement('span');
      chip.className = 'chip';
      if (c.tone) chip.dataset.tone = c.tone;
      chip.textContent = c.text;
      right.appendChild(chip);
    }
  }
  if (opts.copy != null) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ghost-btn with-ico';
    btn.innerHTML = `${icon('copy', 'ico-xs')}<span>Copy</span>`;
    btn.onclick = async () => {
      try {
        await navigator.clipboard.writeText(opts.copy);
        setLabel(btn, 'Copied');
      } catch {
        setLabel(btn, 'Failed');
      }
      setTimeout(() => setLabel(btn, 'Copy'), 1400);
    };
    right.appendChild(btn);
  }

  wrap.append(head, node);
  return wrap;
}

function textPanel(text, { clamp = false } = {}) {
  const box = document.createElement('div');
  box.className = `prose-block${clamp ? ' is-clamped' : ''}`;
  const pre = document.createElement('pre');
  pre.textContent = text;
  box.appendChild(pre);

  /* Clamped text fades out and carries a bar across the full width, rather than
     a small button that reads as unrelated to the block above it. */
  if (clamp) {
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'expand-bar';
    more.innerHTML = `${icon('chevron-down', 'ico-xs')}<span>Show full text</span>`;
    more.onclick = () => {
      box.classList.remove('is-clamped');
      more.remove();
    };
    box.appendChild(more);
  }
  return box;
}

function jsonPanel(value) {
  const box = document.createElement('div');
  box.className = 'json-view prose-block font-mono text-[11.5px] leading-[1.7] p-4 max-h-[340px] overflow-auto';
  box.appendChild(jsonNode(value, true));
  return box;
}

function textOf(value) {
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
}

function charsOf(value) {
  if (value == null) return 0;
  return typeof value === 'string' ? value.length : JSON.stringify(value).length;
}

function renderToolDetail(body, tool) {
  if (tool.description) {
    body.appendChild(
      block('Description', textPanel(tool.description, { clamp: tool.description.length > 900 }), {
        chips: [{ text: `${compactNum(Math.round(tool.description.length / 4))} tok` }],
        copy: tool.description,
      })
    );
  }

  const schema = tool.input_schema || {};
  const props = schema.properties || {};
  const required = new Set(schema.required || []);
  const names = Object.keys(props);

  if (names.length) {
    const list = document.createElement('div');
    list.className = 'flex flex-col divide-y divide-edge dark:divide-edge-dk border border-edge dark:border-edge-dk rounded-xl overflow-hidden';
    for (const name of names) {
      const p = props[name] || {};
      const type = p.type || (p.enum ? 'enum' : p.anyOf ? 'anyOf' : p.oneOf ? 'oneOf' : '—');
      const rowNode = document.createElement('div');
      rowNode.className = 'px-4 py-3';
      rowNode.innerHTML = `
        <div class="flex items-center gap-2 flex-wrap">
          <span class="font-mono text-[12px] font-semibold">${escapeHtml(name)}</span>
          <span class="chip">${escapeHtml(Array.isArray(type) ? type.join(' | ') : String(type))}</span>
          ${required.has(name) ? '<span class="chip" data-tone="accent">required</span>' : ''}
        </div>
        ${
          p.description
            ? `<p class="mt-1.5 text-[12.5px] leading-relaxed text-ink/75 dark:text-ink-dk/75">${escapeHtml(
                String(p.description).slice(0, 400)
              )}${String(p.description).length > 400 ? '…' : ''}</p>`
            : ''
        }`;
      list.appendChild(rowNode);
    }
    body.appendChild(
      block('Parameters', list, {
        chips: [{ text: `${names.length} · ${required.size} required` }],
      })
    );
  }

  body.appendChild(
    block('Input schema', jsonPanel(schema), {
      chips: [{ text: `${compactNum(Math.round(charsOf(schema) / 4))} tok` }],
      copy: JSON.stringify(schema, null, 2),
    })
  );
}

function renderContentBlocks(body, content, title) {
  if (content == null) {
    body.appendChild(block(title, textPanel('(empty)')));
    return;
  }
  if (typeof content === 'string') {
    body.appendChild(
      block(title, textPanel(content, { clamp: content.length > 1200 }), {
        chips: [{ text: `${compactNum(Math.round(content.length / 4))} tok` }],
        copy: content,
      })
    );
    return;
  }
  const blocks = Array.isArray(content) ? content : [content];
  blocks.forEach((b, i) => {
    const type = (b && b.type) || 'unknown';
    const chips = [{ text: type, tone: type === 'tool_use' ? 'accent' : type === 'tool_result' ? 'signal' : undefined }];
    if (b && b.cache_control) chips.push({ text: `cache: ${b.cache_control.type || 'on'}`, tone: 'signal' });
    if (b && b.is_error) chips.push({ text: 'error', tone: 'accent' });
    chips.push({ text: `${compactNum(Math.round(charsOf(b) / 4))} tok` });

    let node;
    if (type === 'text' || type === 'thinking') {
      const t = b.text || b.thinking || '';
      node = textPanel(t, { clamp: t.length > 1200 });
    } else if (type === 'tool_use') {
      const wrap = document.createElement('div');
      wrap.className = 'flex flex-col gap-2';
      wrap.innerHTML = `<div class="font-mono text-[12px] font-semibold">${escapeHtml(b.name || '(unnamed)')}</div>`;
      wrap.appendChild(jsonPanel(b.input ?? {}));
      node = wrap;
    } else if (type === 'tool_result') {
      const wrap = document.createElement('div');
      wrap.className = 'flex flex-col gap-2';
      if (b.tool_use_id) {
        wrap.innerHTML = `<div class="font-mono text-[11.5px] text-dim dark:text-dim-dk">for ${escapeHtml(b.tool_use_id)}</div>`;
      }
      const inner = b.content;
      const flat =
        typeof inner === 'string'
          ? inner
          : Array.isArray(inner)
          ? inner.map((x) => (x && x.type === 'text' ? x.text : textOf(x))).join('\n')
          : textOf(inner);
      wrap.appendChild(textPanel(flat, { clamp: flat.length > 1200 }));
      node = wrap;
    } else {
      node = jsonPanel(b);
    }

    body.appendChild(block(`${title} · block[${i}]`, node, { chips, copy: textOf(b) }));
  });
}

function openDrawer(section, breakdown) {
  const drawer = el('drawer');
  const resolved = resolveSection(section);
  const body = el('drawer-body');

  el('drawer-kind').textContent =
    resolved.kind === 'tool' ? 'Tool definition' : resolved.kind === 'system' ? 'System prompt' : resolved.kind === 'message' ? 'Message' : 'Section';
  el('drawer-title').textContent = section.label;

  const share = breakdown && breakdown.totalChars ? (section.chars / breakdown.totalChars) * 100 : 0;
  el('drawer-stats').innerHTML = [
    ['approx tokens', compactNum(section.approxTokens)],
    ['characters', compactNum(section.chars)],
    ['of request', `${share < 1 ? share.toFixed(1) : Math.round(share)}%`],
  ]
    .map(([k, v]) => `<div class="drawer-stat"><dt>${k}</dt><dd>${escapeHtml(v)}</dd></div>`)
    .join('');

  body.innerHTML = '';

  if (!resolved.data) {
    body.appendChild(textPanel('This section could not be resolved back to the captured request body.'));
  } else if (resolved.kind === 'tool') {
    renderToolDetail(body, resolved.data);
  } else if (resolved.kind === 'system') {
    renderContentBlocks(body, resolved.data, 'System');
  } else if (resolved.kind === 'message') {
    const msg = resolved.data;
    const roleRow = document.createElement('div');
    roleRow.className = 'flex items-center gap-2';
    roleRow.innerHTML = `<span class="chip" data-tone="accent">${escapeHtml(msg.role || 'unknown')}</span>
      <span class="chip">${Array.isArray(msg.content) ? msg.content.length : 1} block${
      Array.isArray(msg.content) && msg.content.length !== 1 ? 's' : ''
    }</span>`;
    body.appendChild(roleRow);
    renderContentBlocks(body, msg.content, 'Content');
  }

  body.scrollTop = 0;
  drawer.hidden = false;
  el('drawer-backdrop').hidden = false;
  el('drawer-close').focus();
}

function closeDrawer() {
  el('drawer').hidden = true;
  el('drawer-backdrop').hidden = true;
}

function isDrawerOpen() {
  return !el('drawer').hidden;
}

/* Closing by hand is the moment a held-back live turn can be shown. */
function closeDrawerByUser() {
  closeDrawer();
  catchUp();
}

el('drawer-close').onclick = closeDrawerByUser;
el('drawer-backdrop').onclick = closeDrawerByUser;

/* ----------------------------------------------------------------- json */

function renderJson(container, value) {
  container.innerHTML = '';
  container.appendChild(jsonNode(value, true));
}

function jsonNode(value, open) {
  if (value === null || value === undefined) {
    const span = document.createElement('span');
    span.className = 'text-dim dark:text-dim-dk italic';
    span.textContent = 'null';
    return span;
  }
  if (typeof value === 'string') {
    const span = document.createElement('span');
    span.className = 'text-signal dark:text-signal-dk';
    span.textContent = JSON.stringify(value);
    return span;
  }
  if (typeof value === 'number') {
    const span = document.createElement('span');
    span.className = 'text-accent dark:text-accent-dk';
    span.textContent = String(value);
    return span;
  }
  if (typeof value === 'boolean') {
    const span = document.createElement('span');
    span.className = 'text-dim dark:text-dim-dk font-semibold';
    span.textContent = String(value);
    return span;
  }
  if (Array.isArray(value)) {
    return collapsible(`Array(${value.length})`, value.map((v, i) => [String(i), v]), open);
  }
  if (typeof value === 'object') {
    return collapsible('Object', Object.entries(value), open);
  }
  const span = document.createElement('span');
  span.textContent = String(value);
  return span;
}

function collapsible(summaryText, entries, open) {
  const details = document.createElement('details');
  if (open) details.open = true;
  const summary = document.createElement('summary');
  summary.className = 'text-dim dark:text-dim-dk';
  summary.textContent = summaryText;
  details.appendChild(summary);
  for (const [k, v] of entries) {
    const row = document.createElement('div');
    row.className = 'py-px';
    const keySpan = document.createElement('span');
    keySpan.className = 'text-ink dark:text-ink-dk font-semibold';
    keySpan.textContent = `${k}: `;
    row.appendChild(keySpan);
    row.appendChild(jsonNode(v, false));
    details.appendChild(row);
  }
  return details;
}

/* ------------------------------------------------------------- keyboard */

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && isDrawerOpen()) {
    closeDrawerByUser();
    return;
  }
  if (e.target instanceof HTMLInputElement || isDrawerOpen()) return;
  if (e.key === 'ArrowLeft' || e.key === 'k') selectTurn(state.turnIndex - 1);
  if (e.key === 'ArrowRight' || e.key === 'j') selectTurn(state.turnIndex + 1);
});

/* ------------------------------------------------------ inspection guard */

/* Only an explicit choice pins: picking an older turn in the ribbon, the
   chart or the arrows. Clicking around the newest turn does not — the view
   keeps following, and a live turn re-renders it in place with the scroll
   position kept. The two things a re-render would genuinely destroy are an
   open inspector and text being typed; while either is in progress the new
   turn is held back, and taken up as soon as the inspector closes. */
function isBusy() {
  const active = document.activeElement;
  return isDrawerOpen() || (active instanceof HTMLInputElement && el('detail').contains(active));
}

function catchUp() {
  if (!state.followPending || state.pinned) return;
  state.followPending = false;
  state.turnIndex = state.turns.length - 1;
  renderDetail();
}

/* ------------------------------------------------------------------- SSE */

function connectLive() {
  const src = new EventSource('/api/events');
  src.onopen = () => {
    el('live-dot').classList.add('bg-signal', 'dark:bg-signal-dk', 'live-dot-on');
    el('live-dot').classList.remove('bg-dim', 'dark:bg-dim-dk');
    el('live-label').textContent = 'live';
  };
  src.onerror = () => {
    el('live-dot').classList.remove('bg-signal', 'dark:bg-signal-dk', 'live-dot-on');
    el('live-dot').classList.add('bg-dim', 'dark:bg-dim-dk');
    el('live-label').textContent = 'reconnecting';
  };
  src.addEventListener('window', (evt) => {
    const update = JSON.parse(evt.data);
    if (update.sessionId !== state.sessionId) return;
    state.windows = update.windows && update.windows.models ? update.windows : { models: {}, usage: {} };
    if (!isBusy()) renderDetail();
  });
  src.onmessage = (evt) => {
    const turn = JSON.parse(evt.data);
    let session = state.sessions.find((s) => s.sessionId === turn.sessionId);
    if (!session) {
      session = { sessionId: turn.sessionId, turnCount: 0, lastActiveAt: null };
      state.sessions.unshift(session);
    }
    session.turnCount += 1;
    session.lastActiveAt = turn.timestamp;
    if (turn.call && turn.call.id === 'title') {
      const title = titleFromResponse(turn.response);
      if (title) session.title = title;
    }

    if (turn.sessionId === state.sessionId) {
      state.turns.push(turn);
      scheduleToolRefresh(turn.sessionId);
      if (state.pinned) {
        renderLiveTail();
      } else if (isBusy()) {
        state.followPending = true;
        renderLiveTail();
      } else {
        state.turnIndex = state.turns.length - 1;
        renderDetail();
      }
    }
    renderSessionList();
    refreshTurnCount();
  };
}

/* Mirrors the server's reading of Claude Code's title call, for sessions that
   get named while the page is open. */
function titleFromResponse(response) {
  const text = ((response && response.content) || [])
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('')
    .trim();
  if (!text) return null;
  try {
    const parsed = JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, ''));
    if (parsed && typeof parsed.title === 'string' && parsed.title.trim()) return parsed.title.trim();
  } catch {
    /* not JSON */
  }
  const line = text.split('\n')[0].trim();
  return line && line.length <= 120 ? line : null;
}

async function refreshTurnCount() {
  const health = await fetchJson('/api/health');
  el('turn-count').textContent = health.capturedTurns;
}

/* An armed delete disarms as soon as attention moves elsewhere, so a card is
   never left one stray click away from losing its capture. */
document.addEventListener('click', (ev) => {
  if (!state.pendingDelete && !state.deleteError) return;
  if (ev.target.closest('.session-del')) return;
  state.pendingDelete = null;
  state.deleteError = null;
  renderSessionList();
});

/* ----------------------------------------------------------------- theme */

/* Light or dark is the reader's call, and it outlives the tab: the choice is
   stored, re-applied before the first paint, and never overridden by the OS
   once it has been made. */
function setTheme(name, persist = true) {
  DARK = name === 'dark';
  document.documentElement.classList.toggle('dark', DARK);
  if (persist) {
    try {
      localStorage.setItem(THEME_KEY, DARK ? 'dark' : 'light');
    } catch {
      /* private mode: the switch still works, it just forgets */
    }
  }
  applyPalette();
  syncThemeSwitch();
  /* Chart.js and the SVG gauge were handed literal colours at draw time, so
     the only way to recolour them is to draw them again. */
  renderDetail();
  renderSessionList();
}

function syncThemeSwitch() {
  el('theme-light').setAttribute('aria-pressed', String(!DARK));
  el('theme-dark').setAttribute('aria-pressed', String(DARK));
}

function wireTheme() {
  el('theme-light').onclick = () => setTheme('light');
  el('theme-dark').onclick = () => setTheme('dark');
  syncThemeSwitch();
}

wireTheme();
renderDetail();
loadSessions();
connectLive();
refreshTurnCount();
