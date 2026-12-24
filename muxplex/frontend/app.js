// Phase 2b implementation — app.js

/**
 * Format a Unix timestamp (seconds) into a relative time string.
 * @param {number|null|undefined} ts - Unix timestamp in seconds
 * @returns {string}
 */
function formatTimestamp(ts) {
  if (ts == null) return '';
  const diff = Math.floor(Date.now() / 1000 - ts);
  if (diff < 60) return `${diff}s ago`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  return `${Math.floor(diff / 3600)}h ago`;
}

/**
 * Return the priority label for a session object.
 * @param {object} session
 * @returns {'bell'|'idle'}
 */
function sessionPriority(session) {
  const bell = session && session.bell;
  if (bell && bell.unseen_count > 0 && (bell.seen_at === null || bell.last_fired_at > bell.seen_at)) {
    return 'bell';
  }
  return 'idle';
}

/** Priority rank map used by sortByPriority. Lower rank = higher priority. */
const PRIORITY_RANK = { bell: 0, active: 1, idle: 2 };

/**
 * Sort an array of sessions by priority (ascending rank).
 * Returns a new array; does not mutate the original.
 * @param {object[]} sessions
 * @returns {object[]}
 */
function sortByPriority(sessions) {
  return sessions.slice().sort((a, b) => {
    const rankA = PRIORITY_RANK[sessionPriority(a)] ?? 2;
    const rankB = PRIORITY_RANK[sessionPriority(b)] ?? 2;
    return rankA - rankB;
  });
}

/**
 * Filter an array of sessions by a search query string.
 * Matches against session.name (case-insensitive substring match).
 * Returns all sessions when query is empty or null.
 * @param {object[]} sessions
 * @param {string|null} query
 * @returns {object[]}
 */
function filterByQuery(sessions, query) {
  if (!query) return sessions;
  const q = query.toLowerCase();
  return sessions.filter((s) => (s.name || '').toLowerCase().includes(q));
}

/**
 * Detect which sessions have transitioned to a new or increased bell/alert state.
 * Builds a Map of previous session keys (sessionKey || name) to their unseen_count, then returns
 * the names of next sessions whose bell.unseen_count > 0 AND > the previous count.
 * @param {object[]} prev - previous sessions array
 * @param {object[]} next - updated sessions array
 * @returns {string[]} names of sessions that newly have or increased bell count
 */
function detectBellTransitions(prev, next) {
  const prevMap = new Map(
    (prev || []).map((s) => [s.sessionKey || s.name, (s.bell && s.bell.unseen_count) || 0]),
  );
  return (next || [])
    .filter((s) => {
      const unseen = s.bell && s.bell.unseen_count;
      if (!unseen || unseen <= 0) return false;
      const key = s.sessionKey || s.name;
      const prevCount = prevMap.has(key) ? prevMap.get(key) : 0;
      return unseen > prevCount;
    })
    .map((s) => s.name);
}

/**
 * Generate a pseudo-random device ID string.
 * Format: 'd-' followed by 8 alphanumeric characters.
 * @returns {string}
 */
function generateDeviceId() {
  return 'd-' + Math.random().toString(36).padEnd(10, '0').slice(2, 10);
}

/**
 * Build a heartbeat payload object for the current device/view state.
 * @param {string} device_id - The generated device identifier
 * @param {string|null} viewing_session - The session currently being viewed, or null
 * @param {string} view_mode - Current view mode (e.g. 'split', 'full')
 * @param {number} last_interaction_at - Unix timestamp of last user interaction
 * @returns {object}
 */
function buildHeartbeatPayload(device_id, viewing_session, view_mode, last_interaction_at) {
  const label =
    typeof navigator !== 'undefined' && navigator.userAgent
      ? navigator.userAgent.slice(0, 50)
      : 'unknown';
  return {
    device_id,
    label,
    viewing_session,
    view_mode,
    last_interaction_at,
  };
}

// ─── Runtime constants ────────────────────────────────────────────────────────
const POLL_MS = 2000;
const HEARTBEAT_MS = 5000;
const MOBILE_THRESHOLD = 600;
// After a local openSession, ignore poll-driven reconcile for this long so our
// own in-flight PATCH /api/state isn't read back stale and yank us off the
// session we just clicked. Must exceed one poll cycle. See reconcileViewingSession.
const RECONCILE_GRACE_MS = 3000;

// ─── App state ────────────────────────────────────────────────────────────────
let _deviceId = '';
let _currentSessions = [];
let _viewingSession = null;
let _viewingRemoteId = '';
let _lastLocalOpenAt = 0;  // Last local navigation commit (reconcile grace guard)
// A single browser must not overlap /connect mutations on the shared ttyd.
// Intents are coalesced before starting, and in-flight mutations finish in
// order; stale continuations are never allowed to re-mount the terminal.
let _navigationSeq = 0;
let _pendingNavigationId = 0;
let _navigationQueue = Promise.resolve();
let _lastCommittedNavigation = null; // {name, remoteId, connectionId} from server
let _viewMode = 'grid';
let _lastInteractionAt = Date.now() / 1000;
let _pollingTimer;
let _heartbeatTimer;
let _notificationPermission = 'default';
let _pollFailCount = 0;
let _previewPopover = null;
let _previewTimer = null;

var _previewSessionName = null;  // track by NAME, not DOM element
var _previewRemoteId = '';       // remoteId of the previewed session — disambiguates same-named
                                 // sessions across federated devices (sessionKey = device_id:name)

// Flyout menu state
let _flyoutMenuEl = null;
let _flyoutSubmenuEl = null;
let _flyoutSessionKey = null;
let _flyoutSessionName = null;
let _flyoutRemoteId = null;

/**
 * Data map of menu item definitions keyed by view type.
 * Each entry is an array of item config objects with:
 *   { label, action, className?, separator? }
 * The 'user' view type uses a unified Views submenu (no separate Remove item).
 */
const FLYOUT_MENU_MAP = {
  'all': [
    { label: 'Add to View\u2026', action: 'add-to-view', className: 'flyout-menu__item--has-submenu' },
    { label: 'Rename\u2026', action: 'rename', localOnly: true },
    { label: 'Hide', action: 'hide' },
    { separator: true },
    { label: 'Kill Session', action: 'kill', className: 'flyout-menu__item--danger' },
  ],
  'user': [
    { label: 'Add to View\u2026', action: 'add-to-view', className: 'flyout-menu__item--has-submenu' },
    { label: 'Rename\u2026', action: 'rename', localOnly: true },
    { label: 'Hide', action: 'hide' },
    { separator: true },
    { label: 'Kill Session', action: 'kill', className: 'flyout-menu__item--danger' },
  ],
  'hidden': [
    { label: 'Unhide', action: 'unhide' },
    { label: 'Unhide & Add to View\u2026', action: 'unhide-add-to-view', className: 'flyout-menu__item--has-submenu' },
    { label: 'Rename\u2026', action: 'rename', localOnly: true },
    { separator: true },
    { label: 'Kill Session', action: 'kill', className: 'flyout-menu__item--danger' },
  ],
};

/** Filter flyout items to those valid for the current target. localOnly items
 *  (e.g. Rename \u2014 v0.9 local-only) are dropped for remote sessions. */
function _flyoutItemsFor(items) {
  if (!_flyoutRemoteId) return items;
  return items.filter(function (it) { return !it.localOnly; });
}

/**
 * Build the flyout menu HTML string based on the active view type.
 * Uses FLYOUT_MENU_MAP to generate items — no if/else chains.
 * @returns {string} HTML for the menu items
 */
function _buildFlyoutMenuItems() {
  // Determine view type: 'all', 'hidden', or 'user'
  var viewType = _activeView;
  if (viewType !== 'all' && viewType !== 'hidden') {
    viewType = 'user';
  }

  var items = _flyoutItemsFor(FLYOUT_MENU_MAP[viewType] || FLYOUT_MENU_MAP['all']);
  var html = '';

  for (var i = 0; i < items.length; i++) {
    var item = items[i];
    if (item.separator) {
      html += '<div class="flyout-menu__separator" role="separator"></div>';
      continue;
    }

    var label = item.label;
    // Inject view name for "Remove from {viewName}"
    if (label.indexOf('{viewName}') !== -1) {
      var displayName = _activeView;
      if (displayName.length > 20) {
        displayName = displayName.substring(0, 20) + '\u2026';
      }
      label = label.replace('{viewName}', escapeHtml(displayName));
    }

    var cls = 'flyout-menu__item';
    if (item.className) cls += ' ' + item.className;

    var titleAttr = '';
    if (item.action === 'remove-from-view' && _activeView && _activeView.length > 20) {
      titleAttr = ' title="Remove from ' + escapeHtml(_activeView) + '"';
    }

    html += '<button class="' + cls + '" role="menuitem" data-action="' + item.action + '"' + titleAttr + '>';
    html += label;
    html += '</button>';
  }

  return html;
}

// ─── Settings state ───────────────────────────────────────────────────────────
let _settingsOpen = false;
let _serverSettings = null;
let _gridViewMode = 'flat';
let _activeFilterDevice = 'all';
let _activeView = 'all';
let _localDeviceId = null;
const DISPLAY_DEFAULTS = {
  fontSize: 14,
  hoverPreviewDelay: 1500,
  gridColumns: 'auto',
  bellSound: false,
  viewMode: 'auto',
  showDeviceBadges: true,        // show device name labels on tiles/sidebar
  showHoverPreview: true,        // show hover preview popover on tile hover
  activityIndicator: 'both',     // 'none' | 'glow' | 'dot' | 'both'
  gridViewMode: 'flat',          // 'flat' | 'grouped'
};

var VIEW_MODES = ['auto', 'fit'];
const NEW_SESSION_DEFAULT_TEMPLATE = 'tmux new-session -d -s {name}';
const DELETE_SESSION_DEFAULT_TEMPLATE = 'tmux kill-session -t {name}';

// ─── DOM helpers ──────────────────────────────────────────────────────────────
function $(id) {
  return document.getElementById(id);
}

function on(el, ev, fn) {
  if (el) el.addEventListener(ev, fn);
}

function isMobile() {
  return window.innerWidth < MOBILE_THRESHOLD;
}

// ─── Fetch wrapper ────────────────────────────────────────────────────────────
async function api(method, path, body) {
  const opts = { method, headers: {} };
  if (body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(path, opts);
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status}: ${res.statusText}`);
    err.status = res.status;
    throw err;
  }
  return res;
}

// ─── Device ID ────────────────────────────────────────────────────────────────

function initDeviceId() {
  const STORAGE_KEY = 'tmux-web-device-id';
  try {
    let id = localStorage.getItem(STORAGE_KEY);
    if (!id) {
      id = generateDeviceId();
      try { localStorage.setItem(STORAGE_KEY, id); } catch (_) { /* blocked — ok */ }
    }
    _deviceId = id;
  } catch (_) {
    // localStorage blocked (Tracking Prevention, private browsing, etc.)
    // Fall back to a session-only device ID — not persisted but functional
    if (!_deviceId) _deviceId = generateDeviceId();
  }
}

// ─── Interaction tracking ─────────────────────────────────────────────────────
function trackInteraction() {
  _lastInteractionAt = Math.floor(Date.now() / 1000);
}

// ─── State restoration ───────────────────────────────────────────────────────
/**
 * Restore application state from the server on page load.
 * Calls GET /api/state and, if an active session exists, re-opens it,
 * skipping only the zoom animation (ttyd is re-spawned to handle service restarts).
 * Always resolves — errors are logged as warnings so the app can start normally.
 * @returns {Promise<void>}
 */
async function restoreState() {
  try {
    const res = await api('GET', '/api/state');
    const state = await res.json();
    if (state.active_view) {
      _activeView = state.active_view;
    }
    if (state.active_session) {
      await openSession(state.active_session, {
        skipAnimation: true,
        remoteId: state.active_remote_id || '',
      });
    }
  } catch (err) {
    console.warn('[restoreState] could not restore previous session:', err);
  }
}

// ─── Connection status ──────────────────────────────────────────────────────────────────────────
/**
 * Update the #connection-status indicator element.
 * @param {'ok'|'warn'|'err'} level
 */
function setConnectionStatus(level) {
  const el = $('connection-status');
  if (!el) return;
  const map = {
    ok:   { text: '●',        cls: 'connection-status--ok' },
    warn: { text: '◌ slow',   cls: 'connection-status--warn' },
    err:  { text: '✕ offline', cls: 'connection-status--err' },
  };
  const s = map[level];
  if (!s) return;
  el.textContent = s.text;
  el.className = s.cls;
}

// ─── Session polling ─────────────────────────────────────────────────────────────────────────────
/**
 * Reconcile the locally-tracked viewing session against the server's shared
 * active_session. muxplex serves every browser/tab from ONE shared ttyd, so when
 * another client on this machine opens a different session our terminal follows
 * that shared ttyd while local _viewingSession goes stale — leaving the sidebar
 * highlighting the wrong session and the click-idempotency guard dead (re-clicking
 * the highlighted session becomes a no-op). Adopt whatever the server reports as
 * active so the sidebar + hover-preview guard track the truly-displayed session.
 * Re-attach is client-only (reconcileOnly) — we never re-issue /connect, which
 * would kill+respawn the shared ttyd and disrupt the client that made the switch.
 * Skipped within RECONCILE_GRACE_MS of a local open so our own in-flight PATCH
 * isn't read back stale. Only called while a session is open (fullscreen view).
 *
 * The server's active session now rides ALONG WITH the poll response (the
 * X-Muxplex-Active-* headers set by /api/sessions and /api/federation/sessions),
 * so the common path costs ZERO extra requests — this used to issue a second
 * GET /api/state every 2s per fullscreen tab, doubling the request rate and
 * adding a blocking state read server-side. *viewing* is that folded hint.
 * When no hint is available (header stripped by a proxy, or an older server)
 * we fall back to the original GET /api/state read so convergence still
 * happens — never silently stop reconciling.
 * @param {{name: string|null, remoteId: string}|null} [viewing] folded server state
 * @returns {Promise<void>}
 */
async function reconcileViewingSession(viewing) {
  if (_pendingNavigationId || Date.now() - _lastLocalOpenAt < RECONCILE_GRACE_MS) return;
  const observedNavigation = _navigationSeq;
  try {
    let serverName, serverRid, serverLease;
    if (viewing) {
      serverName = viewing.name || null;
      serverRid = viewing.remoteId || '';
      serverLease = viewing.connectionId || '';
    } else {
      const res = await api('GET', '/api/state');
      const state = await res.json();
      serverName = state.active_session || null;
      serverRid = state.active_remote_id == null ? '' : String(state.active_remote_id);
      serverLease = state.active_connection_id || '';
    }
    // A state fallback GET can finish after a new local click. Never adopt its
    // stale result, and never follow an old poll during a pending navigation.
    if (observedNavigation !== _navigationSeq || _pendingNavigationId ||
        Date.now() - _lastLocalOpenAt < RECONCILE_GRACE_MS) return;
    // Never adopt a session without a server-issued ttyd attachment lease:
    // that would allow a legacy session-agnostic WebSocket to hit the wrong chat.
    if (!serverName || !serverLease) return;
    var sameLease = !!_lastCommittedNavigation &&
        _lastCommittedNavigation.connectionId === serverLease;
    if (sameLease && serverRid === (_viewingRemoteId || '')) {
      if (serverName === _viewingSession) return;
      // Every new attach issues a new lease, so the SAME lease under another name
      // is this very terminal, renamed in another browser. Relabel it in place:
      // re-opening would drop a healthy connection and redraw the screen.
      // (Unless the terminal already gave up on the old name: then do re-open.)
      if (serverRid === '' && _applySessionRename(_viewingSession, serverName)) return;
    }
    await openSession(serverName, {
      remoteId: serverRid, connectionId: serverLease,
      skipAnimation: true, reconcileOnly: true
    });
  } catch (err) {
    // Non-fatal: pollSessions owns connection-status; a failed reconcile just
    // leaves local state as-is until the next poll retries.
  }
}

/**
 * Read the server's shared active session out of a poll response's headers.
 * Values are percent-encoded (session names may be non-ASCII; HTTP header
 * values are latin-1). Returns null when the headers are absent — the caller
 * then falls back to GET /api/state.
 * @param {Response} res
 * @returns {{name: string|null, remoteId: string}|null}
 */
function readViewingHeaders(res) {
  try {
    const h = res && res.headers;
    if (!h || typeof h.get !== 'function') return null;
    const rawName = h.get('X-Muxplex-Active-Session');
    if (rawName === null || rawName === undefined) return null;
    const rawRid = h.get('X-Muxplex-Active-Remote-Id') || '';
    const rawLease = h.get('X-Muxplex-Active-Connection-Id') || '';
    return {
      name: decodeURIComponent(rawName) || null,
      remoteId: decodeURIComponent(rawRid),
      connectionId: decodeURIComponent(rawLease)
    };
  } catch (_) {
    return null;
  }
}

/**
 * Fetch sessions from the appropriate endpoint and update the UI.
 * Uses /api/federation/sessions when multi_device_enabled is true,
 * /api/sessions otherwise.
 * Called by startPolling.
 * @returns {Promise<void>}
 */
async function pollSessions() {
  const pollNavigation = _navigationSeq;
  try {
    var endpoint = (_serverSettings && _serverSettings.multi_device_enabled)
      ? '/api/federation/sessions'
      : '/api/sessions';
    const res = await api('GET', endpoint);
    // Shared active-session state rides on the poll response headers (item 2.6)
    // so reconcile below needs no second request.
    const viewing = readViewingHeaders(res);
    const sessions = await res.json();
    const prev = _currentSessions;
    _currentSessions = sessions;
    _pollFailCount = 0;
    setConnectionStatus('ok');
    // Recompute auto-views from fresh poll data, then re-validate the active
    // view against BOTH lists — a vanished view (deleted user view, or an
    // auto-view whose members died/got hidden) falls back to 'all' instead of
    // leaving a stale empty grid. switchView() persists the fallback.
    _autoViews = buildAutoViews(sessions, _serverSettings);
    var _resolved = _resolveActiveView(_activeView, (_serverSettings && _serverSettings.views) || [], _autoViews);
    if (_resolved !== _activeView) switchView(_resolved);
    renderGrid(sessions);
    renderViewPills();
    renderSidebar(sessions, _viewingSession, _viewingRemoteId);
    renderExpandedHeaderPills();
    if (_searchOpenFor) renderSearchResults(); // keep open results live
    handleBellTransitions(prev, sessions);
    updateSessionPill(sessions);
    updateFaviconBadge();
    updatePageTitle();
    // Follow cross-browser session switches: while viewing a session, adopt the
    // server's shared active_session if another client repointed the shared ttyd.
    if (_viewMode === 'fullscreen' && _viewingSession != null &&
        pollNavigation === _navigationSeq) await reconcileViewingSession(viewing);
  } catch (err) {
    _pollFailCount++;
    setConnectionStatus(_pollFailCount <= 2 ? 'warn' : 'err');
  }
}

/**
 * Start the session polling loop. Guards against double-start.
 * Uses self-scheduling setTimeout so at most one poll is in-flight at a time.
 * If a poll takes longer than POLL_MS, the next poll starts POLL_MS after it
 * finishes — never while it is still running.
 */
function startPolling() {
  if (_pollingTimer) return;
  _pollingTimer = true; // sentinel: prevents double-start before first setTimeout fires
  async function pollLoop() {
    await pollSessions();
    _pollingTimer = setTimeout(pollLoop, POLL_MS);
  }
  pollLoop();
}

// ─── Grid rendering ──────────────────────────────────────────────────────────

/**
 * Escape HTML special characters to safe entities.
 * @param {string} str
 * @returns {string}
 */
function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// ---------------------------------------------------------------------------
// ANSI escape → HTML span converter (SGR codes only)
// Converts terminal color sequences to <span> tags with inline styles.
// ---------------------------------------------------------------------------
var ANSI_COLORS = [
  '#2e3436','#cc0000','#4e9a06','#c4a000','#3465a4','#75507b','#06989a','#d3d7cf',
  '#555753','#ef2929','#8ae234','#fce94f','#729fcf','#ad7fa8','#34e2e2','#eeeeec'
];

function ansiToHtml(raw) {
  if (!raw) return '';
  var out = '';
  var spans = 0;
  var i = 0;
  var len = raw.length;

  while (i < len) {
    // Look for ESC [ ... m  (SGR sequence)
    if (raw[i] === '\x1b' && raw[i + 1] === '[') {
      var j = i + 2;
      while (j < len && raw[j] !== 'm' && j - i < 20) j++;
      if (j < len && raw[j] === 'm') {
        var params = raw.substring(i + 2, j).split(';');
        var style = ansiParamsToStyle(params);
        if (style === 'reset') {
          // Close all open spans
          while (spans > 0) { out += '</span>'; spans--; }
        } else if (style) {
          out += '<span style="' + style + '">';
          spans++;
        }
        i = j + 1;
        continue;
      }
    }
    // Escape HTML characters
    var ch = raw[i];
    if (ch === '<') out += '&lt;';
    else if (ch === '>') out += '&gt;';
    else if (ch === '&') out += '&amp;';
    else if (ch === '"') out += '&quot;';
    else out += ch;
    i++;
  }
  while (spans > 0) { out += '</span>'; spans--; }
  return out;
}

function ansiParamsToStyle(params) {
  var styles = [];
  var k = 0;
  while (k < params.length) {
    var p = parseInt(params[k], 10) || 0;
    if (p === 0) return 'reset';
    if (p === 1) styles.push('font-weight:bold');
    else if (p === 2) styles.push('opacity:0.7');
    else if (p === 3) styles.push('font-style:italic');
    else if (p === 4) styles.push('text-decoration:underline');
    else if (p === 7) styles.push('filter:invert(1)');
    else if (p === 9) styles.push('text-decoration:line-through');
    else if (p >= 30 && p <= 37) styles.push('color:' + ANSI_COLORS[p - 30]);
    else if (p === 38 && params[k + 1] === '5') {
      var c = parseInt(params[k + 2], 10) || 0;
      styles.push('color:' + ansi256Color(c));
      k += 2;
    }
    else if (p === 39) styles.push('color:inherit');
    else if (p >= 40 && p <= 47) styles.push('background:' + ANSI_COLORS[p - 40]);
    else if (p === 48 && params[k + 1] === '5') {
      var c2 = parseInt(params[k + 2], 10) || 0;
      styles.push('background:' + ansi256Color(c2));
      k += 2;
    }
    else if (p === 49) styles.push('background:inherit');
    else if (p >= 90 && p <= 97) styles.push('color:' + ANSI_COLORS[p - 90 + 8]);
    else if (p >= 100 && p <= 107) styles.push('background:' + ANSI_COLORS[p - 100 + 8]);
    k++;
  }
  return styles.length ? styles.join(';') : '';
}

function ansi256Color(n) {
  if (n < 16) return ANSI_COLORS[n];
  if (n >= 232) { var g = 8 + (n - 232) * 10; return 'rgb(' + g + ',' + g + ',' + g + ')'; }
  n -= 16;
  var r = Math.floor(n / 36) * 51;
  var g2 = Math.floor((n % 36) / 6) * 51;
  var b = (n % 6) * 51;
  return 'rgb(' + r + ',' + g2 + ',' + b + ')';
}

/**
 * Build the HTML string for a single session tile.
 * @param {object} session
 * @param {number} index
 * @param {boolean} mobile
 * @returns {string}
 */
function buildTileHTML(session, index, mobile) {
  const priority = sessionPriority(session);
  const isBell = priority === 'bell';

  var ds = getDisplaySettings();
  var actIndicator = ds.activityIndicator !== undefined ? ds.activityIndicator : 'both';

  let classes = 'session-tile';
  // Glow (full border + inner glow): applied when actIndicator is 'glow' or 'both'
  if (isBell && (actIndicator === 'glow' || actIndicator === 'both')) classes += ' session-tile--bell';
  // Edge bar only (left border amber, no glow): applied when actIndicator is 'dot' or 'both'
  if (isBell && (actIndicator === 'dot' || actIndicator === 'both')) classes += ' session-tile--edge-bell';
  if (mobile) classes += ` session-tile--tier-${priority}`;

  const name = session.name || '';
  const escapedName = escapeHtml(name);
  const timeStr = formatTimestamp(session.last_activity_at || null);

  // Device badge — shown inside tile-meta, before timestamp with · separator
  // Shown when multiple sources configured AND session has a device name
  let badgeHtml = '';
  if (_serverSettings && _serverSettings.multi_device_enabled && session.deviceName && ds.showDeviceBadges !== false) {
    badgeHtml = `<span class="device-badge">${escapeHtml(session.deviceName)}</span>`;
  }

  // Last N lines of snapshot — show more in fit mode so tall tiles fill
  const snapshot = session.snapshot || '';
  var _lineCount = (ds.viewMode === 'fit') ? -80 : -20;
  // Trim trailing blank lines from the FULL snapshot FIRST — sessions with the cursor
  // near the top (e.g. fresh tunnel/ssh session) have content at rows 1-2 and rows 3-40
  // blank. slice(-20) would grab the last 20 rows (all blank); trimming after slice
  // then removes everything → empty preview. Trim first so slice sees only content rows.
  var allLines = snapshot.split('\n');
  while (allLines.length > 0 && allLines[allLines.length - 1].trim() === '') {
    allLines.pop();
  }
  const lastLines = allLines.slice(_lineCount).join('\n');

  // Use remoteId (null for local sessions, device_id string for remote sessions) so
  // openSession() can correctly distinguish local vs federation routing.
  // deviceId is the local device's own UUID for local sessions — using it here would
  // cause openSession() to route local sessions through /api/federation/{deviceId}/…
  // which returns 404 because the local device is not a registered remote instance.
  const remoteIdAttr = session.remoteId != null ? ` data-remote-id="${escapeHtml(String(session.remoteId))}"` : '';
  return (
    `<article class="${classes}" data-session="${escapedName}" data-session-key="${escapeHtml(session.sessionKey || name)}"${remoteIdAttr} tabindex="0" role="listitem" aria-label="${escapedName}">` +
    `<div class="tile-header">` +
    `<span class="tile-name">${escapeHtml(name)}</span>` +
    `${badgeHtml}` +
    `<span class="tile-meta">${escapeHtml(timeStr)}</span>` +
    `<button class="tile-options-btn" data-session="${escapedName}" aria-label="Session options" aria-haspopup="true">&#8942;</button>` +
    `</div>` +
    `<div class="tile-body"><pre>${ansiToHtml(lastLines)}</pre></div>` +
    `</article>`
  );
}

/**
 * Build the HTML string for a single session sidebar card.
 * @param {object} session
 * @param {string} currentSession - name of the currently active session
 * @param {string} currentRemoteId - remoteId of the currently active session
 * @returns {string}
 */
function buildSidebarHTML(session, currentSession, currentRemoteId) {
  const name = session.name || '';
  const escapedName = escapeHtml(name);
  const isActive = name === currentSession && (session.remoteId ?? '') === (currentRemoteId ?? '');

  var ds = getDisplaySettings();
  var actIndicator = ds.activityIndicator !== undefined ? ds.activityIndicator : 'both';

  const unseen = session.bell && session.bell.unseen_count;
  const isBell = unseen && unseen > 0;

  let classes = 'sidebar-item';
  if (isActive) classes += ' sidebar-item--active';
  // Glow (full border + inner glow): applied when actIndicator is 'glow' or 'both'
  if (isBell && (actIndicator === 'glow' || actIndicator === 'both')) classes += ' sidebar-item--bell';
  // Edge bar only (left border amber, no glow): applied when actIndicator is 'dot' or 'both'
  if (isBell && (actIndicator === 'dot' || actIndicator === 'both')) classes += ' sidebar-item--edge-bell';

  // Device badge — shown in header line when multi_device_enabled
  let badgeHtml = '';
  if (_serverSettings && _serverSettings.multi_device_enabled && session.deviceName && ds.showDeviceBadges !== false) {
    badgeHtml = `<span class="device-badge">${escapeHtml(session.deviceName)}</span>`;
  }

  // Last 20 lines of snapshot — trim trailing blanks from the FULL snapshot FIRST,
  // then slice. Sessions with the cursor near the top have content at rows 1-2 and
  // rows 3-40 blank; slice(-20) would return only blank rows, then trim-after-slice
  // removes everything → empty preview. Trim first to keep meaningful content.
  const snapshot = session.snapshot || '';
  var allLines = snapshot.split('\n');
  while (allLines.length > 0 && allLines[allLines.length - 1].trim() === '') {
    allLines.pop();
  }
  const lastLines = allLines.slice(-20).join('\n');

  // Use remoteId (null for local sessions, device_id string for remote sessions).
  // Do NOT use deviceId here: for local sessions deviceId is the local machine's UUID
  // which is not a registered remote_instance, so routing through federation would 404.
  var _sidebarEffRemoteId = session.remoteId != null ? String(session.remoteId) : '';
  return (
    `<article class="${classes}" data-session="${escapedName}" data-session-key="${escapeHtml(session.sessionKey || name)}" data-remote-id="${escapeHtml(_sidebarEffRemoteId)}" tabindex="0" role="listitem">` +
    `<div class="sidebar-item-header">` +
    `<span class="sidebar-item-name">${escapedName}</span>` +
    badgeHtml +
    `<button class="tile-options-btn" data-session="${escapedName}" aria-label="Session options" aria-haspopup="true">&#8942;</button>` +
    `</div>` +
    `<div class="sidebar-item-body"><pre>${ansiToHtml(lastLines)}</pre></div>` +
    `</article>`
  );
}

/**
 * Build the HTML string for a generic status tile (auth_failed or unreachable).
 * @param {string} deviceName
 * @param {string} statusText
 * @param {string} statusClass
 * @returns {string}
 */
function buildStatusTileHTML(deviceName, statusText, statusClass) {
  return (
    '<article class="source-tile source-tile--' + statusClass + '">' +
    '<span class="source-tile__name">' + escapeHtml(deviceName || '') + '</span>' +
    '<span class="source-tile__badge">' + escapeHtml(statusText || '') + '</span>' +
    '</article>'
  );
}

// ---------------------------------------------------------------------------
// v2 visibility helpers — single source of truth for session filtering.
// See docs/plans/2026-05-17-hidden-state-redesign-design.md
// ---------------------------------------------------------------------------

// Returns true if the session key is in settings.hidden_sessions.
function isHidden(key, settings) {
  var hidden = (settings && settings.hidden_sessions) || [];
  return hidden.indexOf(key) !== -1;
}

// Canonical session-list filter. Single source of truth for "what is in this
// view right now". See docs/plans/2026-05-17-hidden-state-redesign-design.md.
// view: "all" | "hidden" | <user view name>
// options.includeHidden: when true, hidden sessions are NOT filtered out of
//   "all" or user views. Ignored for "hidden" (always shows only hidden).
function filterVisible(sessions, settings, view, options) {
  options = options || {};
  var includeHidden = options.includeHidden === true;
  var hiddenList = (settings && settings.hidden_sessions) || [];
  var live = (sessions || []).filter(function (s) { return !s.status; });

  function keyOf(s) { return s.sessionKey || s.name; }
  function isSessionHidden(s) {
    return hiddenList.indexOf(keyOf(s)) !== -1 || hiddenList.indexOf(s.name) !== -1;
  }

  if (view === "hidden") {
    return live.filter(isSessionHidden);
  }
  if (view === "all") {
    if (includeHidden) return live.slice();
    return live.filter(function (s) { return !isSessionHidden(s); });
  }

  // Auto-view ('dir:<key>'): membership is computed from live directory
  // metadata, never stored. Hidden sessions are always excluded (A6) —
  // includeHidden does not apply to auto-views.
  if (isAutoViewId(view)) {
    var groupKey = autoViewKey(view);
    return live.filter(function (s) {
      return sessionGroupKey(s) === groupKey && !isSessionHidden(s);
    });
  }

  var views = (settings && settings.views) || [];
  var userView = null;
  for (var i = 0; i < views.length; i++) {
    if (views[i].name === view) { userView = views[i]; break; }
  }
  if (!userView) return [];
  var members = userView.sessions || [];

  function inView(s) {
    return members.indexOf(keyOf(s)) !== -1 || members.indexOf(s.name) !== -1;
  }
  if (includeHidden) {
    return live.filter(inView);
  }
  return live.filter(function (s) { return inView(s) && !isSessionHidden(s); });
}

function visibleCount(sessions, settings, view, options) {
  return filterVisible(sessions, settings, view, options).length;
}

// ---------------------------------------------------------------------------
// Auto-views — virtual views synthesized from session directory metadata.
// Never persisted, never synced, never pruned; recomputed from poll data.
// Identity is namespaced ('dir:<key>') so a user view can never collide;
// display shows the bare key. Design:
// docs/plans/2026-06-05-cwd-auto-grouping-plan.md
// ---------------------------------------------------------------------------

var AUTO_VIEW_PREFIX = 'dir:';

/** True when *view* is a namespaced auto-view id ('dir:<key>'). */
function isAutoViewId(view) {
  return typeof view === 'string' && view.indexOf(AUTO_VIEW_PREFIX) === 0;
}

/** Bare group key of an auto-view id ('dir:qw-bridge' → 'qw-bridge'). */
function autoViewKey(viewId) {
  return isAutoViewId(viewId) ? viewId.slice(AUTO_VIEW_PREFIX.length) : viewId;
}

/**
 * Directory grouping key for a session: git repo name, falling back to the
 * cwd leaf directory (A13). Worktrees resolve identically under both. Returns
 * null when the session carries no path metadata (old federation remotes,
 * tmux race on a just-created session).
 */
function sessionGroupKey(s) {
  return (s && (s.gitRepo || s.cwdLeaf)) || null;
}

/**
 * Synthesize the auto-view list from live sessions. Pure — no DOM, no state.
 *
 * Rules:
 * - one auto-view per distinct sessionGroupKey() among live sessions (A1);
 * - hidden sessions and status sentinels are excluded from membership and
 *   counts (A6);
 * - groups need >= 2 member sessions (A8) — singletons are noise;
 * - disabled entirely when settings.autoViewsEnabled === false (A11);
 * - sorted alphabetically (case-insensitive) by key.
 *
 * @returns {Array<{id: string, name: string, sessions: string[]}>} id is the
 *   namespaced 'dir:<key>' identity; name is the bare key for display;
 *   sessions holds member session keys (sessionKey || name).
 */
function buildAutoViews(sessions, settings) {
  if (settings && settings.autoViewsEnabled === false) return [];

  var hiddenList = (settings && settings.hidden_sessions) || [];
  function keyOf(s) { return s.sessionKey || s.name; }
  function isSessionHidden(s) {
    return hiddenList.indexOf(keyOf(s)) !== -1 || hiddenList.indexOf(s.name) !== -1;
  }

  var groups = {};
  var pool = (sessions || []).filter(function (s) { return !s.status && !isSessionHidden(s); });
  for (var i = 0; i < pool.length; i++) {
    var key = sessionGroupKey(pool[i]);
    if (!key) continue;
    if (!groups[key]) groups[key] = [];
    groups[key].push(keyOf(pool[i]));
  }

  var out = [];
  for (var k in groups) {
    if (!Object.prototype.hasOwnProperty.call(groups, k)) continue;
    if (groups[k].length < 2) continue;
    out.push({ id: AUTO_VIEW_PREFIX + k, name: k, sessions: groups[k] });
  }
  out.sort(function (a, b) {
    var an = a.name.toLowerCase(), bn = b.name.toLowerCase();
    return an < bn ? -1 : an > bn ? 1 : 0;
  });
  return out;
}

// Auto-views recomputed each poll cycle (derived state — see buildAutoViews)
var _autoViews = [];

/**
 * Returns sessions filtered by the active view.
 *
 * Thin wrapper around filterVisible() — the canonical filter that is the
 * single source of truth for "what is in this view right now".
 * See docs/plans/2026-05-17-hidden-state-redesign-design.md.
 *
 * @param {object[]} sessions
 * @returns {object[]}
 */
function getVisibleSessions(sessions) {
  return filterVisible(sessions, _serverSettings, _activeView);
}

// =============================================================================
// Operation layer (Phase 2)
//
// Two layers:
//   1. Pure data ops: _opAddMembership/_opRemoveMembership/_opHide/_opUnhide —
//      narrow, composable, no side effects beyond their name. Operate on a
//      local settings object (typically a clone of _serverSettings) so callers
//      can compose multiple operations before PATCHing.
//   2. User-intent ops: hideSessionOp/unhideSessionOp/addSessionToViewOp/
//      removeSessionFromViewOp — express what the *user* meant. Some compose
//      multiple pure ops:
//        - hideSessionOp  = hide + removeFromAllViews  (asymmetric: v1
//          federation-safe; matches current UX)
//        - addSessionToViewOp = unhide + addMembership  (auto-unhide on add,
//          explicit composition)
//        - unhideSessionOp = unhide (orthogonal — does NOT touch membership)
//        - removeSessionFromViewOp = removeMembership (orthogonal — does NOT
//          hide)
//
//   The asymmetry between hideSessionOp (which removes from views) and
//   addSessionToViewOp (which unhides) is intentional. See
//   docs/plans/2026-05-17-hidden-state-redesign-design.md.
// =============================================================================

// --- Pure data ops ---

// Add `key` to view's session list if absent. No-op if view doesn't exist.
function _opAddMembership(state, viewName, key) {
  var views = state.views || [];
  for (var i = 0; i < views.length; i++) {
    if (views[i].name === viewName) {
      var sessions = views[i].sessions || [];
      if (sessions.indexOf(key) === -1) {
        sessions.push(key);
        views[i].sessions = sessions;
      }
      break;
    }
  }
}

// Remove `key` from view's session list. No-op if view or key absent.
function _opRemoveMembership(state, viewName, key) {
  var views = state.views || [];
  for (var i = 0; i < views.length; i++) {
    if (views[i].name === viewName) {
      var sessions = views[i].sessions || [];
      var pos = sessions.indexOf(key);
      if (pos !== -1) {
        sessions.splice(pos, 1);
        views[i].sessions = sessions;
      }
      break;
    }
  }
}

// Remove `key` from every view's session list.
function _opRemoveFromAllViews(state, key) {
  var views = state.views || [];
  for (var i = 0; i < views.length; i++) {
    var sessions = views[i].sessions || [];
    var pos = sessions.indexOf(key);
    if (pos !== -1) {
      sessions.splice(pos, 1);
      views[i].sessions = sessions;
    }
  }
}

// Append `key` to hidden_sessions if absent.
function _opHide(state, key) {
  if (state.hidden_sessions.indexOf(key) === -1) {
    state.hidden_sessions.push(key);
  }
}

// Remove `key` from hidden_sessions. No-op if absent.
function _opUnhide(state, key) {
  var pos = state.hidden_sessions.indexOf(key);
  if (pos !== -1) {
    state.hidden_sessions.splice(pos, 1);
  }
}

// Helper: deep-clone the bits we mutate (avoid touching the cached
// _serverSettings before the PATCH confirms).
function _cloneOpState(settings) {
  return JSON.parse(JSON.stringify({
    hidden_sessions: (settings && settings.hidden_sessions) || [],
    views: (settings && settings.views) || []
  }));
}

// --- User-intent ops ---
// Each returns the patch body for /api/settings.

// hideSessionOp: hide(k) + removeFromAllViews(k).
// Asymmetric — removes from all views. This is the v1 federation-safe
// behaviour; matching the current UX. Returns { hidden_sessions, views }.
function hideSessionOp(settings, key) {
  var state = _cloneOpState(settings);
  _opHide(state, key);
  _opRemoveFromAllViews(state, key);
  return { hidden_sessions: state.hidden_sessions, views: state.views };
}

// unhideSessionOp: unhide(k) only.
// Orthogonal — does NOT touch view membership. Returns { hidden_sessions }.
function unhideSessionOp(settings, key) {
  var state = _cloneOpState(settings);
  _opUnhide(state, key);
  return { hidden_sessions: state.hidden_sessions };
}

// addSessionToViewOp: unhide(k) + addMembership(k, viewName).
// Auto-unhide on add is explicit composition here, not an invariant
// enforced elsewhere. Returns { hidden_sessions, views }.
function addSessionToViewOp(settings, viewName, key) {
  var state = _cloneOpState(settings);
  _opUnhide(state, key);
  _opAddMembership(state, viewName, key);
  return { hidden_sessions: state.hidden_sessions, views: state.views };
}

// removeSessionFromViewOp: removeMembership(k, viewName) only.
// Orthogonal — does NOT hide the session. Returns { views }.
function removeSessionFromViewOp(settings, viewName, key) {
  var state = _cloneOpState(settings);
  _opRemoveMembership(state, viewName, key);
  return { views: state.views };
}

/**
 * Resolve the active view name against the known views list.
 *
 * If active_view is "all" or "hidden" it is always valid and returned as-is.
 * If active_view is an auto-view id ('dir:<key>') it is valid only while that
 * auto-view exists in the synthesized list — auto-views vanish when their
 * member sessions die, get hidden, or drop below the 2-session minimum.
 * If active_view matches a view name in the views list it is returned as-is.
 * Otherwise (e.g. the view was deleted while this device was offline) fall back
 * to "all" so the user always sees sessions rather than an empty/broken state.
 *
 * Called every poll cycle (after _autoViews recompute), so a vanished view —
 * user or auto — falls back cleanly instead of leaving a stale empty grid.
 *
 * @param {string} activeView - The stored active_view value from state.
 * @param {object[]} views - The views array from settings (each has a .name field).
 * @param {object[]} [autoViews] - Synthesized auto-views (each has an .id field).
 * @returns {string} Resolved view name — always "all", "hidden", a known view
 *   name, or a live auto-view id.
 */
function _resolveActiveView(activeView, views, autoViews) {
  if (activeView === 'all' || activeView === 'hidden') return activeView;
  if (isAutoViewId(activeView)) {
    var autos = autoViews || [];
    for (var ai = 0; ai < autos.length; ai++) {
      if (autos[ai].id === activeView) return activeView;
    }
    return 'all';
  }
  var list = views || [];
  for (var i = 0; i < list.length; i++) {
    if (list[i].name === activeView) return activeView;
  }
  return 'all';
}

/**
 * The sidebar as a flat list of render items: headings and session cards. Pure.
 *
 * Sessions are grouped by project folder with the header strip's own grouping
 * (buildStripFolderGroups: same folder identity, most recently used first, one-
 * session folders included), then a "(no folder)" group last (#34). Differences
 * from the strip are deliberate: this lists only what the selected view shows,
 * and each session appears exactly once.
 *
 * With several devices the folders sit under their device, so two machines' same-
 * named folders are never merged. With "Directory auto-views" off there are no
 * folder groups and the list is flat, as in the strip.
 *
 * Keys are stable across polls and reorders. Heading keys start with \u0001,
 * which no session key can (tmux does not allow control characters in names).
 *
 * @param {object[]} visible - sessions already filtered by the active view
 * @param {object|null} settings
 * @returns {Array<{key:string, session?:object, device?:string, folder?:string, nested?:boolean}>}
 *   an item is a card (`session`), a device heading, or a folder heading;
 *   `folder: null` is "(no folder)"
 */
function buildSidebarItems(visible, settings) {
  var multi = !!(settings && settings.multi_device_enabled);
  var devices = new Map();
  visible.forEach(function (s) {
    var name = multi ? (s.deviceName || 'Unknown') : '';
    var id = multi ? (s.remoteId != null ? String(s.remoteId) : '') + '\u0000' + name : '';
    if (!devices.has(id)) devices.set(id, { name: name, sessions: [] });
    devices.get(id).sessions.push(s);
  });

  var items = [];
  function addCard(s) { items.push({ key: _renderNodeKey(s), session: s }); }
  devices.forEach(function (dev, id) {
    if (multi) items.push({ key: '\u0001device\u0000' + id, device: dev.name });
    var groups = buildStripFolderGroups(dev.sessions, settings);
    groups.forEach(function (g) {
      items.push({ key: '\u0001folder\u0000' + id + '\u0000' + g.name, folder: g.name, nested: multi });
      g.sessions.forEach(addCard);
    });
    var rest = groups.length ? dev.sessions.filter(function (s) { return !sessionGroupKey(s); }) : dev.sessions;
    if (groups.length && rest.length) {
      items.push({ key: '\u0001nofolder\u0000' + id, folder: null, nested: multi });
    }
    rest.forEach(addCard);
  });
  return items;
}

/** HTML for one buildSidebarItems() heading (always one top-level node). */
function _sidebarHeadingHTML(item) {
  if (item.device != null) return '<h4 class="sidebar-device-header">' + escapeHtml(item.device) + '</h4>';
  var tag = item.nested ? 'h5' : 'h4';
  if (item.folder === null) return '<' + tag + ' class="sidebar-folder-header">(no folder)</' + tag + '>';
  return '<' + tag + ' class="sidebar-folder-header" title="' + escapeHtml(item.folder) + '">' +
    '<span aria-hidden="true">📁 </span>' + escapeHtml(item.folder) + '</' + tag + '>';
}

/**
 * Run `write()`, which may reorder or replace the sidebar's cards, without
 * losing the user's place:
 * - scroll: a scrolled list keeps the same card at the same height. Opening a
 *   session moves its folder to the top, which would push everything else down.
 *   At the very top it stays there, so the folder just used is what shows.
 * - focus: a replaced or moved card loses keyboard focus, so it is given back.
 * Layout is only read when the list is scrolled and its order changed.
 */
function _keepSidebarPlace(list, items, write) {
  var order = items.map(function (it) { return it.key; }).join('\u0002');
  var reordered = list._mxOrder !== order;
  list._mxOrder = order;

  var active = document.activeElement;
  var focused = active && active !== list && list.contains && list.contains(active) ? active : null;
  var focusedCard = focused && focused.closest('[data-session-key]');
  var focusKey = focusedCard && focusedCard._mxKey;
  var onOptions = !!focused && focused !== focusedCard;

  var top = list.scrollTop || 0;
  var before = [];
  if (reordered && top > 0) {
    // The folder now first is the one that moved: anchoring to it would follow it.
    var moved = {};
    var headings = 0;
    for (var i = 0; i < items.length && headings < 2; i++) {
      if (items[i].folder !== undefined) headings++;
      if (headings < 2) moved[items[i].key] = true;
    }
    for (var n = 0; n < list.children.length; n++) {
      var node = list.children[n];
      if (node._mxKey == null || moved[node._mxKey]) continue;
      if (node.offsetTop + node.offsetHeight <= list.offsetTop + top) continue;
      before.push({ key: node._mxKey, y: node.offsetTop });
    }
  }

  write();

  if (before.length || focusKey) {
    var byKey = {};
    for (var k = 0; k < list.children.length; k++) byKey[list.children[k]._mxKey] = list.children[k];
    for (var a = 0; a < before.length; a++) {
      var now = byKey[before[a].key];
      if (!now) continue; // that session ended; use the next card down
      list.scrollTop = top + (now.offsetTop - before[a].y);
      break;
    }
    var card = focusKey && byKey[focusKey];
    if (card && document.activeElement !== focused) {
      var target = onOptions ? card.querySelector('.tile-options-btn') : card;
      if (target) target.focus({ preventScroll: true });
    }
  }
}

/**
 * Render the session sidebar list. Only renders in fullscreen view.
 * Shows empty state when no sessions exist.
 * Click activation is delegated on #sidebar-list (bindStaticEventListeners).
 * @param {object[]} sessions
 * @param {string|null} currentSession - name of the currently active session
 * @param {string} [currentRemoteId] - remoteId of the currently active session
 */
function renderSidebar(sessions, currentSession, currentRemoteId) {
  if (_viewMode !== 'fullscreen') return;

  const list = $('sidebar-list');
  if (!list) return;

  const visible = getVisibleSessions(sessions);

  if (visible.length === 0) {
    // Guarded: an unconditional write here would thrash the DOM every poll cycle
    // whenever the fullscreen sidebar is empty.
    if (list._mxEmpty !== true) {
      list.innerHTML = '<div class="sidebar-empty">No sessions</div>';
      list._mxEmpty = true;
      list._mxTrailing = undefined;
    }
    return;
  }
  list._mxEmpty = false;

  const items = buildSidebarItems(visible, _serverSettings);
  function itemHTML(item) {
    return item.session ? buildSidebarHTML(item.session, currentSession, currentRemoteId) : _sidebarHeadingHTML(item);
  }

  if (!_canReconcile(list)) {
    list.innerHTML = items.map(itemHTML).join('');
    list._mxTrailing = undefined;
    return;
  }

  // Keyed reconciliation, one node per item: only cards whose content changed are
  // rebuilt, so a poll never replaces the whole list.  The card signature includes
  // currentSession/currentRemoteId because `sidebar-item--active` is baked into the
  // card's class string; a heading's content is fully described by its key.
  var sbEpoch = _renderSettingsEpoch(isMobile());
  _keepSidebarPlace(list, items, function () {
    _reconcileKeyedList(
      list,
      items,
      function (item) { return item.key; },
      function (item) {
        return item.session ? _sidebarSignature(item.session, sbEpoch, currentSession, currentRemoteId) : 'heading';
      },
      itemHTML,
      ''
    );
  });

  // Click activation is delegated once on #sidebar-list in
  // bindStaticEventListeners (contract #3) — items are re-rendered every poll,
  // so per-item binds here would stack without bound behind a render guard.
}

const SIDEBAR_NARROW_THRESHOLD = 960;

// ── Pinned sidebar (#33) ──
// A pinned sidebar stays open through session switches and clicks in the
// terminal, and always sits BESIDE the terminal: below 960px, where an unpinned
// one floats over it, the pin puts it back in the row (CSS, .sidebar--pinned).
// Below MOBILE_THRESHOLD there is no room for both, so the pin is ignored there.
//
// The pin is stored per BROWSER, not in server settings like sidebarOpen: those
// are shared by every screen that opens this server (and synced to peers), and a
// tablet and a wide monitor should not overrule each other's layout.
//
// Nothing here resizes the terminal. Its ResizeObserver sees the new width and
// refits (terminal.js is the only owner of terminal geometry, contract #11).
const SIDEBAR_PIN_KEY = 'muxplex.sidebarPinned';
let _sidebarPinned = null; // null until first read

function _isSidebarPinned() {
  if (_sidebarPinned === null) {
    try { _sidebarPinned = localStorage.getItem(SIDEBAR_PIN_KEY) === '1'; } catch (_) { _sidebarPinned = false; }
  }
  return _sidebarPinned;
}

function _setSidebarPinned(pinned) {
  _sidebarPinned = pinned;
  // Blocked storage still pins for the life of this page
  try { localStorage.setItem(SIDEBAR_PIN_KEY, pinned ? '1' : '0'); } catch (_) { /* ok */ }
}

/** Is the pin on AND is this window wide enough for it? */
function _isSidebarPinActive() {
  return _isSidebarPinned() && window.innerWidth >= MOBILE_THRESHOLD;
}

/** Reflect the pin in the sidebar's class and the pin button's state. */
function _renderSidebarPin() {
  var active = _isSidebarPinActive();
  var sidebar = $('session-sidebar');
  if (sidebar) {
    if (active) sidebar.classList.add('sidebar--pinned');
    else sidebar.classList.remove('sidebar--pinned');
  }
  var btn = $('sidebar-pin-btn');
  if (btn && btn.setAttribute) {
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    btn.title = active ? 'Unpin session list' : 'Pin session list open';
  }
}

/** Pin button: toggles the pin. Either way the list stays open. */
function toggleSidebarPin() {
  _setSidebarPinned(!_isSidebarPinned());
  _renderSidebarPin();
  // While pinned, sidebarOpen may have been saved as closed from another screen;
  // unpinning must not make the next session switch close the list.
  if (!_sidebarPinned && _serverSettings && _serverSettings.sidebarOpen !== true) {
    _serverSettings.sidebarOpen = true;
    patchServerSetting('sidebarOpen', true);
  }
}

/**
 * On window resize: apply or drop the pin when the window crosses the width it
 * needs. Dropping it closes the list, which would otherwise cover the terminal
 * of a phone just turned upright; turning it back brings the list back.
 */
function _syncSidebarPinToWidth() {
  var sidebar = $('session-sidebar');
  if (!sidebar) return;
  var active = _isSidebarPinActive();
  if (active === sidebar.classList.contains('sidebar--pinned')) return;
  if (active) sidebar.classList.remove('sidebar--collapsed');
  else sidebar.classList.add('sidebar--collapsed');
  _renderSidebarPin();
}

/**
 * Initialise sidebar open/closed state on page load.
 * An active pin means open. Otherwise reads sidebarOpen from _serverSettings
 * cache, defaulting to open on wide screens (innerWidth >= 960) when no stored
 * value. Applies sidebar--collapsed class accordingly and persists the initial
 * state.
 */
function initSidebar() {
  var stored = _serverSettings ? _serverSettings.sidebarOpen : null;
  var isOpen;

  if (_isSidebarPinActive()) {
    isOpen = true; // sidebarOpen is left alone: another screen may be using it
  } else if (stored !== null && stored !== undefined) {
    isOpen = !!stored;
  } else {
    isOpen = window.innerWidth >= SIDEBAR_NARROW_THRESHOLD;
    // Persist the auto-detected value (fire-and-forget)
    if (_serverSettings) _serverSettings.sidebarOpen = isOpen;
    patchServerSetting('sidebarOpen', isOpen);
  }

  var sidebar = $('session-sidebar');
  if (sidebar) {
    if (isOpen) {
      sidebar.classList.remove('sidebar--collapsed');
    } else {
      sidebar.classList.add('sidebar--collapsed');
    }
  }
  _renderSidebarPin();
}

/**
 * Toggle the sidebar open/closed state.
 * Derives current state from DOM class, inverts it, persists to server,
 * applies sidebar--collapsed class, and updates the collapse button text.
 * Closing a pinned sidebar also unpins it, or the next session switch would
 * open it again.
 * Button shows ‹ when open, › when closed.
 */
function toggleSidebar() {
  var sidebar = $('session-sidebar');
  if (!sidebar) return;

  var isOpen = !sidebar.classList.contains('sidebar--collapsed');
  isOpen = !isOpen;

  if (isOpen) {
    sidebar.classList.remove('sidebar--collapsed');
  } else {
    sidebar.classList.add('sidebar--collapsed');
    if (_isSidebarPinActive()) {
      _setSidebarPinned(false);
      _renderSidebarPin();
    }
  }

  if (_serverSettings) _serverSettings.sidebarOpen = isOpen;
  patchServerSetting('sidebarOpen', isOpen);

  var collapseBtn = $('sidebar-collapse-btn');
  if (collapseBtn) collapseBtn.textContent = isOpen ? '\u2039' : '\u203a';
}

/**
 * Bind a click-away handler on #terminal-container that collapses the sidebar
 * when the user taps outside of it in overlay mode (window.innerWidth < 960).
 * Returns early without collapsing if:
 *   - the screen is wide enough that the sidebar is not in overlay mode (>= 960px)
 *   - the sidebar element is missing
 *   - the sidebar is pinned
 *   - the sidebar is already collapsed
 */
function bindSidebarClickAway() {
  var container = $('terminal-container');
  if (!container) return;
  container.addEventListener('click', function() {
    if (window.innerWidth >= SIDEBAR_NARROW_THRESHOLD) return;
    if (_isSidebarPinActive()) return;
    var sidebar = $('session-sidebar');
    if (!sidebar) return;
    if (sidebar.classList.contains('sidebar--collapsed')) return;
    sidebar.classList.add('sidebar--collapsed');
    if (_serverSettings) _serverSettings.sidebarOpen = false;
    patchServerSetting('sidebarOpen', false);
  });
}

/**
 * Render the session grid. Shows empty state when no sessions exist.
 * On mobile, sorts sessions by priority before rendering.
 * Binds click and keydown handlers on each tile.
 * @param {object[]} sessions
 */

/**
 * Render sessions grouped by device name. Returns HTML string.
 * @param {object[]} sessions - sorted, visible sessions
 * @param {boolean} mobile
 * @returns {string}
 */
function renderGroupedGrid(sessions, mobile) {
  // Group by deviceName
  var groups = {};
  var groupOrder = [];
  for (var i = 0; i < sessions.length; i++) {
    var dn = sessions[i].deviceName || 'Unknown';
    if (!groups[dn]) {
      groups[dn] = [];
      groupOrder.push(dn);
    }
    groups[dn].push(sessions[i]);
  }

  var html = '';
  for (var g = 0; g < groupOrder.length; g++) {
    var name = groupOrder[g];
    var groupSessions = groups[name];
    // Skip device entirely when it has no visible sessions to render.
    // This prevents empty device headers from appearing in the grouped grid
    // (e.g. when all of a device's sessions are hidden in the current view).
    if (groupSessions.length === 0) continue;
    html += '<h3 class="device-group-header">' + escapeHtml(name) + '</h3>';
    for (var j = 0; j < groupSessions.length; j++) {
      html += buildTileHTML(groupSessions[j], j, mobile);
    }
  }
  return html;
}

/**
 * Render sessions grouped by directory (B1). Returns HTML string.
 *
 * Group key is sessionGroupKey() — git repo name falling back to cwd leaf.
 * Unlike the device-grouped mode (insertion order), directory headers are
 * sorted alphabetically (B4); sessions with no path metadata (old federation
 * remotes, tmux race) cluster under a final "Other" bucket (B3). Within a
 * group, the incoming (already-sorted) order is preserved. Grouping has no
 * minimum size — unlike auto-views, singleton directories still get a header.
 *
 * @param {object[]} sessions - sorted, visible sessions
 * @param {boolean} mobile
 * @returns {string}
 */
function renderCwdGroupedGrid(sessions, mobile) {
  var groups = {};
  var ungrouped = [];
  for (var i = 0; i < sessions.length; i++) {
    var key = sessionGroupKey(sessions[i]);
    if (!key) {
      ungrouped.push(sessions[i]);
      continue;
    }
    if (!groups[key]) groups[key] = [];
    groups[key].push(sessions[i]);
  }

  var names = Object.keys(groups).sort(function (a, b) {
    var an = a.toLowerCase(), bn = b.toLowerCase();
    return an < bn ? -1 : an > bn ? 1 : 0;
  });

  var html = '';
  for (var g = 0; g < names.length; g++) {
    var groupSessions = groups[names[g]];
    html += '<h3 class="device-group-header dir-group-header"><span class="view-pill__glyph" aria-hidden="true">📁</span>' + escapeHtml(names[g]) + '</h3>';
    for (var j = 0; j < groupSessions.length; j++) {
      html += buildTileHTML(groupSessions[j], j, mobile);
    }
  }
  if (ungrouped.length > 0) {
    html += '<h3 class="device-group-header dir-group-header">Other</h3>';
    for (var u = 0; u < ungrouped.length; u++) {
      html += buildTileHTML(ungrouped[u], u, mobile);
    }
  }
  return html;
}

/**
 * Render the filter pill bar into the given container element.
 * Generates one 'All' pill plus one pill per unique device name found in allSessions.
 * The currently active device pill is marked with the `filter-pill--active` class.
 * @param {Element} container - The DOM element to render pills into.
 * @param {Array} allSessions - Full (unfiltered) session list used to derive device names.
 */
function renderFilterBar(container, allSessions) {
  // Dead code: filter bar replaced by Views feature. Kept as empty stub for export compatibility.
}

// ---------------------------------------------------------------------------
// View dropdown — render, open/close, view switching
// ---------------------------------------------------------------------------

/**
 * Render the header view pills — one pill per view (All Sessions, user views,
 * and Hidden when non-empty). Single click on a pill activates that view.
 * Hidden on narrow screens via CSS (.view-pills collapses < 600px); the
 * "Views" dropdown trigger remains as the mobile switcher + management menu.
 */
function renderViewPills() {
  var pills = $('view-pills');
  if (!pills) return;

  var views = (_serverSettings && _serverSettings.views) || [];
  var fixedHtmls = [];

  // — All Sessions (always first)
  var allCount = visibleCount(_currentSessions, _serverSettings, 'all');
  var allActive = _activeView === 'all' ? ' view-pill--active' : '';
  fixedHtmls.push('<button class="view-pill' + allActive + '" data-view="all" title="All Sessions">All Sessions <span class="view-pill__count">' + allCount + '</span></button>');

  // — User views (same 7-view cap as the dropdown)
  for (var i = 0; i < views.length && i < 7; i++) {
    var v = views[i];
    var vActive = _activeView === v.name ? ' view-pill--active' : '';
    // Leading ⧉ glyph marks this as a user view (a saved container of sessions);
    // auto-views use 📁 (_autoViewPillHTML). All Sessions / Hidden stay plain.
    fixedHtmls.push('<button class="view-pill view-pill--user' + vActive + '" data-view="' + escapeHtml(v.name) + '" title="' + escapeHtml(v.name) + '"><span class="view-pill__glyph" aria-hidden="true">⧉</span>' + escapeHtml(v.name) + ' <span class="view-pill__count">' + visibleCount(_currentSessions, _serverSettings, v.name) + '</span></button>');
  }

  // — Hidden: only when it has sessions (or is currently active)
  var hiddenCount = visibleCount(_currentSessions, _serverSettings, 'hidden');
  if (hiddenCount > 0 || _activeView === 'hidden') {
    var hiddenActive = _activeView === 'hidden' ? ' view-pill--active' : '';
    fixedHtmls.push('<button class="view-pill' + hiddenActive + '" data-view="hidden" title="Hidden">Hidden <span class="view-pill__count">' + hiddenCount + '</span></button>');
  }

  var html = fixedHtmls.join('');

  // — Auto-view pills (A3), appended after user pills so user views always
  //   win the horizontal real estate (A7): as the viewport narrows, auto
  //   pills are dropped FIRST (they stay reachable via the dropdown); user
  //   pills keep the existing behaviour (the <600px end state hides the row).
  var autoPillHtmls = _autoViews.map(_autoViewPillHTML);
  if (autoPillHtmls.length > 0) {
    var activeAutoIdx = -1;
    for (var avi = 0; avi < _autoViews.length; avi++) {
      if (_autoViews[avi].id === _activeView) { activeAutoIdx = avi; break; }
    }
    var available = pills.clientWidth || 0;
    var shown;
    if (available > 0) {
      var fixedW = 0;
      for (var fi = 0; fi < fixedHtmls.length; fi++) fixedW += _epMeasureWidth(fixedHtmls[fi]) + EP_GAP;
      shown = allocateViewPills(autoPillHtmls.map(_epMeasureWidth), available - fixedW, EP_GAP, activeAutoIdx);
    } else {
      // No real layout (test env / display:none) — render everything
      shown = autoPillHtmls.map(function () { return true; });
    }
    for (var api_ = 0; api_ < autoPillHtmls.length; api_++) {
      if (shown[api_]) html += autoPillHtmls[api_];
    }
  }

  // Skip the DOM write when nothing changed — this runs every poll cycle and
  // replacing innerHTML each time would reset :hover/:active button state.
  if (pills._lastHtml !== html) {
    pills.innerHTML = html;
    pills._lastHtml = html;
  }
}

/** Pill HTML for one auto-view (folder glyph marks it as synthesized). */
function _autoViewPillHTML(av) {
  var active = _activeView === av.id ? ' view-pill--active' : '';
  return '<button class="view-pill view-pill--auto' + active + '" data-view="' + escapeHtml(av.id) +
    '" title="' + escapeHtml(av.name) + '"><span class="view-pill__glyph" aria-hidden="true">📁</span>' +
    escapeHtml(av.name) + ' <span class="view-pill__count">' +
    visibleCount(_currentSessions, _serverSettings, av.id) + '</span></button>';
}

/**
 * Decide which auto-view pills fit in the width remaining after the fixed
 * pills (All / user views / Hidden). Pure.
 *
 * Greedy in-order prefix: pills are taken left-to-right while they fit, and
 * allocation stops at the first pill that doesn't (no gap-filling with later,
 * narrower pills — stable, predictable layout). The active auto-view pill
 * (mustIndex) is ALWAYS shown: its width is pre-reserved so the user never
 * loses sight of the view they're in.
 *
 * @param {number[]} widths - measured pill widths, in render order
 * @param {number} available - width left for auto pills (may be <= 0)
 * @param {number} [gap] - horizontal gap between pills
 * @param {number} [mustIndex] - index always shown (-1/null = none)
 * @returns {boolean[]} per-pill shown flags
 */
function allocateViewPills(widths, available, gap, mustIndex) {
  gap = gap != null ? gap : EP_GAP;
  var shown = widths.map(function () { return false; });
  var remaining = available;
  if (mustIndex != null && mustIndex >= 0 && mustIndex < widths.length) {
    shown[mustIndex] = true;
    remaining -= widths[mustIndex] + gap;
  }
  for (var i = 0; i < widths.length; i++) {
    if (shown[i]) continue;
    if (widths[i] + gap <= remaining) {
      shown[i] = true;
      remaining -= widths[i] + gap;
    } else {
      break;
    }
  }
  return shown;
}

/**
 * Human-readable label for any view identity: 'all'/'hidden' map to their
 * display names, auto-view ids show the bare directory key, user views show
 * their name as-is.
 */
function _viewDisplayName(view) {
  if (view === 'all') return 'All Sessions';
  if (view === 'hidden') return 'Hidden';
  if (isAutoViewId(view)) return autoViewKey(view);
  return view;
}

/**
 * Shared auto-view section for the header + sidebar view dropdowns (A3).
 * One item per synthesized auto-view, visually distinguished by the folder
 * glyph + --auto modifier; data-view carries the namespaced id while the
 * label shows the bare key. Empty string when there are no auto-views.
 */
function _autoViewDropdownSectionHTML() {
  if (_autoViews.length === 0) return '';
  var html = '<div class="view-dropdown__separator"></div>';
  for (var i = 0; i < _autoViews.length; i++) {
    var av = _autoViews[i];
    var active = _activeView === av.id ? ' view-dropdown__item--active' : '';
    html += '<button class="view-dropdown__item view-dropdown__item--auto' + active +
      '" role="menuitem" data-view="' + escapeHtml(av.id) +
      '"><span class="view-pill__glyph" aria-hidden="true">📁</span>' + escapeHtml(av.name) +
      ' <span class="view-dropdown__count">' + visibleCount(_currentSessions, _serverSettings, av.id) + '</span></button>';
  }
  return html;
}

/**
 * Populate #view-dropdown-menu with the full view list and update the label.
 * Called on open and after a view switch.
 */
function renderViewDropdown() {
  var menu = $('view-dropdown-menu');
  if (!menu) return;

  var views = (_serverSettings && _serverSettings.views) || [];
  var hiddenCount = visibleCount(_currentSessions, _serverSettings, "hidden");

  var html = '';

  // — All Sessions (always first) — show count of non-hidden sessions
  var allCount = visibleCount(_currentSessions, _serverSettings, "all");
  var allActive = _activeView === 'all' ? ' view-dropdown__item--active' : '';
  html += '<button class="view-dropdown__item' + allActive + '" role="menuitem" data-view="all">All Sessions <span class="view-dropdown__count">' + allCount + '</span></button>';

  // — User views
  if (views.length > 0) {
    html += '<div class="view-dropdown__separator"></div>';
    for (var i = 0; i < views.length && i < 7; i++) {
      var v = views[i];
      var vActive = _activeView === v.name ? ' view-dropdown__item--active' : '';
      html += '<button class="view-dropdown__item' + vActive + '" role="menuitem" data-view="' + escapeHtml(v.name) + '">' + escapeHtml(v.name) + ' <span class="view-dropdown__count">' + visibleCount(_currentSessions, _serverSettings, v.name) + '</span></button>';
    }
  }

  // — Auto-views (A3): synthesized directory views, visually distinguished
  html += _autoViewDropdownSectionHTML();

  // — Hidden (N) (always last system view)
  html += '<div class="view-dropdown__separator"></div>';
  var hiddenActive = _activeView === 'hidden' ? ' view-dropdown__item--active' : '';
  html += '<button class="view-dropdown__item' + hiddenActive + '" role="menuitem" data-view="hidden">Hidden <span class="view-dropdown__count">' + hiddenCount + '</span></button>';

  // — Actions (stronger separator)
  html += '<div class="view-dropdown__separator view-dropdown__separator--strong"></div>';
  // Only show "Manage [ViewName]\u2026" when a user view is active \u2014
  // auto-views are read-only and have no manage panel (A5)
  if (_activeView !== 'all' && _activeView !== 'hidden' && !isAutoViewId(_activeView)) {
    var displayViewName = _activeView.length > 20 ? _activeView.substring(0, 20) + '\u2026' : _activeView;
    html += '<button class="view-dropdown__item view-dropdown__action" role="menuitem" data-action="manage-view">Manage \u201c' + escapeHtml(displayViewName) + '\u201d\u2026</button>';
  }
  html += '<button class="view-dropdown__item view-dropdown__action" role="menuitem" data-action="manage-views">Manage All Views\u2026</button>';
  html += '<button class="view-dropdown__item view-dropdown__action" role="menuitem" data-action="new-view">+ New View</button>';

  menu.innerHTML = html;

  // Update the (mobile) dynamic label — on desktop the trigger shows the
  // static "Views" label and the pills indicate the active view instead.
  var label = $('view-dropdown-label');
  if (label) {
    label.textContent = _viewDisplayName(_activeView);
  }

  // Keep the header pills in sync with the dropdown state
  renderViewPills();
}

/**
 * Toggle the view dropdown open/closed.
 * Calls renderViewDropdown() when opening to ensure fresh content.
 */
function toggleViewDropdown() {
  var menu = $('view-dropdown-menu');
  var trigger = $('view-dropdown-trigger');
  if (!menu) return;

  var isOpen = !menu.classList.contains('hidden');
  if (isOpen) {
    closeViewDropdown();
  } else {
    menu.classList.remove('hidden');
    if (trigger) trigger.setAttribute('aria-expanded', 'true');
    renderViewDropdown();
  }
}

/**
 * Close the view dropdown. Removes inline new-view input if present.
 */
function closeViewDropdown() {
  var menu = $('view-dropdown-menu');
  var trigger = $('view-dropdown-trigger');
  if (menu) {
    menu.classList.add('hidden');
    // Remove any inline new-view input
    var newViewInput = menu.querySelector('.view-dropdown__new-input');
    if (newViewInput) newViewInput.remove();
  }
  if (trigger) trigger.setAttribute('aria-expanded', 'false');
}

/**
 * Render the sidebar view dropdown menu (same data as the header dropdown,
 * but no action buttons — navigation only).
 */
function renderSidebarViewDropdown() {
  var menu = $('sidebar-view-dropdown-menu');
  if (!menu) return;

  var views = (_serverSettings && _serverSettings.views) || [];
  var hiddenCount = visibleCount(_currentSessions, _serverSettings, "hidden");

  var html = '';

  // — All Sessions (always first) — show count of non-hidden sessions
  var sbAllCount = visibleCount(_currentSessions, _serverSettings, "all");
  var allActive = _activeView === 'all' ? ' view-dropdown__item--active' : '';
  html += '<button class="view-dropdown__item' + allActive + '" role="menuitem" data-view="all">All Sessions <span class="view-dropdown__count">' + sbAllCount + '</span></button>';

  // — User views
  if (views.length > 0) {
    html += '<div class="view-dropdown__separator"></div>';
    for (var i = 0; i < views.length && i < 7; i++) {
      var v = views[i];
      var vActive = _activeView === v.name ? ' view-dropdown__item--active' : '';
      html += '<button class="view-dropdown__item' + vActive + '" role="menuitem" data-view="' + escapeHtml(v.name) + '">' + escapeHtml(v.name) + ' <span class="view-dropdown__count">' + visibleCount(_currentSessions, _serverSettings, v.name) + '</span></button>';
    }
  }

  // — Auto-views (A3): synthesized directory views, visually distinguished
  html += _autoViewDropdownSectionHTML();

  // — Hidden (N) (always last system view)
  html += '<div class="view-dropdown__separator"></div>';
  var hiddenActive = _activeView === 'hidden' ? ' view-dropdown__item--active' : '';
  html += '<button class="view-dropdown__item' + hiddenActive + '" role="menuitem" data-view="hidden">Hidden <span class="view-dropdown__count">' + hiddenCount + '</span></button>';

  // — Actions (stronger separator)
  html += '<div class="view-dropdown__separator view-dropdown__separator--strong"></div>';
  // Only show "Manage [ViewName]…" when a user view is active —
  // auto-views are read-only and have no manage panel (A5)
  if (_activeView !== 'all' && _activeView !== 'hidden' && !isAutoViewId(_activeView)) {
    var sbDisplayViewName = _activeView.length > 20 ? _activeView.substring(0, 20) + '…' : _activeView;
    html += '<button class="view-dropdown__item view-dropdown__action" role="menuitem" data-action="manage-view">Manage “' + escapeHtml(sbDisplayViewName) + '”…</button>';
  }
  html += '<button class="view-dropdown__item view-dropdown__action" role="menuitem" data-action="manage-views">Manage All Views…</button>';
  html += '<button class="view-dropdown__item view-dropdown__action" role="menuitem" data-action="new-view">+ New View</button>';

  menu.innerHTML = html;
}

/**
 * Toggle the sidebar view dropdown open/closed.
 * Calls renderSidebarViewDropdown() when opening to ensure fresh content.
 */
function toggleSidebarViewDropdown() {
  var menu = $('sidebar-view-dropdown-menu');
  var trigger = $('sidebar-view-dropdown-trigger');
  if (!menu) return;

  var isOpen = !menu.classList.contains('hidden');
  if (isOpen) {
    menu.classList.add('hidden');
    if (trigger) trigger.setAttribute('aria-expanded', 'false');
  } else {
    // Position with fixed coordinates to escape sidebar overflow:hidden clipping
    if (trigger) {
      var rect = trigger.getBoundingClientRect();
      menu.style.top = (rect.bottom + 2) + 'px';
      menu.style.left = rect.left + 'px';
    }
    menu.classList.remove('hidden');
    if (trigger) trigger.setAttribute('aria-expanded', 'true');
    renderSidebarViewDropdown();
  }
}

/**
 * Show an inline text input inside the view dropdown for creating a new view.
 * Replaces the '+ New View' button with a text input inside the dropdown menu.
 * - Removes any existing input and re-focuses it if already present.
 * - On Enter: validates name (not empty, not reserved, not duplicate),
 *   then PATCHes /api/settings with the new view appended to views,
 *   updates _serverSettings.views on success, and calls switchView(name).
 * - On Escape: closes the dropdown.
 * - On blur: closes the dropdown after 150ms if input is no longer focused.
 */
function showNewViewInput() {
  var menu = $('view-dropdown-menu');
  if (!menu) return;

  // Re-focus existing input instead of creating a duplicate
  var existing = menu.querySelector('.view-dropdown__new-input');
  if (existing) {
    existing.focus();
    return;
  }

  // Find the '+ New View' button to replace
  var newViewBtn = menu.querySelector('[data-action="new-view"]');
  if (!newViewBtn) return;

  // Create the inline text input
  var input = document.createElement('input');
  input.type = 'text';
  input.className = 'view-dropdown__new-input';
  input.placeholder = 'View name';
  input.maxLength = 30;
  input.setAttribute('aria-label', 'New view name');

  // Replace the '+ New View' button with the input
  newViewBtn.parentNode.replaceChild(input, newViewBtn);
  input.focus();

  input.addEventListener('keydown', function(e) {
    if (e.key === 'Enter') {
      var name = input.value.trim();

      // Validate: not empty
      if (!name) return;

      // Validate: not reserved (case-insensitive)
      if (name.toLowerCase() === 'all' || name.toLowerCase() === 'hidden' || isAutoViewId(name.toLowerCase())) {
        showToast('Cannot use reserved name \'' + name + '\'');
        return;
      }

      // Validate: not duplicate
      var views = (_serverSettings && _serverSettings.views) || [];
      if (views.find(function(v) { return v.name === name; })) {
        showToast('View \'' + name + '\' already exists');
        return;
      }

      // Create view and PATCH /api/settings
      var updatedViews = views.concat([{ name: name, sessions: [] }]);
      api('PATCH', '/api/settings', { views: updatedViews })
        .then(function() {
          if (_serverSettings) _serverSettings.views = updatedViews;
          switchView(name);
          openManageViewPanel();
        })
        .catch(function() {
          showToast('Failed to create view');
        });
    } else if (e.key === 'Escape') {
      closeViewDropdown();
    }
  });

  input.addEventListener('blur', function() {
    setTimeout(function() {
      if (document.activeElement !== input) {
        closeViewDropdown();
      }
    }, 150);
  });
}

/**
 * Show an inline text input inside the SIDEBAR view dropdown for creating a new view.
 * Targets #sidebar-view-dropdown-menu instead of #view-dropdown-menu.
 * - On Enter: validates, PATCHes /api/settings, calls switchView + openManageViewPanel.
 * - On Escape / blur: closes the sidebar dropdown.
 */
function showSidebarNewViewInput() {
  var menu = $('sidebar-view-dropdown-menu');
  if (!menu) return;

  // Re-focus existing input instead of creating a duplicate
  var existing = menu.querySelector('.view-dropdown__new-input');
  if (existing) {
    existing.focus();
    return;
  }

  // Find the '+ New View' button to replace
  var newViewBtn = menu.querySelector('[data-action="new-view"]');
  if (!newViewBtn) return;

  // Create the inline text input
  var input = document.createElement('input');
  input.type = 'text';
  input.className = 'view-dropdown__new-input';
  input.placeholder = 'View name';
  input.maxLength = 30;
  input.setAttribute('aria-label', 'New view name');

  // Replace the '+ New View' button with the input
  newViewBtn.parentNode.replaceChild(input, newViewBtn);
  input.focus();

  function closeSidebarDropdown() {
    menu.classList.add('hidden');
    var trigger = $('sidebar-view-dropdown-trigger');
    if (trigger) trigger.setAttribute('aria-expanded', 'false');
  }

  input.addEventListener('keydown', function(e) {
    if (e.key === 'Enter') {
      var name = input.value.trim();

      // Validate: not empty
      if (!name) return;

      // Validate: not reserved (case-insensitive)
      if (name.toLowerCase() === 'all' || name.toLowerCase() === 'hidden' || isAutoViewId(name.toLowerCase())) {
        showToast('Cannot use reserved name \'' + name + '\'');
        return;
      }

      // Validate: not duplicate
      var views = (_serverSettings && _serverSettings.views) || [];
      if (views.find(function(v) { return v.name === name; })) {
        showToast('View \'' + name + '\' already exists');
        return;
      }

      // Create view and PATCH /api/settings
      var updatedViews = views.concat([{ name: name, sessions: [] }]);
      api('PATCH', '/api/settings', { views: updatedViews })
        .then(function() {
          if (_serverSettings) _serverSettings.views = updatedViews;
          closeSidebarDropdown();
          switchView(name);
          openManageViewPanel();
        })
        .catch(function() {
          showToast('Failed to create view');
        });
    } else if (e.key === 'Escape') {
      closeSidebarDropdown();
    }
  });

  input.addEventListener('blur', function() {
    setTimeout(function() {
      if (document.activeElement !== input) {
        closeSidebarDropdown();
      }
    }, 150);
  });
}

/**
 * Save updated views array via PATCH /api/settings, update _serverSettings,
 * re-render the views settings tab, and re-render the view dropdown.
 * @param {Array} updatedViews - New views array to save.
 */
function _saveViewsAndRerender(updatedViews) {
  return api('PATCH', '/api/settings', { views: updatedViews })
    .then(function() {
      if (_serverSettings) _serverSettings.views = updatedViews;
      renderViewsSettingsTab();
      renderViewDropdown();
    })
    .catch(function() {
      showToast('Failed to save views');
    });
}

/**
 * Render the Views settings tab content.
 * Reads views from _serverSettings and builds an interactive list
 * with inline rename, up/down reorder, and delete with confirmation.
 */
function renderViewsSettingsTab() {
  var listEl = $('views-settings-list');
  var emptyEl = $('views-settings-empty');
  if (!listEl) return;

  var views = (_serverSettings && _serverSettings.views) || [];

  if (views.length === 0) {
    listEl.innerHTML = '';
    if (emptyEl) emptyEl.style.display = '';
    return;
  }

  if (emptyEl) emptyEl.style.display = 'none';

  // Build the list of view rows (no inline rename — rename is in Manage View panel)
  listEl.innerHTML = '';
  views.forEach(function(view, idx) {
    var sessionCount = visibleCount(_currentSessions, _serverSettings, view.name);
    var inclHidden = visibleCount(_currentSessions, _serverSettings, view.name, { includeHidden: true });
    var hiddenInViewCount = inclHidden - sessionCount;

    var row = document.createElement('div');
    row.className = 'views-settings-row';
    row.setAttribute('data-view-idx', String(idx));

    // Name span (not clickable for rename — rename is in Manage View panel)
    var nameSpan = document.createElement('span');
    nameSpan.className = 'views-settings-name';
    nameSpan.textContent = view.name;

    // Session count — show "(M hidden)" suffix when M > 0
    var countSpan = document.createElement('span');
    countSpan.className = 'views-settings-count';
    countSpan.textContent = sessionCount + (sessionCount === 1 ? ' session' : ' sessions') + (hiddenInViewCount > 0 ? ' (' + hiddenInViewCount + ' hidden)' : '');

    // Actions container
    var actionsDiv = document.createElement('div');
    actionsDiv.className = 'views-settings-actions';

    // Up button
    var upBtn = document.createElement('button');
    upBtn.className = 'views-settings-btn';
    upBtn.textContent = '\u25b2';
    upBtn.title = 'Move up';
    upBtn.setAttribute('data-action', 'move-up');
    upBtn.setAttribute('data-idx', String(idx));
    if (idx === 0) upBtn.disabled = true;

    // Down button
    var downBtn = document.createElement('button');
    downBtn.className = 'views-settings-btn';
    downBtn.textContent = '\u25bc';
    downBtn.title = 'Move down';
    downBtn.setAttribute('data-action', 'move-down');
    downBtn.setAttribute('data-idx', String(idx));
    if (idx === views.length - 1) downBtn.disabled = true;

    // Manage button (opens Manage View panel — close settings first)
    var manageBtn = document.createElement('button');
    manageBtn.className = 'views-settings-btn views-settings-btn--manage';
    manageBtn.textContent = 'Manage';
    manageBtn.setAttribute('data-action', 'manage');
    manageBtn.setAttribute('data-idx', String(idx));

    // Delete button
    var deleteBtn = document.createElement('button');
    deleteBtn.className = 'views-settings-btn views-settings-btn--danger';
    deleteBtn.textContent = 'Delete';
    deleteBtn.setAttribute('data-action', 'delete');
    deleteBtn.setAttribute('data-idx', String(idx));

    actionsDiv.appendChild(upBtn);
    actionsDiv.appendChild(downBtn);
    actionsDiv.appendChild(manageBtn);
    actionsDiv.appendChild(deleteBtn);

    row.appendChild(nameSpan);
    row.appendChild(countSpan);
    row.appendChild(actionsDiv);
    listEl.appendChild(row);
  });

  // Add "+ New View" button at the bottom
  var newViewRow = document.createElement('div');
  newViewRow.className = 'views-settings-new-row';
  var newViewBtn = document.createElement('button');
  newViewBtn.className = 'views-settings-btn views-settings-btn--new';
  newViewBtn.textContent = '+ New View';
  newViewBtn.setAttribute('data-action', 'new-view-in-settings');
  newViewRow.appendChild(newViewBtn);
  listEl.appendChild(newViewRow);

  // Delegated click handler on the list
  listEl.onclick = function(e) {
    var views = (_serverSettings && _serverSettings.views) || [];
    var target = e.target;

    // Move up
    if (target.getAttribute('data-action') === 'move-up') {
      var idx = parseInt(target.getAttribute('data-idx'), 10);
      if (idx > 0) {
        var updated = views.slice();
        var tmp = updated[idx - 1];
        updated[idx - 1] = updated[idx];
        updated[idx] = tmp;
        _saveViewsAndRerender(updated);
      }
      return;
    }

    // Move down
    if (target.getAttribute('data-action') === 'move-down') {
      var idx = parseInt(target.getAttribute('data-idx'), 10);
      if (idx < views.length - 1) {
        var updated = views.slice();
        var tmp = updated[idx + 1];
        updated[idx + 1] = updated[idx];
        updated[idx] = tmp;
        _saveViewsAndRerender(updated);
      }
      return;
    }

    // Manage: close settings and open the Manage View panel for that view
    // directly — WITHOUT switching the active view (bulk-multiselect design)
    if (target.getAttribute('data-action') === 'manage') {
      var idx = parseInt(target.getAttribute('data-idx'), 10);
      var viewName = views[idx] && views[idx].name;
      if (!viewName) return;
      closeSettings();
      openManageViewPanel(viewName);
      return;
    }

    // Delete: show inline confirm
    if (target.getAttribute('data-action') === 'delete') {
      var idx = parseInt(target.getAttribute('data-idx'), 10);
      var row = listEl.querySelector('[data-view-idx="' + idx + '"]');
      if (!row) return;

      // Replace delete button with "Sure? [Yes] [No]"
      var actionsDiv = row.querySelector('.views-settings-actions');
      if (!actionsDiv) return;
      actionsDiv.innerHTML = '';

      var confirmSpan = document.createElement('span');
      confirmSpan.className = 'views-settings-confirm';
      confirmSpan.textContent = 'Sure? ';

      var yesBtn = document.createElement('button');
      yesBtn.className = 'views-settings-btn views-settings-btn--danger';
      yesBtn.textContent = 'Yes';
      yesBtn.setAttribute('data-action', 'confirm-delete');
      yesBtn.setAttribute('data-idx', String(idx));

      var noBtn = document.createElement('button');
      noBtn.className = 'views-settings-btn';
      noBtn.textContent = 'No';
      noBtn.setAttribute('data-action', 'cancel-delete');

      confirmSpan.appendChild(yesBtn);
      confirmSpan.appendChild(document.createTextNode(' '));
      confirmSpan.appendChild(noBtn);
      actionsDiv.appendChild(confirmSpan);
      return;
    }

    // Confirm delete
    if (target.getAttribute('data-action') === 'confirm-delete') {
      var idx = parseInt(target.getAttribute('data-idx'), 10);
      var updated = views.slice();
      updated.splice(idx, 1);
      // If deleting the active view, fall back to 'all'
      if (_activeView === views[idx].name) {
        _activeView = 'all';
        api('PATCH', '/api/state', { active_view: _activeView }).catch(function() {});
      }
      _saveViewsAndRerender(updated);
      return;
    }

    // Cancel delete: re-render
    if (target.getAttribute('data-action') === 'cancel-delete') {
      renderViewsSettingsTab();
      return;
    }

    // + New View: create a new view and open Manage View panel
    if (target.getAttribute('data-action') === 'new-view-in-settings') {
      var newName = prompt('View name:');
      if (!newName || !newName.trim()) return;
      newName = newName.trim();
      if (newName.toLowerCase() === 'all' || newName.toLowerCase() === 'hidden' || isAutoViewId(newName.toLowerCase())) {
        showToast('Cannot use reserved name \'' + newName + '\'');
        return;
      }
      if (views.find(function(v) { return v.name === newName; })) {
        showToast('View \'' + newName + '\' already exists');
        return;
      }
      var updatedViews = views.concat([{ name: newName, sessions: [] }]);
      api('PATCH', '/api/settings', { views: updatedViews })
        .then(function() {
          if (_serverSettings) _serverSettings.views = updatedViews;
          renderViewsSettingsTab();
          renderViewDropdown();
          // Close settings and open Manage View panel for the new view
          closeSettings();
          switchView(newName);
          openManageViewPanel();
        })
        .catch(function() {
          showToast('Failed to create view');
        });
      return;
    }
  };
}

/**
 * Switch to a named view. Updates _activeView, re-renders the grid and sidebar,
 * updates the dropdown label, and persists the change via PATCH /api/state.
 * @param {string} viewName - 'all', 'hidden', or a user view name.
 */
function switchView(viewName) {
  _activeView = viewName;
  closeViewDropdown();
  renderGrid(_currentSessions || []);
  renderSidebar(_currentSessions || [], _viewingSession, _viewingRemoteId);
  renderViewDropdown();
  // Update sidebar view label to match the active view
  var sidebarLabel = $('sidebar-view-label');
  if (sidebarLabel) {
    sidebarLabel.textContent = _viewDisplayName(viewName);
  }
  // Persist active view — fire and forget
  api('PATCH', '/api/state', { active_view: viewName }).catch(function() {});
}

/**
 * Fold every NON-session input that affects tile/sidebar markup into one string.
 * When any of these change, every tile's signature changes and every tile rebuilds.
 * See resource-efficiency plan item 1.3 step 3.
 * @param {boolean} mobile
 * @returns {string}
 */
function _renderSettingsEpoch(mobile) {
  var ds = getDisplaySettings();
  return [
    mobile ? 'm' : 'd',
    ds.viewMode || 'auto',
    ds.activityIndicator !== undefined ? ds.activityIndicator : 'both',
    ds.showDeviceBadges !== false ? '1' : '0',
    (_serverSettings && _serverSettings.multi_device_enabled) ? '1' : '0'
  ].join('\u0001');
}

/** Stable identity for a rendered session node (sessionKey + remoteId). */
function _renderNodeKey(session) {
  var rid = session.remoteId != null ? String(session.remoteId) : '';
  return (session.sessionKey || session.name || '') + '\u0000' + rid;
}

/**
 * Signature over the RAW inputs buildTileHTML() reads.  If this is unchanged, the
 * tile's HTML is byte-identical, so buildTileHTML — and the char-by-char ansiToHtml
 * parse inside it — can be skipped entirely.
 *
 * Inputs covered: name, sessionKey, remoteId, deviceName, sessionPriority() (i.e.
 * bell.unseen_count / seen_at / last_fired_at), snapshot (raw), and via `epoch`:
 * isMobile(), ds.viewMode, ds.activityIndicator, ds.showDeviceBadges,
 * _serverSettings.multi_device_enabled.  buildTileHTML's `index` argument is unused.
 *
 * DELIBERATELY EXCLUDED: last_activity_at.  formatTimestamp() renders it as "Ns ago",
 * which changes every single second — including it would make the signature miss on
 * every poll forever, silently killing this guard.  The server does not emit the field
 * today (so the span renders empty).  If it is ever wired up, refresh .tile-meta with a
 * separate cheap textContent pass; do NOT add it here.
 * @param {object} session
 * @param {string} epoch
 * @returns {string}
 */
function _tileSignature(session, epoch) {
  return [
    session.name || '',
    session.sessionKey || '',
    session.remoteId != null ? String(session.remoteId) : '',
    session.deviceName || '',
    sessionPriority(session),
    session.snapshot || '',
    epoch
  ].join('\u0001');
}

/**
 * Signature for a sidebar card.  buildSidebarHTML differs from buildTileHTML in two
 * ways that must be reflected here: its bell test is `bell.unseen_count > 0` (NOT
 * sessionPriority — seen_at is irrelevant there), and `sidebar-item--active` is baked
 * into the class string, so the active session's name+remoteId are inputs too.
 * last_activity_at is not read by buildSidebarHTML at all.
 * @param {object} session
 * @param {string} epoch
 * @param {string|null} currentSession
 * @param {string} [currentRemoteId]
 * @returns {string}
 */
function _sidebarSignature(session, epoch, currentSession, currentRemoteId) {
  var unseen = session.bell && session.bell.unseen_count;
  var isActive = (session.name || '') === currentSession &&
    (session.remoteId ?? '') === (currentRemoteId ?? '');
  return [
    session.name || '',
    session.sessionKey || '',
    session.remoteId != null ? String(session.remoteId) : '',
    session.deviceName || '',
    (unseen && unseen > 0) ? 'bell' : 'idle',
    isActive ? 'active' : '',
    session.snapshot || '',
    epoch
  ].join('\u0001');
}

/**
 * True when `el` is a real DOM element we can reconcile against.  Unit-test mocks
 * expose only an `innerHTML` accessor; those fall back to the whole-list rebuild.
 */
function _canReconcile(el) {
  return !!(el && typeof el.appendChild === 'function' &&
    typeof el.insertBefore === 'function' && typeof el.removeChild === 'function' &&
    el.children && typeof document.createElement === 'function');
}

/** Parse an HTML string into an array of top-level element nodes. */
function _parseNodes(html) {
  var holder = document.createElement('div');
  holder.innerHTML = html;
  var out = [];
  var kids = holder.children || [];
  for (var i = 0; i < kids.length; i++) out.push(kids[i]);
  return out;
}

/**
 * Keyed per-tile reconciliation (resource-efficiency plan 1.3 step 3).
 *
 * Rebuilds ONLY the entries whose signature changed; unchanged entries keep their
 * existing DOM node (same object identity), so no HTML is built and ansiToHtml is
 * never entered for them.  Handles insert / remove / reorder against the keyed set.
 * A whole-container HTML compare was explicitly rejected: it is an AND across all N
 * entries, so one animating session invalidates the whole grid every poll.
 *
 * Safe only because activation is delegated on the container (contract #3) — with
 * per-element binds, surviving nodes would accumulate listeners without bound.
 *
 * @param {Element} container
 * @param {object[]} items - ordered session objects
 * @param {function(object):string} keyOf
 * @param {function(object):string} sigOf
 * @param {function(object, number):string} buildHtml
 * @param {string} trailingHtml - static HTML appended after the keyed nodes ('' if none)
 * @returns {number} count of entries rebuilt
 */
function _reconcileKeyedList(container, items, keyOf, sigOf, buildHtml, trailingHtml) {
  var existing = Object.create(null);
  var kids = container.children;
  for (var i = 0; i < kids.length; i++) {
    var node = kids[i];
    if (node._mxKey != null) existing[node._mxKey] = node;
  }

  var desired = [];
  var reused = Object.create(null);
  var rebuilt = 0;
  for (var j = 0; j < items.length; j++) {
    var key = keyOf(items[j]);
    var sig = sigOf(items[j]);
    var reuse = existing[key];
    if (reuse && reuse._mxSig === sig) {
      // Mark the NODE as reused, not merely its key as present.  See the
      // removal loop below for why that distinction is load-bearing.
      reused[reuse._mxKey] = true;
      desired.push(reuse);
      continue;
    }
    var fresh = _parseNodes(buildHtml(items[j], j))[0];
    if (!fresh) continue;
    fresh._mxKey = key;
    fresh._mxSig = sig;
    desired.push(fresh);
    rebuilt++;
  }

  // Remove any keyed node that was NOT reused.  This must key off actual reuse,
  // NOT off "the key appears in desired" — when a tile's signature changes we
  // build a REPLACEMENT node under the SAME key, so a key-presence test leaves
  // the superseded node in the DOM while insertBefore adds its replacement.
  // That produced a duplicate tile per signature change, unbounded: an active
  // session whose snapshot changes every poll accumulated one stale node every
  // 2 seconds (verified 1 -> 2 -> 3 nodes over three cycles). The trailing-HTML
  // cleanup below only masks it when trailingHtml happens to change.
  for (var k = kids.length - 1; k >= 0; k--) {
    var old = kids[k];
    if (old._mxKey != null && !reused[old._mxKey]) container.removeChild(old);
  }

  for (var p = 0; p < desired.length; p++) {
    if (kids[p] !== desired[p]) container.insertBefore(desired[p], kids[p] || null);
  }

  var tail = trailingHtml || '';
  if (container._mxTrailing !== tail) {
    for (var t = kids.length - 1; t >= desired.length; t--) container.removeChild(kids[t]);
    if (tail) {
      var nodes = _parseNodes(tail);
      for (var n = 0; n < nodes.length; n++) container.appendChild(nodes[n]);
    }
    container._mxTrailing = tail;
  }

  return rebuilt;
}

function renderGrid(sessions) {
  var grid = $('session-grid');
  var emptyState = $('empty-state');
  var filterBar = $('filter-bar');

  // ---- GUARD-INVARIANT PROLOGUE (resource-efficiency plan 1.3 step 2) -------
  // Everything in this block must run on EVERY call, including on future calls
  // where a render guard short-circuits the HTML rebuild below.  Do NOT move any
  // of it back down into the HTML-building path.
  //
  //   (a) Close the flyout if the session it targets no longer exists.  Depends
  //       on the session list, not on whether any tile HTML changed.
  if (_flyoutSessionKey) {
    var flyoutStillExists = (sessions || []).some(function(s) {
      return (s.sessionKey || s.name) === _flyoutSessionKey;
    });
    if (!flyoutStillExists) {
      closeFlyoutMenu();
    }
  }
  //   (b) Fullscreen pill bell.  updatePillBell() reads _currentSessions[].bell
  //       including HIDDEN sessions, which never appear in the grid HTML at all —
  //       so a bell change on a hidden session must still repaint the badge even
  //       when nothing in the grid changed (or when the grid is empty).
  if (_viewMode === 'fullscreen') {
    updatePillBell();
  }
  // ---- end guard-invariant prologue ----------------------------------------

  var visible = getVisibleSessions(sessions);

  if (visible.length === 0) {
    // Build status tiles for auth_failed/unreachable sessions even when no regular sessions exist.
    // status:empty sentinels are intentionally ignored — a remote with zero tmux sessions
    // produces no visible tile in any view mode (flat, grouped, or otherwise).
    var statusTilesHtml = '';
    (sessions || []).forEach(function(session) {
      if (session.status === 'auth_failed') statusTilesHtml += buildStatusTileHTML(session.deviceName, 'Auth required', 'auth');
      else if (session.status === 'unreachable') statusTilesHtml += buildStatusTileHTML(session.deviceName, 'Offline', 'offline');
    });
    if (grid) {
      grid.innerHTML = statusTilesHtml;
      // innerHTML wiped every reconciler-tracked node; keep the trailing bookkeeping
      // consistent with what is now actually in the DOM.
      grid._mxTrailing = statusTilesHtml;
    }
    // Only show empty-state when there are truly no tiles at all
    if (emptyState) {
      if (statusTilesHtml) emptyState.classList.add('hidden');
      else emptyState.classList.remove('hidden');
    }
    if (filterBar) filterBar.innerHTML = '';
    return;
  }

  if (emptyState) emptyState.classList.add('hidden');

  // Apply sort order from server settings
  var sortOrder = _serverSettings && _serverSettings.sort_order;
  var mobile = isMobile();
  var ordered;
  if (sortOrder === 'alphabetical') {
    ordered = visible.slice().sort(function(a, b) { return (a.name || '').localeCompare(b.name || ''); });
  } else {
    // 'recent', 'manual', and default use server-provided order; priority sort on mobile
    ordered = mobile ? sortByPriority(visible) : visible;
  }

  // Append status tiles for auth_failed and unreachable sessions.  status:empty sentinels are
  // intentionally ignored in all view modes — a remote with zero tmux sessions produces no
  // visible tile.  auth_failed and unreachable are actionable error states and are always shown.
  var statusTilesHtml = '';
  (sessions || []).forEach(function(session) {
    if (session.status === 'auth_failed') statusTilesHtml += buildStatusTileHTML(session.deviceName, 'Auth required', 'auth');
    else if (session.status === 'unreachable') statusTilesHtml += buildStatusTileHTML(session.deviceName, 'Offline', 'offline');
  });

  // SCOPE LIMIT: per-tile keyed reconciliation applies to FLAT mode only.  The grouped
  // and cwd modes interleave <h3> group headers with tiles in one flat string; keyed
  // reconciliation there would need the headers keyed too, plus their own insert /
  // remove / reorder handling.  They keep the whole-grid rebuild.  (Plan item 1.3.)
  var isFlatMode = (_gridViewMode !== 'grouped' && _gridViewMode !== 'cwd');
  if (grid && isFlatMode && _canReconcile(grid)) {
    var epoch = _renderSettingsEpoch(mobile);
    _reconcileKeyedList(
      grid,
      ordered,
      _renderNodeKey,
      function(session) { return _tileSignature(session, epoch); },
      function(session, index) { return buildTileHTML(session, index, mobile); },
      statusTilesHtml
    );
  } else if (grid) {
    var html;
    if (_gridViewMode === 'grouped') {
      html = renderGroupedGrid(ordered, mobile);
    } else if (_gridViewMode === 'cwd') {
      html = renderCwdGroupedGrid(ordered, mobile);
    } else {
      html = ordered.map(function(session, index) { return buildTileHTML(session, index, mobile); }).join('');
    }
    grid.innerHTML = html + statusTilesHtml;
    // Whole-grid rebuild dropped every reconciler-tracked node; force the flat path to
    // rebuild from scratch the next time it runs.
    grid._mxTrailing = undefined;
  }

  // Clear filter bar (filtered mode removed; bar is a no-op for flat/grouped)
  if (filterBar) filterBar.innerHTML = '';

  // Select mode: reapply the selection highlight.  Reused (skipped) tiles keep the
  // class naturally now that their DOM node survives, but freshly rebuilt tiles and
  // the whole-grid grouped/cwd paths still need it, so the loop stays.
  // (Click/keydown activation is delegated once on #session-grid in
  //  bindStaticEventListeners — see contract #3; never bind per-tile here.)
  if (_selectMode) {
    document.querySelectorAll('.session-tile').forEach(function(tile) {
      if (tile.dataset && _selectedKeys[tile.dataset.sessionKey || tile.dataset.session]) {
        tile.classList.add('session-tile--selected');
      }
    });
  }

  // Reapply view mode layout after grid HTML is rebuilt
  var currentDs = getDisplaySettings();
  var currentMode = currentDs.viewMode || 'auto';
  if (currentMode === 'fit' && grid) {
    grid.classList.add('session-grid--fit');
    applyFitLayout(grid);
  }

}

// ---------------------------------------------------------------------------
// Hover preview popover (desktop only — no hover on touch devices)
// ---------------------------------------------------------------------------

// Click handler registered while preview is showing — navigates to the previewed session
function _previewClickHandler(e) {
  e.preventDefault();
  e.stopPropagation();
  var name = _previewSessionName;
  var rid = _previewRemoteId || '';
  hidePreview();
  if (name) {
    // Resolve by name AND remoteId from _currentSessions — a bare-name lookup attaches the wrong
    // device's session when two federated devices expose the same session name (sessionKey =
    // device_id:name). _previewRemoteId is captured from the hovered tile/sidebar item.
    var session = _currentSessions && _currentSessions.find(function (s) {
      return s.name === name && (s.remoteId != null ? String(s.remoteId) : '') === rid;
    });
    openSession(name, { remoteId: (session != null && session.remoteId != null) ? session.remoteId : rid });
  }
}

function showPreview(name, remoteId) {
  if (!name || !_currentSessions) return;
  var _previewDs = getDisplaySettings();
  if (_previewDs.showHoverPreview === false) return;
  var rid = remoteId || '';
  // Don't pop the big overlay for the session already showing in the main viewer.
  // Once you're looking at it (or just clicked it open) the large preview is pure
  // redundant noise. _viewingSession reliably tracks the truly-displayed session
  // (kept honest by reconcileViewingSession), so this also covers cross-browser switches.
  if (_viewMode === 'fullscreen' && name === _viewingSession && rid === (_viewingRemoteId || '')) return;
  // Match name + remoteId so the preview (and the click that follows) targets the correct
  // device's session under federation, not merely the first same-named one.
  var session = _currentSessions.find(function (s) {
    return s.name === name && (s.remoteId != null ? String(s.remoteId) : '') === rid;
  });
  if (!session || !session.snapshot) return;

  // If already showing this session, just update content
  if (_previewPopover && _previewSessionName === name && (_previewRemoteId || '') === rid) {
    var pre = _previewPopover.querySelector('pre');
    if (pre) pre.innerHTML = ansiToHtml(session.snapshot);
    return;
  }

  hidePreviewDOM();
  _previewSessionName = name;
  _previewRemoteId = rid;

  // Full-window overlay
  var popover = document.createElement('div');
  popover.className = 'preview-popover';
  var pre = document.createElement('pre');
  pre.innerHTML = ansiToHtml(session.snapshot);
  popover.appendChild(pre);
  document.body.appendChild(popover);
  _previewPopover = popover;

  // Auto-scroll to bottom (prompt area)
  popover.scrollTop = popover.scrollHeight;

  // Click anywhere navigates to previewed session
  document.addEventListener('click', _previewClickHandler, true);
}

// hidePreviewDOM: removes the visual elements only (no render trigger)
function hidePreviewDOM() {
  document.removeEventListener('click', _previewClickHandler, true);
  if (_previewPopover) {
    _previewPopover.remove();
    _previewPopover = null;
  }
}

// hidePreview: full cleanup including timer and session name
function hidePreview() {
  if (_previewTimer) {
    clearTimeout(_previewTimer);
    _previewTimer = null;
  }
  hidePreviewDOM();
  _previewSessionName = null;
  _previewRemoteId = '';
}

// ── Tile Flyout Menu ──────────────────────────────────────────────────────────

/**
 * Open the flyout menu for a session tile's ⋮ button.
 * Creates a floating menu appended to document.body, positioned relative to
 * the trigger button via getBoundingClientRect. On mobile, renders as a
 * bottom action sheet instead.
 * @param {HTMLElement} triggerEl - The .tile-options-btn element that was clicked
 */
function openFlyoutMenu(triggerEl) {
  closeFlyoutMenu();

  // Read session info from the tile
  var tile = triggerEl.closest('[data-session-key]');
  if (!tile) return;
  _flyoutSessionKey = tile.dataset.sessionKey || '';
  _flyoutSessionName = tile.dataset.session || '';
  _flyoutRemoteId = tile.dataset.remoteId || '';

  if (isMobile()) {
    _openFlyoutSheet();
    return;
  }

  // Build menu items based on active view type
  var menuHtml = _buildFlyoutMenuItems();

  var menu = document.createElement('div');
  menu.className = 'flyout-menu';
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', 'Session options');
  menu.innerHTML = menuHtml;
  document.body.appendChild(menu);
  _flyoutMenuEl = menu;

  // Position relative to trigger
  var rect = triggerEl.getBoundingClientRect();
  var menuWidth = menu.offsetWidth;
  var menuHeight = menu.offsetHeight;

  // Default: below and to the left of the trigger
  var top = rect.bottom + 4;
  var left = rect.right - menuWidth;

  // Keep within viewport
  if (left < 8) left = 8;
  if (top + menuHeight > window.innerHeight - 8) {
    top = rect.top - menuHeight - 4;
  }
  if (top < 8) top = 8;

  menu.style.top = top + 'px';
  menu.style.left = left + 'px';

  // Delegated click handler on the flyout
  menu.addEventListener('click', _handleFlyoutClick);

  // Close on click-outside (next tick to avoid the opening click)
  setTimeout(function() {
    document.addEventListener('click', _flyoutOutsideClickHandler, true);
  }, 0);
}

/**
 * Close the flyout menu and any open submenu.
 */
function closeFlyoutMenu() {
  if (_flyoutSubmenuEl) {
    _flyoutSubmenuEl.remove();
    _flyoutSubmenuEl = null;
  }
  if (_flyoutMenuEl) {
    _flyoutMenuEl.removeEventListener('click', _handleFlyoutClick);
    _flyoutMenuEl.remove();
    _flyoutMenuEl = null;
  }
  // Remove mobile sheet if open
  var sheet = document.querySelector('.flyout-sheet');
  if (sheet) sheet.remove();

  document.removeEventListener('click', _flyoutOutsideClickHandler, true);
  _flyoutSessionKey = null;
  _flyoutSessionName = null;
  _flyoutRemoteId = null;
}

/**
 * Open a bottom action sheet for the flyout menu (mobile).
 * Same actions as the desktop flyout, but renders as a full-width bottom sheet.
 */
function _openFlyoutSheet() {
  var viewType = _activeView;
  if (viewType !== 'all' && viewType !== 'hidden') viewType = 'user';

  var items = _flyoutItemsFor(FLYOUT_MENU_MAP[viewType] || FLYOUT_MENU_MAP['all']);

  var html = '<div class="flyout-sheet__backdrop"></div>';
  html += '<div class="flyout-sheet__panel" aria-label="Session options" role="menu">';
  html += '<div class="flyout-sheet__handle" aria-hidden="true"></div>';

  for (var i = 0; i < items.length; i++) {
    var item = items[i];
    if (item.separator) {
      html += '<div class="flyout-sheet__separator"></div>';
      continue;
    }

    var label = item.label;
    if (label.indexOf('{viewName}') !== -1) {
      var displayName = _activeView;
      if (displayName.length > 20) displayName = displayName.substring(0, 20) + '\u2026';
      label = label.replace('{viewName}', escapeHtml(displayName));
    }

    var cls = 'flyout-sheet__item';
    if (item.className && item.className.indexOf('danger') !== -1) cls += ' flyout-sheet__item--danger';

    html += '<button class="' + cls + '" role="menuitem" data-action="' + item.action + '">';
    html += label;
    html += '</button>';
  }

  html += '</div>';

  var sheet = document.createElement('div');
  sheet.className = 'flyout-sheet';
  sheet.setAttribute('role', 'dialog');
  sheet.setAttribute('aria-modal', 'true');
  sheet.innerHTML = html;
  document.body.appendChild(sheet);

  // Backdrop closes
  var backdrop = sheet.querySelector('.flyout-sheet__backdrop');
  if (backdrop) {
    backdrop.addEventListener('click', closeFlyoutMenu);
  }

  // Delegated action handler
  var panel = sheet.querySelector('.flyout-sheet__panel');
  if (panel) {
    panel.addEventListener('click', function(e) {
      var btn = e.target.closest('[data-action]');
      if (!btn) return;

      var action = btn.dataset.action;
      if (action === 'add-to-view' || action === 'unhide-add-to-view') {
        // On mobile, show a view picker sheet (not the Add Sessions panel which is for the active view)
        var sessionKey = _flyoutSessionKey;
        var sessionName = _flyoutSessionName;
        var unhideFirst = action === 'unhide-add-to-view';
        closeFlyoutMenu();
        _openMobileViewPicker(sessionKey, sessionName, unhideFirst);
      } else if (action === 'kill') {
        // Show a confirmation sheet — consistent with the existing sheet pattern
        var killName = _flyoutSessionName;
        var killRemoteId = _flyoutRemoteId;
        closeFlyoutMenu();
        _openMobileKillConfirm(killName, killRemoteId);
      } else {
        // Dispatch directly
        _handleFlyoutClick(e);
      }
    });
  }
}

/**
 * Show a confirmation bottom sheet before killing a session on mobile.
 * Shows "Kill [sessionName]?" with Kill and Cancel buttons.
 * @param {string} sessionName
 * @param {string} remoteId
 */
function _openMobileKillConfirm(sessionName, remoteId) {
  var sheet = document.createElement('div');
  sheet.className = 'flyout-sheet';

  var html = '<div class="flyout-sheet__backdrop"></div>';
  html += '<div class="flyout-sheet__panel" aria-label="Confirm kill session" role="alertdialog">';
  html += '<div class="flyout-sheet__handle" aria-hidden="true"></div>';
  html += '<div class="flyout-sheet__title">Kill ' + escapeHtml(sessionName) + '?</div>';
  html += '<button class="flyout-sheet__item flyout-sheet__item--danger" data-action="confirm-kill" role="button">Kill</button>';
  html += '<button class="flyout-sheet__item" data-action="cancel" role="button">Cancel</button>';
  html += '</div>';

  sheet.innerHTML = html;
  document.body.appendChild(sheet);

  var backdrop = sheet.querySelector('.flyout-sheet__backdrop');
  if (backdrop) backdrop.addEventListener('click', function() { sheet.remove(); });

  var panel = sheet.querySelector('.flyout-sheet__panel');
  if (panel) {
    panel.addEventListener('click', function(e) {
      var btn = e.target.closest('[data-action]');
      if (!btn) return;
      sheet.remove();
      if (btn.dataset.action === 'confirm-kill') {
        killSession(sessionName, remoteId);
      }
    });
  }
}

/**
 * Open a bottom sheet listing all user views for the session (mobile view picker).
 * Same toggle behaviour as the desktop submenu — each tap fires a PATCH immediately.
 * The sheet has a "Done" button that closes it.
 * @param {string} sessionKey
 * @param {string} sessionName
 * @param {boolean} unhideFirst - If true, also unhide the session on first add
 */
function _openMobileViewPicker(sessionKey, sessionName, unhideFirst) {
  var views = (_serverSettings && _serverSettings.views) || [];
  if (views.length === 0) {
    showToast('No user views. Create one from the header dropdown.');
    return;
  }

  var sheet = document.createElement('div');
  sheet.className = 'flyout-sheet';

  var html = '<div class="flyout-sheet__backdrop"></div>';
  html += '<div class="flyout-sheet__panel" aria-label="Add to View" role="menu">';
  html += '<div class="flyout-sheet__handle" aria-hidden="true"></div>';

  for (var i = 0; i < views.length; i++) {
    var v = views[i];
    var isIn = (v.sessions || []).indexOf(sessionKey) !== -1;
    html += '<button class="flyout-sheet__item" role="menuitem" data-view-index="' + i + '">';
    html += '<span style="margin-right:8px">' + (isIn ? '\u2713' : '\u00a0\u00a0') + '</span>';
    html += escapeHtml(v.name);
    html += '</button>';
  }

  html += '<div class="flyout-sheet__separator"></div>';
  html += '<button class="flyout-sheet__item" data-action="done" role="menuitem">Done</button>';
  html += '</div>';

  sheet.innerHTML = html;
  document.body.appendChild(sheet);

  var backdrop = sheet.querySelector('.flyout-sheet__backdrop');
  if (backdrop) backdrop.addEventListener('click', function() { sheet.remove(); });

  var panel = sheet.querySelector('.flyout-sheet__panel');
  if (panel) {
    panel.addEventListener('click', function(e) {
      var btn = e.target.closest('[data-action="done"]');
      if (btn) { sheet.remove(); return; }

      var viewBtn = e.target.closest('[data-view-index]');
      if (!viewBtn) return;

      var idx = parseInt(viewBtn.dataset.viewIndex, 10);
      var views = (_serverSettings && _serverSettings.views) || [];
      var view = views[idx];
      if (!view) return;

      var sessions = view.sessions || [];
      var isAlreadyInView = sessions.indexOf(sessionKey) !== -1;

      var patch;
      var nowIn;
      if (isAlreadyInView) {
        patch = removeSessionFromViewOp(_serverSettings, view.name, sessionKey);
        nowIn = false;
      } else {
        patch = addSessionToViewOp(_serverSettings, view.name, sessionKey);
        nowIn = true;
      }

      // Update checkmark immediately for responsiveness
      var checkEl = viewBtn.querySelector('span');
      if (checkEl) checkEl.textContent = nowIn ? '\u2713' : '\u00a0\u00a0';

      api('PATCH', '/api/settings', patch)
        .then(function() {
          if (_serverSettings) {
            _serverSettings.views = patch.views;
            if (patch.hidden_sessions) _serverSettings.hidden_sessions = patch.hidden_sessions;
          }
          if (nowIn && patch.hidden_sessions) renderGrid(_currentSessions || []);
        })
        .catch(function(err) {
          showToast('Couldn\u2019t save \u2014 try again');
          // Revert checkmark
          if (checkEl) checkEl.textContent = nowIn ? '\u00a0\u00a0' : '\u2713';
          console.warn('[_openMobileViewPicker] PATCH failed:', err);
        });
    });
  }
}

/**
 * Click-outside handler for the flyout menu.
 * @param {MouseEvent} e
 */
function _flyoutOutsideClickHandler(e) {
  if (_flyoutMenuEl && !_flyoutMenuEl.contains(e.target) &&
      (!_flyoutSubmenuEl || !_flyoutSubmenuEl.contains(e.target))) {
    closeFlyoutMenu();
  }
}

/**
 * Delegated click handler for the flyout menu.
 * Dispatches based on data-action attribute.
 * @param {MouseEvent} e
 */
function _handleFlyoutClick(e) {
  var item = e.target.closest('[data-action]');
  if (!item) return;

  var action = item.dataset.action;

  switch (action) {
    case 'add-to-view':
    case 'unhide-add-to-view':
      _openFlyoutSubmenu(item, action === 'unhide-add-to-view');
      break;
    case 'remove-from-view':
      _doRemoveFromView();
      break;
    case 'hide':
      _doHideSession();
      break;
    case 'unhide':
      _doUnhideSession();
      break;
    case 'rename': {
      // Capture before closeFlyoutMenu() nulls the flyout target state.
      var renameName = _flyoutSessionName;
      var renameRemoteId = _flyoutRemoteId;
      closeFlyoutMenu();
      _openRenameSessionInput(renameName, renameRemoteId);
      break;
    }
    case 'kill':
      _doKillSessionInline(item);
      break;
    default:
      break;
  }
}

/**
 * Open the "Add to View" submenu next to a flyout menu item.
 * Lists all user-created views with checkmarks for views the session is already in.
 * Clicking a view toggles membership immediately via PATCH /api/settings.
 * The flyout stays open after submenu actions.
 * @param {HTMLElement} triggerItem - The menu item that triggered the submenu
 * @param {boolean} unhideFirst - If true, also unhide the session (for "Unhide & Add to View")
 */
function _openFlyoutSubmenu(triggerItem, unhideFirst) {
  // Close existing submenu
  if (_flyoutSubmenuEl) {
    _flyoutSubmenuEl.remove();
    _flyoutSubmenuEl = null;
  }

  var views = (_serverSettings && _serverSettings.views) || [];

  var sessionKey = _flyoutSessionKey;
  // Show ALL user views with checkmarks — unified Views submenu
  var html = '';
  for (var i = 0; i < views.length; i++) {
    var v = views[i];
    var isIn = (v.sessions || []).indexOf(sessionKey) !== -1;
    html += '<button class="flyout-submenu__item" role="menuitem" data-view-index="' + i + '">';
    html += '<span class="flyout-submenu__check">' + (isIn ? '\u2713' : '') + '</span>';
    html += escapeHtml(v.name);
    html += '</button>';
  }
  // — Always show "+ New View" option at the bottom
  if (views.length > 0) {
    html += '<div class="flyout-menu__separator" role="separator"></div>';
  }
  html += '<button class="flyout-submenu__item" role="menuitem" data-action="new-view-in-flyout">+ New View</button>';

  var submenu = document.createElement('div');
  submenu.className = 'flyout-submenu';
  submenu.setAttribute('role', 'menu');
  submenu.innerHTML = html;
  document.body.appendChild(submenu);
  _flyoutSubmenuEl = submenu;

  // Position to the right of the trigger item (or left if no space)
  if (_flyoutMenuEl) {
    var menuRect = _flyoutMenuEl.getBoundingClientRect();
    var subWidth = submenu.offsetWidth;
    var subHeight = submenu.offsetHeight;
    var itemRect = triggerItem.getBoundingClientRect();

    var left = menuRect.right + 4;
    if (left + subWidth > window.innerWidth - 8) {
      left = menuRect.left - subWidth - 4;
    }
    var top = itemRect.top;
    if (top + subHeight > window.innerHeight - 8) {
      top = window.innerHeight - subHeight - 8;
    }
    if (top < 8) top = 8;

    submenu.style.top = top + 'px';
    submenu.style.left = left + 'px';
  }

  // Click handler — toggle view membership via PATCH /api/settings
  submenu.addEventListener('click', function(e) {
    // Handle '+ New View' action
    var newViewAction = e.target.closest('[data-action="new-view-in-flyout"]');
    if (newViewAction) {
      var capturedKey = sessionKey;
      closeFlyoutMenu();
      var newName = prompt('View name:');
      if (!newName || !newName.trim()) return;
      newName = newName.trim();
      if (newName.toLowerCase() === 'all' || newName.toLowerCase() === 'hidden' || isAutoViewId(newName.toLowerCase())) {
        showToast('Cannot use reserved name \'' + newName + '\'');
        return;
      }
      var existViews = (_serverSettings && _serverSettings.views) || [];
      if (existViews.find(function(v) { return v.name === newName; })) {
        showToast('View \'' + newName + '\' already exists');
        return;
      }
      // New-view creation: addSessionToViewOp doesn't model view creation, but
      // we use it on a temp settings (with the new view already appended) so
      // that the hidden_sessions update is expressed via the op layer.
      var newView = { name: newName, sessions: [capturedKey] };
      var newViews = existViews.concat([newView]);
      var tempSettings = {
        hidden_sessions: (_serverSettings && _serverSettings.hidden_sessions) || [],
        views: newViews
      };
      var flyoutPatch = addSessionToViewOp(tempSettings, newName, capturedKey);
      api('PATCH', '/api/settings', flyoutPatch)
        .then(function() {
          if (_serverSettings) {
            _serverSettings.views = flyoutPatch.views;
            _serverSettings.hidden_sessions = flyoutPatch.hidden_sessions;
          }
          switchView(newName);
        })
        .catch(function() {
          showToast('Failed to create view');
        });
      return;
    }

    var btn = e.target.closest('[data-view-index]');
    if (!btn) return;
    var idx = parseInt(btn.dataset.viewIndex, 10);

    var views = (_serverSettings && _serverSettings.views) || [];
    var view = views[idx];
    if (!view) return;

    var sessions = view.sessions || [];
    var isAlreadyInView = sessions.indexOf(sessionKey) !== -1;

    var patch;
    if (isAlreadyInView) {
      patch = removeSessionFromViewOp(_serverSettings, view.name, sessionKey);
    } else {
      patch = addSessionToViewOp(_serverSettings, view.name, sessionKey);
    }

    api('PATCH', '/api/settings', patch)
      .then(function() {
        if (_serverSettings) {
          _serverSettings.views = patch.views;
          if (patch.hidden_sessions) _serverSettings.hidden_sessions = patch.hidden_sessions;
        }
        // Update checkmarks in submenu
        if (_flyoutSubmenuEl) {
          var checkItems = _flyoutSubmenuEl.querySelectorAll('[data-view-index]');
          for (var ci = 0; ci < checkItems.length; ci++) {
            var vi = parseInt(checkItems[ci].dataset.viewIndex, 10);
            var checkEl = checkItems[ci].querySelector('.flyout-submenu__check');
            var updViews = (_serverSettings && _serverSettings.views) || [];
            if (checkEl && updViews[vi]) {
              checkEl.textContent = (updViews[vi].sessions || []).indexOf(sessionKey) !== -1 ? '\u2713' : '';
            }
          }
        }
        if (!isAlreadyInView && patch.hidden_sessions) {
          renderGrid(_currentSessions || []);
        }
      })
      .catch(function(err) {
        showToast('Couldn\u2019t save \u2014 try again');
        console.warn('[_openFlyoutSubmenu] PATCH failed:', err);
      });
  });
}

/**
 * Hide a session: add to hidden_sessions and remove from ALL views.
 * Closes the flyout and re-renders the grid.
 */
function _doHideSession() {
  var sessionKey = _flyoutSessionKey;
  if (!sessionKey) return;

  var patch = hideSessionOp(_serverSettings, sessionKey);

  closeFlyoutMenu();

  api('PATCH', '/api/settings', patch)
    .then(function() {
      if (_serverSettings) {
        _serverSettings.hidden_sessions = patch.hidden_sessions;
        _serverSettings.views = patch.views;
      }
      renderGrid(_currentSessions || []);
      renderViewDropdown();
    })
    .catch(function(err) {
      showToast('Couldn\u2019t save \u2014 try again');
      console.warn('[_doHideSession] PATCH failed:', err);
    });
}

/**
 * Unhide a session: remove from hidden_sessions.
 * Closes the flyout and re-renders the grid.
 */
function _doUnhideSession() {
  var sessionKey = _flyoutSessionKey;
  if (!sessionKey) return;

  // Early-exit if session is not hidden (no PATCH needed).
  var hidden = (_serverSettings && _serverSettings.hidden_sessions) || [];
  if (hidden.indexOf(sessionKey) === -1) { closeFlyoutMenu(); return; }

  var patch = unhideSessionOp(_serverSettings, sessionKey);

  closeFlyoutMenu();

  api('PATCH', '/api/settings', patch)
    .then(function() {
      if (_serverSettings) _serverSettings.hidden_sessions = patch.hidden_sessions;
      renderGrid(_currentSessions || []);
      renderViewDropdown();
    })
    .catch(function(err) {
      showToast('Couldn\u2019t save \u2014 try again');
      console.warn('[_doUnhideSession] PATCH failed:', err);
    });
}

/**
 * Remove a session from the currently active user view.
 * Closes the flyout and re-renders the grid.
 */
function _doRemoveFromView() {
  var sessionKey = _flyoutSessionKey;
  if (!sessionKey || _activeView === 'all' || _activeView === 'hidden') return;

  var patch = removeSessionFromViewOp(_serverSettings, _activeView, sessionKey);

  closeFlyoutMenu();

  api('PATCH', '/api/settings', patch)
    .then(function() {
      if (_serverSettings) _serverSettings.views = patch.views;
      renderGrid(_currentSessions || []);
    })
    .catch(function(err) {
      showToast('Couldn\u2019t save \u2014 try again');
      console.warn('[_doRemoveFromView] PATCH failed:', err);
    });
}

/**
 * Show inline kill confirmation inside the flyout menu.
 * Replaces the "Kill Session" item with "Kill? [Yes] [No]".
 * No timeout — stays until click-outside closes the menu.
 * On error: "Failed" for 2 seconds then reverts.
 * @param {HTMLElement} killItem - The "Kill Session" menu item element
 */
function _doKillSessionInline(killItem) {
  var sessionName = _flyoutSessionName;
  var remoteId = _flyoutRemoteId;

  // Replace the kill item with confirmation UI
  var confirmHtml =
    '<div class="flyout-menu__confirm">' +
    '<span>Kill?</span>' +
    '<button class="flyout-menu__confirm-btn flyout-menu__confirm-btn--yes" data-action="confirm-kill">Yes</button>' +
    '<button class="flyout-menu__confirm-btn" data-action="cancel-kill">No</button>' +
    '</div>';

  killItem.outerHTML = confirmHtml;

  // Re-attach handlers on the confirm/cancel buttons
  if (!_flyoutMenuEl) return;

  var confirmBtn = _flyoutMenuEl.querySelector('[data-action="confirm-kill"]');
  var cancelBtn = _flyoutMenuEl.querySelector('[data-action="cancel-kill"]');

  if (confirmBtn) {
    confirmBtn.addEventListener('click', function(e) {
      e.stopPropagation();
      _executeKill(sessionName, remoteId);
    });
  }

  if (cancelBtn) {
    cancelBtn.addEventListener('click', function(e) {
      e.stopPropagation();
      closeFlyoutMenu();
    });
  }
}

/**
 * Execute the kill session API call from the flyout inline confirmation.
 * On success: closes flyout, shows toast, refreshes sessions.
 * On error: shows "Failed" for 2s in the confirm area, then reverts.
 * @param {string} name
 * @param {string} remoteId
 */
function _executeKill(name, remoteId) {
  var endpoint = remoteId
    ? '/api/federation/' + encodeURIComponent(remoteId) + '/sessions/' + encodeURIComponent(name)
    : '/api/sessions/' + encodeURIComponent(name);

  api('DELETE', endpoint)
    .then(function() {
      closeFlyoutMenu();
      showToast('Session \'' + name + '\' killed');
      if (_viewingSession === name && (_viewingRemoteId ?? '') === (remoteId || '')) {
        closeSession();
      }
      pollSessions();
    })
    .catch(function(err) {
      // Show "Failed" for 2 seconds
      var confirmDiv = _flyoutMenuEl && _flyoutMenuEl.querySelector('.flyout-menu__confirm');
      if (confirmDiv) {
        confirmDiv.innerHTML = '<span style="color:var(--err)">Failed</span>';
        setTimeout(function() {
          // Revert to original kill button if menu is still open
          if (_flyoutMenuEl && confirmDiv.parentNode) {
            confirmDiv.outerHTML =
              '<button class="flyout-menu__item flyout-menu__item--danger" role="menuitem" data-action="kill">Kill Session</button>';
          }
        }, 2000);
      }
    });
}

// ─── Manage View Panel ──────────────────────────────────────────────────────────────────────────

/**
 * Open the Manage View panel for the active user view.
 * Only available for user views (not "All" or "Hidden").
 * Renders the view name (clickable to rename) and a delete button in the header.
 */
function openManageViewPanel(viewName) {
  // Manage *viewName* when given; otherwise keep the already-managed view
  // (re-renders during rename) or fall back to the active view.
  _manageViewTarget = viewName || _manageViewTarget || _activeView;
  // Auto-views ('dir:*') are read-only — no manage panel, no rename, no
  // delete, no membership editing (A5).
  if (_manageViewTarget === 'all' || _manageViewTarget === 'hidden' || isAutoViewId(_manageViewTarget)) {
    _manageViewTarget = null;
    return;
  }
  _managePending = {};

  var panel = $('manage-view-panel');
  if (!panel) return;

  // Rebuild the name-row with view name + delete button
  var nameRow = panel.querySelector('.manage-view-panel__name-row');
  if (nameRow) {
    nameRow.innerHTML =
      '<h2 id="manage-view-name" class="manage-view-panel__name">' + escapeHtml(_manageViewTarget) + '</h2>' +
      '<button id="manage-view-delete-btn" class="manage-view-panel__delete-btn" ' +
        'title="Delete this view" aria-label="Delete view">\u2715</button>';
  }

  renderManageViewList();
  _updateManageApplyBtn();
  panel.classList.remove('hidden');

  // Close on backdrop click (discards pending changes)
  var backdrop = $('manage-view-backdrop');
  if (backdrop) backdrop.onclick = closeManageViewPanel;

  // Close button at bottom (discards pending changes)
  var closeBtn = $('manage-view-close');
  if (closeBtn) closeBtn.onclick = closeManageViewPanel;

  // Apply button — commits all pending checkbox changes in ONE PATCH
  var applyBtn = $('manage-view-apply');
  if (applyBtn) applyBtn.onclick = _applyManagePending;

  // — Rename click handler on the view name —
  var nameEl = $('manage-view-name');
  if (nameEl) {
    nameEl.onclick = function() {
      var currentName = _manageViewTarget;
      // Replace h2 with an inline input for rename
      var input = document.createElement('input');
      input.type = 'text';
      input.className = 'manage-view-panel__name-input';
      input.value = currentName;
      input.maxLength = 30;
      input.setAttribute('aria-label', 'View name');
      if (nameEl.parentNode) nameEl.parentNode.replaceChild(input, nameEl);
      input.focus();
      input.select();

      var _committed = false;

      function commitRename() {
        if (_committed) return;
        var newName = input.value.trim();
        if (!newName || newName === currentName) { revertRename(); return; }
        if (newName.toLowerCase() === 'all' || newName.toLowerCase() === 'hidden' || isAutoViewId(newName.toLowerCase())) {
          showToast('Cannot use reserved name \'' + newName + '\'');
          input.focus(); return;
        }
        var views = (_serverSettings && _serverSettings.views) || [];
        if (views.find(function(v) { return v.name === newName; })) {
          showToast('View \'' + newName + '\' already exists');
          input.focus(); return;
        }
        _committed = true;
        var updatedViews = views.map(function(v) {
          return v.name === currentName ? { name: newName, sessions: v.sessions || [] } : v;
        });
        api('PATCH', '/api/settings', { views: updatedViews })
          .then(function() {
            if (_serverSettings) _serverSettings.views = updatedViews;
            // Only retarget the ACTIVE view when it is the one being renamed —
            // the panel can manage a view that is not active.
            if (_activeView === currentName) {
              _activeView = newName;
              api('PATCH', '/api/state', { active_view: newName }).catch(function() {});
            }
            _manageViewTarget = newName;
            renderViewDropdown();
            openManageViewPanel();
          })
          .catch(function() {
            showToast('Failed to rename view');
            _committed = false;
            revertRename();
          });
      }

      function revertRename() {
        if (_committed) return;
        openManageViewPanel();
      }

      input.addEventListener('keydown', function(e) {
        if (e.key === 'Enter') { e.preventDefault(); commitRename(); }
        else if (e.key === 'Escape') { revertRename(); }
      });
      input.addEventListener('blur', function() {
        setTimeout(function() {
          if (document.activeElement !== input) {
            var newName = input.value.trim();
            if (newName && newName !== currentName) commitRename();
            else revertRename();
          }
        }, 150);
      });
    };
  }

  // — Delete button handler —
  var deleteBtn = $('manage-view-delete-btn');
  if (deleteBtn) {
    deleteBtn.onclick = function(e) {
      e.stopPropagation();
      // Show inline confirmation in the name-row
      var nameRow2 = panel.querySelector('.manage-view-panel__name-row');
      if (!nameRow2) return;
      nameRow2.innerHTML =
        '<span class="manage-view-panel__confirm-text">Delete this view?</span>' +
        '<button id="manage-view-confirm-yes" class="manage-view-panel__close-btn" ' +
          'style="margin-left:8px">Yes</button>' +
        '<button id="manage-view-confirm-no" class="manage-view-panel__close-btn" ' +
          'style="margin-left:4px">No</button>';
      var yesBtn = $('manage-view-confirm-yes');
      var noBtn = $('manage-view-confirm-no');
      if (yesBtn) {
        yesBtn.onclick = function() {
          var viewToDelete = _manageViewTarget || _activeView;
          var views = (_serverSettings && _serverSettings.views) || [];
          var updatedViews = views.filter(function(v) { return v.name !== viewToDelete; });
          api('PATCH', '/api/settings', { views: updatedViews })
            .then(function() {
              if (_serverSettings) _serverSettings.views = updatedViews;
              closeManageViewPanel();
              // Only leave the current view when IT was the one deleted
              if (_activeView === viewToDelete) switchView('all');
              showToast('View \'' + viewToDelete + '\' deleted');
              renderViewDropdown();
            })
            .catch(function() { showToast('Failed to delete view'); });
        };
      }
      if (noBtn) {
        noBtn.onclick = function() { openManageViewPanel(); };
      }
    };
  }
}

/**
 * Close the Manage View panel. Discards any pending (un-applied) checkbox
 * changes and clears the managed-view target.
 */
function closeManageViewPanel() {
  _manageViewTarget = null;
  _managePending = {};
  var panel = $('manage-view-panel');
  if (panel) panel.classList.add('hidden');
}

/** Enable/disable + label the Apply button from the pending-changes count. */
function _updateManageApplyBtn() {
  var btn = $('manage-view-apply');
  if (!btn) return;
  var n = Object.keys(_managePending).length;
  btn.textContent = n > 0 ? 'Apply (' + n + ')' : 'Apply';
  btn.disabled = n === 0;
}

/** Commit all pending Manage View checkbox changes in ONE PATCH. */
function _applyManagePending() {
  var target = _manageViewTarget || _activeView;
  var keys = Object.keys(_managePending);
  if (keys.length === 0 || !target || target === 'all' || target === 'hidden') return;

  var state = _cloneOpState(_serverSettings);
  for (var i = 0; i < keys.length; i++) {
    if (_managePending[keys[i]]) {
      // add-implies-unhide, same invariant as addSessionToViewOp
      _opUnhide(state, keys[i]);
      _opAddMembership(state, target, keys[i]);
    } else {
      _opRemoveMembership(state, target, keys[i]);
    }
  }
  var patch = { hidden_sessions: state.hidden_sessions, views: state.views };
  var count = keys.length;
  api('PATCH', '/api/settings', patch)
    .then(function() {
      if (_serverSettings) {
        _serverSettings.views = patch.views;
        _serverSettings.hidden_sessions = patch.hidden_sessions;
      }
      _managePending = {};
      _updateManageApplyBtn();
      renderManageViewList();
      renderGrid(_currentSessions || []);
      renderViewPills();
      showToast('Applied ' + count + ' change' + (count === 1 ? '' : 's'));
    })
    .catch(function(err) {
      showToast('Couldn’t save — try again');
      console.warn('[manage-view apply] PATCH failed:', err);
    });
}

/**
 * Render the session list inside the Manage View panel.
 * Shows ALL sessions: checked = in this view, unchecked = not in this view.
 * Checked items sorted first, then unchecked. Within each group, alphabetical by device.
 * Immediate-commit: each checkbox toggle fires PATCH /api/settings immediately.
 * Hidden sessions: dimmed with "hidden" badge. Static note below for hidden items.
 */
function renderManageViewList() {
  var listEl = $('manage-view-list');
  var summaryEl = $('manage-view-summary');
  if (!listEl) return;

  // Manage the panel's target view (falls back to the active view so direct
  // callers — and pre-target code paths — keep working).
  var targetView = _manageViewTarget || _activeView;

  var views = (_serverSettings && _serverSettings.views) || [];

  // Find the managed view's session list
  var activeViewObj = null;
  for (var i = 0; i < views.length; i++) {
    if (views[i].name === targetView) {
      activeViewObj = views[i];
      break;
    }
  }
  if (!activeViewObj) { listEl.innerHTML = ''; return; }
  var viewSessions = activeViewObj.sessions || [];

  // Get all real sessions (not status entries)
  var allSessions = (_currentSessions || []).filter(function(s) {
    return !s.status;
  });

  // Update summary line
  if (summaryEl) {
    summaryEl.textContent = allSessions.length + ' sessions · ' + visibleCount(_currentSessions, _serverSettings, targetView, { includeHidden: true }) + ' in this view';
  }

  // Partition into inView (checked first) and notInView
  var inView = allSessions.filter(function(s) {
    var key = s.sessionKey || s.name;
    return viewSessions.indexOf(key) !== -1 || viewSessions.indexOf(s.name) !== -1;
  });
  var notInView = allSessions.filter(function(s) {
    var key = s.sessionKey || s.name;
    return viewSessions.indexOf(key) === -1 && viewSessions.indexOf(s.name) === -1;
  });

  // Sort each group: alphabetical, grouped by device
  function sortByDeviceAlpha(arr) {
    return arr.slice().sort(function(a, b) {
      var da = (_getDeviceDisplayName(a) || '').toLowerCase();
      var db = (_getDeviceDisplayName(b) || '').toLowerCase();
      if (da !== db) return da < db ? -1 : 1;
      var na = (a.name || '').toLowerCase();
      var nb = (b.name || '').toLowerCase();
      return na < nb ? -1 : na > nb ? 1 : 0;
    });
  }

  var sorted = sortByDeviceAlpha(inView).concat(sortByDeviceAlpha(notInView));

  var html = '';
  for (var j = 0; j < sorted.length; j++) {
    var s = sorted[j];
    var key = s.sessionKey || s.name;
    var isInView = viewSessions.indexOf(key) !== -1 || viewSessions.indexOf(s.name) !== -1;
    // Pending (un-applied) change overrides the stored membership state
    var shown = Object.prototype.hasOwnProperty.call(_managePending, key) ? _managePending[key] : isInView;
    // Phase 5: use the isHidden() helper (Phase 1) — do not inline a hidden check here.
    // The manage-view-item--hidden class triggers opacity + CSS ::after "(hidden)" badge.
    var sessionIsHidden = isHidden(key, _serverSettings);
    var escapedName = escapeHtml(s.name || '');
    var deviceName = escapeHtml(_getDeviceDisplayName(s) || '');

    html += '<label class="manage-view-item' + (sessionIsHidden ? ' manage-view-item--hidden' : '') + '">';
    html += '<input type="checkbox" class="manage-view-item__checkbox" data-session-key="' + escapeHtml(key) + '" data-orig-checked="' + (isInView ? '1' : '0') + '"' + (shown ? ' checked' : '') + (sessionIsHidden ? ' data-is-hidden="1"' : '') + ' />';
    html += '<span class="manage-view-item__name">' + escapedName + '</span>';
    if (deviceName) html += '<span class="manage-view-item__device">' + deviceName + '</span>';
    html += '</label>';
    if (sessionIsHidden) {
      html += '<div class="manage-view-item__disclosure">Adding will unhide this session</div>';
    }
  }

  listEl.innerHTML = html;

  // Delegated change handler — BATCHED: checkbox toggles accumulate in
  // _managePending and are committed by the Apply button in one PATCH.
  // Toggling a box back to its original state removes the pending entry.
  listEl.onchange = function(e) {
    var cb = e.target.closest('.manage-view-item__checkbox');
    if (!cb) return;
    var sessionKey = cb.dataset.sessionKey;
    var orig = cb.dataset.origChecked === '1';
    if (cb.checked === orig) {
      delete _managePending[sessionKey];
    } else {
      _managePending[sessionKey] = cb.checked;
    }
    _updateManageApplyBtn();
  };
}

/**
 * Get a human-readable display name for the device a session belongs to.
 * Priority: friendly name → hostname → truncated device_id → empty string.
 * @param {object} session
 * @returns {string}
 */
function _getDeviceDisplayName(session) {
  if (!session) return '';
  if (session.device_name) return session.device_name;
  if (session.deviceName) return session.deviceName;
  if (session.hostname) return session.hostname;
  if (session.device_id) return session.device_id.slice(0, 8);
  return '';
}


// ─── Notification permission ────────────────────────────────────────────────

/**
 * Request browser notification permission on first load.
 * - If the Notification API is not available, returns immediately.
 * - If already granted, records the state synchronously.
 * - If default (not yet asked), calls requestPermission() and stores the result.
 * - Otherwise (e.g. denied), stores the current permission value.
 */
function requestNotificationPermission() {
  if (typeof Notification === 'undefined') return;
  if (Notification.permission === 'granted') {
    _notificationPermission = 'granted';
  } else if (Notification.permission === 'default') {
    Notification.requestPermission().then((permission) => {
      _notificationPermission = permission;
    });
  } else {
    _notificationPermission = Notification.permission;
  }
}

// ─── Bell transition notifications ─────────────────────────────────────────

/**
 * Fire OS notifications for sessions that have newly received a bell event.
 * Only fires when the Notification permission is granted AND the browser tab
 * is currently hidden (document.hidden === true).
 * Uses a per-session tag so the OS deduplicates multiple bells into one
 * notification per session.
 * @param {object[]} prevSessions - sessions array from the previous poll
 * @param {object[]} nextSessions - sessions array from the current poll
 */
function handleBellTransitions(prevSessions, nextSessions) {
  const transitions = detectBellTransitions(prevSessions, nextSessions);
  for (const name of transitions) {
    if (_notificationPermission === 'granted' && document.hidden) {
      // eslint-disable-next-line no-new
      new Notification('Activity in: ' + name, {
        body: 'tmux session needs attention',
        tag: 'tmux-bell-' + name,
      });
    }
  }
}

// ─── Heartbeat ──────────────────────────────────────────────────────────────────

/**
 * Send a single heartbeat POST to /api/heartbeat.
 * Catches errors and logs them as warnings — never throws.
 * @returns {Promise<void>}
 */
async function sendHeartbeat() {
  try {
    // When the browser tab is hidden (user switched tabs or minimized), report
    // viewing_session as null.  This prevents the server from clearing bells on
    // the session — the user isn't actually looking at it, so activity should
    // accumulate and show in the favicon badge / tab indicators.
    var effectiveSession = (typeof document !== 'undefined' && document.hidden)
      ? null
      : _viewingSession;
    const payload = buildHeartbeatPayload(_deviceId, effectiveSession, _viewMode, _lastInteractionAt);
    await api('POST', '/api/heartbeat', payload);
  } catch (err) {
    console.warn('[sendHeartbeat] heartbeat failed:', err);
  }
}

/**
 * Start the heartbeat loop. Guards against double-start.
 * Uses self-scheduling setTimeout so at most one heartbeat is in-flight at a time.
 * Calls sendHeartbeat() immediately, then HEARTBEAT_MS after each completion.
 */
function startHeartbeat() {
  if (_heartbeatTimer) return;
  _heartbeatTimer = true; // sentinel: prevents double-start before first setTimeout fires
  async function heartbeatLoop() {
    await sendHeartbeat();
    _heartbeatTimer = setTimeout(heartbeatLoop, HEARTBEAT_MS);
  }
  heartbeatLoop();
}

/** Test-only helper: reset heartbeat timer state so tests can exercise startHeartbeat cleanly. */
function _resetHeartbeatTimer() {
  if (_heartbeatTimer) clearTimeout(_heartbeatTimer);
  _heartbeatTimer = undefined;
}

// ─── Toast notification ─────────────────────────────────────────────────────

/**
 * Show a brief toast message.
 * Removes the 'hidden' class immediately, then restores it after 3000ms.
 * @param {string} msg
 */
function showToast(msg) {
  const el = $('toast');
  if (!el) return;
  el.textContent = msg;
  el.classList.remove('hidden');
  setTimeout(() => el.classList.add('hidden'), 3000);
}

// ─── Session pill bell ───────────────────────────────────────────────────────

/**
 * Update the floating session-pill bell indicator.
 * Shows #session-pill-bell if any session other than _viewingSession has unseen bells.
 */
function updatePillBell() {
  const el = $('session-pill-bell');
  if (!el) return;
  const viewingKey = _viewingRemoteId ? (_viewingRemoteId + ':' + _viewingSession) : _viewingSession;
  const hasBell = _currentSessions.some(
    (s) => (s.sessionKey || s.name) !== viewingKey && s.bell && s.bell.unseen_count > 0,
  );
  if (hasBell) el.classList.remove('hidden'); else el.classList.add('hidden');
}

// ---------------------------------------------------------------------------
// Dynamic favicon — activity dot overlay
// ---------------------------------------------------------------------------

var _originalFavicon = null; // cached original favicon href
var _faviconImage = null;    // cached Image object for favicon badge compositing — avoids re-fetching every poll

/**
 * Draw the favicon activity badge onto the <link> element.
 * Owns the _faviconImage lifecycle: lazily creates it once (caching it in the module-level
 * variable) and reuses it on all subsequent calls. This avoids re-fetching favicon-32.png
 * on every poll cycle (previously new Image() was created inside updateFaviconBadge every 2s).
 * If the image is not yet loaded, registers an onload callback to retry automatically.
 */
function _drawFaviconBadge() {
  // Lazy-init: create the Image object once and cache it — subsequent calls reuse it
  if (!_faviconImage) {
    _faviconImage = new Image();
    // No crossOrigin: favicon is same-origin; crossOrigin on same-origin images can
    // cause cache misses when the browser has the asset cached without CORS headers.
    _faviconImage.src = _originalFavicon;
  }

  // If image is not yet loaded, wait for it (onload will call us back)
  if (!_faviconImage.complete || _faviconImage.naturalWidth === 0) {
    _faviconImage.onload = function() { _drawFaviconBadge(); };
    return;
  }

  var link = document.querySelector('link[rel="icon"][sizes="32x32"]') ||
             document.querySelector('link[rel="icon"]');
  if (!link) return;

  var canvas = document.createElement('canvas');
  canvas.width = 32;
  canvas.height = 32;
  var ctx = canvas.getContext('2d');
  if (!ctx) return;

  ctx.drawImage(_faviconImage, 0, 0, 32, 32);

  // Activity dot — brand amber (same as bell indicator)
  ctx.beginPath();
  ctx.arc(24, 8, 7, 0, 2 * Math.PI); // top-right area
  ctx.fillStyle = '#F1A640';           // var(--bell-color)
  ctx.fill();
  ctx.strokeStyle = '#0D1117';         // var(--bg) — border for contrast
  ctx.lineWidth = 2;
  ctx.stroke();

  link.href = canvas.toDataURL('image/png');
}

/**
 * Update the favicon with an activity dot if any session has unseen bells.
 * Uses a 32x32 canvas to draw the original favicon + a colored circle overlay.
 * Restores the original favicon when there are no unseen bells.
 * Delegates drawing to _drawFaviconBadge which manages the cached Image object.
 */
function updateFaviconBadge() {
  var visible = getVisibleSessions(_currentSessions);
  var hasActivity = visible.length > 0 && visible.some(function (s) {
    return s.bell && s.bell.unseen_count > 0;
  });

  var link = document.querySelector('link[rel="icon"][sizes="32x32"]') ||
             document.querySelector('link[rel="icon"]');
  if (!link) return;

  // Cache the original favicon href on first call
  if (!_originalFavicon) _originalFavicon = link.href;

  if (!hasActivity) {
    // Restore original favicon when no activity
    if (link.href !== _originalFavicon) link.href = _originalFavicon;
    return;
  }

  _drawFaviconBadge();
}

/**
 * Update the page title with an optional activity count prefix and the hostname.
 * Format: "(N) hostname - muxplex" when N sessions have unseen bells, otherwise
 * "hostname - muxplex". Hostname is device_name from server settings, falling back
 * to location.hostname so even unconfigured installs show something useful.
 * While a session is open its name is appended — "hostname - muxplex - timebot"
 * (#44) — so several muxplex tabs can be told apart.
 * Call from pollSessions() on every tick, whenever server settings change, and
 * whenever _viewingSession changes (open, close, rename).
 */
function updatePageTitle() {
  var hostname = (_serverSettings && _serverSettings.device_name) ||
                 (typeof location !== 'undefined' ? location.hostname : null) ||
                 'muxplex';
  var visible = getVisibleSessions(_currentSessions);
  var count = visible.filter(function(s) {
    return s.bell && s.bell.unseen_count > 0;
  }).length;
  var prefix = count > 0 ? '(' + count + ') ' : '';
  var suffix = _viewingSession ? ' - ' + _viewingSession : '';
  document.title = prefix + hostname + ' - muxplex' + suffix;
}

// ─── Session open / close ────────────────────────────────────────────────────

/**
 * Find the overview grid tile to run the zoom-open animation from.
 *
 * MUST be scoped to the grid's <article> tiles and matched on remoteId: `data-session` is
 * non-unique (also emitted on expanded-header nav-pills, tile-options buttons, view-dropdown
 * items, and search rows), and a bare name is ambiguous across federated devices
 * (sessionKey = device_id:name). An unscoped document.querySelector('[data-session=…]') returned
 * the first match in document order — when the clicked session has no tile in the currently
 * filtered grid, that was a header nav-pill <button>, which then got position:fixed + 100vw/100vh
 * slammed onto it and ballooned across the viewport. Returns null when no grid tile matches, so a
 * header-only pill click simply skips the animation instead of hijacking another element.
 * @param {string} name
 * @param {string|null|undefined} remoteId
 * @returns {Element|null}
 */
function _findZoomTile(name, remoteId) {
  var grid = $('session-grid');
  if (!grid || typeof grid.querySelectorAll !== 'function') return null;
  var rid = remoteId != null ? String(remoteId) : '';
  var cands = grid.querySelectorAll('article[data-session]');
  for (var i = 0; i < cands.length; i++) {
    if (cands[i].getAttribute('data-session') === name && (cands[i].dataset.remoteId || '') === rid) {
      return cands[i];
    }
  }
  return null;
}

/**
 * Strip the inline fixed/100vw/100vh zoom styles off a tile (defense-in-depth — the tile is also
 * rebuilt on the next grid render). No-op for null / non-element values.
 * @param {Element|null} tile
 */
function _clearZoomTileStyles(tile) {
  if (!tile || !tile.style) return;
  tile.style.position = '';
  tile.style.top = '';
  tile.style.left = '';
  tile.style.width = '';
  tile.style.height = '';
  tile.style.transition = '';
}

/**
 * Open a session in fullscreen view with a zoom transition.
 * @param {string} name - session name
 * @param {object} [opts]
 * @param {boolean} [opts.skipAnimation] - if true, skip the zoom animation (e.g. on page restore)
 * @returns {Promise<void>}
 */
/**
 * Serialize this browser's mutations of the shared ttyd. Coalesce requests
 * that were superseded before they reached the server; never assume aborting
 * a fetch would undo a kill/spawn the server has already begun.
 */
function _queueNavigationMutation(navigationId, mutation) {
  var result = _navigationQueue.then(function() {
    if (_navigationSeq !== navigationId) return null;
    return mutation();
  });
  _navigationQueue = result.catch(function() {});
  return result;
}

async function openSession(name, opts = {}) {
  if (!name || !name.trim()) return;
  var remoteId = opts.remoteId != null ? String(opts.remoteId) : '';
  var _deviceId = remoteId; // federation device ID, never a positional array index
  var connectionId = opts.connectionId || '';
  if (opts.reconcileOnly && !connectionId) return; // never mount an unbound terminal
  var navId = ++_navigationSeq;
  var oldName = _viewingSession;
  var oldRid = _viewingRemoteId || '';
  // A local request remains protected from poll reconciliation until it is
  // ACKed by the server, however long the request takes.
  if (!opts.reconcileOnly) {
    _pendingNavigationId = navId;
    _lastLocalOpenAt = Date.now();
  } else {
    _pendingNavigationId = 0;
    _lastCommittedNavigation = {
      name: name, remoteId: remoteId, connectionId: connectionId
    };
  }
  hidePreview();
  _viewingSession = name;
  _viewingRemoteId = remoteId;
  _viewMode = 'fullscreen';

  // Don't let typing while B is connecting go to A's still-mounted terminal.
  if ((oldName !== name || oldRid !== remoteId) && window._closeTerminal) {
    window._closeTerminal();
  }

  initSidebar();
  renderSidebar(_currentSessions, name, remoteId);
  _syncViewedSessionLabel();
  updatePageTitle();
  renderExpandedHeaderPills();

  // The grid animation is visual only. A superseded animation must never
  // render a stale session (or re-open fullscreen after Back was pressed).
  let tile = opts.skipAnimation ? null : _findZoomTile(name, remoteId);
  if (tile) {
    const rect = tile.getBoundingClientRect();
    tile.style.position = 'fixed';
    tile.style.top = rect.top + 'px';
    tile.style.left = rect.left + 'px';
    tile.style.width = rect.width + 'px';
    tile.style.height = rect.height + 'px';
    tile.style.transition = 'none';
    void tile.offsetWidth;
    tile.style.transition = 'all 250ms ease';
    tile.style.top = '0';
    tile.style.left = '0';
    tile.style.width = '100vw';
    tile.style.height = '100vh';
  }

  var animDone = new Promise(function(resolve) {
    var timerId = setTimeout(function() {
      if (navId !== _navigationSeq || _viewMode !== 'fullscreen') {
        _clearZoomTileStyles(tile);
        resolve();
        return;
      }
      var overview = $('view-overview');
      var expanded = $('view-expanded');
      if (overview) overview.style.display = 'none';
      if (expanded) {
        expanded.classList.remove('hidden');
        expanded.classList.add('view--active');
      }
      _clearZoomTileStyles(tile);
      initSidebar();
      renderSidebar(_currentSessions, name, remoteId);
      resolve();
    }, opts.skipAnimation ? 0 : 260);
    if (timerId == null) resolve(); // node test mocks without timers
  });

  if (isMobile()) {
    const pill = $('session-pill');
    if (pill) {
      pill.classList.remove('hidden');
      const label = $('session-pill-label');
      if (label) label.textContent = name;
    }
    updatePillBell();
    updateSessionPill(_currentSessions);
  }
  const fab = $('new-session-fab');
  if (fab) fab.classList.add('hidden');

  if (!opts.reconcileOnly) {
    try {
      var connected = await _queueNavigationMutation(navId, async function() {
        var response;
        if (remoteId !== '') {
          response = await api('POST', '/api/federation/' + encodeURIComponent(remoteId) +
            '/connect/' + encodeURIComponent(name));
        } else {
          response = await api('POST', '/api/sessions/' + encodeURIComponent(name) + '/connect');
        }
        // Real fetch Responses always expose json(). Do not silently accept a
        // peer which cannot provide a lease: we'd be unable to bind the socket.
        if (!response || typeof response.json !== 'function') {
          throw new Error('Invalid /connect response: missing connection identity');
        }
        var info = await response.json();
        var lease = info && info.connection_id;
        if (typeof lease !== 'string' || !lease) {
          throw new Error('Server missing connection_id; upgrade muxplex instances');
        }
        // Record even a superseded response: a queued Back may need to close
        // this connection after a later, not-yet-started intent was canceled.
        // (While this intent is still current, _viewingSession IS this session,
        // under its new name if it was renamed during the request.)
        _lastCommittedNavigation = {
          name: navId === _navigationSeq ? _viewingSession : name,
          remoteId: remoteId, connectionId: lease
        };
        return lease;
      });
      if (!connected || navId !== _navigationSeq) return;
      connectionId = connected;
      if (_deviceId !== '') {
        api('POST', '/api/federation/' + encodeURIComponent(_deviceId) +
          '/sessions/' + encodeURIComponent(name) + '/bell/clear').catch(function() {});
      }
    } catch (err) {
      if (navId !== _navigationSeq) return; // stale failure must not close B
      showToast(err.message || 'Connection failed');
      return closeSession({ skipDisconnect: true });
    } finally {
      if (_pendingNavigationId === navId) {
        _pendingNavigationId = 0;
        // Start the grace after commit, not when the user first clicked. A
        // slow /connect must never be overridden by a stale poll header.
        _lastLocalOpenAt = Date.now();
      }
    }
  }

  await animDone;
  if (navId !== _navigationSeq || _viewMode !== 'fullscreen') return;
  // /connect has completed and the server's active identity is authoritative.
  if (window._openTerminal) {
    // _viewingSession, not `name`: a rename may have landed while connecting.
    window._openTerminal(_viewingSession, remoteId, getDisplaySettings().fontSize, connectionId);
  }
}

/**
 * Close the current session and return to the grid view.
 * @returns {Promise<void>}
 */
function closeSession(opts = {}) {
  const hadSession = _viewingSession != null;
  const navId = ++_navigationSeq;
  _pendingNavigationId = 0;
  _viewMode = 'grid';
  _viewingSession = null;
  updatePageTitle();
  renderExpandedHeaderPills();

  if (window._closeTerminal) window._closeTerminal();

  // The queue serializes Back against an already-started /connect. Use the
  // last ACKed identity, not an uncommitted pill selection; the server only
  // disconnects when that exact name+remoteId is STILL active. A stale tab
  // cannot kill a newer tab's ttyd. A remote close clears coordinator state
  // without killing the remote machine's ttyd.
  var disconnectDone = Promise.resolve();
  if (!opts.skipDisconnect && hadSession) {
    disconnectDone = _queueNavigationMutation(navId, function() {
      var connected = _lastCommittedNavigation;
      if (!connected) return null;
      var url = '/api/sessions/current?expected_session=' +
        encodeURIComponent(connected.name) + '&expected_remote_id=' +
        encodeURIComponent(connected.remoteId) + '&expected_connection_id=' +
        encodeURIComponent(connected.connectionId || '');
      return api('DELETE', url).then(function() {
        if (navId === _navigationSeq) _lastCommittedNavigation = null;
      });
    }).catch(function() {});
  }

  _viewingRemoteId = '';
  const expanded = $('view-expanded');
  const overview = $('view-overview');
  if (expanded) {
    expanded.classList.add('hidden');
    expanded.classList.remove('view--active');
  }
  if (overview) overview.style.display = '';
  var ds = getDisplaySettings();
  if ((ds.viewMode || 'auto') === 'fit') {
    var grid = document.getElementById('session-grid');
    if (grid) {
      grid.classList.add('session-grid--fit');
      applyFitLayout(grid);
    }
  }
  const pill = $('session-pill');
  if (pill) pill.classList.add('hidden');
  const fab = $('new-session-fab');
  if (fab) fab.classList.remove('hidden');
  return disconnectDone;
}

/** Test-only helper: set _viewingSession directly. */
function _setViewingSession(name) {
  _viewingSession = name;
}

/** Test-only helper: set _lastLocalOpenAt (the reconcile grace window). */
function _setLastLocalOpenAt(ts) {
  _lastLocalOpenAt = ts;
}

/** Test-only helper: establish the server-ACKed identity for convergence checks. */
function _setLastCommittedNavigation(connected) {
  _lastCommittedNavigation = connected;
}

/** Test-only helper: read _viewingSession directly. */
function _getViewingSession() {
  return _viewingSession;
}

/** Test-only helper: set _viewingRemoteId directly. */
function _setViewingRemoteId(rid) {
  _viewingRemoteId = rid;
}

// ─── Expanded-header session pills ───────────────────────────────────────────
// Session-level navigation strip in the expanded (terminal) header.
// Design: docs/plans/2026-06-04-expanded-header-session-pills-design.md
// Folder pills / Other Sessions tree: docs/plans/2026-10-06-header-project-folders-plan.md (#24)
//
// Layout (left→right): current-session pill (distinct, no-op) → one group of
// sibling pills per "home view" (views containing the current session, then
// the current session's folder), separated by vertical bars → one dropdown pill
// per other view, then one 📁 pill per other project FOLDER, most recently
// accessed first, placed while they fit → "Other Sessions", which lives OUTSIDE
// the scrolling strip (#expanded-pills-other) so it can never be pushed off,
// and holds everything that did not fit as folder → session submenus.
// Hidden sessions excluded everywhere; strip is hidden < 600px via CSS (the
// plain name label returns).

var _expandedPillsModel = null;   // last built model (slim sessions)
var _expandedPillsAlloc = null;   // last per-home-group inline counts
var _expandedPillsOverflow = [];  // otherViews entries that did not fit (Other Sessions rows)
var _expandedPillMenuFor = null;  // open dropdown key ('h:<gk>'|'c:<gk>'|'other') or null
var _expandedPillSubmenuFor = null; // open Other Sessions submenu key ('f:<x>'|'v:<x>'|'ungrouped')
var _epSubmenuByHover = false;    // the open submenu was opened by mouse hover (next click keeps it)
var _epSubmenuTimer = null;       // pending hover switch to another row's submenu
var _epSubmenuPendingKey = null;  // row that pending switch targets
var EP_SUBMENU_SWITCH_MS = 150;   // diagonal-travel grace before hover switches rows
var _pillMeasureEl = null;        // offscreen measurement container
var _pillWidthCache = {};         // normalized pill signature -> measured width
var _pillWidthCacheSize = 0;      // tracked separately (Object.keys() is O(n))
var PILL_WIDTH_CACHE_MAX = 500;   // hard ceiling; cleared wholesale when exceeded

/**
 * Normalize a pill's HTML into a cache key (resource-efficiency plan item 4.2).
 *
 * Keying on the raw HTML made the key space (views × names × bell states × session
 * COUNTS) — every time a view gained or lost a session, every one of its pills minted
 * a permanent new entry, so the cache only ever grew.  The measurement depends on the
 * rendered TEXT LENGTH, not on a count's exact value, and digits are equal-width in
 * the UI font, so every digit maps to '0': a view's pill is measured once per
 * count-digit-width (1-9, 10-99, …) instead of once per count.
 */
function _epWidthCacheKey(html) {
  return String(html).replace(/[0-9]/g, '0');
}

var EP_GAP = 6; // must match .expanded-pills CSS gap

/** Slim, render-relevant projection of a session (keeps the re-render
 *  signature small and stable — full sessions carry the snapshot text). */
function _epSlim(s) {
  return {
    name: s.name,
    remoteId: s.remoteId != null ? String(s.remoteId) : '',
    deviceName: s.deviceName || '',
    bell: !!(s.bell && s.bell.unseen_count > 0),
  };
}

/** Alphabetical (case-insensitive) by name; tie-break by device name. */
function _epSessionSort(a, b) {
  var an = (a.name || '').toLowerCase(), bn = (b.name || '').toLowerCase();
  if (an < bn) return -1;
  if (an > bn) return 1;
  var ad = a.deviceName || '', bd = b.deviceName || '';
  return ad < bd ? -1 : ad > bd ? 1 : 0;
}

/**
 * MRU recency of a session (#24): the newer of its last tmux attach and its
 * creation — launching a session counts as accessing it. Epoch seconds; 0 when
 * unknown (older federated peers send neither field).
 *
 * tmux stamps session_last_attached on every terminal connection, and muxplex
 * has ONE shared active session across all browsers, so ordering by switch-in
 * time equals ordering by last use for every non-current folder.
 */
function sessionRecency(s) {
  if (!s) return 0;
  var a = Number(s.lastAttached) || 0;
  var c = Number(s.created) || 0;
  return a > c ? a : c;
}

/** Most recently accessed first; ties alphabetical (then by device). */
function _epRecencySort(a, b) {
  var d = sessionRecency(b) - sessionRecency(a);
  return d !== 0 ? d : _epSessionSort(a, b);
}

/**
 * Strip-local folder groups (#24). Pure.
 *
 * Unlike buildAutoViews() — which keeps its >=2-session minimum (A8, contract
 * #6) for the dashboard pills, sidebar and search tags — EVERY folder with a
 * live session forms a group here, so a single-session project gets the same
 * 📁 pill as a busy one. Still honors the "Directory auto-views" toggle.
 *
 * @param {object[]} pool - live, non-hidden sessions
 * @param {object} settings
 * @returns {Array<{name:string, sessions:object[], recency:number}>} most
 *   recent folder first (name tie-break); members most recent first.
 */
function buildStripFolderGroups(pool, settings) {
  if (settings && settings.autoViewsEnabled === false) return [];
  var byKey = new Map(); // a Map, so folder names like "__proto__" are plain keys
  for (var i = 0; i < pool.length; i++) {
    var key = sessionGroupKey(pool[i]);
    if (!key) continue;
    var g = byKey.get(key);
    if (!g) {
      g = { name: key, sessions: [], recency: 0 };
      byKey.set(key, g);
    }
    g.sessions.push(pool[i]);
    var r = sessionRecency(pool[i]);
    if (r > g.recency) g.recency = r;
  }
  var out = Array.from(byKey.values());
  for (var oi = 0; oi < out.length; oi++) out[oi].sessions.sort(_epRecencySort);
  out.sort(function (a, b) {
    if (b.recency !== a.recency) return b.recency - a.recency;
    var an = a.name.toLowerCase(), bn = b.name.toLowerCase();
    return an < bn ? -1 : an > bn ? 1 : 0;
  });
  return out;
}

/**
 * Build the expanded-header pills model. Pure — no DOM access.
 *
 * Rules (see design docs):
 * - live, non-hidden sessions only (status sentinels excluded);
 * - homeGroups = views containing the current session, in views-array order,
 *   then the current session's FOLDER; each holds the group's OTHER members
 *   (current excluded), deduped across groups (a sibling in several home
 *   groups renders in the first one only); empty groups are dropped. View
 *   members are alphabetical; folder members most recently accessed first;
 * - otherViews = remaining (non-empty) views with full membership, then every
 *   other folder (singletons included, #24), most recently accessed first —
 *   the candidates for inline pills; whatever does not fit goes to Other
 *   Sessions;
 * - otherSessions = sessions in NO view and NO folder (and not current) — the
 *   keyless "(no folder)" bucket, or today's flat list when the Directory
 *   auto-views toggle is off;
 * - same 7-view cap as the main-page pills.
 * Every group carries a stable, name-derived `key` ('v:<view>' / 'f:<folder>')
 * so open menus survive re-renders that reorder or add/remove folders.
 *
 * @returns {object|null} { current, homeGroups, otherViews, otherSessions, foldersEnabled }
 */
function buildExpandedPillsModel(sessions, settings, currentName, currentRemoteId) {
  if (!currentName) return null;

  var hiddenList = (settings && settings.hidden_sessions) || [];
  function keyOf(s) { return s.sessionKey || s.name; }
  function isHiddenS(s) {
    return hiddenList.indexOf(keyOf(s)) !== -1 || hiddenList.indexOf(s.name) !== -1;
  }
  var live = (sessions || []).filter(function (s) { return !s.status; });
  var pool = live.filter(function (s) { return !isHiddenS(s); });

  var rid = currentRemoteId != null ? String(currentRemoteId) : '';
  function isCurrent(s) {
    return s.name === currentName && (s.remoteId != null ? String(s.remoteId) : '') === rid;
  }
  var currentSession = null;
  for (var ci = 0; ci < pool.length; ci++) {
    if (isCurrent(pool[ci])) { currentSession = pool[ci]; break; }
  }
  // The current session's folder comes from the UNFILTERED list: a hidden
  // current session still owns its folder, which must stay the home group and
  // never turn into an ordinary candidate pill.
  var currentLive = currentSession;
  for (var li = 0; !currentLive && li < live.length; li++) {
    if (isCurrent(live[li])) currentLive = live[li];
  }
  var currentFolder = currentLive ? sessionGroupKey(currentLive) : null;

  var views = ((settings && settings.views) || []).slice(0, 7);
  function inView(v, s) {
    var members = v.sessions || [];
    return members.indexOf(keyOf(s)) !== -1 || members.indexOf(s.name) !== -1;
  }
  function currentInView(v) {
    if (currentSession) return inView(v, currentSession);
    // Current session not in poll data yet (first tick) — match by name
    return (v.sessions || []).indexOf(currentName) !== -1;
  }

  var homeGroups = [];
  var otherViews = [];
  var seen = {}; // sibling dedup across home groups
  for (var vi = 0; vi < views.length; vi++) {
    var v = views[vi];
    var members = pool.filter(function (s) { return inView(v, s); }).sort(_epSessionSort);
    if (currentInView(v)) {
      var sibs = [];
      for (var si = 0; si < members.length; si++) {
        var s = members[si];
        if (isCurrent(s)) continue;
        var k = keyOf(s);
        if (seen[k]) continue;
        seen[k] = true;
        sibs.push(_epSlim(s));
      }
      if (sibs.length > 0) homeGroups.push({ key: 'v:' + v.name, viewName: v.name, sessions: sibs });
    } else if (members.length > 0) {
      otherViews.push({ key: 'v:' + v.name, viewName: v.name, sessions: members.map(_epSlim) });
    }
  }

  // Project folders (#24): the current session's folder becomes a "same
  // directory" home group after the view home groups (A9), siblings deduped
  // like the rest; every other folder — single-session ones included — is a
  // 📁 candidate pill, most recently accessed first.
  var folders = buildStripFolderGroups(pool, settings);
  var inFolder = {};
  for (var fi = 0; fi < folders.length; fi++) {
    var f = folders[fi];
    for (var mi = 0; mi < f.sessions.length; mi++) inFolder[keyOf(f.sessions[mi])] = true;
    if (currentFolder != null && f.name === currentFolder) {
      var dirSibs = [];
      for (var di = 0; di < f.sessions.length; di++) {
        var ds = f.sessions[di];
        if (isCurrent(ds)) continue;
        var dk = keyOf(ds);
        if (seen[dk]) continue;
        seen[dk] = true;
        dirSibs.push(_epSlim(ds));
      }
      if (dirSibs.length > 0) homeGroups.push({ key: 'f:' + f.name, viewName: f.name, isAuto: true, sessions: dirSibs });
    } else {
      otherViews.push({ key: 'f:' + f.name, viewName: f.name, isAuto: true, sessions: f.sessions.map(_epSlim) });
    }
  }

  var otherSessions = pool.filter(function (s) {
    if (isCurrent(s)) return false;
    for (var ki = 0; ki < views.length; ki++) {
      if (inView(views[ki], s)) return false;
    }
    // Sessions reachable via a folder pill aren't "other" — without this
    // they'd show in both that folder and the (no folder) bucket
    return !inFolder[keyOf(s)];
  }).sort(_epSessionSort).map(_epSlim);

  var current = currentSession
    ? _epSlim(currentSession)
    : { name: currentName, remoteId: rid, deviceName: '', bell: false };

  return {
    current: current,
    homeGroups: homeGroups,
    otherViews: otherViews,
    otherSessions: otherSessions,
    foldersEnabled: !(settings && settings.autoViewsEnabled === false),
  };
}

/**
 * Decide how many sibling pills each home group shows inline. Pure.
 *
 * Each group is either fully expanded (all n inline, no dropdown) or shows
 * k inline + a "ViewName +overflow ▾" dropdown with k ≤ n−2 — never k = n−1,
 * because a dropdown pill is about as wide as the session pill it replaces
 * (the final expansion step absorbs the last TWO sessions at once).
 *
 * Fair-share growth: round-robin over groups in order, one expansion step per
 * group per round, committing only steps that fit. Width-measured, so
 * variable-length names are handled; small groups finish early and stop
 * consuming rounds.
 *
 * @param {Array<{sessionWidths:number[], collapsedWidth:number}>} groups
 * @param {number} fixedWidth - width of always-present items incl. gaps
 *   (current pill, separators, other-view pills, Other Sessions pill)
 * @param {number} available - strip container width
 * @param {number} [gap]
 * @returns {number[]} per-group inline counts (count === n ⇒ fully expanded)
 */
function allocateExpandedPills(groups, fixedWidth, available, gap) {
  gap = gap != null ? gap : EP_GAP;
  var counts = groups.map(function () { return 0; });
  // Minimum layout: every group collapsed to its dropdown pill. If even this
  // overflows, the strip scrolls horizontally — we never go below one pill
  // per home view.
  var used = fixedWidth;
  for (var i = 0; i < groups.length; i++) used += groups[i].collapsedWidth + gap;

  var done = groups.map(function (g) { return g.sessionWidths.length === 0; });
  var progressed = true;
  while (progressed) {
    progressed = false;
    for (var gi = 0; gi < groups.length; gi++) {
      if (done[gi]) continue;
      var g = groups[gi];
      var n = g.sessionWidths.length;
      var k = counts[gi];
      var cost, nextCount;
      if (k + 1 <= n - 2) {
        // Add one inline pill; the dropdown stays.
        cost = g.sessionWidths[k] + gap;
        nextCount = k + 1;
      } else {
        // Final step: replace the dropdown with ALL remaining pills.
        cost = -(g.collapsedWidth + gap);
        for (var si = k; si < n; si++) cost += g.sessionWidths[si] + gap;
        nextCount = n;
      }
      if (used + cost <= available) {
        used += cost;
        counts[gi] = nextCount;
        if (nextCount >= n) done[gi] = true;
        progressed = true;
      } else {
        done[gi] = true;
      }
    }
  }
  return counts;
}

/**
 * Prefix placement of candidate pills (D6). Pure.
 *
 * Places candidates IN ORDER and stops at the first that does not fit — it
 * never skips a wide pill to squeeze in a later narrow one, so Other Sessions
 * holds exactly "everything older than the last visible pill".
 *
 * @returns {number} how many leading candidates fit after `used`
 */
function placeStripCandidates(widths, used, available, gap) {
  gap = gap != null ? gap : EP_GAP;
  var n = 0;
  for (var i = 0; i < widths.length; i++) {
    if (used + widths[i] + gap > available) break;
    used += widths[i] + gap;
    n++;
  }
  return n;
}

/** Width the home groups occupy at `counts` — the same accounting
 *  allocateExpandedPills uses (a collapsed tail costs one dropdown pill). */
function _epGroupsWidth(groups, counts, gap) {
  var w = 0;
  for (var i = 0; i < groups.length; i++) {
    var g = groups[i];
    var k = counts[i] || 0;
    for (var j = 0; j < k; j++) w += g.sessionWidths[j] + gap;
    if (k < g.sessionWidths.length) w += g.collapsedWidth + gap;
  }
  return w;
}

/**
 * Lay out the whole strip. Pure — widths are injected, so the complete
 * calculation is testable under node (where real measurement returns 0).
 *
 * Case A (only when nothing is ungrouped): the full width with NO Other
 * Sessions pill — accepted only if every candidate fits. Case B: reserve the
 * Other Sessions pill (it sits outside the scrolling strip, so it is always
 * visible) and fill what remains. Home-group siblings get width before
 * candidates (D2), exactly as allocateExpandedPills already decides.
 *
 * @param {{fixedWidth:number, groups:Array<{sessionWidths:number[], collapsedWidth:number}>,
 *   candidateWidths:number[], otherWidth:number, needOther:boolean}} spec
 * @param {number} available - width of the strip + Other Sessions host
 * @returns {{counts:number[], placed:number, showOther:boolean}}
 */
function layoutStrip(spec, available, gap) {
  gap = gap != null ? gap : EP_GAP;
  function attempt(avail) {
    var counts = allocateExpandedPills(spec.groups, spec.fixedWidth, avail, gap);
    var used = spec.fixedWidth + _epGroupsWidth(spec.groups, counts, gap);
    return { counts: counts, placed: placeStripCandidates(spec.candidateWidths, used, avail, gap) };
  }
  if (!spec.needOther) {
    var a = attempt(available);
    if (a.placed === spec.candidateWidths.length) {
      return { counts: a.counts, placed: a.placed, showOther: false };
    }
  }
  var b = attempt(available - (spec.otherWidth + gap));
  return { counts: b.counts, placed: b.placed, showOther: true };
}

/** Amber activity dot for a slim session; respects the activity-indicator
 *  display setting ('none' suppresses). */
function _epBellHTML(s) {
  if (!s || !s.bell) return '';
  var ds = getDisplaySettings();
  if (ds.activityIndicator === 'none') return '';
  return '<span class="nav-pill__bell" aria-hidden="true"></span>';
}

/** Rename (✎) button for a LOCAL session. The name is in the label because a
 *  strip or menu holds many of these. */
function _epRenameButtonHTML(name, cls) {
  var label = escapeHtml('Rename ' + name);
  return '<button class="' + cls + '" data-rename="1" data-session="' + escapeHtml(name) +
    '" data-remote-id="" title="' + label + '" aria-label="' + label + '">✎</button>';
}

/** Session pill HTML (inline strip). A local session gets a Rename (✎) button
 *  joined to its pill (#32). The two are SIBLINGS inside one wrapper: nested
 *  buttons are invalid, and _epMeasureWidth measures the first element, so the
 *  wrapper is what makes the strip layout count both. Remote sessions cannot be
 *  renamed and stay a bare pill. */
function _epSessionPillHTML(s, isCurrent) {
  var cls = 'nav-pill nav-pill--session' + (isCurrent ? ' nav-pill--current' : '');
  var title = s.name + (s.deviceName ? ' — ' + s.deviceName : '');
  var pill = '<button class="' + cls + '" data-session="' + escapeHtml(s.name) +
    '" data-remote-id="' + escapeHtml(s.remoteId) + '" title="' + escapeHtml(title) + '">' +
    '<span class="nav-pill__name">' + escapeHtml(s.name) + '</span>' + _epBellHTML(s) + '</button>';
  if (s.remoteId) return pill;
  return '<span class="nav-pill-group' + (isCurrent ? ' nav-pill-group--current' : '') + '">' +
    pill + _epRenameButtonHTML(s.name, 'nav-pill__rename') + '</span>';
}

/** Display label for a strip group — every view-group pill carries a leading
 *  glyph so it reads as a *view* (a container of sessions) rather than a
 *  session: auto (directory) groups get the folder glyph; user views get the
 *  layers glyph. Session pills (_epSessionPillHTML) carry no glyph. */
function _epGroupLabel(g) {
  return (g.isAuto ? '📁 ' : '⧉ ') + g.viewName;
}

/** Dropdown pill HTML (other view / group overflow / Other Sessions). */
function _epMenuPillHTML(menuKey, label, countText, extraClass) {
  return '<button class="nav-pill nav-pill--menu' + (extraClass || '') +
    '" data-pill-menu="' + escapeHtml(menuKey) + '" aria-haspopup="true" aria-expanded="false" title="' +
    escapeHtml(label) + '">' + escapeHtml(label) +
    ' <span class="nav-pill__count">' + escapeHtml(countText) + '</span>' +
    '<span class="nav-pill__caret" aria-hidden="true">▾</span></button>';
}

/** Dropdown menu item HTML for a slim session. Local sessions get a trailing
 *  Rename (✎) control (v0.9, local-only); the click handler distinguishes it
 *  from the open-on-click button via the data-rename attribute. */
function _epMenuItemHTML(s) {
  var ds = getDisplaySettings();
  var badge = '';
  if (_serverSettings && _serverSettings.multi_device_enabled && s.deviceName && ds.showDeviceBadges !== false) {
    badge = ' <span class="device-badge">' + escapeHtml(s.deviceName) + '</span>';
  }
  var openBtn = '<button class="view-dropdown__item ep-menu-row__open" role="menuitem" data-session="' +
    escapeHtml(s.name) + '" data-remote-id="' + escapeHtml(s.remoteId) + '">' +
    escapeHtml(s.name) + badge + _epBellHTML(s) + '</button>';
  if (s.remoteId) return openBtn;  // remote sessions: open only, no rename
  return '<div class="ep-menu-row">' + openBtn +
    _epRenameButtonHTML(s.name, 'ep-menu-row__rename') + '</div>';
}

/**
 * Measure a pill's rendered width via an offscreen container that inherits
 * the strip's styles. Cached by HTML string (font/padding are fixed).
 * Returns 0 when real layout isn't available (test env) — the allocator then
 * expands everything, which is harmless there.
 */
function _epMeasureWidth(html) {
  var cacheKey = _epWidthCacheKey(html);
  if (_pillWidthCache[cacheKey] != null) return _pillWidthCache[cacheKey];
  if (!_pillMeasureEl) {
    if (!document.body || typeof document.createElement !== 'function') return 0;
    _pillMeasureEl = document.createElement('div');
    _pillMeasureEl.className = 'expanded-pills expanded-pills--measure';
    if (_pillMeasureEl.style) {
      _pillMeasureEl.style.position = 'fixed';
      _pillMeasureEl.style.visibility = 'hidden';
      _pillMeasureEl.style.left = '-9999px';
      _pillMeasureEl.style.top = '0';
    }
    if (typeof document.body.appendChild === 'function') document.body.appendChild(_pillMeasureEl);
  }
  _pillMeasureEl.innerHTML = html;
  var el = _pillMeasureEl.firstElementChild;
  var w = (el && el.offsetWidth) || 0;
  // Never cache 0: below 600px the strip's CSS is display:none, so everything
  // measures 0. Cached, a phone turned sideways would lay out with those widths.
  if (!w) return 0;
  if (_pillWidthCacheSize >= PILL_WIDTH_CACHE_MAX) {
    _pillWidthCache = {};
    _pillWidthCacheSize = 0;
  }
  if (_pillWidthCache[cacheKey] == null) _pillWidthCacheSize++;
  _pillWidthCache[cacheKey] = w;
  return w;
}

/** "Other Sessions" pill HTML; the count is unique sessions behind it. */
function _epOtherPillHTML(count) {
  return _epMenuPillHTML('other', 'Other Sessions', String(count), ' nav-pill--other');
}

/** Count of DISTINCT sessions across slim-session lists (a view and a folder
 *  can hold the same session — it must not be counted twice). */
function _epUniqueSessionCount(lists) {
  var seen = {};
  var n = 0;
  for (var i = 0; i < lists.length; i++) {
    for (var j = 0; j < lists[i].length; j++) {
      var s = lists[i][j];
      var id = (s.remoteId || '') + '\u0000' + s.name;
      if (!seen[id]) { seen[id] = true; n++; }
    }
  }
  return n;
}

/** The elements that host pills: the scrolling strip and the Other Sessions
 *  host outside it (absent in older markup / tests → strip only). */
function _epPillRoots() {
  var roots = [];
  var nav = $('expanded-pills');
  var otherHost = $('expanded-pills-other');
  if (nav) roots.push(nav);
  if (otherHost) roots.push(otherHost);
  return roots;
}

// A poll can reorder/rebuild pill/menu DOM between pointerdown and click.
// Never turn a press on A into a click on B merely because B now occupies the
// same pixel. Keyboard-initiated clicks (detail === 0) are unaffected.
let _epPointerIdentity = null;
let _epPointerType = '';  // 'mouse' | 'touch' | 'pen' of the last press on a pill/menu host
function _epActionIdentity(target) {
  var el = target && target.closest && target.closest('[data-rename], [data-session], [data-pill-menu], [data-sub-key]');
  if (!el || !el.dataset) return '';
  var d = el.dataset;
  if (d.rename != null) return 'rename\u0000' + (d.remoteId || '') + '\u0000' + (d.session || '');
  if (d.session != null) return 'session\u0000' + (d.remoteId || '') + '\u0000' + d.session;
  if (d.pillMenu != null) return 'menu\u0000' + d.pillMenu;
  if (d.subKey != null) return 'folder\u0000' + d.subKey;
  return '';
}
function _epRecordPointerDown(e) {
  if (e.button != null && e.button !== 0) return;
  _epPointerType = e.pointerType || '';
  _epPointerIdentity = _epActionIdentity(e.target);
}
function _epClickMatchesPointer(e) {
  if (e.detail === 0) { _epPointerIdentity = null; return true; }
  if (_epPointerIdentity === null) return true;
  var allowed = _epActionIdentity(e.target) === _epPointerIdentity;
  _epPointerIdentity = null;
  return allowed;
}

/** Find an element under `roots` whose `attr` EQUALS `value` — compared, never
 *  interpolated into a CSS selector, so keys built from folder/view names
 *  containing quotes or backslashes are safe. */
function _epFindByAttr(roots, attr, value) {
  for (var r = 0; r < roots.length; r++) {
    var root = roots[r];
    if (!root || typeof root.querySelectorAll !== 'function') continue;
    var els = root.querySelectorAll('[' + attr + ']');
    for (var i = 0; i < els.length; i++) {
      if (els[i].getAttribute && els[i].getAttribute(attr) === value) return els[i];
    }
  }
  return null;
}

/** Pill element for a dropdown key (strip or Other Sessions host), or null. */
function _epFindPill(key) {
  return _epFindByAttr(_epPillRoots(), 'data-pill-menu', key);
}

/**
 * Rewrite `root`'s content via `write()` without losing the user's place:
 * keyboard focus (matched by the focused element's identifying data
 * attributes) and scroll position are restored afterwards. Poll-driven
 * re-renders (a bell, a reorder) would otherwise destroy the focused button.
 */
function _epPreserveFocus(root, write) {
  var doc = typeof document !== 'undefined' ? document : null;
  var active = doc && doc.activeElement;
  var had = !!(active && root && typeof root.contains === 'function' && root.contains(active) && active !== root);
  var ATTRS = ['data-session', 'data-remote-id', 'data-pill-menu', 'data-sub-key', 'data-rename'];
  var ident = null;
  if (had && typeof active.getAttribute === 'function') {
    ident = ATTRS.map(function (a) { return active.getAttribute(a); });
  }
  var scroll = root && typeof root.scrollTop === 'number' ? root.scrollTop : 0;
  write();
  if (scroll) root.scrollTop = scroll;
  if (!ident || typeof root.querySelectorAll !== 'function') return;
  var els = root.querySelectorAll('button');
  for (var i = 0; i < els.length; i++) {
    var el = els[i];
    var match = true;
    for (var a = 0; a < ATTRS.length; a++) {
      if ((el.getAttribute ? el.getAttribute(ATTRS[a]) : null) !== ident[a]) { match = false; break; }
    }
    if (match) { if (typeof el.focus === 'function') el.focus(); return; }
  }
}

/**
 * Render the expanded-header pill strip. Called from pollSessions(),
 * openSession(), closeSession(), and the (rAF-debounced) resize handler.
 * Skips the DOM write when neither the model nor the container width changed
 * (string-compare signature guard — same convention as renderViewPills).
 */
function renderExpandedHeaderPills() {
  var nav = $('expanded-pills');
  if (!nav) return;
  var otherHost = $('expanded-pills-other');
  var wrap = $('expanded-pills-wrap');
  var header = (typeof document.querySelector === 'function') ? document.querySelector('.expanded-header') : null;

  if (_viewMode !== 'fullscreen' || !_viewingSession) {
    if ((nav._lastSig || '') !== '') {
      nav.innerHTML = '';
      nav._lastSig = '';
      if (otherHost) otherHost.innerHTML = '';
    }
    if (header && header.classList) header.classList.remove('expanded-header--pills');
    _epCloseMenu();
    return;
  }

  var model = buildExpandedPillsModel(_currentSessions, _serverSettings, _viewingSession, _viewingRemoteId);
  if (!model) return;

  // The wrapper spans strip + Other Sessions host, so its width does not
  // depend on whether Other Sessions is currently shown.
  var width = (wrap && wrap.clientWidth) || nav.clientWidth || 0;
  var ds = getDisplaySettings();
  var sig = JSON.stringify(model) + '|' + width + '|' + (ds.activityIndicator || 'both');
  if (nav._lastSig === sig) return;

  // — Measure fixed items
  var sepHtml = '<span class="expanded-pills__sep" aria-hidden="true"></span>';
  var currentHtml = _epSessionPillHTML(model.current, true);
  var fixed = _epMeasureWidth(currentHtml) + EP_GAP;
  if (model.homeGroups.length > 1) {
    fixed += (model.homeGroups.length - 1) * (_epMeasureWidth(sepHtml) + EP_GAP);
  }

  // — Home groups (siblings, allocated first — D2)
  var groups = model.homeGroups.map(function (g) {
    var pillHtmls = g.sessions.map(function (s) { return _epSessionPillHTML(s, false); });
    return {
      pillHtmls: pillHtmls,
      sessionWidths: pillHtmls.map(_epMeasureWidth),
      // Measured with the max overflow count — conservative for partial states
      collapsedWidth: _epMeasureWidth(_epMenuPillHTML('h:' + g.key, _epGroupLabel(g), '+' + g.sessions.length, g.isAuto ? ' nav-pill--auto' : '')),
    };
  });

  // — Candidates: other views, then folders most recently accessed first
  var candidateHtmls = model.otherViews.map(function (v) {
    return _epMenuPillHTML('c:' + v.key, _epGroupLabel(v), String(v.sessions.length), v.isAuto ? ' nav-pill--auto' : '');
  });
  var worstOther = _epUniqueSessionCount(model.otherViews.map(function (v) { return v.sessions; })
    .concat([model.otherSessions]));

  var lay = layoutStrip({
    fixedWidth: fixed,
    groups: groups,
    candidateWidths: candidateHtmls.map(_epMeasureWidth),
    otherWidth: _epMeasureWidth(_epOtherPillHTML(worstOther)),
    needOther: model.otherSessions.length > 0,
  }, width, EP_GAP);

  _expandedPillsModel = model;
  _expandedPillsAlloc = lay.counts;
  _expandedPillsOverflow = model.otherViews.slice(lay.placed);

  // — Build final strip HTML
  var html = currentHtml;
  for (var gi = 0; gi < model.homeGroups.length; gi++) {
    if (gi > 0) html += sepHtml;
    var g = model.homeGroups[gi];
    for (var si = 0; si < lay.counts[gi]; si++) html += groups[gi].pillHtmls[si];
    if (lay.counts[gi] < g.sessions.length) {
      html += _epMenuPillHTML('h:' + g.key, _epGroupLabel(g), '+' + (g.sessions.length - lay.counts[gi]), g.isAuto ? ' nav-pill--auto' : '');
    }
  }
  for (var pi = 0; pi < lay.placed; pi++) html += candidateHtmls[pi];

  var otherHtml = '';
  if (lay.showOther) {
    otherHtml = _epOtherPillHTML(_epUniqueSessionCount(
      _expandedPillsOverflow.map(function (v) { return v.sessions; }).concat([model.otherSessions])));
  }
  // Other Sessions lives OUTSIDE the scrolling strip so no layout can push it
  // off-screen; older markup without the host falls back to the strip's end.
  if (otherHost) {
    _epPreserveFocus(otherHost, function () { otherHost.innerHTML = otherHtml; });
  } else {
    html += otherHtml;
  }

  nav._lastSig = sig;
  _epPreserveFocus(nav, function () { nav.innerHTML = html; });
  if (header && header.classList) header.classList.add('expanded-header--pills');

  // Keep an open dropdown alive across re-renders (by key — order may have
  // changed); close it if its pill is gone
  if (_expandedPillMenuFor) {
    var openPill = _epFindPill(_expandedPillMenuFor);
    if (openPill) {
      if (openPill.setAttribute) openPill.setAttribute('aria-expanded', 'true');
      _epRenderMenu();
      _epPositionMenu(openPill);
      _epReanchorSubmenu();
    } else {
      _epCloseMenu();
    }
  }
}

/** First entry of `list` whose key is `key`, or null. */
function _epEntryByKey(list, key) {
  for (var i = 0; i < (list || []).length; i++) {
    if (list[i].key === key) return list[i];
  }
  return null;
}

/** Resolve the slim-session list behind a dropdown key:
 *  'c:<gk>' an inline candidate pill, 'h:<gk>' a home group's collapsed tail,
 *  'other' the flat (no folder) bucket. */
function _epMenuSessions(key) {
  if (!_expandedPillsModel || typeof key !== 'string') return [];
  if (key === 'other') return _expandedPillsModel.otherSessions;
  if (key.indexOf('c:') === 0) {
    var v = _epEntryByKey(_expandedPillsModel.otherViews, key.slice(2));
    return v ? v.sessions : [];
  }
  if (key.indexOf('h:') === 0) {
    var hg = _expandedPillsModel.homeGroups;
    for (var i = 0; i < hg.length; i++) {
      if (hg[i].key !== key.slice(2)) continue;
      var shown = (_expandedPillsAlloc && _expandedPillsAlloc[i]) || 0;
      return hg[i].sessions.slice(shown);
    }
  }
  return [];
}

/** Sessions behind an Other Sessions submenu key: an overflow entry's
 *  members, or the 'ungrouped' (no folder) bucket. */
function _epSubmenuSessions(subKey) {
  if (!_expandedPillsModel) return [];
  if (subKey === 'ungrouped') return _expandedPillsModel.otherSessions;
  var e = _epEntryByKey(_expandedPillsOverflow, subKey);
  return e ? e.sessions : [];
}

/** One Other Sessions row: a folder (or view) that opens a session submenu. */
function _epSubRowHTML(key, label, sessions, extraClass) {
  var anyBell = false;
  for (var i = 0; i < sessions.length; i++) if (sessions[i].bell) { anyBell = true; break; }
  var open = _expandedPillSubmenuFor === key;
  return '<button class="view-dropdown__item ep-sub-row' + (extraClass || '') + '" role="menuitem" data-sub-key="' +
    escapeHtml(key) + '" aria-haspopup="menu" aria-expanded="' + (open ? 'true' : 'false') +
    '" aria-controls="expanded-pill-submenu" title="' + escapeHtml(label) + '">' +
    '<span class="ep-sub-row__label">' + escapeHtml(label) + '</span>' +
    '<span class="nav-pill__count">' + sessions.length + '</span>' +
    _epBellHTML({ bell: anyBell }) +
    '<span class="ep-sub-row__chev" aria-hidden="true">›</span></button>';
}

/** Other Sessions menu body: one row per overflow entry (in strip order), then
 *  the keyless sessions — as a "(no folder)" row, or flat rows when the
 *  Directory auto-views toggle is off (pre-#24 behaviour). */
function _epOtherMenuHTML() {
  var m = _expandedPillsModel;
  if (!m) return '';
  var html = '';
  for (var i = 0; i < _expandedPillsOverflow.length; i++) {
    var e = _expandedPillsOverflow[i];
    html += _epSubRowHTML(e.key, _epGroupLabel(e), e.sessions, e.isAuto ? ' ep-sub-row--auto' : '');
  }
  if (m.otherSessions.length > 0) {
    if (m.foldersEnabled) {
      html += _epSubRowHTML('ungrouped', '(no folder)', m.otherSessions, '');
    } else {
      for (var j = 0; j < m.otherSessions.length; j++) html += _epMenuItemHTML(m.otherSessions[j]);
    }
  }
  return html;
}

/** Populate and show the shared #expanded-pill-menu for the open key. */
function _epRenderMenu() {
  var menu = $('expanded-pill-menu');
  if (!menu) return;
  var html = '';
  if (_expandedPillMenuFor === 'other') {
    html = _epOtherMenuHTML();
  } else {
    var list = _epMenuSessions(_expandedPillMenuFor);
    for (var i = 0; i < list.length; i++) html += _epMenuItemHTML(list[i]);
  }
  if (!html) html = '<div class="view-dropdown__item" aria-disabled="true">No sessions</div>';
  _epPreserveFocus(menu, function () { menu.innerHTML = html; });
  menu.classList.remove('hidden');
  // A submenu whose entry left the overflow (it fit back into the strip, or
  // emptied) closes; otherwise it is refreshed in place.
  if (_expandedPillSubmenuFor) {
    if (_expandedPillMenuFor === 'other' &&
        (_expandedPillSubmenuFor === 'ungrouped'
          ? _expandedPillsModel && _expandedPillsModel.otherSessions.length > 0
          : !!_epEntryByKey(_expandedPillsOverflow, _expandedPillSubmenuFor))) {
      _epRenderSubmenu();
    } else {
      _epCloseSubmenu();
    }
  }
}

/** Fixed-position the menu under its pill (the strip is overflow-x:auto,
 *  which would clip an absolutely-positioned child — same trick as the
 *  sidebar view dropdown). */
function _epPositionMenu(pillEl) {
  var menu = $('expanded-pill-menu');
  if (!menu || !menu.style || typeof pillEl.getBoundingClientRect !== 'function') return;
  var rect = pillEl.getBoundingClientRect();
  var left = rect.left;
  if (window.innerWidth) left = Math.min(left, Math.max(0, window.innerWidth - 290));
  menu.style.top = (rect.bottom + 4) + 'px';
  menu.style.left = left + 'px';
}

/** Toggle the dropdown for a pill (only one open at a time). */
function _epToggleMenu(pillEl) {
  var key = pillEl && pillEl.dataset ? pillEl.dataset.pillMenu : null;
  if (!key) return;
  if (_expandedPillMenuFor === key) {
    _epCloseMenu();
    return;
  }
  _epCloseMenu();
  _expandedPillMenuFor = key;
  _epRenderMenu();
  _epPositionMenu(pillEl);
  if (pillEl.setAttribute) pillEl.setAttribute('aria-expanded', 'true');
}

/** Close the expanded-header pill dropdown (and its submenu), if open. */
function _epCloseMenu() {
  _epCloseSubmenu();
  if (!_expandedPillMenuFor) return;
  _expandedPillMenuFor = null;
  var menu = $('expanded-pill-menu');
  if (menu) menu.classList.add('hidden');
  var open = _epFindByAttr(_epPillRoots(), 'aria-expanded', 'true');
  if (open && open.setAttribute) open.setAttribute('aria-expanded', 'false');
}

// ─── Other Sessions submenu (folder → sessions) ──────────────────────────────
// A SIBLING fixed-position element (#expanded-pill-submenu): the parent menu
// scrolls (overflow-y:auto), which would clip a nested flyout.

function _epClearSubmenuTimer() {
  if (_epSubmenuTimer) clearTimeout(_epSubmenuTimer);
  _epSubmenuTimer = null;
  _epSubmenuPendingKey = null;
}

/** Row in the Other Sessions menu for a submenu key, or null. */
function _epFindSubRow(key) {
  return _epFindByAttr([$('expanded-pill-menu')], 'data-sub-key', key);
}

/** Reflect the open submenu on its parent rows' aria-expanded. */
function _epSyncSubRows() {
  var menu = $('expanded-pill-menu');
  if (!menu || typeof menu.querySelectorAll !== 'function') return;
  var rows = menu.querySelectorAll('[data-sub-key]');
  for (var i = 0; i < rows.length; i++) {
    var on = rows[i].getAttribute('data-sub-key') === _expandedPillSubmenuFor;
    rows[i].setAttribute('aria-expanded', on ? 'true' : 'false');
  }
}

/** Populate and show #expanded-pill-submenu for the open submenu key. */
function _epRenderSubmenu() {
  var sub = $('expanded-pill-submenu');
  if (!sub) return;
  var list = _epSubmenuSessions(_expandedPillSubmenuFor);
  var html = '';
  for (var i = 0; i < list.length; i++) html += _epMenuItemHTML(list[i]);
  if (!html) html = '<div class="view-dropdown__item" aria-disabled="true">No sessions</div>';
  _epPreserveFocus(sub, function () { sub.innerHTML = html; });
  sub.classList.remove('hidden');
  _epSyncSubRows();
}

/**
 * Fixed-position the submenu beside its row: on the side of the parent menu
 * that actually has room (measured, not assumed), else the roomier side
 * clamped to the viewport; top aligned with the row, clamped vertically.
 */
function _epPositionSubmenu(rowEl) {
  var sub = $('expanded-pill-submenu');
  var menu = $('expanded-pill-menu');
  if (!sub || !sub.style || !menu || !rowEl ||
      typeof menu.getBoundingClientRect !== 'function' ||
      typeof rowEl.getBoundingClientRect !== 'function') return;
  var m = menu.getBoundingClientRect();
  var r = rowEl.getBoundingClientRect();
  var vw = window.innerWidth || 0;
  var vh = window.innerHeight || 0;
  var w = sub.offsetWidth || 240;
  var h = sub.offsetHeight || 0;
  var spaceRight = vw - m.right;
  var spaceLeft = m.left;
  var left;
  if (spaceRight >= w) left = m.right - 1;
  else if (spaceLeft >= w) left = m.left - w + 1;
  else left = spaceRight >= spaceLeft ? Math.max(0, vw - w) : 0;
  var top = r.top;
  if (vh && h) top = Math.min(top, vh - h - 8);
  top = Math.max(8, top);
  sub.style.left = left + 'px';
  sub.style.top = top + 'px';
}

/** Re-anchor an open submenu to its row (after a re-render or a parent
 *  scroll); close it when the row is gone or scrolled out of the menu. */
function _epReanchorSubmenu() {
  if (!_expandedPillSubmenuFor) return;
  var row = _epFindSubRow(_expandedPillSubmenuFor);
  var menu = $('expanded-pill-menu');
  if (!row) { _epCloseSubmenu(); return; }
  if (menu && typeof menu.getBoundingClientRect === 'function' && typeof row.getBoundingClientRect === 'function') {
    var m = menu.getBoundingClientRect();
    var r = row.getBoundingClientRect();
    if (r.bottom <= m.top || r.top >= m.bottom) { _epCloseSubmenu(); return; }
  }
  _epPositionSubmenu(row);
}

/** Open the submenu for `key`. `byHover` marks a mouse-hover open, so the
 *  click that typically follows confirms it instead of toggling it shut. */
function _epOpenSubmenu(key, byHover) {
  _epClearSubmenuTimer();
  _expandedPillSubmenuFor = key;
  _epSubmenuByHover = !!byHover;
  _epRenderSubmenu();
  var row = _epFindSubRow(key);
  if (row) _epPositionSubmenu(row);
}

/** Close the Other Sessions submenu, if open. */
function _epCloseSubmenu() {
  _epClearSubmenuTimer();
  if (!_expandedPillSubmenuFor) return;
  _expandedPillSubmenuFor = null;
  _epSubmenuByHover = false;
  var sub = $('expanded-pill-submenu');
  if (sub) sub.classList.add('hidden');
  _epSyncSubRows();
}

/** Click on an Other Sessions row: tap/click toggles; a click on a row whose
 *  submenu mouse hover just opened keeps it open. */
function _epSubRowClick(key) {
  if (_expandedPillSubmenuFor === key) {
    if (_epSubmenuByHover) { _epSubmenuByHover = false; return; }
    _epCloseSubmenu();
    return;
  }
  _epOpenSubmenu(key, false);
}

/**
 * Mouse hover over the Other Sessions menu (delegated `pointerover` —
 * `pointerenter` does not bubble). Touch/pen are ignored: a tap fires
 * pointerover then click, and hover-open + click-toggle would close it again.
 * Switching to a DIFFERENT row waits EP_SUBMENU_SWITCH_MS and is cancelled if
 * the pointer reaches the open submenu first (diagonal travel).
 */
function _epSubRowHover(e) {
  if (!e || e.pointerType !== 'mouse' || _expandedPillMenuFor !== 'other') return;
  var row = e.target && e.target.closest && e.target.closest('[data-sub-key]');
  if (!row) return;
  var key = row.getAttribute('data-sub-key');
  if (key === _expandedPillSubmenuFor) { _epClearSubmenuTimer(); return; }
  if (!_expandedPillSubmenuFor) { _epOpenSubmenu(key, true); return; }
  if (_epSubmenuPendingKey === key) return;
  _epClearSubmenuTimer();
  _epSubmenuPendingKey = key;
  _epSubmenuTimer = setTimeout(function () {
    _epSubmenuTimer = null;
    _epSubmenuPendingKey = null;
    if (_expandedPillMenuFor === 'other') _epOpenSubmenu(key, true);
  }, EP_SUBMENU_SWITCH_MS);
}

/**
 * Rename (✎) clicks in the terminal header: on a pill, on a dropdown/submenu
 * row, or on the phone header's own button. Returns true when `e` was one, so
 * the caller never also switches session.
 */
function _epHandleRenameClick(e) {
  var btn = e.target.closest && e.target.closest('[data-rename]');
  if (!btn) return false;
  var menuKey = _expandedPillMenuFor; // the row is gone once the menu closes
  var rect = btn.getBoundingClientRect ? btn.getBoundingClientRect() : null;
  _openRenameSessionInput(btn.dataset.session, btn.dataset.remoteId || '', {
    left: rect ? rect.left : 0,
    // Keyboard users go back to the control they came from. After a mouse click
    // the terminal gets the keys instead: left on ✎, the next Space typed would
    // reopen the input and overwrite the name. A touch focuses nothing, since
    // focusing the terminal would raise the on-screen keyboard.
    restoreFocus: function (name) {
      if (e.detail === 0) _epFocusRenameControl(name, menuKey);
      else if (_epPointerType === 'mouse' && window._focusTerminal) window._focusTerminal();
    },
  });
  _epCloseMenu();
  return true;
}

/** Focus the visible ✎ for a local session, or the pill whose menu holds it. */
function _epFocusRenameControl(name, menuKey) {
  var roots = _epPillRoots().concat([$('expanded-header-rename')]);
  for (var r = 0; r < roots.length; r++) {
    if (!roots[r] || typeof roots[r].querySelectorAll !== 'function') continue;
    var btns = roots[r].querySelectorAll('[data-rename]');
    for (var i = 0; i < btns.length; i++) {
      // offsetParent is null when the strip (or the phone button) is not shown
      if (btns[i].dataset.session === name && btns[i].offsetParent !== null) { btns[i].focus(); return; }
    }
  }
  var pill = menuKey ? _epFindPill(menuKey) : null;
  if (pill && typeof pill.focus === 'function') pill.focus();
}

/**
 * Session clicks inside either menu root (#expanded-pill-menu and
 * #expanded-pill-submenu) — open the session, or Rename (✎) a local one.
 * Returns true when it handled the event.
 */
function _epHandleMenuSessionClick(e) {
  if (_epHandleRenameClick(e)) return true;
  var item = e.target.closest && e.target.closest('[data-session]');
  if (!item) return false;
  var itemRid = item.dataset.remoteId || '';
  _epCloseMenu();
  if (item.dataset.session !== _viewingSession || itemRid !== (_viewingRemoteId || '')) {
    openSession(item.dataset.session, { remoteId: itemRid });
  }
  return true;
}

// ─── Universal session search ────────────────────────────────────────────────
// Compact search control in both headers. Matches session name, cwd leaf
// directory, git repo name, and view (tag) names — partial, case-insensitive.
// Design: docs/plans/2026-06-04-universal-session-search-design.md

var _searchOpenFor = null;     // 'session-search-overview' | 'session-search-expanded' | null
var _searchResults = [];       // last searchSessions() output
var _searchActiveIndex = -1;   // keyboard-highlighted row

// Match ranks: lower = better. Grouped ordering in the dropdown.
var SEARCH_RANKS = { namePrefix: 0, name: 1, dir: 2, repo: 3, tag: 4 };

/**
 * Pure search over the in-memory session list. No network, no DOM.
 *
 * @param {string} query - raw input value
 * @param {object[]} sessions - poll payload sessions
 * @param {object} settings - server settings (views, hidden_sessions)
 * @returns {Array<{session: object, matchedFields: string[], tags: string[],
 *   hidden: boolean, rank: number}>} sorted by rank then name. A session
 *   matching several fields appears ONCE with all its match badges. Hidden
 *   sessions are INCLUDED (flagged via .hidden); status sentinels never match.
 */
function searchSessions(query, sessions, settings) {
  var q = (query || '').trim().toLowerCase();
  if (!q) return [];

  var hiddenList = (settings && settings.hidden_sessions) || [];
  var views = (settings && settings.views) || [];
  function keyOf(s) { return s.sessionKey || s.name; }
  function isHiddenS(s) {
    return hiddenList.indexOf(keyOf(s)) !== -1 || hiddenList.indexOf(s.name) !== -1;
  }
  function inView(v, s) {
    var members = v.sessions || [];
    return members.indexOf(keyOf(s)) !== -1 || members.indexOf(s.name) !== -1;
  }

  // Views whose NAME matches the query — their members match via 'tag'
  var matchingViews = views.filter(function (v) {
    return (v.name || '').toLowerCase().indexOf(q) !== -1;
  });

  // Auto-views whose key matches participate in tag matching too (A10).
  // Membership lists already exclude hidden sessions (A6), so a hidden
  // session never gains an auto tag — it can still match on its own fields.
  var matchingAutoViews = buildAutoViews(sessions, settings).filter(function (av) {
    return av.name.toLowerCase().indexOf(q) !== -1;
  });

  var out = [];
  var live = (sessions || []).filter(function (s) { return !s.status; });
  for (var i = 0; i < live.length; i++) {
    var s = live[i];
    var name = (s.name || '').toLowerCase();
    var dir = (s.cwdLeaf || '').toLowerCase();
    var repo = (s.gitRepo || '').toLowerCase();

    var matchedFields = [];
    var rank = Infinity;
    if (name.indexOf(q) === 0) {
      matchedFields.push('name');
      rank = SEARCH_RANKS.namePrefix;
    } else if (name.indexOf(q) !== -1) {
      matchedFields.push('name');
      rank = SEARCH_RANKS.name;
    }
    if (dir && dir.indexOf(q) !== -1) {
      matchedFields.push('dir');
      rank = Math.min(rank, SEARCH_RANKS.dir);
    }
    if (repo && repo.indexOf(q) !== -1) {
      matchedFields.push('repo');
      rank = Math.min(rank, SEARCH_RANKS.repo);
    }
    var tags = [];
    for (var vi = 0; vi < matchingViews.length; vi++) {
      if (inView(matchingViews[vi], s)) tags.push(matchingViews[vi].name);
    }
    var autoTags = [];
    for (var avi = 0; avi < matchingAutoViews.length; avi++) {
      if (matchingAutoViews[avi].sessions.indexOf(keyOf(s)) !== -1) {
        autoTags.push(matchingAutoViews[avi].name);
      }
    }
    if (tags.length > 0 || autoTags.length > 0) {
      matchedFields.push('tag');
      rank = Math.min(rank, SEARCH_RANKS.tag);
    }

    if (matchedFields.length === 0) continue;
    out.push({
      session: {
        name: s.name,
        key: keyOf(s),
        remoteId: s.remoteId != null ? String(s.remoteId) : '',
        deviceName: s.deviceName || '',
        bell: !!(s.bell && s.bell.unseen_count > 0),
        cwdLeaf: s.cwdLeaf || '',
        gitRepo: s.gitRepo || '',
      },
      matchedFields: matchedFields,
      tags: tags,
      autoTags: autoTags,
      hidden: isHiddenS(s),
      rank: rank,
    });
  }

  out.sort(function (a, b) {
    if (a.rank !== b.rank) return a.rank - b.rank;
    var an = a.session.name.toLowerCase(), bn = b.session.name.toLowerCase();
    if (an < bn) return -1;
    if (an > bn) return 1;
    return a.session.deviceName < b.session.deviceName ? -1 : 1;
  });
  return out;
}

/** Build one search-result row. */
function _searchItemHTML(r, index) {
  var s = r.session;
  var ds = getDisplaySettings();
  var cls = 'view-dropdown__item session-search-results__item';
  if (index === _searchActiveIndex) cls += ' session-search-results__item--active';
  if (r.hidden) cls += ' session-search-results__item--hidden';

  var badges = '';
  if (r.matchedFields.indexOf('dir') !== -1) {
    badges += ' <span class="search-badge">dir:' + escapeHtml(s.cwdLeaf) + '</span>';
  }
  if (r.matchedFields.indexOf('repo') !== -1) {
    badges += ' <span class="search-badge">repo:' + escapeHtml(s.gitRepo) + '</span>';
  }
  for (var t = 0; t < r.tags.length; t++) {
    badges += ' <span class="search-tag">' + escapeHtml(r.tags[t]) + '</span>';
  }
  var autoTagList = r.autoTags || [];
  for (var at = 0; at < autoTagList.length; at++) {
    badges += ' <span class="search-tag search-tag--auto">📁 ' + escapeHtml(autoTagList[at]) + '</span>';
  }
  if (r.hidden) badges += ' <span class="search-badge search-badge--hidden">hidden</span>';

  var deviceBadge = '';
  if (_serverSettings && _serverSettings.multi_device_enabled && s.deviceName && ds.showDeviceBadges !== false) {
    deviceBadge = ' <span class="device-badge">' + escapeHtml(s.deviceName) + '</span>';
  }
  var bell = s.bell && ds.activityIndicator !== 'none'
    ? '<span class="nav-pill__bell" aria-hidden="true"></span>' : '';

  // div (not button): rows contain an interactive checkbox, and buttons
  // cannot legally nest interactive content
  var checked = _searchSelected[s.key] ? ' checked' : '';
  return '<div class="' + cls + '" role="option" tabindex="0" data-index="' + index +
    '" data-session="' + escapeHtml(s.name) + '" data-remote-id="' + escapeHtml(s.remoteId) +
    '" data-key="' + escapeHtml(s.key) + '">' +
    '<input type="checkbox" class="session-search-results__cb" data-key="' + escapeHtml(s.key) +
    '" aria-label="Select session"' + checked + ' />' +
    escapeHtml(s.name) + bell + deviceBadge + badges + '</div>';
}

/** Footer for the search dropdown: selection count + one "+ View" chip per
 *  user view (7-cap). Empty string when nothing is selected. */
function _searchFooterHTML() {
  var selCount = Object.keys(_searchSelected).length;
  if (selCount === 0) return '';
  var views = ((_serverSettings && _serverSettings.views) || []).slice(0, 7);
  var chips = '';
  for (var i = 0; i < views.length; i++) {
    chips += '<button class="search-bulk-chip" data-bulk-view="' + escapeHtml(views[i].name) + '">+ ' +
      escapeHtml(views[i].name) + '</button>';
  }
  if (!chips) chips = '<span class="search-badge">no views yet</span>';
  return '<div class="session-search-results__footer">' +
    '<span class="session-search-results__footer-count">' + selCount + ' selected</span>' + chips + '</div>';
}

/** Re-render the shared results dropdown for the currently-open search box. */
function renderSearchResults() {
  if (!_searchOpenFor) return;
  var menu = $('session-search-results');
  var box = $(_searchOpenFor);
  if (!menu || !box || typeof box.querySelector !== 'function') return;
  var input = box.querySelector('.session-search__input');
  if (!input) return;

  _searchResults = searchSessions(input.value, _currentSessions, _serverSettings);
  if (_searchActiveIndex >= _searchResults.length) _searchActiveIndex = _searchResults.length - 1;

  if ((input.value || '').trim() === '') {
    menu.classList.add('hidden');
    menu.innerHTML = '';
    return;
  }

  var html = '';
  for (var i = 0; i < _searchResults.length; i++) html += _searchItemHTML(_searchResults[i], i);
  if (!html) html = '<div class="view-dropdown__item" aria-disabled="true">No matches</div>';
  html += _searchFooterHTML();
  menu.innerHTML = html;
  menu.classList.remove('hidden');

  // Fixed-position under the input (shared menu escapes header overflow)
  if (menu.style && typeof input.getBoundingClientRect === 'function') {
    var rect = input.getBoundingClientRect();
    var left = rect.left;
    if (window.innerWidth) left = Math.min(left, Math.max(0, window.innerWidth - 330));
    menu.style.top = (rect.bottom + 4) + 'px';
    menu.style.left = left + 'px';
  }
}

/** Open the search box inside the given container id and focus its input. */
function openSearch(containerId) {
  var box = $(containerId);
  if (!box || typeof box.querySelector !== 'function') return;
  if (_searchOpenFor && _searchOpenFor !== containerId) closeSearch();
  _searchOpenFor = containerId;
  _searchActiveIndex = -1;
  var input = box.querySelector('.session-search__input');
  if (input) {
    input.classList.remove('hidden');
    if (input.focus) input.focus();
  }
  renderSearchResults();
}

/** Close the search box (if open), clearing input, results, and selection. */
function closeSearch() {
  if (!_searchOpenFor) return;
  var box = $(_searchOpenFor);
  _searchOpenFor = null;
  _searchActiveIndex = -1;
  _searchResults = [];
  _searchSelected = {};
  if (box && typeof box.querySelector === 'function') {
    var input = box.querySelector('.session-search__input');
    if (input) {
      input.value = '';
      input.classList.add('hidden');
    }
  }
  var menu = $('session-search-results');
  if (menu) {
    menu.classList.add('hidden');
    menu.innerHTML = '';
  }
}

/** Open the result at *index* (or the first when index is out of range). */
function _searchOpenResult(index) {
  if (_searchResults.length === 0) return;
  var i = (index >= 0 && index < _searchResults.length) ? index : 0;
  var s = _searchResults[i].session;
  closeSearch();
  if (s.name !== _viewingSession || (s.remoteId || '') !== (_viewingRemoteId || '')) {
    openSession(s.name, { remoteId: s.remoteId });
  }
}

/** Keydown handling for the search input (arrows / Enter / Escape). */
function _searchInputKeydown(e) {
  if (e.key === 'ArrowDown') {
    if (e.preventDefault) e.preventDefault();
    if (_searchActiveIndex < _searchResults.length - 1) _searchActiveIndex++;
    renderSearchResults();
  } else if (e.key === 'ArrowUp') {
    if (e.preventDefault) e.preventDefault();
    if (_searchActiveIndex > -1) _searchActiveIndex--;
    renderSearchResults();
  } else if (e.key === 'Enter') {
    _searchOpenResult(_searchActiveIndex);
  } else if (e.key === 'Escape') {
    closeSearch();
  }
}

// ─── Bulk multi-select → add to Views ────────────────────────────────────────
// Three surfaces share two pure ops: grid select mode, batched Manage View
// panel, and search-results multi-select.
// Design: docs/plans/2026-06-04-bulk-multiselect-views-design.md

var _selectMode = false;
var _selectedKeys = {};      // sessionKey -> true (grid select mode)
var _manageViewTarget = null; // view managed by the panel (decoupled from _activeView)
var _managePending = {};     // sessionKey -> desired membership (batched panel changes)
var _searchSelected = {};    // sessionKey -> true (search-results selection)

/**
 * Bulk user-intent op: add *keys* to each view in *viewNames*, unhiding each
 * key (add-implies-unhide invariant, same as addSessionToViewOp). Pure —
 * returns a {hidden_sessions, views} patch for ONE PATCH request.
 */
function bulkAddToViewsOp(settings, viewNames, keys) {
  var state = _cloneOpState(settings);
  for (var i = 0; i < keys.length; i++) {
    _opUnhide(state, keys[i]);
    for (var v = 0; v < viewNames.length; v++) {
      _opAddMembership(state, viewNames[v], keys[i]);
    }
  }
  return { hidden_sessions: state.hidden_sessions, views: state.views };
}

/**
 * Bulk user-intent op: hide every key, removing each from all views (mirrors
 * hideSessionOp). Pure — returns a {hidden_sessions, views} patch.
 */
function bulkHideOp(settings, keys) {
  var state = _cloneOpState(settings);
  for (var i = 0; i < keys.length; i++) {
    _opHide(state, keys[i]);
    _opRemoveFromAllViews(state, keys[i]);
  }
  return { hidden_sessions: state.hidden_sessions, views: state.views };
}

/** PATCH a bulk {hidden_sessions, views} patch, sync _serverSettings, and
 *  re-render every surface that shows membership. */
function _applyBulkPatch(patch, msg, after) {
  return api('PATCH', '/api/settings', patch)
    .then(function () {
      if (_serverSettings) {
        _serverSettings.views = patch.views;
        _serverSettings.hidden_sessions = patch.hidden_sessions;
      }
      renderGrid(_currentSessions || []);
      renderViewPills();
      renderExpandedHeaderPills();
      if (msg) showToast(msg);
      if (after) after();
    })
    .catch(function (err) {
      showToast('Couldn’t save — try again');
      console.warn('[bulk] PATCH failed:', err);
    });
}

/** Toggle grid select mode. Entering clears any previous selection. */
function toggleSelectMode() {
  _selectMode = !_selectMode;
  _selectedKeys = {};
  var btn = $('select-mode-btn');
  if (btn && btn.classList) btn.classList.toggle('header-btn--active', _selectMode);
  _updateBulkBar();
  renderGrid(_currentSessions || []);
}

/** Exit select mode (Done button / Escape). */
function exitSelectMode() {
  if (_selectMode) toggleSelectMode();
}

/**
 * Activate a session tile (click or Enter/Space).  Shared by the delegated
 * click and keydown handlers registered on #session-grid in
 * bindStaticEventListeners.  Reads _selectMode at call time.
 */
function _activateTile(tile) {
  // Don't open error/status tiles (unreachable, auth_failed)
  if (tile.classList && tile.classList.contains('source-tile--error')) return;
  if (!tile.dataset || !tile.dataset.session) return;
  // Select mode: activation toggles selection instead of opening
  if (_selectMode) { _toggleTileSelection(tile); return; }
  openSession(tile.dataset.session, { remoteId: tile.dataset.remoteId || '' });
}

/** Toggle one tile's membership in the grid selection. */
function _toggleTileSelection(tile) {
  var key = tile.dataset && (tile.dataset.sessionKey || tile.dataset.session);
  if (!key) return;
  if (_selectedKeys[key]) {
    delete _selectedKeys[key];
    if (tile.classList) tile.classList.remove('session-tile--selected');
  } else {
    _selectedKeys[key] = true;
    if (tile.classList) tile.classList.add('session-tile--selected');
  }
  _updateBulkBar();
}

/** Sync the floating action bar with select-mode state + selection count. */
function _updateBulkBar() {
  var bar = $('bulk-action-bar');
  if (!bar) return;
  if (!_selectMode) {
    bar.classList.add('hidden');
    var menu = $('bulk-view-menu');
    if (menu) menu.classList.add('hidden');
    return;
  }
  bar.classList.remove('hidden');
  var count = Object.keys(_selectedKeys).length;
  var countEl = $('bulk-count');
  if (countEl) countEl.textContent = count + ' selected';
}

/** Render the user-view list into the bulk Add-to-View dropdown. */
function _renderBulkViewMenu() {
  var menu = $('bulk-view-menu');
  if (!menu) return;
  var views = (_serverSettings && _serverSettings.views) || [];
  var html = '';
  for (var i = 0; i < views.length; i++) {
    html += '<button class="view-dropdown__item" role="menuitem" data-view="' +
      escapeHtml(views[i].name) + '">' + escapeHtml(views[i].name) + '</button>';
  }
  if (!html) html = '<div class="view-dropdown__item" aria-disabled="true">No views yet</div>';
  menu.innerHTML = html;
}

/** Add the current grid selection to *viewName* (selection is kept so the
 *  same set can be added to another view). */
function _bulkAddSelectionToView(viewName) {
  var keys = Object.keys(_selectedKeys);
  if (keys.length === 0) return;
  var patch = bulkAddToViewsOp(_serverSettings, [viewName], keys);
  _applyBulkPatch(patch, 'Added ' + keys.length + ' to “' + viewName + '”');
}

/** Hide the current grid selection (clears it — tiles leave the grid). */
function _bulkHideSelection() {
  var keys = Object.keys(_selectedKeys);
  if (keys.length === 0) return;
  var patch = bulkHideOp(_serverSettings, keys);
  _applyBulkPatch(patch, 'Hid ' + keys.length + ' session' + (keys.length === 1 ? '' : 's'), function () {
    _selectedKeys = {};
    _updateBulkBar();
  });
}

/** Attach-once wiring for one search container (called once from the
 *  static-listener binder — containers are static, contract #3). */
function _bindSearchBox(containerId) {
  var box = $(containerId);
  if (!box || typeof box.querySelector !== 'function') return;
  var btn = box.querySelector('.session-search__btn');
  var input = box.querySelector('.session-search__input');
  if (btn) {
    btn.addEventListener('click', function () {
      if (_searchOpenFor === containerId) closeSearch();
      else openSearch(containerId);
    });
  }
  if (input) {
    input.addEventListener('input', function () {
      _searchActiveIndex = -1;
      renderSearchResults();
    });
    input.addEventListener('keydown', _searchInputKeydown);
  }
}

// ─── Server settings ─────────────────────────────────────────────────────────

/**
 * Load server settings from GET /api/settings and cache in _serverSettings.
 * Always resolves — errors are logged as warnings.
 * @returns {Promise<object>}
 */
async function loadServerSettings() {
  try {
    const res = await api('GET', '/api/settings');
    _serverSettings = await res.json();
  } catch (err) {
    console.warn('[loadServerSettings] failed:', err);
    if (!_serverSettings) _serverSettings = {};
  }
  return _serverSettings;
}

/**
 * Send a PATCH to /api/settings with a single key/value update.
 * Shows a toast on success or failure.
 * @param {string} key
 * @param {*} value
 * @returns {Promise<void>}
 */
async function patchServerSetting(key, value) {
  try {
    await api('PATCH', '/api/settings', { [key]: value });
    _serverSettings = Object.assign({}, _serverSettings, { [key]: value });
    showToast('Setting saved');
  } catch (err) {
    showToast('Failed to save setting');
    console.warn('[patchServerSetting] failed:', err);
  }
}

/**
 * Build a single remote instance row element with URL input, name input, key input, and remove button.
 * @param {string} url - remote instance URL
 * @param {string} name - remote instance display name
 * @param {string} key - federation key for the remote instance
 * @returns {HTMLDivElement}
 */
function _buildRemoteInstanceRow(url, name, key) {
  var row = document.createElement('div');
  row.className = 'settings-remote-row';
  var urlInput = document.createElement('input');
  urlInput.type = 'text';
  urlInput.className = 'settings-remote-url';
  urlInput.placeholder = 'http://192.168.1.x:8000';
  urlInput.value = url || '';
  urlInput.setAttribute('aria-label', 'Remote instance URL');
  var nameInput = document.createElement('input');
  nameInput.type = 'text';
  nameInput.className = 'settings-remote-name';
  nameInput.placeholder = 'Device name';
  nameInput.value = name || '';
  nameInput.setAttribute('aria-label', 'Remote instance display name');
  var keyInput = document.createElement('input');
  keyInput.type = 'password';
  keyInput.className = 'settings-remote-key';
  keyInput.placeholder = 'Federation key';
  keyInput.value = key || '';
  keyInput.setAttribute('aria-label', 'Federation key for remote instance');
  var removeBtn = document.createElement('button');
  removeBtn.className = 'settings-remote-remove';
  removeBtn.textContent = '\u00d7';
  removeBtn.setAttribute('aria-label', 'Remove remote instance');
  row.appendChild(urlInput);
  row.appendChild(nameInput);
  row.appendChild(keyInput);
  row.appendChild(removeBtn);
  return row;
}

/**
 * Read remote instance rows from the DOM and save to server settings.
 */
function _saveRemoteInstances() {
  var container = $('setting-remote-instances');
  if (!container) return;
  var instances = [];
  container.querySelectorAll('.settings-remote-row').forEach(function(row) {
    var urlEl = row.querySelector('.settings-remote-url');
    var nameEl = row.querySelector('.settings-remote-name');
    var keyEl = row.querySelector('.settings-remote-key');
    var url = (urlEl && urlEl.value) ? urlEl.value.trim() : '';
    var name = (nameEl && nameEl.value) ? nameEl.value.trim() : '';
    var key = (keyEl && keyEl.value) ? keyEl.value.trim() : '';
    if (url) {
      instances.push({ url: url, name: name, key: key });
    }
  });
  patchServerSetting('remote_instances', instances);
}

// ─── Multi-Device helper ──────────────────────────────────────────────────────────

/**
 * Enable or disable all Multi-Device tab fields (except the enable toggle itself).
 * When disabled, the fields container gets opacity: 0.5 and inputs/selects/buttons
 * are disabled so users cannot interact with them.
 * @param {boolean} enabled
 */
function _updateMultiDeviceFieldsState(enabled) {
  var fieldsContainer = $('multi-device-fields');
  if (!fieldsContainer) return;
  var controls = fieldsContainer.querySelectorAll('input, select, button');
  controls.forEach(function(ctrl) {
    ctrl.disabled = !enabled;
  });
  fieldsContainer.style.opacity = enabled ? '' : '0.5';

  // The Grid Grouping select lives under Display (it works without
  // multi-device — B2), but its "Group by device" option only makes sense
  // with multiple devices; disable just that option when multi-device is off.
  var viewModeEl = $('setting-view-mode');
  if (viewModeEl && typeof viewModeEl.querySelector === 'function') {
    var groupedOpt = viewModeEl.querySelector('option[value="grouped"]');
    if (groupedOpt) groupedOpt.disabled = !enabled;
  }
}


// ─── Settings dialog ──────────────────────────────────────────────────────────

/**
 * Get display settings from the server-settings cache (_serverSettings),
 * falling back to DISPLAY_DEFAULTS for any missing keys.
 * Only includes keys defined in DISPLAY_DEFAULTS.
 * @returns {object}
 */
function getDisplaySettings() {
  const result = Object.assign({}, DISPLAY_DEFAULTS);
  const ss = _serverSettings || {};
  for (const key of Object.keys(DISPLAY_DEFAULTS)) {
    if (Object.prototype.hasOwnProperty.call(ss, key)) {
      result[key] = ss[key];
    }
  }
  return result;
}

/**
 * Set grid template for fit mode based on tile count.
 * Pure arithmetic — no DOM measurement, no getComputedStyle, no clientHeight.
 * Safe to call at any time regardless of display state or layout phase.
 *
 * The grid already has a definite height from CSS (flex: 1 inside height: 100dvh).
 * Setting grid-template-rows: repeat(rows, 1fr) lets the browser divide that height
 * equally without JS needing to know the pixel dimensions.  Tiles use height: auto
 * (set in CSS) so they fill their grid cells without inline style overrides.
 *
 * @param {Element} grid - The session grid element
 */
function applyFitLayout(grid) {
  var count = grid.querySelectorAll('.session-tile').length;
  if (count === 0) {
    grid.style.removeProperty('grid-template-columns');
    grid.style.removeProperty('grid-template-rows');
    return;
  }

  // Calculate optimal cols/rows — start with square root
  var cols = Math.ceil(Math.sqrt(count));
  var rows = Math.ceil(count / cols);

  // Prefer wider layouts (more cols, fewer rows) since tiles are landscape
  if (rows > 1 && cols < count) {
    var altCols = cols + 1;
    var altRows = Math.ceil(count / altCols);
    if (altRows < rows) {
      cols = altCols;
      rows = altRows;
    }
  }

  grid.style.gridTemplateColumns = 'repeat(' + cols + ', 1fr)';
  grid.style.gridTemplateRows = 'repeat(' + rows + ', 1fr)';
}

/**
 * Cycle the dashboard view mode: auto → fit → auto.
 * Persists to server settings and reapplies display settings.
 */
function cycleViewMode() {
  var ds = getDisplaySettings();
  var idx = VIEW_MODES.indexOf(ds.viewMode || 'auto');
  ds.viewMode = VIEW_MODES[(idx + 1) % VIEW_MODES.length];
  if (_serverSettings) _serverSettings.viewMode = ds.viewMode;
  patchServerSetting('viewMode', ds.viewMode);
  applyDisplaySettings(ds);

  // Update button label
  var btn = document.getElementById('view-mode-btn');
  if (btn) btn.title = 'View: ' + ds.viewMode;
}

/**
 * Apply display settings to the live DOM.
 * Sets --preview-font-size CSS custom property and updates #session-grid
 * grid-template-columns based on the gridColumns setting and viewMode.
 * @param {object} ds - display settings object
 */
function applyDisplaySettings(ds) {
  // Apply font size as CSS custom property (tile previews)
  if (document.documentElement) {
    document.documentElement.style.setProperty('--preview-font-size', ds.fontSize + 'px');
  }

  // Apply font size to the live xterm.js terminal without reconnecting
  if (window._setTerminalFontSize) {
    window._setTerminalFontSize(ds.fontSize);
  }

  // Apply view mode to grid
  var grid = document.getElementById('session-grid');
  if (!grid) return;

  var mode = ds.viewMode || 'auto';

  // Remove all mode classes
  grid.classList.remove('session-grid--fit');

  // Reset any inline styles from previous fit calculation
  grid.style.removeProperty('grid-template-rows');
  grid.style.removeProperty('grid-template-columns');

  if (mode === 'auto') {
    // Restore grid columns setting
    if (ds.gridColumns === 'auto' || !ds.gridColumns) {
      grid.style.removeProperty('grid-template-columns');
    } else {
      grid.style.gridTemplateColumns = 'repeat(' + ds.gridColumns + ', 1fr)';
    }

  } else if (mode === 'fit') {
    grid.classList.add('session-grid--fit');
    applyFitLayout(grid);
  }
}

/**
 * Load grid view mode preference from display settings (server).
 * Returns 'flat' as default.
 * @returns {string}
 */
function loadGridViewMode() {
  var ds = getDisplaySettings();
  var mode = ds.gridViewMode || 'flat';
  // 'filtered' was removed in the Views feature — fall back to 'flat'
  if (mode === 'filtered') mode = 'flat';
  return mode;
}

/**
 * Save grid view mode preference to server settings and update _gridViewMode.
 * @param {string} mode - The grid view mode to save.
 */
function saveGridViewMode(mode) {
  if (_serverSettings) _serverSettings.gridViewMode = mode;
  patchServerSetting('gridViewMode', mode);
  _gridViewMode = mode;
}

/**
 * Handle a change event on any Display settings control.
 * Reads current values from form elements, saves via server settings PATCH,
 * and applies via applyDisplaySettings immediately.
 */
function onDisplaySettingChange() {
  var ds = getDisplaySettings();

  var fontSizeEl = document.getElementById('setting-font-size');
  if (fontSizeEl) ds.fontSize = parseInt(fontSizeEl.value, 10) || ds.fontSize;

  var hoverDelayEl = document.getElementById('setting-hover-delay');
  if (hoverDelayEl) ds.hoverPreviewDelay = parseInt(hoverDelayEl.value, 10);

  var gridColumnsEl = document.getElementById('setting-grid-columns');
  if (gridColumnsEl) {
    var raw = gridColumnsEl.value;
    ds.gridColumns = raw === 'auto' ? 'auto' : parseInt(raw, 10);
  }

  var showDeviceBadgesEl = document.getElementById('setting-show-device-badges');
  if (showDeviceBadgesEl) ds.showDeviceBadges = showDeviceBadgesEl.checked;

  var showHoverPreviewEl = document.getElementById('setting-show-hover-preview');
  if (showHoverPreviewEl) ds.showHoverPreview = showHoverPreviewEl.checked;

  var activityIndicatorEl = document.getElementById('setting-activity-indicator');
  if (activityIndicatorEl) ds.activityIndicator = activityIndicatorEl.value;

  var patch = {
    fontSize: ds.fontSize,
    hoverPreviewDelay: ds.hoverPreviewDelay,
    gridColumns: ds.gridColumns,
    showDeviceBadges: ds.showDeviceBadges,
    showHoverPreview: ds.showHoverPreview,
    activityIndicator: ds.activityIndicator,
  };
  Object.assign(_serverSettings, patch);
  api('PATCH', '/api/settings', patch)
    .then(function() { showToast('Settings saved'); })
    .catch(function(err) { console.warn('[onDisplaySettingChange] failed:', err); });
  applyDisplaySettings(ds);
}

/**
 * Update notification UI controls to reflect the current permission state.
 * @param {Element} statusEl  - The status text element.
 * @param {Element} reqBtn    - The request-permission button.
 * @param {string}  permission - Notification.permission value, or 'unsupported'.
 */
function _updateNotificationUI(statusEl, reqBtn, permission) {
  if (!statusEl || !reqBtn) return;
  if (permission === 'granted') {
    statusEl.textContent = 'Granted';
    reqBtn.disabled = true;
  } else if (permission === 'denied') {
    statusEl.textContent = 'Denied (check browser settings)';
    reqBtn.disabled = true;
  } else if (permission === 'unsupported') {
    statusEl.textContent = 'Not supported';
    reqBtn.disabled = true;
  } else {
    statusEl.textContent = 'Not requested';
    reqBtn.disabled = false;
  }
}

/**
 * Open the settings dialog.
 * Sets _settingsOpen, calls dialog.showModal(), removes hidden from backdrop,
 * and loads current display settings into form controls.
 */
function openSettings() {
  _settingsOpen = true;
  const dialog = $('settings-dialog');
  if (dialog) dialog.showModal();
  const backdrop = $('settings-backdrop');
  if (backdrop) backdrop.classList.remove('hidden');
  const settings = getDisplaySettings();
  const fontSizeEl = $('setting-font-size');
  if (fontSizeEl) fontSizeEl.value = String(settings.fontSize);
  const hoverDelayEl = $('setting-hover-delay');
  if (hoverDelayEl) hoverDelayEl.value = String(settings.hoverPreviewDelay);
  const gridColumnsEl = $('setting-grid-columns');
  if (gridColumnsEl) gridColumnsEl.value = String(settings.gridColumns);
  const viewModeEl = $('setting-view-mode');
  if (viewModeEl) viewModeEl.value = loadGridViewMode();

  // Directory auto-views toggle (default on — absent key means enabled)
  const autoViewsEl = $('setting-auto-views-enabled');
  if (autoViewsEl) autoViewsEl.checked = !(_serverSettings && _serverSettings.autoViewsEnabled === false);

  // Populate display toggle controls
  const showDeviceBadgesEl = $('setting-show-device-badges');
  if (showDeviceBadgesEl) showDeviceBadgesEl.checked = settings.showDeviceBadges !== false;
  const showHoverPreviewEl = $('setting-show-hover-preview');
  if (showHoverPreviewEl) showHoverPreviewEl.checked = settings.showHoverPreview !== false;
  const activityIndicatorEl = $('setting-activity-indicator');
  if (activityIndicatorEl) activityIndicatorEl.value = settings.activityIndicator || 'both';

  // Populate Sessions tab / bell sound from display settings
  const bellSoundEl = $('setting-bell-sound');
  if (bellSoundEl) bellSoundEl.checked = !!settings.bellSound;

  // Update notification permission status text/button
  const statusEl = $('notification-status-text');
  const reqBtn = $('notification-request-btn');
  if (statusEl && reqBtn) {
    const permission = typeof Notification === 'undefined' ? 'unsupported' : Notification.permission;
    _updateNotificationUI(statusEl, reqBtn, permission);
  }

  // Populate Sessions tab from server settings
  loadServerSettings().then(function(ss) {
    // Default session dropdown
    const defaultSessionEl = $('setting-default-session');
    if (defaultSessionEl) {
      // Rebuild options from current sessions
      defaultSessionEl.innerHTML = '<option value="">(none)</option>';
      (_currentSessions || []).forEach(function(s) {
        const opt = document.createElement('option');
        opt.value = s.name || '';
        opt.textContent = s.name || '';
        if (ss && ss.default_session === s.name) opt.selected = true;
        defaultSessionEl.appendChild(opt);
      });
    }

    // Sort order
    const sortOrderEl = $('setting-sort-order');
    if (sortOrderEl && ss && ss.sort_order) {
      sortOrderEl.value = ss.sort_order;
    }

    // Window size largest
    const windowSizeEl = $('setting-window-size-largest');
    if (windowSizeEl) {
      windowSizeEl.checked = !!(ss && ss.window_size_largest);
    }

    // Auto-open
    const autoOpenEl = $('setting-auto-open');
    if (autoOpenEl) {
      autoOpenEl.checked = ss && ss.auto_open_created !== undefined ? !!ss.auto_open_created : true;
    }

    // Device name
    const deviceNameEl = $('setting-device-name');
    if (deviceNameEl) {
      deviceNameEl.value = (ss && ss.device_name) || '';
    }

    // Update document.title from device_name setting
    updatePageTitle();

    // Multi-device enabled checkbox (with smart default: checked if remote_instances non-empty)
    const multiDeviceEnabledEl = $('setting-multi-device-enabled');
    if (multiDeviceEnabledEl) {
      var remoteList = (ss && ss.remote_instances) || [];
      multiDeviceEnabledEl.checked = !!(ss && ss.multi_device_enabled) ||
        remoteList.length > 0;
      _updateMultiDeviceFieldsState(multiDeviceEnabledEl.checked);
    }

    // Remote instances
    const remoteInstancesEl = $('setting-remote-instances');
    if (remoteInstancesEl) {
      remoteInstancesEl.innerHTML = '';
      var remotes = (ss && ss.remote_instances) || [];
      remotes.forEach(function(r) {
        remoteInstancesEl.appendChild(_buildRemoteInstanceRow(r.url || '', r.name || '', r.key || ''));
      });
    }

    // Commands tab - populate create template textarea
    const templateEl = $('setting-template');
    if (templateEl) {
      templateEl.value = (ss && ss.new_session_template) || NEW_SESSION_DEFAULT_TEMPLATE;
    }

    // Commands tab - populate delete template textarea
    const deleteTemplateEl = $('setting-delete-template');
    if (deleteTemplateEl) {
      deleteTemplateEl.value = (ss && ss.delete_session_template) || DELETE_SESSION_DEFAULT_TEMPLATE;
    }

    // Views tab
    renderViewsSettingsTab();
  });
}

/**
 * Close the settings dialog.
 * Sets _settingsOpen to false, calls dialog.close(), adds hidden to backdrop.
 */
function closeSettings() {
  _settingsOpen = false;
  const dialog = $('settings-dialog');
  if (dialog) dialog.close();
  const backdrop = $('settings-backdrop');
  if (backdrop) backdrop.classList.add('hidden');
}

/**
 * Switch the active settings tab.
 * Toggles settings-tab--active class and aria-selected on tab buttons,
 * toggles hidden class on settings-panel elements by matching data-tab.
 * @param {string} tabName
 */
function switchSettingsTab(tabName) {
  document.querySelectorAll('.settings-tab').forEach(function(tab) {
    const isActive = tab.dataset.tab === tabName;
    if (isActive) {
      tab.classList.add('settings-tab--active');
      tab.setAttribute('aria-selected', 'true');
    } else {
      tab.classList.remove('settings-tab--active');
      tab.setAttribute('aria-selected', 'false');
    }
  });
  document.querySelectorAll('.settings-panel').forEach(function(panel) {
    const panelTab = panel.dataset.tab;
    if (panelTab === tabName) {
      panel.classList.remove('hidden');
    } else {
      panel.classList.add('hidden');
    }
  });
  // Re-sync the Mouse Lab controls when its tab is shown (config may have changed
  // in another browser tab via the storage event).
  if (tabName === 'mouselab') renderMouseLabUI();
}

// ─── Mouse Lab (experimental selection levers) ──────────────────────────────
// Per-device A/B harness for the inadvertent-selection bug. The config lives in
// terminal.js's window.MouseLab (localStorage-backed); the handlers read it live.
// Profiles are one-shot presets: applying one writes the levers once (not
// enforced), and any later individual toggle flips "Current" to Custom.
var MOUSELAB_LEVERS = ['dragThreshold', 'zombieKiller', 'focusClickClear',
                       'honorTracking', 'tmuxCopyClear', 'rightClickPassThru', 'diagLogging'];
var MOUSELAB_PROFILES = {
  shipped:     { label: 'Shipped (v0.9.5)',
                 dragThreshold: true,  zombieKiller: true,  focusClickClear: true,  honorTracking: true,  tmuxCopyClear: false, rightClickPassThru: false, diagLogging: false },
  baseline:    { label: 'Baseline (raw bug, no fixes)',
                 dragThreshold: false, zombieKiller: false, focusClickClear: false, honorTracking: false, tmuxCopyClear: false, rightClickPassThru: false, diagLogging: false },
  ignoreguard: { label: 'Ignore tracking guard (Hyp. B)',
                 dragThreshold: true,  zombieKiller: true,  focusClickClear: true,  honorTracking: false, tmuxCopyClear: false, rightClickPassThru: false, diagLogging: false },
  tmuxclear:   { label: 'tmux copy-mode clear (Hyp. A)',
                 dragThreshold: true,  zombieKiller: true,  focusClickClear: true,  honorTracking: true,  tmuxCopyClear: true,  rightClickPassThru: false, diagLogging: false },
  rclickpass:  { label: 'Right-click pass-through (double-paste fix)',
                 dragThreshold: true,  zombieKiller: true,  focusClickClear: true,  honorTracking: true,  tmuxCopyClear: false, rightClickPassThru: true,  diagLogging: false },
  diagnostics: { label: 'Diagnostics only',
                 dragThreshold: false, zombieKiller: false, focusClickClear: false, honorTracking: false, tmuxCopyClear: false, rightClickPassThru: false, diagLogging: true },
  everything:  { label: 'Everything on',
                 dragThreshold: true,  zombieKiller: true,  focusClickClear: true,  honorTracking: true,  tmuxCopyClear: true,  rightClickPassThru: true,  diagLogging: true },
};

// Return the label of the profile the current config exactly matches, or 'Custom'.
function _mouselabMatchProfile(cfg) {
  for (var key in MOUSELAB_PROFILES) {
    var p = MOUSELAB_PROFILES[key];
    var match = true;
    for (var i = 0; i < MOUSELAB_LEVERS.length; i++) {
      var lv = MOUSELAB_LEVERS[i];
      if (!!cfg[lv] !== !!p[lv]) { match = false; break; }
    }
    if (match) return p.label;
  }
  return 'Custom';
}

// Reflect the live Mouse Lab config into the tab's checkboxes + Current label.
function renderMouseLabUI() {
  if (!window.MouseLab) return;
  var cfg = window.MouseLab.all();
  MOUSELAB_LEVERS.forEach(function (lv) {
    var el = document.getElementById('mouselab-' + lv);
    if (el) el.checked = !!cfg[lv];
  });
  var cur = document.getElementById('mouselab-current');
  if (cur) cur.textContent = _mouselabMatchProfile(cfg);
}

// Wire the Mouse Lab tab controls once (called from the main init block).
function initMouseLabUI() {
  if (!window.MouseLab) return;
  MOUSELAB_LEVERS.forEach(function (lv) {
    var el = document.getElementById('mouselab-' + lv);
    if (!el) return;
    on(el, 'change', function () {
      var patch = {};
      patch[lv] = el.checked;
      window.MouseLab.save(patch);
      renderMouseLabUI();
    });
  });
  var applyBtn = document.getElementById('mouselab-apply');
  var sel = document.getElementById('mouselab-profile');
  if (applyBtn && sel) {
    on(applyBtn, 'click', function () {
      var p = MOUSELAB_PROFILES[sel.value];
      if (!p) return;
      var patch = {};
      MOUSELAB_LEVERS.forEach(function (lv) { patch[lv] = !!p[lv]; });
      window.MouseLab.save(patch);
      renderMouseLabUI();
      if (typeof showToast === 'function') showToast('Applied: ' + p.label);
    });
  }
  // Stay in sync if the config changes elsewhere (another tab via storage event).
  window.addEventListener('muxplex:mouselab-changed', renderMouseLabUI);
  renderMouseLabUI();
}

/**
 * Global keydown handler.
 * Settings open: Escape closes settings, return.
 * Ignore shortcuts when typing in INPUT/TEXTAREA/SELECT.
 * Comma key (not in inputs, no ctrl/meta) opens settings.
 * Grid overview only: backtick toggles dropdown, number keys 1-9 switch views.
 * Arrow keys + Enter navigate within open dropdown.
 * Escape closes open dropdown.
 * Fullscreen: Escape calls closeSession().
 * @param {KeyboardEvent} e
 */
function handleGlobalKeydown(e) {
  // Settings open: only Escape closes it, then bail
  if (_settingsOpen) {
    if (e.key === 'Escape') { closeSettings(); }
    return;
  }
  // Expanded-header pill menus own Escape while open — submenu first, then
  // the menu — and the key STOPS here. It must never also exit the terminal:
  // a separate listener used to close the menu first, after which the
  // fullscreen branch below saw no menu and ran closeSession() (#24).
  if (e.key === 'Escape' && (_expandedPillSubmenuFor || _expandedPillMenuFor)) {
    e.preventDefault();
    if (_expandedPillSubmenuFor) _epCloseSubmenu();
    else _epCloseMenu();
    return;
  }
  // Determine if focus is inside a text input
  const tag = document.activeElement && document.activeElement.tagName;
  const inInput = (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT');
  // Comma key (not in inputs, no ctrl/meta) opens settings
  if (e.key === ',' && !e.ctrlKey && !e.metaKey && !inInput) {
    openSettings();
    return;
  }
  // View dropdown shortcuts — grid overview only, not in input, no ctrl/meta
  if (_viewMode === 'grid' && !inInput && !e.ctrlKey && !e.metaKey) {
    // Escape exits grid select mode
    if (e.key === 'Escape' && _selectMode) {
      exitSelectMode();
      return;
    }
    // '/' focuses the universal session search (overview only — never
    // intercepted in the terminal view, where keys belong to the terminal)
    if (e.key === '/') {
      e.preventDefault();
      openSearch('session-search-overview');
      return;
    }
    // Backtick toggles the view dropdown
    if (e.code === 'Backquote') {
      e.preventDefault();
      toggleViewDropdown();
      return;
    }
    // Number keys 1-9: 1=all, 9=hidden, 2-8=user views by index (num-2)
    if (e.code && e.code.startsWith('Digit')) {
      const num = parseInt(e.key, 10);
      if (num >= 1 && num <= 9) {
        const views = (_serverSettings && _serverSettings.views) || [];
        if (num === 1) {
          switchView('all');
        } else if (num === 9) {
          switchView('hidden');
        } else {
          const vIdx = num - 2;
          if (vIdx < views.length) { switchView(views[vIdx].name); }
        }
        return;
      }
    }
  }
  // Arrow key navigation within open dropdown
  const menu = $('view-dropdown-menu');
  if (menu && !menu.classList.contains('hidden')) {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const items = Array.from(menu.querySelectorAll('[role="menuitem"]'));
      if (items.length > 0) {
        const focusedEl = document.activeElement;
        let itemIdx = items.indexOf(focusedEl);
        if (e.key === 'ArrowDown') {
          itemIdx = (itemIdx + 1) % items.length;
        } else {
          itemIdx = (itemIdx - 1 + items.length) % items.length;
        }
        items[itemIdx].focus();
      }
      return;
    }
    if (e.key === 'Enter') {
      const focusedEl = document.activeElement;
      if (menu.contains(focusedEl)) { focusedEl.click(); return; }
    }
    if (e.key === 'Escape') {
      closeViewDropdown();
      return;
    }
  }
  // Fullscreen: Escape calls closeSession
  if (_viewMode === 'fullscreen' && e.key === 'Escape') {
    e.preventDefault();
    closeSession();
  }
}

/**
 * Open the bottom sheet (mobile session switcher).
 * Renders the current session list and removes the 'hidden' class.
 */
function openBottomSheet() {
  var sheet = $('bottom-sheet');
  if (!sheet) return;
  renderSheetList();
  sheet.classList.remove('hidden');
}

/**
 * Close the bottom sheet.
 * Adds the 'hidden' class and removes the dynamic backdrop listener.
 */
function closeBottomSheet() {
  var sheet = $('bottom-sheet');
  if (sheet) sheet.classList.add('hidden');
}

/**
 * Render the session list inside #sheet-list for the mobile bottom sheet.
 * Sorts sessions by priority, builds <li> elements with bell indicator and timestamp,
 * and binds click handlers to switch sessions.
 */
function renderSheetList() {
  var list = $('sheet-list');
  if (!list) return;
  var sorted = sortByPriority(getVisibleSessions(_currentSessions));
  list.innerHTML = sorted.map(function(s) {
    var hasBell = s.bell && s.bell.unseen_count > 0 &&
      (s.bell.seen_at === null || s.bell.last_fired_at > s.bell.seen_at);
    var isActive = s.name === _viewingSession && (s.remoteId ?? '') === (_viewingRemoteId ?? '');
    var escapedName = escapeHtml(s.name || '');
    var remoteIdAttr = s.remoteId != null ? ' data-remote-id="' + escapeHtml(s.remoteId) + '"' : '';
    return '<li class="sheet-item' + (isActive ? ' sheet-item--active' : '') + '"' +
      ' data-session="' + escapedName + '"' + remoteIdAttr + ' role="option">' +
      '<span class="sheet-item__name">' + escapedName + '</span>' +
      (hasBell ? '<span class="sheet-item__bell">\uD83D\uDD14</span>' : '') +
      '<span class="sheet-item__time">' + formatTimestamp(s.bell && s.bell.last_fired_at) + '</span>' +
      '</li>';
  }).join('');

  list.querySelectorAll('.sheet-item').forEach(function(item) {
    item.addEventListener('click', function() {
      closeBottomSheet();
      var name = item.dataset.session;
      var remoteId = item.dataset.remoteId || '';
      if (name !== _viewingSession || remoteId !== (_viewingRemoteId ?? '')) openSession(name, { remoteId: remoteId });
    });
  });
}

/**
 * Update the session pill bell badge when in fullscreen view.
 * Shows #session-pill-bell if any other session (not currently viewed) has unseen bells.
 * @param {object[]} sessions - full sessions array
 */
function updateSessionPill(sessions) {
  if (_viewMode !== 'fullscreen') return;
  var pillBell = $('session-pill-bell');
  if (!pillBell) return;
  var viewingKey = _viewingRemoteId ? (_viewingRemoteId + ':' + _viewingSession) : _viewingSession;
  var othersWithBell = sessions.filter(function(s) {
    return (s.sessionKey || s.name) !== viewingKey &&
      s.bell && s.bell.unseen_count > 0 &&
      (s.bell.seen_at === null || s.bell.last_fired_at > s.bell.seen_at);
  });
  if (othersWithBell.length > 0) {
    pillBell.classList.remove('hidden');
  } else {
    pillBell.classList.add('hidden');
  }
}

// ─── Header + button with inline name input ────────────────────────────────────

/**
 * Create a new session name input element with shared base configuration.
 * Used by both showNewSessionInput (inline) and showFabSessionInput (overlay)
 * to avoid duplicating the five setup properties.
 * @returns {HTMLInputElement}
 */
function _createSessionInput() {
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'new-session-input';
  input.placeholder = 'Session name\u2026';
  input.autocomplete = 'off';
  input.spellcheck = false;
  return input;
}

/**
 * Create an optional device <select> for multi-device session creation.
 * Returns null when multi_device_enabled is false or remote_instances is empty.
 * @returns {HTMLSelectElement|null}
 */
function _createDeviceSelect() {
  const ss = _serverSettings || {};
  const remotes = ss.remote_instances;
  if (!ss.multi_device_enabled || !remotes || remotes.length === 0) {
    return null;
  }

  const select = document.createElement('select');
  select.className = 'new-session-device-select';

  // Local device option
  const localOpt = document.createElement('option');
  localOpt.value = '';
  localOpt.textContent = ss.device_name || 'Local';
  select.appendChild(localOpt);

  // Remote instance options
  for (var i = 0; i < remotes.length; i++) {
    var opt = document.createElement('option');
    opt.value = remotes[i].device_id || String(i);
    opt.textContent = remotes[i].name || remotes[i].url || 'Remote ' + i;
    if (_activeFilterDevice === remotes[i].name || _activeFilterDevice === remotes[i].url) {
      opt.selected = true;
      select.value = remotes[i].device_id || String(i);
    }
    select.appendChild(opt);
  }

  return select;
}

/**
 * Create an optional views/tags picker for new-session creation.
 * Sessions may belong to multiple views, so this is a dropdown of
 * checkboxes rather than a <select>. The active user view is pre-checked
 * (preserving the legacy "auto-add to active view" behaviour as the
 * default). Returns null when no user views exist.
 * The returned element exposes .getSelectedViews() → string[].
 * @returns {HTMLElement|null}
 */
function _createViewPicker() {
  var views = (_serverSettings && _serverSettings.views) || [];
  if (views.length === 0) return null;

  var wrap = document.createElement('div');
  wrap.className = 'new-session-view-picker';
  wrap.tabIndex = -1;

  var trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'new-session-view-picker__trigger';
  trigger.setAttribute('aria-haspopup', 'true');
  trigger.setAttribute('aria-expanded', 'false');

  var menu = document.createElement('div');
  menu.className = 'new-session-view-picker__menu hidden';

  var selected = {};
  // Auto-views are not membership targets (A5) — never pre-select one
  if (_activeView !== 'all' && _activeView !== 'hidden' && !isAutoViewId(_activeView)) selected[_activeView] = true;

  function selectedNames() {
    return Object.keys(selected).filter(function (n) { return selected[n]; });
  }

  function refreshLabel() {
    var names = selectedNames();
    var label = names.length === 0 ? 'Views'
      : names.length === 1 ? names[0]
      : names.length + ' views';
    trigger.textContent = label + ' ▾';
  }

  views.forEach(function (v) {
    var row = document.createElement('label');
    row.className = 'new-session-view-picker__item';
    var cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.value = v.name;
    cb.checked = !!selected[v.name];
    cb.addEventListener('change', function () {
      selected[v.name] = cb.checked;
      refreshLabel();
    });
    row.appendChild(cb);
    row.appendChild(document.createTextNode(' ' + v.name));
    menu.appendChild(row);
  });

  trigger.addEventListener('click', function () {
    var wasOpen = !menu.classList.contains('hidden');
    menu.classList.toggle('hidden');
    trigger.setAttribute('aria-expanded', wasOpen ? 'false' : 'true');
  });

  wrap.appendChild(trigger);
  wrap.appendChild(menu);
  refreshLabel();

  wrap.getSelectedViews = selectedNames;
  return wrap;
}

/**
 * Replace the header + button with an inline text input (plus optional device
 * select and views picker) for session naming. Hides the button, inserts
 * controls before it, and focuses the input.
 * On Enter: if name is non-empty after trim, calls
 *   createNewSession(name, remoteId, selectedViews).
 * On Escape: restores the button (cleanup only).
 * On blur: delayed cleanup (150ms) to allow click handlers.
 * @param {HTMLElement} btn - The button element to replace temporarily.
 */
function showNewSessionInput(btn) {
  const select = _createDeviceSelect();
  const input = _createSessionInput();
  const picker = _createViewPicker();

  function cleanup() {
    if (select && select.parentNode) select.parentNode.removeChild(select);
    if (picker && picker.parentNode) picker.parentNode.removeChild(picker);
    if (input.parentNode) input.parentNode.removeChild(input);
    btn.style.display = '';
  }

  function focusStillInside() {
    var ae = document.activeElement;
    if (ae === input) return true;
    if (select && ae === select) return true;
    if (picker && picker.contains && picker.contains(ae)) return true;
    return false;
  }

  input.addEventListener('keydown', function (e) {
    if (e.key === 'Enter') {
      const name = input.value.trim();
      const remoteId = select ? select.value : '';
      const viewNames = picker ? picker.getSelectedViews() : undefined;
      cleanup();
      if (name) createNewSession(name, remoteId, viewNames);
    } else if (e.key === 'Escape') {
      cleanup();
    }
  });

  input.addEventListener('blur', function() {
    setTimeout(function() {
      // Don't close if focus moved to the device select or views picker
      if (focusStillInside()) return;
      cleanup();
    }, 150);
  });

  if (select) {
    select.addEventListener('blur', function() {
      setTimeout(function() {
        if (focusStillInside()) return;
        cleanup();
      }, 150);
    });
    select.addEventListener('keydown', function(e) {
      if (e.key === 'Escape') { cleanup(); }
    });
  }

  if (picker) {
    picker.addEventListener('focusout', function() {
      setTimeout(function() {
        if (focusStillInside()) return;
        cleanup();
      }, 150);
    });
    picker.addEventListener('keydown', function(e) {
      if (e.key === 'Escape') { cleanup(); }
    });
  }

  btn.style.display = 'none';
  if (select) btn.parentNode.insertBefore(select, btn);
  btn.parentNode.insertBefore(input, btn);
  if (picker) btn.parentNode.insertBefore(picker, btn);
  input.focus();
}

/**
 * Show a fixed-position input overlay for creating a new session from the mobile FAB.
 * Unlike showNewSessionInput (which inserts inline into btn.parentNode), this renders
 * a fixed-position overlay appended directly to document.body — ensuring it is always
 * visible on mobile regardless of body/view overflow:hidden constraints.
 */
function showFabSessionInput() {
  if (document.querySelector('.fab-input-overlay')) return;

  const fab = $('new-session-fab');

  const overlay = document.createElement('div');
  overlay.className = 'fab-input-overlay';

  const select = _createDeviceSelect();
  const input = _createSessionInput();
  const picker = _createViewPicker();

  if (select) overlay.appendChild(select);
  overlay.appendChild(input);
  if (picker) overlay.appendChild(picker);

  function cleanup() {
    if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
    if (fab) fab.style.display = '';
  }

  function focusStillInside() {
    var ae = document.activeElement;
    if (ae === input) return true;
    if (select && ae === select) return true;
    if (picker && picker.contains && picker.contains(ae)) return true;
    return false;
  }

  input.addEventListener('keydown', function(e) {
    if (e.key === 'Enter') {
      const name = input.value.trim();
      const remoteId = select ? select.value : '';
      const viewNames = picker ? picker.getSelectedViews() : undefined;
      cleanup();
      if (name) createNewSession(name, remoteId, viewNames);
    } else if (e.key === 'Escape') {
      cleanup();
    }
  });

  input.addEventListener('blur', function() {
    setTimeout(function() {
      // Don't close if focus moved to the device select or views picker
      if (focusStillInside()) return;
      cleanup();
    }, 150);
  });

  if (select) {
    select.addEventListener('blur', function() {
      setTimeout(function() {
        if (focusStillInside()) return;
        cleanup();
      }, 150);
    });
    select.addEventListener('keydown', function(e) {
      if (e.key === 'Escape') { cleanup(); }
    });
  }

  if (picker) {
    picker.addEventListener('focusout', function() {
      setTimeout(function() {
        if (focusStillInside()) return;
        cleanup();
      }, 150);
    });
    picker.addEventListener('keydown', function(e) {
      if (e.key === 'Escape') { cleanup(); }
    });
  }

  if (fab) fab.style.display = 'none';
  document.body.appendChild(overlay);
  input.focus();
}

/**
 * Create a new tmux session via POST /api/sessions.
 * Shows a toast, then polls _currentSessions until the session name appears
 * (or times out after 30s) before calling openSession — this handles commands
 * that take time to create the tmux session (e.g. cloning repos, setup scripts).
 * If auto_open_created is false in server settings, skips the auto-open.
 * @param {string} name - The session name to create.
 * @param {string} [remoteId] - Device id for remote creation ('' = local).
 * @param {string[]} [viewNames] - Views to add the new session to. When the
 *   view picker was shown, this is its explicit selection (possibly empty =
 *   none, even if a user view is active). When undefined (no picker — e.g.
 *   no user views exist), falls back to the legacy auto-add-to-active-view.
 * @returns {Promise<void>}
 */
async function createNewSession(name, remoteId, viewNames) {
  var deviceId = remoteId || '';  // Accept device_id string (was integer index in old protocol)
  try {
    var endpoint = deviceId ? '/api/federation/' + encodeURIComponent(deviceId) + '/sessions' : '/api/sessions';
    const res = await api('POST', endpoint, { name });
    const data = await res.json();
    const sessionName = data.name || name;

    // Add to views: explicit picker selection wins; legacy fallback is the
    // active user view (not 'all' or 'hidden'). One PATCH for all of them.
    var targetViewNames;
    if (Array.isArray(viewNames)) {
      targetViewNames = viewNames;
    } else if (_activeView !== 'all' && _activeView !== 'hidden' && !isAutoViewId(_activeView)) {
      // Auto-views have no persisted membership to add to (A5)
      targetViewNames = [_activeView];
    } else {
      targetViewNames = [];
    }
    if (targetViewNames.length > 0) {
      var views = (_serverSettings && _serverSettings.views) || [];
      var newSessionKey = remoteId ? (remoteId + ':' + sessionName) : sessionName;
      if (!remoteId && _localDeviceId) {
        newSessionKey = _localDeviceId + ':' + sessionName;
      }
      var updatedViews = JSON.parse(JSON.stringify(views));
      var viewsChanged = false;
      for (var vi = 0; vi < updatedViews.length; vi++) {
        if (targetViewNames.indexOf(updatedViews[vi].name) === -1) continue;
        updatedViews[vi].sessions = updatedViews[vi].sessions || [];
        if (!updatedViews[vi].sessions.includes(newSessionKey)) {
          updatedViews[vi].sessions.push(newSessionKey);
          viewsChanged = true;
        }
      }
      if (viewsChanged) {
        api('PATCH', '/api/settings', { views: updatedViews }).catch(function(err) {
          console.warn('[createNewSession] add to views failed:', err);
        });
        if (_serverSettings) _serverSettings.views = updatedViews;
      }
    }

    showToast('Creating session \'' + sessionName + '\'…');

    // Inject a loading placeholder tile so the user sees feedback immediately
    var loadingTile = null;
    var grid = document.getElementById('session-grid');
    if (grid) {
      loadingTile = document.createElement('div');
      loadingTile.className = 'session-tile tile--loading';
      loadingTile.id = 'loading-tile-' + sessionName;
      loadingTile.innerHTML =
        '<div class="tile-header"><span class="tile-name">' + escapeHtml(sessionName) + '</span>' +
        '<span class="tile-meta">Creating...</span></div>' +
        '<div class="tile-body"><pre class="loading-pulse"></pre></div>';
      grid.appendChild(loadingTile);
    }

    function removeLoadingTile() {
      var tile = document.getElementById('loading-tile-' + sessionName);
      if (tile) tile.remove();
    }

    const ss = _serverSettings || {};
    if (ss.auto_open_created === false) {
      // Auto-open disabled — just do one refresh
      await pollSessions();
      removeLoadingTile();
      return;
    }

    // Compute expectedKey in the canonical sessionKey form (device_id:name).
    // Local sessions are ALSO tagged device_id:name by the backend (see main.py
    // /api/sessions), so a bare name never matches s.sessionKey — use the cached
    // local device id for local creates.
    var expectedKey;
    if (deviceId) {
      expectedKey = deviceId + ':' + sessionName;
    } else if (_localDeviceId) {
      expectedKey = _localDeviceId + ':' + sessionName;
    } else {
      expectedKey = sessionName;
    }

    // Poll until the session appears in _currentSessions, then open it. New
    // sessions can take several seconds to materialize and become responsive
    // (setup scripts, repo clones, slow/remote hosts), so wait generously before
    // giving up — and open the moment it appears, not on a fixed delay. Once
    // openSession fires, terminal.js handles waiting for ttyd to become ready.
    // The global poll loop keeps the grid live regardless, so a genuine creation
    // failure just leaves the user on the grid rather than erroring.
    function findNewSession() {
      // Match the canonical key; fall back to bare name for local creates when
      // _localDeviceId hasn't resolved yet (the open target is local either way).
      return _currentSessions && _currentSessions.find(function(s) {
        return (s.sessionKey || s.name) === expectedKey ||
               (!deviceId && s.name === sessionName);
      });
    }
    var attempts = 0;
    var maxAttempts = 60;  // 60 * 2s = up to ~120s before we stop auto-opening
    var pollForSession = setInterval(async function() {
      attempts++;
      await pollSessions();
      if (findNewSession()) {
        clearInterval(pollForSession);
        removeLoadingTile();
        showToast('Session \'' + sessionName + '\' ready');
        openSession(sessionName, { remoteId: deviceId });
      } else if (attempts >= maxAttempts) {
        clearInterval(pollForSession);
        removeLoadingTile();
        showToast('Session \'' + sessionName + '\' is taking longer than expected — it will open from the grid once ready');
      }
    }, 2000);
  } catch (err) {
    showToast(err.message || 'Failed to create session');
  }
}

// ─── Session rename (v0.9 — local sessions only) ───────────────────────────

/**
 * Client-side mirror of the backend session-name rules
 * (sessions.validate_session_name) for instant feedback. The server
 * re-validates and remains the authority.
 * @returns {string|null} an error message, or null when valid.
 */
function _validateSessionNameClient(name, existingNames) {
  var n = (name || '').trim();
  if (!n) return 'Session name cannot be empty';
  if (n.toLowerCase().indexOf('dir:') === 0) return 'Names starting with \'dir:\' are reserved';
  if (n.indexOf('.') !== -1 || n.indexOf(':') !== -1) return 'Session name cannot contain \'.\' or \':\'';
  if (existingNames && existingNames.indexOf(n) !== -1) return 'A session named \'' + n + '\' already exists';
  return null;
}

/**
 * Rewrite a renamed local session's keys in the in-memory _serverSettings copy
 * so the grid/pills reflect the rename immediately (mirrors the backend cascade
 * in views.rename_session_key, which the server has already persisted).
 */
function _applyRenameToLocalSettings(oldName, newName) {
  if (!_serverSettings) return;
  var oldKey = _localDeviceId ? _localDeviceId + ':' + oldName : oldName;
  var newKey = _localDeviceId ? _localDeviceId + ':' + newName : newName;
  function rw(list) {
    if (!Array.isArray(list)) return list;
    var seen = {}, out = [];
    for (var i = 0; i < list.length; i++) {
      var e = list[i];
      if (e === oldKey || e === oldName) e = newKey;
      if (seen[e]) continue;
      seen[e] = true; out.push(e);
    }
    return out;
  }
  if (Array.isArray(_serverSettings.hidden_sessions)) {
    _serverSettings.hidden_sessions = rw(_serverSettings.hidden_sessions);
  }
  var views = _serverSettings.views || [];
  for (var i = 0; i < views.length; i++) {
    if (Array.isArray(views[i].sessions)) views[i].sessions = rw(views[i].sessions);
  }
}

/** Show the open session's name in the phone header, with a Rename (✎) button
 *  for a local session. (The pill strip replaces both from 600px up.) */
function _syncViewedSessionLabel() {
  var nameEl = $('expanded-session-name');
  if (nameEl) nameEl.textContent = _viewingSession || '';
  var pillLabel = $('session-pill-label');
  if (pillLabel) pillLabel.textContent = _viewingSession || '';
  var renameHost = $('expanded-header-rename');
  if (renameHost) {
    renameHost.innerHTML = _viewingSession && !_viewingRemoteId
      ? _epRenameButtonHTML(_viewingSession, 'header-btn expanded-rename-btn') : '';
  }
}

/**
 * Apply a completed LOCAL rename to everything this tab holds by name: saved
 * view/hidden keys, the session list and, when it is the open session, the
 * header, page title, Back's disconnect target and the terminal's reconnect
 * target. The live connection is not touched.
 *
 * Identity-guarded: a late response must not relabel a session opened since,
 * nor a remote session that shares the name.
 * @param {string} oldName
 * @param {string} newName
 * @returns {boolean} true when an open terminal followed the rename
 */
function _applySessionRename(oldName, newName) {
  var terminalFollowed = false;
  _applyRenameToLocalSettings(oldName, newName);
  _currentSessions = (_currentSessions || []).map(function (s) {
    if (s.name !== oldName || s.remoteId) return s;
    var key = s.sessionKey;
    // "<device_id>:<name>" — keep whatever prefix the server used
    if (key && key.slice(-oldName.length) === oldName) key = key.slice(0, -oldName.length) + newName;
    return Object.assign({}, s, { name: newName, sessionKey: key });
  });

  if (_lastCommittedNavigation && !_lastCommittedNavigation.remoteId &&
      _lastCommittedNavigation.name === oldName) {
    _lastCommittedNavigation = Object.assign({}, _lastCommittedNavigation, { name: newName });
  }
  if (_viewingSession === oldName && !_viewingRemoteId) {
    _viewingSession = newName;
    // A poll already in flight still carries the old name. Give it the same
    // grace as a local open, so reconcile can't rename the session back.
    _lastLocalOpenAt = Date.now();
    _syncViewedSessionLabel();
    terminalFollowed = !!(window._renameTerminalSession && window._renameTerminalSession(oldName, newName));
  }

  renderGrid(_currentSessions);
  renderSidebar(_currentSessions, _viewingSession, _viewingRemoteId);
  renderExpandedHeaderPills();
  updateSessionPill(_currentSessions);
  updatePageTitle();
  return terminalFollowed;
}

/**
 * Rename a local tmux session via POST /api/sessions/{old}/rename, then mirror
 * the cascade locally and refresh. Remote sessions are out of scope in v0.9
 * (a federated rename would leave peers' membership keys stale until the prune).
 * @param {string} oldName
 * @param {string} [remoteId] - non-empty = remote (rejected with a toast)
 * @param {string} newName
 * @returns {Promise<string|undefined>} the session's new name, or undefined when
 *   nothing was renamed (rejected, failed, or unchanged)
 */
function renameSession(oldName, remoteId, newName) {
  newName = (newName || '').trim();
  if (!oldName || !newName || newName === oldName) return Promise.resolve();
  if (remoteId) { showToast('Renaming remote sessions isn’t supported yet'); return Promise.resolve(); }
  return api('POST', '/api/sessions/' + encodeURIComponent(oldName) + '/rename', { new_name: newName })
    .then(function (res) { return res.json(); })
    .then(function (data) {
      var finalName = (data && data.name) || newName;
      _applySessionRename(oldName, finalName);
      showToast('Renamed to ‘' + finalName + '’');
      return pollSessions().then(function () { return finalName; });
    })
    .catch(function (err) {
      showToast(err && err.status === 400 ? 'Invalid session name' : ((err && err.message) || 'Failed to rename session'));
    });
}

/**
 * Show an inline input to rename a session — Enter commits, Escape cancels,
 * blur commits if changed (mirrors the View inline-rename UX). Reuses the FAB
 * overlay + new-session-input styling. Local sessions only.
 * @param {string} oldName
 * @param {string} [remoteId]
 * @param {object} [opts] - given when opened from the terminal header
 * @param {number} opts.left - x of the ✎; the input opens under the header there
 *   (never at the bottom, where a phone's keyboard would cover it)
 * @param {function(string)} opts.restoreFocus - called with the session's name
 *   once the input is gone, unless the user has focused something else
 */
function _openRenameSessionInput(oldName, remoteId, opts) {
  if (remoteId) { showToast('Renaming remote sessions isn’t supported yet'); return; }
  if (document.querySelector('.fab-input-overlay')) return;

  var overlay = document.createElement('div');
  overlay.className = 'fab-input-overlay';
  var input = document.createElement('input');
  input.type = 'text';
  input.className = 'new-session-input';
  input.value = oldName;
  input.setAttribute('aria-label', 'New name for ' + oldName);
  overlay.appendChild(input);
  document.body.appendChild(overlay);
  var header = opts && document.querySelector('.expanded-header');
  if (header) {
    overlay.classList.add('fab-input-overlay--header');
    overlay.style.top = (header.getBoundingClientRect().bottom + 6) + 'px';
    overlay.style.left = Math.max(8, Math.min(opts.left, window.innerWidth - overlay.offsetWidth - 8)) + 'px';
  }
  input.focus();
  input.select();

  var done = false;
  function cleanup() { if (overlay.parentNode) overlay.parentNode.removeChild(overlay); }
  function restoreFocus(name) {
    var ae = document.activeElement;
    if (opts && opts.restoreFocus && (!ae || ae === document.body)) opts.restoreFocus(name);
  }
  function close() { done = true; cleanup(); restoreFocus(oldName); }
  function commit() {
    if (done) return;
    var newName = input.value.trim();
    if (!newName || newName === oldName) { close(); return; }
    // Names are unique per device: a remote session may share a local one's.
    var existing = (_currentSessions || [])
      .filter(function (s) { return !s.remoteId; })
      .map(function (s) { return s.name; });
    var errMsg = _validateSessionNameClient(newName, existing);
    if (errMsg) { showToast(errMsg); input.focus(); return; }
    close();
    renameSession(oldName, remoteId || '', newName).then(function (renamedTo) {
      // The rename re-rendered the control that close() just focused
      restoreFocus(renamedTo || oldName);
    });
  }
  input.addEventListener('keydown', function (e) {
    if (e.key === 'Enter') { e.preventDefault(); commit(); }
    else if (e.key === 'Escape') {
      // Stops here: handleGlobalKeydown would otherwise also leave the terminal.
      e.stopPropagation();
      close();
    }
  });
  input.addEventListener('blur', function () {
    setTimeout(function () {
      if (done || document.activeElement === input) return;
      commit();
    }, 150);
  });
}

/**
 * Kill a tmux session by name via DELETE /api/sessions/{name}.
 * For remote sessions, proxies through the federation delete route.
 * Shows a confirmation dialog before killing. Refreshes the session list on success.
 * @param {string} name - The session name to kill.
 * @param {string} [remoteId] - Remote instance index (empty or absent for local).
 */
function killSession(name, remoteId) {
  var endpoint = remoteId
    ? '/api/federation/' + encodeURIComponent(remoteId) + '/sessions/' + encodeURIComponent(name)
    : '/api/sessions/' + encodeURIComponent(name);
  api('DELETE', endpoint)
    .then(function() {
      showToast('Session \'' + name + '\' killed');
      // If we deleted the session we're currently viewing, return to dashboard
      if (_viewingSession === name && (_viewingRemoteId ?? '') === (remoteId || '')) {
        closeSession();
      }
      pollSessions();
    })
    .catch(function(err) {
      showToast('Failed to kill session: ' + (err.message || 'unknown error'));
    });
}

/**
 * Bind all static (once-only) event listeners for the app UI.
 * Called once after restoreState() resolves.
 */
function bindStaticEventListeners() {
  // Delegated ⋮ options button handler (tiles are re-rendered each poll)
  document.addEventListener('click', function(e) {
    var optionsBtn = e.target.closest && e.target.closest('.tile-options-btn');
    if (!optionsBtn) return;
    openFlyoutMenu(optionsBtn);
  });

  // Session tile activation — delegated (tiles are re-rendered each poll).
  // Binding per-tile inside renderGrid would stack a fresh closure per render
  // the moment anything skips the innerHTML rebuild (contract #3).
  var sessionGridEl = $('session-grid');
  if (sessionGridEl && typeof sessionGridEl.addEventListener === 'function') {
    sessionGridEl.addEventListener('click', function(e) {
      var tile = e.target.closest && e.target.closest('.session-tile');
      if (!tile) return;
      // Don't navigate when clicking the options button inside the tile
      if (e.target.closest('.tile-options-btn')) return;
      _activateTile(tile);
    });
    sessionGridEl.addEventListener('keydown', function(e) {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      var tile = e.target.closest && e.target.closest('.session-tile');
      if (!tile) return;
      _activateTile(tile);
    });
  }

  // Sidebar item activation — delegated (items are re-rendered each poll).
  // The active session is read at EVENT time from _viewingSession /
  // _viewingRemoteId; the old per-item binds closed over renderSidebar's
  // currentSession/currentRemoteId arguments, which a delegated handler cannot.
  var sidebarListDelegate = $('sidebar-list');
  if (sidebarListDelegate && typeof sidebarListDelegate.addEventListener === 'function') {
    sidebarListDelegate.addEventListener('click', function(e) {
      if (e.target.closest && e.target.closest('.tile-options-btn')) return;
      var item = e.target.closest && e.target.closest('.sidebar-item');
      if (!item || !item.dataset) return;
      var name = item.dataset.session;
      var remoteId = item.dataset.remoteId || '';
      if (name !== _viewingSession || remoteId !== (_viewingRemoteId ?? '')) {
        openSession(name, { remoteId: remoteId });
      }
    });
  }

  on($('back-btn'), 'click', closeSession);

  // View pills — single click activates that view (delegated; pills re-render)
  var viewPills = $('view-pills');
  if (viewPills) {
    viewPills.addEventListener('click', function(e) {
      var pill = e.target.closest && e.target.closest('[data-view]');
      if (pill) switchView(pill.dataset.view);
    });
  }

  // View dropdown — trigger opens/closes, delegated item clicks switch view
  var viewDropdownTrigger = $('view-dropdown-trigger');
  if (viewDropdownTrigger) on(viewDropdownTrigger, 'click', toggleViewDropdown);

  var viewDropdownMenu = $('view-dropdown-menu');
  if (viewDropdownMenu) {
    viewDropdownMenu.addEventListener('click', function(e) {
      var item = e.target.closest('[data-view]');
      if (item) {
        switchView(item.dataset.view);
        return;
      }
      var action = e.target.closest('[data-action]');
      if (action) {
        if (action.dataset.action === 'new-view') {
          showNewViewInput();
        } else if (action.dataset.action === 'manage-view') {
          closeViewDropdown();
          openManageViewPanel();
        } else if (action.dataset.action === 'manage-views') {
          closeViewDropdown();
          openSettings();
          switchSettingsTab('views');
        } else {
          closeViewDropdown();
        }
      }
    });
  }

  // Expanded-header session pills — delegated (pills re-render each poll;
  // the hosts are static, so listeners attach ONCE here — contract #3). The
  // Other Sessions pill lives in its own host outside the scrolling strip.
  function onPillHostClick(e) {
    if (!_epClickMatchesPointer(e)) return;
    if (_epHandleRenameClick(e)) return; // before [data-session]: ✎ carries one too
    var menuPill = e.target.closest && e.target.closest('[data-pill-menu]');
    if (menuPill) {
      _epToggleMenu(menuPill);
      return;
    }
    var sessPill = e.target.closest && e.target.closest('[data-session]');
    if (!sessPill) return;
    if (sessPill.classList && sessPill.classList.contains('nav-pill--current')) return; // current pill is a no-op
    _epCloseMenu();
    var pillRid = sessPill.dataset.remoteId || '';
    if (sessPill.dataset.session !== _viewingSession || pillRid !== (_viewingRemoteId || '')) {
      openSession(sessPill.dataset.session, { remoteId: pillRid });
    }
  }
  var expandedPills = $('expanded-pills');
  if (expandedPills) expandedPills.addEventListener('click', onPillHostClick);
  var expandedPillsOther = $('expanded-pills-other');
  if (expandedPillsOther) expandedPillsOther.addEventListener('click', onPillHostClick);
  var headerRename = $('expanded-header-rename');
  if (headerRename) headerRename.addEventListener('click', onPillHostClick);

  // Expanded-header pill dropdown — delegated: Other Sessions folder rows open
  // their submenu; session items switch session (shared with the submenu)
  var expandedPillMenu = $('expanded-pill-menu');
  if (expandedPillMenu) {
    expandedPillMenu.addEventListener('click', function (e) {
      if (!_epClickMatchesPointer(e)) return;
      var subRow = e.target.closest && e.target.closest('[data-sub-key]');
      if (subRow) {
        _epSubRowClick(subRow.getAttribute('data-sub-key'));
        return;
      }
      _epHandleMenuSessionClick(e);
    });
    expandedPillMenu.addEventListener('pointerover', _epSubRowHover);
    // A fixed submenu must follow its row when the parent menu scrolls
    expandedPillMenu.addEventListener('scroll', _epReanchorSubmenu);
  }
  var expandedPillSubmenu = $('expanded-pill-submenu');
  if (expandedPillSubmenu) {
    expandedPillSubmenu.addEventListener('click', function(e) {
      if (_epClickMatchesPointer(e)) _epHandleMenuSessionClick(e);
    });
    // Pointer reached the open submenu — cancel any pending hover switch
    expandedPillSubmenu.addEventListener('pointerover', _epClearSubmenuTimer);
  }

  // Capture the identity at pointer-down on the static hosts. This guards
  // against a poll-driven DOM replacement/reorder changing the click target.
  [expandedPills, expandedPillsOther, headerRename, expandedPillMenu, expandedPillSubmenu].forEach(function(host) {
    if (!host) return;
    host.addEventListener('pointerdown', _epRecordPointerDown);
    host.addEventListener('pointercancel', function() { _epPointerIdentity = null; });
  });

  // Click-outside closes the expanded-header pill dropdown (and submenu).
  // Escape is handled in handleGlobalKeydown, which owns the whole precedence
  // chain (submenu → menu → terminal) so one Escape never does two things.
  document.addEventListener('click', function (e) {
    if (!_expandedPillMenuFor) return;
    if (e.target.closest && (e.target.closest('#expanded-pill-menu') ||
        e.target.closest('#expanded-pill-submenu') || e.target.closest('[data-pill-menu]'))) return;
    _epCloseMenu();
  });

  // Universal session search — both header containers + shared results menu
  _bindSearchBox('session-search-overview');
  _bindSearchBox('session-search-expanded');
  var searchResultsMenu = $('session-search-results');
  if (searchResultsMenu) {
    searchResultsMenu.addEventListener('click', function (e) {
      // Checkbox: toggle multi-selection, don't open the session
      var cb = e.target.closest && e.target.closest('.session-search-results__cb');
      if (cb) {
        var key = cb.dataset.key;
        if (_searchSelected[key]) delete _searchSelected[key];
        else _searchSelected[key] = true;
        renderSearchResults();
        return;
      }
      // "+ View" chip: bulk-add the selection to that view
      var chip = e.target.closest && e.target.closest('[data-bulk-view]');
      if (chip) {
        var keys = Object.keys(_searchSelected);
        if (keys.length === 0) return;
        var viewName = chip.dataset.bulkView;
        var patch = bulkAddToViewsOp(_serverSettings, [viewName], keys);
        _applyBulkPatch(patch, 'Added ' + keys.length + ' to “' + viewName + '”', function () {
          _searchSelected = {};
          renderSearchResults();
        });
        return;
      }
      // Row body: open the session
      var item = e.target.closest && e.target.closest('[data-session]');
      if (!item) return;
      _searchOpenResult(parseInt(item.dataset.index, 10));
    });
  }
  // Click-outside closes the search (anywhere outside the box + results)
  document.addEventListener('click', function (e) {
    if (!_searchOpenFor) return;
    // Checkbox clicks re-render the results dropdown synchronously (the menu's
    // own click handler runs before this bubble listener), detaching e.target —
    // closest() can then no longer reach the container and the click would be
    // misread as "outside". A detached target can only have come from inside a
    // re-rendered dropdown, so never treat it as outside.
    if (e.target && e.target.isConnected === false) return;
    if (e.target.closest && (e.target.closest('.session-search') || e.target.closest('#session-search-results'))) return;
    closeSearch();
  });

  // Grid select mode + bulk action bar
  on($('select-mode-btn'), 'click', toggleSelectMode);
  on($('bulk-done-btn'), 'click', exitSelectMode);
  on($('bulk-hide-btn'), 'click', _bulkHideSelection);
  var bulkAddViewBtn = $('bulk-add-view-btn');
  if (bulkAddViewBtn) {
    on(bulkAddViewBtn, 'click', function () {
      var menu = $('bulk-view-menu');
      if (!menu) return;
      var isOpen = !menu.classList.contains('hidden');
      if (isOpen) {
        menu.classList.add('hidden');
        bulkAddViewBtn.setAttribute('aria-expanded', 'false');
      } else {
        _renderBulkViewMenu();
        menu.classList.remove('hidden');
        bulkAddViewBtn.setAttribute('aria-expanded', 'true');
      }
    });
  }
  var bulkViewMenu = $('bulk-view-menu');
  if (bulkViewMenu) {
    bulkViewMenu.addEventListener('click', function (e) {
      var item = e.target.closest && e.target.closest('[data-view]');
      if (!item) return;
      bulkViewMenu.classList.add('hidden');
      if (bulkAddViewBtn) bulkAddViewBtn.setAttribute('aria-expanded', 'false');
      _bulkAddSelectionToView(item.dataset.view);
    });
  }

  // Sidebar view dropdown — trigger opens/closes, delegated item clicks switch view
  var sidebarViewTrigger = $('sidebar-view-dropdown-trigger');
  if (sidebarViewTrigger) on(sidebarViewTrigger, 'click', toggleSidebarViewDropdown);

  var sidebarViewMenu = $('sidebar-view-dropdown-menu');
  if (sidebarViewMenu) {
    sidebarViewMenu.addEventListener('click', function(e) {
      var item = e.target.closest('[data-view]');
      if (item) {
        switchView(item.dataset.view);
        // Close sidebar dropdown after selection
        sidebarViewMenu.classList.add('hidden');
        if (sidebarViewTrigger) sidebarViewTrigger.setAttribute('aria-expanded', 'false');
        return;
      }
      var action = e.target.closest('[data-action]');
      if (action) {
        if (action.dataset.action === 'new-view') {
          showSidebarNewViewInput();
        } else if (action.dataset.action === 'manage-view') {
          sidebarViewMenu.classList.add('hidden');
          if (sidebarViewTrigger) sidebarViewTrigger.setAttribute('aria-expanded', 'false');
          openManageViewPanel();
        } else if (action.dataset.action === 'manage-views') {
          sidebarViewMenu.classList.add('hidden');
          if (sidebarViewTrigger) sidebarViewTrigger.setAttribute('aria-expanded', 'false');
          openSettings();
          switchSettingsTab('views');
        } else {
          sidebarViewMenu.classList.add('hidden');
          if (sidebarViewTrigger) sidebarViewTrigger.setAttribute('aria-expanded', 'false');
        }
      }
    });
  }

  // Click-outside closes the header view dropdown
  document.addEventListener('click', function(e) {
    var dropdown = $('view-dropdown-menu');
    if (!dropdown || dropdown.classList.contains('hidden')) return;
    var trigger = $('view-dropdown-trigger');
    if (trigger && trigger.contains(e.target)) return;
    // Don't close if a new-view input was just created (replaceChild removes the click target from DOM)
    if (dropdown.querySelector('.view-dropdown__new-input')) return;
    if (!dropdown.contains(e.target)) closeViewDropdown();
  });

  // Click-outside closes the sidebar view dropdown
  document.addEventListener('click', function(e) {
    var sidebarDropdown = $('sidebar-view-dropdown-menu');
    if (!sidebarDropdown || sidebarDropdown.classList.contains('hidden')) return;
    var sidebarTrigger = $('sidebar-view-dropdown-trigger');
    if (sidebarTrigger && sidebarTrigger.contains(e.target)) return;
    // Don't close if a new-view input was just created (replaceChild removes the click target from DOM)
    if (sidebarDropdown.querySelector('.view-dropdown__new-input')) return;
    if (!sidebarDropdown.contains(e.target)) {
      sidebarDropdown.classList.add('hidden');
      if (sidebarTrigger) sidebarTrigger.setAttribute('aria-expanded', 'false');
    }
  });

  var newSessionBtn = $('new-session-btn');
  if (newSessionBtn) on(newSessionBtn, 'click', function() { showNewSessionInput(newSessionBtn); });
  var newSessionBtnExpanded = $('new-session-btn-expanded');
  if (newSessionBtnExpanded) on(newSessionBtnExpanded, 'click', function() { showNewSessionInput(newSessionBtnExpanded); });
  var sidebarNewSessionBtn = $('sidebar-new-session-btn');
  if (sidebarNewSessionBtn) on(sidebarNewSessionBtn, 'click', function() { showNewSessionInput(sidebarNewSessionBtn); });
  var newSessionFab = $('new-session-fab');
  if (newSessionFab) on(newSessionFab, 'click', showFabSessionInput);
  on($('sidebar-toggle-btn'), 'click', toggleSidebar);
  on($('sidebar-collapse-btn'), 'click', toggleSidebar);
  on($('sidebar-pin-btn'), 'click', toggleSidebarPin);
  bindSidebarClickAway();
  document.addEventListener('keydown', handleGlobalKeydown);
  on($('session-pill'), 'click', openBottomSheet);
  on($('sheet-backdrop'), 'click', closeBottomSheet);

  // Settings dialog bindings
  on($('view-mode-btn'), 'click', cycleViewMode);
  on($('settings-btn'), 'click', openSettings);
  on($('settings-btn-expanded'), 'click', openSettings);
  on($('settings-close-btn'), 'click', closeSettings);
  on($('settings-backdrop'), 'click', closeSettings);
  const settingsDialog = $('settings-dialog');
  if (settingsDialog) {
    settingsDialog.addEventListener('cancel', closeSettings);
    // Click on the ::backdrop area (outside dialog content) dismisses settings
    settingsDialog.addEventListener('click', function(e) {
      if (e.target === settingsDialog) closeSettings();
    });
  }
  document.querySelectorAll('.settings-tab').forEach(function(tab) {
    on(tab, 'click', function() { switchSettingsTab(tab.dataset.tab); });
  });
  initMouseLabUI();

  // Hover preview — delegated on grid container (tiles are re-rendered each poll)
  var gridEl = $('session-grid');
  if (gridEl && !('ontouchstart' in window)) {  // desktop only
    gridEl.addEventListener('mouseenter', function (e) {
      var tile = e.target.closest('.session-tile');
      if (!tile) return;
      if (_previewTimer) { clearTimeout(_previewTimer); _previewTimer = null; }
      var name = tile.dataset.session;
      var rid = tile.dataset.remoteId || '';
      var delay = getDisplaySettings().hoverPreviewDelay;
      if (delay > 0) _previewTimer = setTimeout(function () { showPreview(name, rid); }, delay);
    }, true);  // useCapture: true for delegation with mouseenter

    gridEl.addEventListener('mouseleave', function (e) {
      var tile = e.target.closest('.session-tile');
      if (!tile) return;
      hidePreview();
    }, true);
  }

  // Hover preview — delegated on sidebar list (items are re-rendered each poll)
  var sidebarListEl = $('sidebar-list');
  if (sidebarListEl && !('ontouchstart' in window)) {  // desktop only
    sidebarListEl.addEventListener('mouseenter', function (e) {
      var item = e.target.closest('.sidebar-item');
      if (!item) return;
      if (_previewTimer) { clearTimeout(_previewTimer); _previewTimer = null; }
      var name = item.dataset.session;
      var rid = item.dataset.remoteId || '';
      var delay = getDisplaySettings().hoverPreviewDelay;
      if (delay > 0) _previewTimer = setTimeout(function () { showPreview(name, rid); }, delay);
    }, true);

    sidebarListEl.addEventListener('mouseleave', function (e) {
      var item = e.target.closest('.sidebar-item');
      if (!item) return;
      hidePreview();
    }, true);
  }

  // Display settings — bind change events for immediate apply
  on($('setting-font-size'), 'change', onDisplaySettingChange);
  on($('setting-hover-delay'), 'change', onDisplaySettingChange);
  on($('setting-grid-columns'), 'change', onDisplaySettingChange);
  on($('setting-show-device-badges'), 'change', onDisplaySettingChange);
  on($('setting-show-hover-preview'), 'change', onDisplaySettingChange);
  on($('setting-activity-indicator'), 'change', onDisplaySettingChange);
  on($('setting-view-mode'), 'change', function() {
    var el = $('setting-view-mode');
    if (el) {
      saveGridViewMode(el.value);
      renderGrid(_currentSessions || []);
    }
  });
  on($('setting-auto-views-enabled'), 'change', function() {
    var el = $('setting-auto-views-enabled');
    if (!el) return;
    // The strip and the sidebar read the cached setting, updated once this resolves
    patchServerSetting('autoViewsEnabled', el.checked).then(function() {
      renderExpandedHeaderPills();
      renderSidebar(_currentSessions, _viewingSession, _viewingRemoteId);
    });
    // Re-synthesize immediately so pills/dropdowns reflect the toggle without
    // waiting for the next poll; a disabled active auto-view falls back to 'all'.
    _autoViews = buildAutoViews(_currentSessions || [], Object.assign({}, _serverSettings, { autoViewsEnabled: el.checked }));
    var resolved = _resolveActiveView(_activeView, (_serverSettings && _serverSettings.views) || [], _autoViews);
    if (resolved !== _activeView) switchView(resolved);
    renderViewPills();
  });


  // Sessions settings — bind change events for server-side persistence
  on($('setting-default-session'), 'change', function() {
    var el = $('setting-default-session');
    if (el) patchServerSetting('default_session', el.value);
  });
  on($('setting-sort-order'), 'change', function() {
    var el = $('setting-sort-order');
    if (el) patchServerSetting('sort_order', el.value);
  });
  on($('setting-window-size-largest'), 'change', function() {
    var el = $('setting-window-size-largest');
    if (el) patchServerSetting('window_size_largest', el.checked);
  });
  on($('setting-auto-open'), 'change', function() {
    var el = $('setting-auto-open');
    if (el) patchServerSetting('auto_open_created', el.checked);
  });

  // Notifications settings — bell sound toggle persists to server settings
  on($('setting-bell-sound'), 'change', function() {
    if (_serverSettings) _serverSettings.bellSound = this.checked;
    patchServerSetting('bellSound', this.checked);
  });

  // Notifications settings — permission request button
  on($('notification-request-btn'), 'click', function() {
    if (typeof Notification === 'undefined') return;
    Notification.requestPermission().then(function(permission) {
      _notificationPermission = permission;
      // Update UI state
      const statusEl = $('notification-status-text');
      const reqBtn = $('notification-request-btn');
      if (statusEl && reqBtn) {
        _updateNotificationUI(statusEl, reqBtn, permission);
      }
    }).catch(function(err) {
      console.error('Notification.requestPermission() failed:', err);
    });
  });

  // Commands tab — create template textarea with 500ms debounce
  var _templateDebounceTimer;
  on($('setting-template'), 'input', function() {
    clearTimeout(_templateDebounceTimer);
    var val = this.value;
    _templateDebounceTimer = setTimeout(function() {
      patchServerSetting('new_session_template', val);
    }, 500);
  });

  // Commands tab — create template reset button restores default
  on($('setting-template-reset'), 'click', function() {
    var el = $('setting-template');
    if (el) el.value = NEW_SESSION_DEFAULT_TEMPLATE;
    patchServerSetting('new_session_template', NEW_SESSION_DEFAULT_TEMPLATE);
  });

  // Multi-Device tab — enable/disable toggle
  on($('setting-multi-device-enabled'), 'change', function() {
    var enabled = this.checked;
    _updateMultiDeviceFieldsState(enabled);
    patchServerSetting('multi_device_enabled', enabled);
  });

  // Multi-Device tab — device name with 500ms debounce; updates document.title immediately
  var _deviceNameDebounceTimer;
  on($('setting-device-name'), 'input', function() {
    clearTimeout(_deviceNameDebounceTimer);
    var val = this.value;
    // Update cached setting immediately so updatePageTitle() sees the new value
    if (_serverSettings) _serverSettings.device_name = val;
    updatePageTitle();
    _deviceNameDebounceTimer = setTimeout(function() {
      patchServerSetting('device_name', val);
    }, 500);
  });

  // Multi-Device tab — federation generate key button
  on($('federation-generate-btn'), 'click', function() {
    api('POST', '/api/federation/generate-key')
      .then(function(res) { return res.json(); })
      .then(function(data) {
        var displayEl = $('federation-key-display');
        if (displayEl && data && data.key) {
          displayEl.textContent = data.key;
          displayEl.classList.add('settings-key-display--visible');
        }
        showToast('Federation key generated');
      }).catch(function() {
        showToast('Failed to generate federation key');
      });
  });

  // Multi-Device tab — add remote instance button
  on($('add-remote-instance-btn'), 'click', function() {
    var container = $('setting-remote-instances');
    if (container) {
      container.appendChild(_buildRemoteInstanceRow('', '', ''));
    }
  });

  // Multi-Device tab — delegated remove handler on remote instances container
  var remoteInstancesContainer = $('setting-remote-instances');
  if (remoteInstancesContainer) {
    remoteInstancesContainer.addEventListener('click', function(e) {
      var removeBtn = e.target.closest && e.target.closest('.settings-remote-remove');
      if (!removeBtn) return;
      var row = removeBtn.closest('.settings-remote-row');
      if (row) {
        row.remove();
        _saveRemoteInstances();
      }
    });

    // Delegated input save with debounce for remote instance URL/name fields
    let _remoteDebounceTimer;
    remoteInstancesContainer.addEventListener('input', function(e) {
      var input = e.target.closest && e.target.closest('.settings-remote-url, .settings-remote-name, .settings-remote-key');
      if (!input) return;
      clearTimeout(_remoteDebounceTimer);
      _remoteDebounceTimer = setTimeout(function() {
        _saveRemoteInstances();
      }, 500);
    });
  }

  // Commands tab — delete template textarea with 500ms debounce
  var _deleteTemplateDebounceTimer;
  on($('setting-delete-template'), 'input', function() {
    clearTimeout(_deleteTemplateDebounceTimer);
    var val = this.value;
    _deleteTemplateDebounceTimer = setTimeout(function() {
      patchServerSetting('delete_session_template', val);
    }, 500);
  });

  // Commands tab — delete template reset button restores default
  on($('setting-delete-template-reset'), 'click', function() {
    var el = $('setting-delete-template');
    if (el) el.value = DELETE_SESSION_DEFAULT_TEMPLATE;
    patchServerSetting('delete_session_template', DELETE_SESSION_DEFAULT_TEMPLATE);
  });
}

// ─── Test-only helpers ────────────────────────────────────────────────────────

/** Test-only: set _currentSessions directly. */
function _setCurrentSessions(sessions) {
  _currentSessions = sessions;
}

/** Test-only: set _viewMode directly. */
function _setViewMode(mode) {
  _viewMode = mode;
}

/** Test-only: set _serverSettings directly. */
function _setServerSettings(settings) {
  _serverSettings = settings;
}

/** Test-only: get _serverSettings. */
function _getServerSettings() {
  return _serverSettings;
}

/** Test-only: get _gridViewMode. */
function _getGridViewMode() {
  return _gridViewMode;
}

/** Test-only: set _gridViewMode directly. */
function _setGridViewMode(mode) {
  // 'filtered' was removed in the Views feature — fall back to 'flat'
  if (mode === 'filtered') mode = 'flat';
  _gridViewMode = mode;
}

/** Test-only: set _activeFilterDevice directly. */
function _setActiveFilterDevice(device) {
  _activeFilterDevice = device;
}

/** Test-only: set _autoViews directly. */
function _setAutoViews(autoViews) { _autoViews = autoViews || []; }

/** Test-only: get _autoViews. */
function _getAutoViews() { return _autoViews; }

/** Test-only: get current _activeView value. */
function _getActiveView() { return _activeView; }

/** Test-only: set _activeView directly. */
function _setActiveView(view) { _activeView = view; }

/** Test-only: set _localDeviceId directly. */
function _setLocalDeviceId(id) { _localDeviceId = id; }

// Recalculate fit layout on window resize
window.addEventListener('resize', function() {
  var ds = getDisplaySettings();
  if ((ds.viewMode || 'auto') === 'fit') {
    var grid = document.getElementById('session-grid');
    if (grid) applyFitLayout(grid);
  }
});

// Re-allocate the main-header view pills on resize (rAF-debounced) — the
// auto-view pill subset is width-dependent (A7); the _lastHtml guard makes
// this a no-op when the subset doesn't change.
var _vpResizePending = false;
window.addEventListener('resize', function () {
  if (_vpResizePending || _viewMode === 'fullscreen' || _autoViews.length === 0) return;
  _vpResizePending = true;
  var raf = (typeof requestAnimationFrame === 'function')
    ? requestAnimationFrame
    : function (fn) { return setTimeout(fn, 50); };
  raf(function () {
    _vpResizePending = false;
    renderViewPills();
  });
});

// Re-allocate the expanded-header pill strip on resize (rAF-debounced —
// widths are cached, only the allocation + render re-run)
var _epResizePending = false;
window.addEventListener('resize', function () {
  if (_epResizePending || _viewMode !== 'fullscreen') return;
  _epResizePending = true;
  var raf = (typeof requestAnimationFrame === 'function')
    ? requestAnimationFrame
    : function (fn) { return setTimeout(fn, 50); };
  raf(function () {
    _epResizePending = false;
    // Below 600px the strip is display:none — a menu left open would point at
    // a trigger that is no longer rendered
    if (window.innerWidth && window.innerWidth < 600) _epCloseMenu();
    _syncSidebarPinToWidth();
    renderExpandedHeaderPills();
  });
});

document.addEventListener('DOMContentLoaded', async function() {
  initDeviceId();

  // Load ALL settings (now includes display + sidebar) before first render
  await loadServerSettings();

  // Cache local device_id from /api/instance-info for session key construction
  api('GET', '/api/instance-info').then(function(res) {
    return res.json();
  }).then(function(info) {
    if (info && info.device_id) _localDeviceId = info.device_id;
  }).catch(function() { /* non-critical — local session key falls back to plain name */ });

  var _initDs = getDisplaySettings();
  applyDisplaySettings(_initDs);
  _gridViewMode = loadGridViewMode();

  // Initialize view mode button title
  var vmBtn = document.getElementById('view-mode-btn');
  if (vmBtn) vmBtn.title = 'View: ' + (_initDs.viewMode || 'auto');

  document.addEventListener('keydown', trackInteraction);
  document.addEventListener('click', trackInteraction);
  document.addEventListener('touchstart', trackInteraction);

  restoreState()
    .then(function() {
      startPolling();
      updatePageTitle();
      startHeartbeat();
      bindStaticEventListeners();
      renderViewDropdown();
      // Update sidebar label after restoreState sets _activeView (Issue 7)
      var sidebarLabelEl = $('sidebar-view-label');
      if (sidebarLabelEl) sidebarLabelEl.textContent = _viewDisplayName(_activeView);
    })
    .catch(function(err) {
      console.error('[init] restoreState failed, retrying in 5s:', err);
      setTimeout(function() { startPolling(); }, POLL_MS);
    });
});

// Conditional CommonJS export — must remain at the very bottom of this file.
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    formatTimestamp,
    sessionPriority,
    sortByPriority,
    filterByQuery,
    detectBellTransitions,
    generateDeviceId,
    buildHeartbeatPayload,
    setConnectionStatus,
    pollSessions,
    startPolling,
    escapeHtml,
    buildTileHTML,
    buildSidebarHTML,
    getVisibleSessions,
    renderSidebar,
    initSidebar,
    toggleSidebar,
    bindSidebarClickAway,
    renderGrid,
    renderGroupedGrid,
    renderCwdGroupedGrid,
    requestNotificationPermission,
    handleBellTransitions,
    sendHeartbeat,
    startHeartbeat,
    _resetHeartbeatTimer,
    showToast,
    updatePillBell,
    openSession,
    closeSession,
    reconcileViewingSession,
    readViewingHeaders,
    _findZoomTile,
    _clearZoomTileStyles,
    _setViewingSession,
    _getViewingSession,
    _setLastLocalOpenAt,
    _setLastCommittedNavigation,
    handleGlobalKeydown,
    bindStaticEventListeners,
    openBottomSheet,
    closeBottomSheet,
    renderSheetList,
    updateSessionPill,
    updatePageTitle,
    updateFaviconBadge,
    // ANSI color rendering
    ansiToHtml,
    ansiParamsToStyle,
    ansi256Color,
    // Hover preview popover
    showPreview,
    hidePreview,
    // Settings
    getDisplaySettings,
    applyDisplaySettings,
    loadGridViewMode,
    saveGridViewMode,
    applyFitLayout,
    cycleViewMode,
    onDisplaySettingChange,
    openSettings,
    closeSettings,
    switchSettingsTab,
    // Server settings
    loadServerSettings,
    patchServerSetting,
    // Fetch wrapper
    api,
    // Header + button with inline name input
    _createDeviceSelect,
    _createViewPicker,
    showNewSessionInput,
    showFabSessionInput,
    createNewSession,
    // Rename session
    renameSession,
    _validateSessionNameClient,
    _applyRenameToLocalSettings,
    _openRenameSessionInput,
    _applySessionRename,
    _epSessionPillHTML,
    _epMeasureWidth,
    _epHandleRenameClick,
    _epRecordPointerDown,
    // Kill session
    killSession,
    // Manage View panel
    openManageViewPanel,
    closeManageViewPanel,
    renderManageViewList,
    // Flyout menu
    openFlyoutMenu,
    closeFlyoutMenu,
    // Filter bar
    renderFilterBar,
    // View pills + dropdown
    renderViewPills,
    renderViewDropdown,
    toggleViewDropdown,
    closeViewDropdown,
    showNewViewInput,
    switchView,
    // Sidebar folders + pin
    buildSidebarItems,
    toggleSidebarPin,
    _setSidebarPinned,
    _syncSidebarPinToWidth,
    // Sidebar view dropdown
    renderSidebarViewDropdown,
    toggleSidebarViewDropdown,
    showSidebarNewViewInput,
    // Expanded-header session pills
    buildExpandedPillsModel,
    allocateExpandedPills,
    renderExpandedHeaderPills,
    _epMenuItemHTML,
    _epWidthCacheKey,
    _epMenuSessions,
    _epToggleMenu,
    _epCloseMenu,
    sessionRecency,
    buildStripFolderGroups,
    placeStripCandidates,
    layoutStrip,
    _epSubmenuSessions,
    _epOtherMenuHTML,
    _epOpenSubmenu,
    _epCloseSubmenu,
    _epSubRowClick,
    _epSubRowHover,
    _epFindByAttr,
    _epUniqueSessionCount,
    _epActionIdentity,
    _epRecordPointerDown,
    _epClickMatchesPointer,
    _getExpandedPillMenuFor: function () { return _expandedPillMenuFor; },
    _getExpandedPillSubmenuFor: function () { return _expandedPillSubmenuFor; },
    _setViewingRemoteId,
    // Universal session search
    searchSessions,
    renderSearchResults,
    openSearch,
    closeSearch,
    // Bulk multi-select → add to Views
    bulkAddToViewsOp,
    bulkHideOp,
    toggleSelectMode,
    _activateTile,
    exitSelectMode,
    // Manage Views settings tab
    renderViewsSettingsTab,
    _saveViewsAndRerender,
    // v2 visibility helpers (Phase 1)
    isHidden,
    filterVisible,
    visibleCount,
    // Auto-views (virtual directory views)
    AUTO_VIEW_PREFIX,
    isAutoViewId,
    autoViewKey,
    sessionGroupKey,
    buildAutoViews,
    allocateViewPills,
    _resolveActiveView,
    _viewDisplayName,
    _setAutoViews,
    _setLocalDeviceId,
    _getAutoViews,
    // Operation layer (Phase 2) — pure data ops
    _opAddMembership,
    _opRemoveMembership,
    _opRemoveFromAllViews,
    _opHide,
    _opUnhide,
    _cloneOpState,
    // Operation layer (Phase 2) — user-intent ops
    hideSessionOp,
    unhideSessionOp,
    addSessionToViewOp,
    removeSessionFromViewOp,
    // Federation tiles
    buildStatusTileHTML,
    // Constants
    NEW_SESSION_DEFAULT_TEMPLATE,
    DELETE_SESSION_DEFAULT_TEMPLATE,
    // Test-only helpers
    _setCurrentSessions,
    _setViewMode,
    _setServerSettings,
    _getServerSettings,
    _getGridViewMode,
    _setGridViewMode,
    _setActiveFilterDevice,
    _getActiveView,
    _setActiveView,
  };
}
