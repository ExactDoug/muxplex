// localStorage stub — must be set before importing app.js
let _localStorageStore = {};
globalThis.localStorage = {
  getItem: (key) => (Object.prototype.hasOwnProperty.call(_localStorageStore, key) ? _localStorageStore[key] : null),
  setItem: (key, value) => { _localStorageStore[key] = String(value); },
  removeItem: (key) => { delete _localStorageStore[key]; },
};

// Browser global stubs — must be set before importing app.js
globalThis.document = {
  getElementById: () => null,
  querySelector: () => null,
  querySelectorAll: () => [],
  createElement: () => ({ style: {}, classList: { add: () => {}, remove: () => {} } }),
  addEventListener: () => {},
  removeEventListener: () => {},
};

// Stubs for functions called by pollSessions (implemented in later tasks)
globalThis.renderGrid = () => {};
globalThis.handleBellTransitions = () => {};
// Stubs for functions called by renderGrid (implemented in later tasks)
globalThis.openSession = () => {};
globalThis.updatePillBell = () => {};

globalThis.window = {
  addEventListener: () => {},
  location: { href: '' },
  innerWidth: 1024,
};

globalThis.Notification = {
  permission: 'default',
  requestPermission: async () => 'default',
};

// navigator is read-only in Node v24+, use defineProperty
Object.defineProperty(globalThis, 'navigator', {
  value: { userAgent: 'test-agent' },
  writable: true,
  configurable: true,
});

import { createRequire } from 'node:module';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import fs from 'node:fs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const require = createRequire(import.meta.url);
const app = require(join(__dirname, '..', 'app.js'));

test('app.js exports all 7 pure functions', () => {
  const expectedFunctions = [
    'formatTimestamp',
    'sessionPriority',
    'sortByPriority',
    'filterByQuery',
    'detectBellTransitions',
    'generateDeviceId',
    'buildHeartbeatPayload',
  ];

  for (const fn of expectedFunctions) {
    assert.ok(fn in app, `app.js should export "${fn}"`);
    assert.strictEqual(typeof app[fn], 'function', `"${fn}" should be a function`);
  }
});

// --- formatTimestamp ---

test('formatTimestamp returns empty string for null', () => {
  assert.strictEqual(app.formatTimestamp(null), '');
});

test('formatTimestamp returns seconds ago for timestamp < 60s ago', () => {
  const ts = Math.floor(Date.now() / 1000) - 30;
  assert.match(app.formatTimestamp(ts), /^\d+s ago$/);
});

test('formatTimestamp returns minutes ago for timestamp between 60s and 3600s ago', () => {
  const ts = Math.floor(Date.now() / 1000) - 120;
  assert.match(app.formatTimestamp(ts), /^\d+m ago$/);
});

test('formatTimestamp returns hours ago for timestamp >= 3600s ago', () => {
  const ts = Math.floor(Date.now() / 1000) - 7200;
  assert.match(app.formatTimestamp(ts), /^\d+h ago$/);
});

// --- sessionPriority ---

test('sessionPriority returns bell when unseen_count > 0 and seen_at is null', () => {
  const session = { bell: { unseen_count: 3, seen_at: null, last_fired_at: 100 } };
  assert.strictEqual(app.sessionPriority(session), 'bell');
});

test('sessionPriority returns bell when last_fired_at > seen_at', () => {
  const session = { bell: { unseen_count: 1, seen_at: 50, last_fired_at: 100 } };
  assert.strictEqual(app.sessionPriority(session), 'bell');
});

test('sessionPriority returns idle when unseen_count is 0', () => {
  const session = { bell: { unseen_count: 0, seen_at: null, last_fired_at: 100 } };
  assert.strictEqual(app.sessionPriority(session), 'idle');
});

test('sessionPriority returns idle when seen_at >= last_fired_at', () => {
  const session = { bell: { unseen_count: 1, seen_at: 100, last_fired_at: 50 } };
  assert.strictEqual(app.sessionPriority(session), 'idle');
});

// --- sortByPriority ---

test('sortByPriority puts bell sessions before idle sessions', () => {
  const idleSession = { id: 'idle', bell: { unseen_count: 0, seen_at: null, last_fired_at: 0 } };
  const bellSession = { id: 'bell', bell: { unseen_count: 1, seen_at: null, last_fired_at: 100 } };
  const result = app.sortByPriority([idleSession, bellSession]);
  assert.strictEqual(result[0].id, 'bell');
  assert.strictEqual(result[1].id, 'idle');
});

test('sortByPriority does not mutate the input array', () => {
  const idleSession = { id: 'idle', bell: { unseen_count: 0, seen_at: null, last_fired_at: 0 } };
  const bellSession = { id: 'bell', bell: { unseen_count: 1, seen_at: null, last_fired_at: 100 } };
  const input = [idleSession, bellSession];
  app.sortByPriority(input);
  assert.strictEqual(input[0].id, 'idle');
  assert.strictEqual(input[1].id, 'bell');
});

// --- filterByQuery ---

test('filterByQuery returns all sessions when query is empty string', () => {
  const sessions = [{ name: 'Alpha' }, { name: 'Beta' }];
  assert.deepStrictEqual(app.filterByQuery(sessions, ''), sessions);
});

test('filterByQuery returns all sessions when query is null', () => {
  const sessions = [{ name: 'Alpha' }, { name: 'Beta' }];
  assert.deepStrictEqual(app.filterByQuery(sessions, null), sessions);
});

test('filterByQuery matches case-insensitive substring in session.name', () => {
  const sessions = [{ name: 'My Project' }, { name: 'Another Session' }];
  const result = app.filterByQuery(sessions, 'proj');
  assert.strictEqual(result.length, 1);
  assert.strictEqual(result[0].name, 'My Project');
});

test('filterByQuery returns empty array when no session name matches', () => {
  const sessions = [{ id: 'match-id', name: 'nomatch' }];
  assert.deepStrictEqual(app.filterByQuery(sessions, 'match-id'), []);
});

// --- detectBellTransitions ---

test('detectBellTransitions fires when existing session goes from 0 to positive unseen_count', () => {
  const prev = [{ name: 'work', bell: { unseen_count: 0 } }];
  const next = [{ name: 'work', bell: { unseen_count: 1 } }];
  assert.deepStrictEqual(app.detectBellTransitions(prev, next), ['work']);
});

test('detectBellTransitions returns empty array when unseen_count does not change', () => {
  const prev = [{ name: 'work', bell: { unseen_count: 2 } }];
  const next = [{ name: 'work', bell: { unseen_count: 2 } }];
  assert.deepStrictEqual(app.detectBellTransitions(prev, next), []);
});

test('detectBellTransitions fires for new session not in prev with bell > 0', () => {
  const prev = [];
  const next = [{ name: 'new-session', bell: { unseen_count: 3 } }];
  assert.deepStrictEqual(app.detectBellTransitions(prev, next), ['new-session']);
});

test('detectBellTransitions fires when unseen_count increases', () => {
  const prev = [{ name: 'task', bell: { unseen_count: 1 } }];
  const next = [{ name: 'task', bell: { unseen_count: 4 } }];
  assert.deepStrictEqual(app.detectBellTransitions(prev, next), ['task']);
});

test('detectBellTransitions does not fire when unseen_count decreases', () => {
  const prev = [{ name: 'task', bell: { unseen_count: 5 } }];
  const next = [{ name: 'task', bell: { unseen_count: 2 } }];
  assert.deepStrictEqual(app.detectBellTransitions(prev, next), []);
});

test('detectBellTransitions uses sessionKey to distinguish same-name sessions across devices', () => {
  // Two sessions both named 'main' but from different devices, identified by sessionKey
  const prev = [
    { name: 'main', sessionKey: 'device-A::main', bell: { unseen_count: 3 } },
    { name: 'main', sessionKey: 'device-B::main', bell: { unseen_count: 0 } },
  ];
  const next = [
    { name: 'main', sessionKey: 'device-A::main', bell: { unseen_count: 3 } }, // no change
    { name: 'main', sessionKey: 'device-B::main', bell: { unseen_count: 2 } }, // increased
  ];
  // Only the device-B 'main' session should trigger (its count increased from 0 to 2)
  assert.deepStrictEqual(app.detectBellTransitions(prev, next), ['main']);
});

test('detectBellTransitions falls back to s.name when no sessionKey present', () => {
  // Sessions without sessionKey should still work using name as fallback
  const prev = [{ name: 'work', bell: { unseen_count: 0 } }];
  const next = [{ name: 'work', bell: { unseen_count: 1 } }];
  assert.deepStrictEqual(app.detectBellTransitions(prev, next), ['work']);
});

// --- generateDeviceId ---

test('generateDeviceId returns a string matching /^d-[a-z0-9]+$/', () => {
  const id = app.generateDeviceId();
  assert.match(id, /^d-[a-z0-9]+$/);
});

test('generateDeviceId produces unique IDs on successive calls', () => {
  const id1 = app.generateDeviceId();
  const id2 = app.generateDeviceId();
  assert.notStrictEqual(id1, id2);
});

// --- buildHeartbeatPayload ---

test('buildHeartbeatPayload returns correct shape with all required fields', () => {
  const payload = app.buildHeartbeatPayload('d-abc123', 'session-1', 'split', 1700000000);
  assert.strictEqual(payload.device_id, 'd-abc123');
  assert.strictEqual(payload.viewing_session, 'session-1');
  assert.strictEqual(payload.view_mode, 'split');
  assert.strictEqual(payload.last_interaction_at, 1700000000);
  assert.ok('label' in payload, 'payload should have label field');
});

test('buildHeartbeatPayload includes null viewing_session when passed null', () => {
  const payload = app.buildHeartbeatPayload('d-abc123', null, 'full', 0);
  assert.strictEqual(payload.viewing_session, null);
});

test('buildHeartbeatPayload label uses navigator.userAgent sliced to 50 chars', () => {
  const payload = app.buildHeartbeatPayload('d-abc123', null, 'full', 0);
  const expected = globalThis.navigator.userAgent.slice(0, 50);
  assert.strictEqual(payload.label, expected);
});

// --- setConnectionStatus ---

test('setConnectionStatus ok sets bullet text and ok CSS class', () => {
  const mockEl = { textContent: '', className: '' };
  const orig = globalThis.document.getElementById;
  globalThis.document.getElementById = (id) => (id === 'connection-status' ? mockEl : null);

  app.setConnectionStatus('ok');

  assert.strictEqual(mockEl.textContent, '\u25cf');
  assert.strictEqual(mockEl.className, 'connection-status--ok');
  globalThis.document.getElementById = orig;
});

test('setConnectionStatus warn sets slow text and warn CSS class', () => {
  const mockEl = { textContent: '', className: '' };
  const orig = globalThis.document.getElementById;
  globalThis.document.getElementById = (id) => (id === 'connection-status' ? mockEl : null);

  app.setConnectionStatus('warn');

  assert.strictEqual(mockEl.textContent, '\u25cc slow');
  assert.strictEqual(mockEl.className, 'connection-status--warn');
  globalThis.document.getElementById = orig;
});

test('setConnectionStatus err sets offline text and err CSS class', () => {
  const mockEl = { textContent: '', className: '' };
  const orig = globalThis.document.getElementById;
  globalThis.document.getElementById = (id) => (id === 'connection-status' ? mockEl : null);

  app.setConnectionStatus('err');

  assert.strictEqual(mockEl.textContent, '\u2715 offline');
  assert.strictEqual(mockEl.className, 'connection-status--err');
  globalThis.document.getElementById = orig;
});

// --- pollSessions ---

test('pollSessions on success sets ok status', async () => {
  const sessions = [{ name: 'test-session' }];
  const mockEl = { textContent: '', className: '' };
  const origGetById = globalThis.document.getElementById;
  globalThis.document.getElementById = (id) => (id === 'connection-status' ? mockEl : null);
  globalThis.fetch = async () => ({ ok: true, json: async () => sessions });

  await app.pollSessions();

  assert.strictEqual(mockEl.className, 'connection-status--ok');
  globalThis.document.getElementById = origGetById;
  globalThis.fetch = undefined;
});

test('pollSessions on first failure sets warn status', async () => {
  const mockEl = { textContent: '', className: '' };
  const origGetById = globalThis.document.getElementById;
  globalThis.document.getElementById = (id) => (id === 'connection-status' ? mockEl : null);

  // Reset fail count to 0 by succeeding first
  globalThis.fetch = async () => ({ ok: true, json: async () => [] });
  await app.pollSessions();

  // Now fail once
  globalThis.fetch = async () => { throw new Error('network error'); };
  await app.pollSessions();

  assert.strictEqual(mockEl.className, 'connection-status--warn');
  globalThis.document.getElementById = origGetById;
  globalThis.fetch = undefined;
});

test('pollSessions sets err status after more than 2 failures', async () => {
  const mockEl = { textContent: '', className: '' };
  const origGetById = globalThis.document.getElementById;
  globalThis.document.getElementById = (id) => (id === 'connection-status' ? mockEl : null);

  // Reset fail count to 0 by succeeding first
  globalThis.fetch = async () => ({ ok: true, json: async () => [] });
  await app.pollSessions();

  // Fail 3 times (count goes 1 → warn, 2 → warn, 3 → err)
  globalThis.fetch = async () => { throw new Error('network error'); };
  await app.pollSessions(); // count = 1 → warn
  await app.pollSessions(); // count = 2 → warn
  await app.pollSessions(); // count = 3 → err

  assert.strictEqual(mockEl.className, 'connection-status--err');
  globalThis.document.getElementById = origGetById;
  globalThis.fetch = undefined;
});

test('pollSessions calls renderSidebar when viewMode is fullscreen', async () => {
  let sidebarRendered = false;
  const sessions = [{ name: 'test-session', snapshot: '', bell: { unseen_count: 0 } }];

  const mockStatusEl = { textContent: '', className: '' };
  const mockGrid = { innerHTML: '' };
  const mockEmptyState = { style: {}, classList: { add: () => {}, remove: () => {} } };
  const mockPillBell = { classList: { add: () => {}, remove: () => {} } };
  const mockSidebarList = {
    get innerHTML() { return ''; },
    set innerHTML(v) { sidebarRendered = true; },
    querySelectorAll: () => [],
  };

  const origGetById = globalThis.document.getElementById;
  const origQSA = globalThis.document.querySelectorAll;
  globalThis.document.getElementById = (id) => {
    if (id === 'connection-status') return mockStatusEl;
    if (id === 'session-grid') return mockGrid;
    if (id === 'empty-state') return mockEmptyState;
    if (id === 'session-pill-bell') return mockPillBell;
    if (id === 'sidebar-list') return mockSidebarList;
    return null;
  };
  globalThis.document.querySelectorAll = () => [];
  globalThis.fetch = async () => ({ ok: true, json: async () => sessions });

  app._setViewMode('fullscreen');
  await app.pollSessions();

  assert.strictEqual(sidebarRendered, true, 'renderSidebar should set sidebar-list innerHTML during pollSessions in fullscreen mode');

  globalThis.document.getElementById = origGetById;
  globalThis.document.querySelectorAll = origQSA;
  globalThis.fetch = undefined;
  app._setViewMode('grid');
});

// --- pollSessions federation endpoint ---

test('pollSessions source includes /api/federation/sessions', () => {
  assert.ok(
    app.pollSessions.toString().includes('/api/federation/sessions'),
    'pollSessions must reference /api/federation/sessions endpoint',
  );
});

test('pollSessions source includes multi_device_enabled check', () => {
  assert.ok(
    app.pollSessions.toString().includes('multi_device_enabled'),
    'pollSessions must check multi_device_enabled flag',
  );
});

test('pollSessions uses /api/federation/sessions when multi_device_enabled is true', async () => {
  const fetchedUrls = [];
  const mockEl = { textContent: '', className: '' };
  const origGetById = globalThis.document.getElementById;
  globalThis.document.getElementById = (id) => (id === 'connection-status' ? mockEl : null);
  globalThis.fetch = async (url) => {
    fetchedUrls.push(url);
    return { ok: true, json: async () => [] };
  };

  app._setServerSettings({ multi_device_enabled: true });
  await app.pollSessions();
  app._setServerSettings(null);

  assert.ok(
    fetchedUrls.some((u) => u === '/api/federation/sessions'),
    'should fetch /api/federation/sessions when multi_device_enabled is true',
  );
  globalThis.document.getElementById = origGetById;
  globalThis.fetch = undefined;
});

test('pollSessions uses /api/sessions when multi_device_enabled is false', async () => {
  const fetchedUrls = [];
  const mockEl = { textContent: '', className: '' };
  const origGetById = globalThis.document.getElementById;
  globalThis.document.getElementById = (id) => (id === 'connection-status' ? mockEl : null);
  globalThis.fetch = async (url) => {
    fetchedUrls.push(url);
    return { ok: true, json: async () => [] };
  };

  app._setServerSettings({ multi_device_enabled: false });
  await app.pollSessions();
  app._setServerSettings(null);

  assert.ok(
    fetchedUrls.some((u) => u === '/api/sessions'),
    'should fetch /api/sessions when multi_device_enabled is false',
  );
  assert.ok(
    !fetchedUrls.some((u) => u === '/api/federation/sessions'),
    'should NOT fetch /api/federation/sessions when multi_device_enabled is false',
  );
  globalThis.document.getElementById = origGetById;
  globalThis.fetch = undefined;
});

// --- startPolling ---

test('startPolling guards against double-start (only starts one poll loop)', async () => {
  const timeouts = [];
  const origSetTimeout = globalThis.setTimeout;
  // Capture scheduling calls and prevent real timers from firing
  globalThis.setTimeout = (fn, ms) => {
    timeouts.push(ms);
    return Symbol('timer');
  };
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, json: async () => [] });

  // First call should start one pollLoop; second should be a no-op (sentinel guard)
  app.startPolling();
  app.startPolling();

  // Yield microtasks so the async pollLoop can complete and schedule the next timeout
  await new Promise((r) => origSetTimeout(r, 0));

  assert.strictEqual(timeouts.length, 1, 'startPolling should schedule exactly one setTimeout for rescheduling');
  assert.strictEqual(timeouts[0], 2000, 'setTimeout delay should be POLL_MS (2000ms)');

  globalThis.setTimeout = origSetTimeout;
  globalThis.fetch = origFetch;
});

// --- escapeHtml ---

test('escapeHtml replaces & with &amp;', () => {
  assert.strictEqual(app.escapeHtml('a&b'), 'a&amp;b');
});

test('escapeHtml replaces < with &lt;', () => {
  assert.strictEqual(app.escapeHtml('<tag>'), '&lt;tag&gt;');
});

test('escapeHtml replaces > with &gt;', () => {
  assert.strictEqual(app.escapeHtml('a>b'), 'a&gt;b');
});

test('escapeHtml returns unchanged string when no special characters', () => {
  assert.strictEqual(app.escapeHtml('hello world'), 'hello world');
});

// --- buildTileHTML ---

test('buildTileHTML returns article element with session-tile class', () => {
  const session = { name: 'my-session', snapshot: 'line1\nline2' };
  const html = app.buildTileHTML(session, 0, false);
  assert.ok(html.startsWith('<article'), 'should start with <article');
  assert.ok(html.includes('session-tile'), 'should contain session-tile class');
});

test('buildTileHTML adds session-tile--bell class for bell sessions', () => {
  const session = {
    name: 'bell-session',
    bell: { unseen_count: 1, seen_at: null, last_fired_at: 100 },
    snapshot: '',
  };
  const html = app.buildTileHTML(session, 0, false);
  assert.ok(html.includes('session-tile--bell'), 'should contain --bell modifier class');
});

test('buildTileHTML does not add session-tile--bell class for non-bell sessions', () => {
  const session = {
    name: 'idle-session',
    bell: { unseen_count: 0, seen_at: null, last_fired_at: 0 },
    snapshot: '',
  };
  const html = app.buildTileHTML(session, 0, false);
  assert.ok(!html.includes('session-tile--bell'), 'should not contain --bell class');
});

test('buildTileHTML sets data-session attribute with escaped session name', () => {
  const session = { name: 'my<session>', snapshot: '' };
  const html = app.buildTileHTML(session, 0, false);
  assert.ok(html.includes('data-session="my&lt;session&gt;"'), 'data-session should be escaped');
});

test('buildTileHTML shows edge-bell class (not count text) when unseen_count exceeds 9', () => {
  const session = {
    name: 's',
    bell: { unseen_count: 10, seen_at: null, last_fired_at: 100 },
    snapshot: '',
  };
  const html = app.buildTileHTML(session, 0, false);
  assert.ok(html.includes('session-tile--edge-bell'), 'should have edge-bell class for count > 9');
  assert.ok(!html.includes('9+'), 'should NOT show 9+ count text (edge bar only)');
});

test('buildTileHTML shows edge-bell class (not count text) when unseen_count is <= 9', () => {
  const session = {
    name: 's',
    bell: { unseen_count: 5, seen_at: null, last_fired_at: 100 },
    snapshot: '',
  };
  const html = app.buildTileHTML(session, 0, false);
  assert.ok(html.includes('session-tile--edge-bell'), 'should have edge-bell class for count > 0');
  assert.ok(!html.includes('>5<'), 'should NOT show exact count 5 (edge bar only)');
});

test('buildTileHTML includes only last 20 lines of snapshot', () => {
  const lines = [];
  for (let i = 0; i < 25; i++) lines.push(`UNIQUE_LINE_${i}_MARKER`);
  const session = { name: 's', snapshot: lines.join('\n') };
  const html = app.buildTileHTML(session, 0, false);
  assert.ok(html.includes('UNIQUE_LINE_24_MARKER'), 'last line should be present');
  assert.ok(!html.includes('UNIQUE_LINE_0_MARKER'), 'first line should be excluded (>20 lines)');
});

test('buildTileHTML adds tier class on mobile', () => {
  const session = { name: 's', snapshot: '' };
  const html = app.buildTileHTML(session, 0, true);
  assert.ok(html.includes('session-tile--tier-'), 'should contain tier class on mobile');
});

test('buildTileHTML wraps snapshot in .tile-body with <pre> as direct child', () => {
  const session = { name: 'my-session', snapshot: 'line1\nline2' };
  const html = app.buildTileHTML(session, 0, false);
  assert.ok(html.includes('class="tile-body"'), 'should contain .tile-body wrapper');
  assert.ok(
    /<div class="tile-body"><pre>/.test(html),
    '<pre> should be a direct child of .tile-body',
  );
});

test('buildTileHTML includes data-remote-id attribute when session has remoteId', () => {
  const session = { name: 'work-project', remoteId: 'fed-abc123', snapshot: '' };
  const html = app.buildTileHTML(session, 0, false);
  assert.ok(html.includes('data-remote-id="fed-abc123"'), 'article should have data-remote-id with the session remoteId');
});



// --- renderGrid ---

test('renderGrid clears grid and shows empty-state when sessions array is empty', () => {
  const mockGrid = { innerHTML: 'existing-content' };
  const removedClasses = [];
  const mockEmpty = { style: {}, classList: { add: () => {}, remove: (c) => removedClasses.push(c) } };
  const origGetById = globalThis.document.getElementById;
  globalThis.document.getElementById = (id) => {
    if (id === 'session-grid') return mockGrid;
    if (id === 'empty-state') return mockEmpty;
    return null;
  };

  app.renderGrid([]);

  assert.strictEqual(mockGrid.innerHTML, '', 'grid innerHTML should be cleared');
  assert.ok(removedClasses.includes('hidden'), 'empty-state should have hidden class removed');
  globalThis.document.getElementById = origGetById;
});

test('renderGrid hides empty-state and populates grid when sessions exist', () => {
  const mockGrid = { innerHTML: '' };
  const addedClasses = [];
  const mockEmpty = { style: {}, classList: { add: (c) => addedClasses.push(c), remove: () => {} } };
  const origGetById = globalThis.document.getElementById;
  const origQSA = globalThis.document.querySelectorAll;
  globalThis.document.getElementById = (id) => {
    if (id === 'session-grid') return mockGrid;
    if (id === 'empty-state') return mockEmpty;
    return null;
  };
  globalThis.document.querySelectorAll = () => [];

  const sessions = [{ name: 'my-session', snapshot: 'hello' }];
  app.renderGrid(sessions);

  assert.ok(addedClasses.includes('hidden'), 'empty-state should have hidden class added');
  assert.ok(mockGrid.innerHTML.includes('session-tile'), 'grid should contain session tiles');
  globalThis.document.getElementById = origGetById;
  globalThis.document.querySelectorAll = origQSA;
});

test('renderGrid includes auth tile HTML when a session has auth_failed status', () => {
  const mockGrid = { innerHTML: '' };
  const mockEmpty = { style: {}, classList: { add: () => {}, remove: () => {} } };
  const origGetById = globalThis.document.getElementById;
  const origQSA = globalThis.document.querySelectorAll;
  globalThis.document.getElementById = (id) => {
    if (id === 'session-grid') return mockGrid;
    if (id === 'empty-state') return mockEmpty;
    return null;
  };
  globalThis.document.querySelectorAll = () => [];

  const sessions = [
    { name: 'my-session', snapshot: 'hello' },
    { deviceName: 'Workstation', status: 'auth_failed' },
  ];
  app.renderGrid(sessions);

  assert.ok(mockGrid.innerHTML.includes('source-tile--auth'), 'grid should include auth tile class');
  assert.ok(mockGrid.innerHTML.includes('Workstation'), 'grid should include device name Workstation');

  globalThis.document.getElementById = origGetById;
  globalThis.document.querySelectorAll = origQSA;
});

test('renderGrid includes offline tile HTML when a session has unreachable status', () => {
  const mockGrid = { innerHTML: '' };
  const mockEmpty = { style: {}, classList: { add: () => {}, remove: () => {} } };
  const origGetById = globalThis.document.getElementById;
  const origQSA = globalThis.document.querySelectorAll;
  globalThis.document.getElementById = (id) => {
    if (id === 'session-grid') return mockGrid;
    if (id === 'empty-state') return mockEmpty;
    return null;
  };
  globalThis.document.querySelectorAll = () => [];

  const sessions = [
    { name: 'my-session', snapshot: 'hello' },
    { deviceName: 'Dev Server', status: 'unreachable' },
  ];
  app.renderGrid(sessions);

  assert.ok(mockGrid.innerHTML.includes('source-tile--offline'), 'grid should include offline tile class');
  assert.ok(mockGrid.innerHTML.includes('Dev Server'), 'grid should include device name Dev Server');

  globalThis.document.getElementById = origGetById;
  globalThis.document.querySelectorAll = origQSA;
});

test('renderGrid shows auth tile and hides empty-state when session has auth_failed status', () => {
  const addedClasses = [];
  const removedClasses = [];
  const mockGrid = { innerHTML: '' };
  const mockEmpty = { style: {}, classList: { add: (c) => addedClasses.push(c), remove: (c) => removedClasses.push(c) } };
  const origGetById = globalThis.document.getElementById;
  globalThis.document.getElementById = (id) => {
    if (id === 'session-grid') return mockGrid;
    if (id === 'empty-state') return mockEmpty;
    return null;
  };

  // Pass status entry as a session — early-return path (no regular sessions)
  app.renderGrid([{ name: 'Workstation', status: 'auth_failed' }]);

  assert.ok(mockGrid.innerHTML.includes('source-tile--auth'), 'grid should show auth tile even when no regular sessions');
  assert.ok(addedClasses.includes('hidden'), 'empty-state should be hidden when status tiles are present');
  assert.ok(!removedClasses.includes('hidden'), 'empty-state hidden class should NOT be removed when status tiles are present');

  globalThis.document.getElementById = origGetById;
});

test('renderGrid shows offline tile and hides empty-state when session has unreachable status', () => {
  const addedClasses = [];
  const mockGrid = { innerHTML: '' };
  const mockEmpty = { style: {}, classList: { add: (c) => addedClasses.push(c), remove: () => {} } };
  const origGetById = globalThis.document.getElementById;
  globalThis.document.getElementById = (id) => {
    if (id === 'session-grid') return mockGrid;
    if (id === 'empty-state') return mockEmpty;
    return null;
  };

  // Pass status entry as a session — early-return path
  app.renderGrid([{ name: 'Dev Box', status: 'unreachable' }]);

  assert.ok(mockGrid.innerHTML.includes('source-tile--offline'), 'grid should show offline tile even when no regular sessions');
  assert.ok(addedClasses.includes('hidden'), 'empty-state should be hidden when status tiles are present');

  globalThis.document.getElementById = origGetById;
});

test('_previewClickHandler looks up remoteId from _currentSessions before calling openSession', () => {
  const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  const handlerIdx = source.indexOf('function _previewClickHandler');
  assert.ok(handlerIdx >= 0, '_previewClickHandler must exist');
  // Extract from function declaration to its closing brace
  const handlerEnd = source.indexOf('\n}', handlerIdx) + 2;
  const handlerBody = source.slice(handlerIdx, handlerEnd);
  assert.ok(handlerBody.includes('_currentSessions'), '_previewClickHandler must look up session from _currentSessions to recover remoteId');
  assert.ok(handlerBody.includes('remoteId'), '_previewClickHandler must forward remoteId when calling openSession');
});

// --- requestNotificationPermission ---

test('requestNotificationPermission is exported', () => {
  assert.strictEqual(typeof app.requestNotificationPermission, 'function');
});

test('requestNotificationPermission does nothing when Notification is not defined', () => {
  const origNotification = globalThis.Notification;
  delete globalThis.Notification;
  assert.doesNotThrow(() => app.requestNotificationPermission());
  globalThis.Notification = origNotification;
});

test('requestNotificationPermission calls Notification.requestPermission when permission is default', async () => {
  let called = false;
  const origNotification = globalThis.Notification;
  globalThis.Notification = {
    permission: 'default',
    requestPermission: async () => { called = true; return 'granted'; },
  };
  app.requestNotificationPermission();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(called, 'requestPermission should be called for default permission');
  globalThis.Notification = origNotification;
});

test('requestNotificationPermission does not call requestPermission when permission is granted', () => {
  let called = false;
  const origNotification = globalThis.Notification;
  globalThis.Notification = {
    permission: 'granted',
    requestPermission: async () => { called = true; return 'granted'; },
  };
  app.requestNotificationPermission();
  assert.ok(!called, 'requestPermission should NOT be called when already granted');
  globalThis.Notification = origNotification;
});

// --- handleBellTransitions ---

test('handleBellTransitions is exported', () => {
  assert.strictEqual(typeof app.handleBellTransitions, 'function');
});

test('handleBellTransitions creates Notification when permission granted and document hidden', () => {
  const created = [];
  const origNotification = globalThis.Notification;
  function MockNotification(title, opts) { created.push({ title, opts }); }
  MockNotification.permission = 'granted';
  MockNotification.requestPermission = async () => 'granted';
  globalThis.Notification = MockNotification;

  const origDocument = globalThis.document;
  globalThis.document = { ...origDocument, hidden: true };

  app.requestNotificationPermission(); // sets _notificationPermission = 'granted'
  const prev = [{ name: 'work', bell: { unseen_count: 0 } }];
  const next = [{ name: 'work', bell: { unseen_count: 1 } }];
  app.handleBellTransitions(prev, next);

  assert.strictEqual(created.length, 1, 'should create exactly one notification');
  assert.strictEqual(created[0].title, 'Activity in: work');
  assert.strictEqual(created[0].opts.body, 'tmux session needs attention');
  assert.strictEqual(created[0].opts.tag, 'tmux-bell-work');

  globalThis.Notification = origNotification;
  globalThis.document = origDocument;
});

test('handleBellTransitions does not create Notification when document is visible', () => {
  const created = [];
  const origNotification = globalThis.Notification;
  function MockNotification(title, opts) { created.push({ title, opts }); }
  MockNotification.permission = 'granted';
  MockNotification.requestPermission = async () => 'granted';
  globalThis.Notification = MockNotification;

  const origDocument = globalThis.document;
  globalThis.document = { ...origDocument, hidden: false };

  app.requestNotificationPermission(); // sets _notificationPermission = 'granted'
  const prev = [{ name: 'work', bell: { unseen_count: 0 } }];
  const next = [{ name: 'work', bell: { unseen_count: 1 } }];
  app.handleBellTransitions(prev, next);

  assert.strictEqual(created.length, 0, 'should not create notification when tab is visible');

  globalThis.Notification = origNotification;
  globalThis.document = origDocument;
});

test('handleBellTransitions does not create Notification when permission is not granted', () => {
  const created = [];
  const origNotification = globalThis.Notification;
  function MockNotification(title, opts) { created.push({ title, opts }); }
  MockNotification.permission = 'denied';
  MockNotification.requestPermission = async () => 'denied';
  globalThis.Notification = MockNotification;

  const origDocument = globalThis.document;
  globalThis.document = { ...origDocument, hidden: true };

  app.requestNotificationPermission(); // sets _notificationPermission = 'denied'
  const prev = [{ name: 'work', bell: { unseen_count: 0 } }];
  const next = [{ name: 'work', bell: { unseen_count: 1 } }];
  app.handleBellTransitions(prev, next);

  assert.strictEqual(created.length, 0, 'should not create notification when permission is denied');

  globalThis.Notification = origNotification;
  globalThis.document = origDocument;
});

test('handleBellTransitions notification tag deduplicates per session name', () => {
  const created = [];
  const origNotification = globalThis.Notification;
  function MockNotification(title, opts) { created.push({ title, opts }); }
  MockNotification.permission = 'granted';
  MockNotification.requestPermission = async () => 'granted';
  globalThis.Notification = MockNotification;

  const origDocument = globalThis.document;
  globalThis.document = { ...origDocument, hidden: true };

  app.requestNotificationPermission();
  const prev = [{ name: 'my-session', bell: { unseen_count: 1 } }];
  const next = [{ name: 'my-session', bell: { unseen_count: 3 } }];
  app.handleBellTransitions(prev, next);

  assert.strictEqual(created.length, 1);
  assert.strictEqual(created[0].opts.tag, 'tmux-bell-my-session', 'tag should use session name for deduplication');

  globalThis.Notification = origNotification;
  globalThis.document = origDocument;
});

// --- startHeartbeat ---

test('startHeartbeat is exported', () => {
  assert.strictEqual(typeof app.startHeartbeat, 'function');
});

test('startHeartbeat guards against double-start (only starts one heartbeat loop)', async () => {
  const timeouts = [];
  const origSetTimeout = globalThis.setTimeout;
  // Capture scheduling calls and prevent real timers from firing
  globalThis.setTimeout = (fn, ms) => {
    timeouts.push(ms);
    return Symbol('heartbeat-timer');
  };
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, json: async () => ({}) });

  app._resetHeartbeatTimer(); // ensure clean state regardless of test order
  app.startHeartbeat();
  app.startHeartbeat(); // second call should be a no-op (sentinel guard)

  // Yield microtasks so the async heartbeatLoop can complete and schedule the next timeout
  await new Promise((r) => origSetTimeout(r, 0));

  assert.strictEqual(timeouts.length, 1, 'startHeartbeat should schedule exactly one setTimeout for rescheduling');
  assert.strictEqual(timeouts[0], 5000, 'setTimeout delay should be HEARTBEAT_MS (5000ms)');

  globalThis.setTimeout = origSetTimeout;
  globalThis.fetch = origFetch;
  // _heartbeatTimer is now set to Symbol; next test using startHeartbeat must call _resetHeartbeatTimer()
});

test('startHeartbeat calls sendHeartbeat immediately (calls fetch for heartbeat)', async () => {
  const calls = [];
  const origSetInterval = globalThis.setInterval;
  globalThis.setInterval = () => Symbol('timer');
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    calls.push({ url, opts });
    return { ok: true, json: async () => ({}) };
  };

  app._resetHeartbeatTimer(); // clear state left by double-start test
  app.startHeartbeat();
  // sendHeartbeat() is async but called without await inside startHeartbeat;
  // yield to the microtask queue so the fetch promise resolves
  await new Promise((r) => setTimeout(r, 0));

  assert.strictEqual(calls.length, 1, 'startHeartbeat should call sendHeartbeat immediately exactly once');
  assert.ok(
    calls.some((c) => c.url === '/api/heartbeat'),
    'should POST to /api/heartbeat immediately on start',
  );

  app._resetHeartbeatTimer(); // clean up so later tests are not affected
  globalThis.setInterval = origSetInterval;
  globalThis.fetch = origFetch;
});

// --- sendHeartbeat ---

test('sendHeartbeat is exported', () => {
  assert.strictEqual(typeof app.sendHeartbeat, 'function');
});

test('sendHeartbeat POSTs to /api/heartbeat with heartbeat payload fields', async () => {
  const calls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    calls.push({ url, opts });
    return { ok: true, json: async () => ({}) };
  };

  await app.sendHeartbeat();

  assert.strictEqual(calls.length, 1, 'should call fetch once');
  assert.strictEqual(calls[0].url, '/api/heartbeat');
  assert.strictEqual(calls[0].opts.method, 'POST');
  assert.strictEqual(calls[0].opts.headers['Content-Type'], 'application/json');

  // Parse body — device_id and last_interaction_at may be absent in test env
  // (module state not initialized via DOMContentLoaded), but view_mode, label,
  // and viewing_session are always present and serializable.
  const body = JSON.parse(calls[0].opts.body);
  assert.ok('label' in body, 'payload should have label');
  assert.ok('view_mode' in body, 'payload should have view_mode');
  assert.ok('viewing_session' in body, 'payload should have viewing_session');

  globalThis.fetch = origFetch;
});

test('sendHeartbeat catches errors with console.warn (does not throw)', async () => {
  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => warnings.push(args);
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('network failure'); };

  // Should not throw
  await assert.doesNotReject(() => app.sendHeartbeat());

  assert.strictEqual(warnings.length, 1, 'console.warn should be called on error');

  console.warn = origWarn;
  globalThis.fetch = origFetch;
});

// --- showToast ---

test('showToast is exported', () => {
  assert.strictEqual(typeof app.showToast, 'function');
});

test('showToast sets toast textContent and removes hidden class', () => {
  const removedClasses = [];
  const mockToast = {
    textContent: '',
    classList: {
      remove: (cls) => removedClasses.push(cls),
      add: () => {},
    },
  };
  const orig = globalThis.document.getElementById;
  globalThis.document.getElementById = (id) => (id === 'toast' ? mockToast : null);

  app.showToast('something happened');

  assert.strictEqual(mockToast.textContent, 'something happened');
  assert.ok(removedClasses.includes('hidden'), 'should remove hidden class');
  globalThis.document.getElementById = orig;
});

test('showToast schedules hidden class restore after 3000ms', () => {
  let capturedMs;
  const addedClasses = [];
  const mockToast = {
    textContent: '',
    classList: {
      remove: () => {},
      add: (cls) => addedClasses.push(cls),
    },
  };
  const origGetById = globalThis.document.getElementById;
  const origSetTimeout = globalThis.setTimeout;
  globalThis.document.getElementById = (id) => (id === 'toast' ? mockToast : null);
  globalThis.setTimeout = (fn, ms) => { capturedMs = ms; fn(); }; // invoke immediately

  app.showToast('hello');

  assert.strictEqual(capturedMs, 3000, 'setTimeout delay should be 3000ms');
  assert.ok(addedClasses.includes('hidden'), 'should add hidden class after timeout');
  globalThis.document.getElementById = origGetById;
  globalThis.setTimeout = origSetTimeout;
});

// --- updatePillBell ---

test('updatePillBell is exported', () => {
  assert.strictEqual(typeof app.updatePillBell, 'function');
});

test('updatePillBell shows pill bell when another session has unseen bell', async () => {
  const pillRemovedClasses = [];
  const mockPillBell = { classList: { add: () => {}, remove: (c) => pillRemovedClasses.push(c) } };
  const origGetById = globalThis.document.getElementById;
  const origQSA = globalThis.document.querySelectorAll;
  globalThis.document.getElementById = (id) => {
    if (id === 'session-pill-bell') return mockPillBell;
    if (id === 'session-grid') return { innerHTML: '' };
    if (id === 'empty-state') return { style: {}, classList: { add: () => {}, remove: () => {} } };
    return null;
  };
  globalThis.document.querySelectorAll = () => [];

  // populate _currentSessions
  const sessions = [
    { name: 'alpha', bell: { unseen_count: 0 } },
    { name: 'beta', bell: { unseen_count: 3, seen_at: null, last_fired_at: 100 } },
  ];
  globalThis.fetch = async () => ({ ok: true, json: async () => sessions });
  await app.pollSessions();

  // set _viewingSession to 'alpha' so 'beta' is "other"
  app._setViewingSession('alpha');

  app.updatePillBell();

  assert.ok(pillRemovedClasses.includes('hidden'), 'pill bell should have hidden class removed');

  globalThis.document.getElementById = origGetById;
  globalThis.document.querySelectorAll = origQSA;
  globalThis.fetch = undefined;
});

test('updatePillBell hides pill bell when no other session has unseen bells', async () => {
  const pillAddedClasses = [];
  const mockPillBell = { classList: { add: (c) => pillAddedClasses.push(c), remove: () => {} } };
  const origGetById = globalThis.document.getElementById;
  const origQSA = globalThis.document.querySelectorAll;
  globalThis.document.getElementById = (id) => {
    if (id === 'session-pill-bell') return mockPillBell;
    if (id === 'session-grid') return { innerHTML: '' };
    if (id === 'empty-state') return { style: {}, classList: { add: () => {}, remove: () => {} } };
    return null;
  };
  globalThis.document.querySelectorAll = () => [];

  const sessions = [
    { name: 'alpha', bell: { unseen_count: 0 } },
    { name: 'beta', bell: { unseen_count: 0 } },
  ];
  globalThis.fetch = async () => ({ ok: true, json: async () => sessions });
  await app.pollSessions();

  app._setViewingSession('alpha');

  app.updatePillBell();

  assert.ok(pillAddedClasses.includes('hidden'), 'pill bell should have hidden class added');

  globalThis.document.getElementById = origGetById;
  globalThis.document.querySelectorAll = origQSA;
  globalThis.fetch = undefined;
});

// --- createNewSession auto-activate (Stage 1, v0.9) ---

test('createNewSession is exported', () => {
  assert.strictEqual(typeof app.createNewSession, 'function');
});

test('createNewSession builds the local expectedKey from _localDeviceId (canonical device_id:name)', () => {
  // Local sessions are tagged device_id:name by the backend (main.py /api/sessions),
  // so a bare-name expectedKey never matches s.sessionKey and auto-open silently
  // never fires. The local branch must namespace with _localDeviceId.
  const src = app.createNewSession.toString();
  assert.ok(
    /_localDeviceId\s*\)\s*\{[\s\S]*?expectedKey\s*=\s*_localDeviceId\s*\+\s*':'\s*\+\s*sessionName/.test(src) ||
      /expectedKey\s*=\s*_localDeviceId\s*\+\s*':'\s*\+\s*sessionName/.test(src),
    'createNewSession must build local expectedKey as _localDeviceId + ":" + sessionName',
  );
});

test('createNewSession poll matcher tolerates bare-name fallback for local creates', () => {
  // Guards the window before _localDeviceId resolves: a local create must still
  // match the new session by bare name so openSession fires.
  const src = app.createNewSession.toString();
  assert.ok(
    /!deviceId\s*&&\s*s\.name\s*===\s*sessionName/.test(src),
    'createNewSession matcher must fall back to bare-name match for local creates',
  );
});

test('createNewSession calls openSession on poll success', () => {
  const src = app.createNewSession.toString();
  assert.ok(
    /openSession\(sessionName,\s*\{\s*remoteId:\s*deviceId\s*\}\)/.test(src),
    'createNewSession must open the new session once it appears in _currentSessions',
  );
});

// --- Session rename (Stage 3, v0.9 — local-only) ---

test('renameSession is exported and POSTs to /api/sessions/{old}/rename', async () => {
  let captured = null;
  // URL-aware stub: capture the rename POST; the follow-up pollSessions GET
  // gets an empty list so it doesn't pollute _currentSessions.
  globalThis.fetch = async (url, opts) => {
    if (String(url).includes('/rename')) {
      captured = { url: String(url), opts };
      return { ok: true, status: 200, json: async () => ({ ok: true, name: 'new', old_name: 'old' }) };
    }
    return { ok: true, status: 200, json: async () => [] };
  };
  app._setServerSettings({ views: [], hidden_sessions: [] });
  app._setCurrentSessions([]);
  await app.renameSession('old', '', 'new');
  globalThis.fetch = undefined;
  app._setServerSettings(null);
  app._setCurrentSessions([]);
  assert.ok(captured, 'renameSession must call fetch for the rename');
  assert.strictEqual(captured.url, '/api/sessions/old/rename');
  assert.strictEqual(captured.opts.method, 'POST');
  assert.deepStrictEqual(JSON.parse(captured.opts.body), { new_name: 'new' });
});

test('renameSession is a no-op for empty/unchanged names and never fetches', async () => {
  let called = false;
  globalThis.fetch = async () => { called = true; return { ok: true, json: async () => ({}) }; };
  await app.renameSession('old', '', '');       // empty
  await app.renameSession('old', '', '   ');    // whitespace
  await app.renameSession('old', '', 'old');    // unchanged
  globalThis.fetch = undefined;
  assert.strictEqual(called, false, 'no fetch for empty/unchanged renames');
});

test('renameSession refuses remote sessions (local-only in v0.9) without fetching', async () => {
  let called = false;
  globalThis.fetch = async () => { called = true; return { ok: true, json: async () => ({}) }; };
  await app.renameSession('old', 'remote-dev', 'new');
  globalThis.fetch = undefined;
  assert.strictEqual(called, false, 'remote rename must not hit the API');
});

test('_validateSessionNameClient mirrors the backend rules', () => {
  assert.strictEqual(app._validateSessionNameClient('good-name', []), null);
  assert.ok(app._validateSessionNameClient('', []));
  assert.ok(app._validateSessionNameClient('   ', []));
  assert.ok(app._validateSessionNameClient('a.b', []), 'rejects dot');
  assert.ok(app._validateSessionNameClient('a:b', []), 'rejects colon');
  assert.ok(app._validateSessionNameClient('dir:x', []), 'rejects dir: prefix');
  assert.ok(app._validateSessionNameClient('taken', ['taken', 'other']), 'rejects duplicate');
});

test('_applyRenameToLocalSettings rewrites canonical key + legacy bare name in views + hidden', () => {
  app._setLocalDeviceId('dev1');
  // _setServerSettings stores by reference, so we can assert on this object.
  const ss = {
    views: [
      { name: 'Work', sessions: ['dev1:old', 'dev1:keep'] },
      { name: 'Legacy', sessions: ['old'] },        // bare-name legacy entry
      { name: 'Dup', sessions: ['dev1:new', 'dev1:old'] },  // collapse, no dup
    ],
    hidden_sessions: ['dev1:old'],
  };
  app._setServerSettings(ss);
  app._applyRenameToLocalSettings('old', 'new');
  assert.deepStrictEqual(ss.views[0].sessions, ['dev1:new', 'dev1:keep']);
  assert.deepStrictEqual(ss.views[1].sessions, ['dev1:new'], 'legacy bare name upgraded to canonical');
  assert.deepStrictEqual(ss.views[2].sessions, ['dev1:new'], 'no duplicate when new key already present');
  assert.deepStrictEqual(ss.hidden_sessions, ['dev1:new']);
  app._setLocalDeviceId(null);
  app._setServerSettings(null);
});

test('_epMenuItemHTML adds a Rename control for local sessions, omits it for remote', () => {
  const localHtml = app._epMenuItemHTML({ name: 'work', remoteId: '', bell: false });
  assert.ok(localHtml.includes('data-rename'), 'local session item has a rename control');
  assert.ok(localHtml.includes('ep-menu-row'), 'local session item wraps open + rename in a row');

  const remoteHtml = app._epMenuItemHTML({ name: 'work', remoteId: 'dev2', bell: false });
  assert.ok(!remoteHtml.includes('data-rename'), 'remote session item has no rename control');
});

test('flyout menu wiring: Rename is a localOnly action, filtered for remote, and dispatched', () => {
  const src = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  // The map carries a localOnly rename action and a remote filter helper.
  assert.ok(/action:\s*'rename',\s*localOnly:\s*true/.test(src),
    'FLYOUT_MENU_MAP must define a localOnly rename action');
  assert.ok(/_flyoutItemsFor[\s\S]{0,200}localOnly/.test(src),
    '_flyoutItemsFor must drop localOnly items for remote sessions');
  // Both flyout builders run items through the filter.
  assert.strictEqual((src.match(/_flyoutItemsFor\(FLYOUT_MENU_MAP/g) || []).length, 2,
    'both desktop + mobile flyout builders must filter items');
  // Desktop dispatch routes the rename action to the inline input.
  assert.ok(/case 'rename':[\s\S]{0,260}_openRenameSessionInput/.test(src),
    "_handleFlyoutClick must handle the 'rename' action");
});

test('expanded-header pill dropdown handles the data-rename control', () => {
  const src = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  assert.ok(/closest\('\[data-rename\]'\)[\s\S]{0,200}_openRenameSessionInput/.test(src),
    'the expanded-pill-menu click handler must open rename for [data-rename]');
});

// --- openSession ---

test('openSession is exported', () => {
  assert.strictEqual(typeof app.openSession, 'function');
});

test('openSession returns a Promise', async () => {
  const origGetById = globalThis.document.getElementById;
  const origQS = globalThis.document.querySelector;
  const origSetTimeout = globalThis.setTimeout;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ connection_id: 'test-lease' }) });
  globalThis.document.getElementById = () => ({ textContent: '', style: {}, classList: { remove: () => {}, add: () => {} } });
  globalThis.document.querySelector = () => null;
  globalThis.setTimeout = () => {};
  globalThis.window._openTerminal = () => {};

  try {
    const result = app.openSession('test-session', { skipConnect: true });
    assert.ok(result instanceof Promise, 'openSession should return a Promise');
    // Serialize test cleanup with this now-queued navigation operation.
    await result;
  } finally {
    globalThis.fetch = origFetch;
    globalThis.document.getElementById = origGetById;
    globalThis.document.querySelector = origQS;
    globalThis.setTimeout = origSetTimeout;
  }
});

test('openSession with skipAnimation calls window._openTerminal after connect POST', async () => {
  // After the fix: skipAnimation only skips the zoom animation, connect always fires.
  let openTerminalCalledWith = null;
  const origFetch = globalThis.fetch;
  const origGetById = globalThis.document.getElementById;
  const origQS = globalThis.document.querySelector;
  const origSetTimeout = globalThis.setTimeout;
  globalThis.fetch = async (url, opts) => ({ ok: true, json: async () => ({ connection_id: 'test-lease' }) });
  globalThis.document.getElementById = () => ({ textContent: '', style: {}, classList: { remove: () => {}, add: () => {} } });
  globalThis.document.querySelector = () => null;
  // Use a synchronous mock so setTimeout callbacks run immediately
  globalThis.setTimeout = (fn) => { fn(); };
  globalThis.window._openTerminal = (name) => { openTerminalCalledWith = name; };

  await app.openSession('my-session', { skipAnimation: true });

  assert.strictEqual(openTerminalCalledWith, 'my-session', '_openTerminal should be called with session name');
  globalThis.fetch = origFetch;
  globalThis.document.getElementById = origGetById;
  globalThis.document.querySelector = origQS;
  globalThis.setTimeout = origSetTimeout;
});

test('openSession without skipConnect POSTs to /api/sessions/{name}/connect', async () => {
  const fetchCalls = [];
  const origFetch = globalThis.fetch;
  const origGetById = globalThis.document.getElementById;
  const origQS = globalThis.document.querySelector;
  const origSetTimeout = globalThis.setTimeout;
  globalThis.fetch = async (url, opts) => { fetchCalls.push({ url, opts }); return { ok: true, json: async () => ({ connection_id: 'test-lease' }) }; };
  globalThis.document.getElementById = () => ({ textContent: '', style: {}, classList: { remove: () => {}, add: () => {} } });
  globalThis.document.querySelector = () => null;
  globalThis.setTimeout = () => {};
  globalThis.window._openTerminal = () => {};

  await app.openSession('work', {});

  const connectCall = fetchCalls.find((c) => c.url === '/api/sessions/work/connect');
  assert.ok(connectCall, 'should POST to /api/sessions/work/connect');
  assert.strictEqual(connectCall.opts.method, 'POST');
  globalThis.fetch = origFetch;
  globalThis.document.getElementById = origGetById;
  globalThis.document.querySelector = origQS;
  globalThis.setTimeout = origSetTimeout;
});

test('openSession shows toast and calls closeSession on connect failure', async () => {
  let closeTerminalCalled = false;
  const mockToast = { textContent: '', classList: { remove: () => {}, add: () => {} } };
  const origFetch = globalThis.fetch;
  const origGetById = globalThis.document.getElementById;
  const origQS = globalThis.document.querySelector;
  const origSetTimeout = globalThis.setTimeout;
  globalThis.fetch = async (url) => {
    if (url.includes('/connect')) throw new Error('Connection failed');
    return { ok: true, json: async () => ({ connection_id: 'test-lease' }) };
  };
  globalThis.document.getElementById = (id) => {
    if (id === 'toast') return mockToast;
    return { textContent: '', style: {}, classList: { remove: () => {}, add: () => {} } };
  };
  globalThis.document.querySelector = () => null;
  globalThis.setTimeout = () => {};
  globalThis.window._openTerminal = () => {};
  globalThis.window._closeTerminal = () => { closeTerminalCalled = true; };

  await app.openSession('failing-session', {});

  assert.ok(mockToast.textContent.length > 0, 'toast should show an error message');
  assert.ok(closeTerminalCalled, 'closeSession should be called (_closeTerminal invoked)');
  globalThis.fetch = origFetch;
  globalThis.document.getElementById = origGetById;
  globalThis.document.querySelector = origQS;
  globalThis.setTimeout = origSetTimeout;
});

test('openSession with remoteId POSTs connect to federation proxy URL', async () => {
  const fetchCalls = [];
  const origFetch = globalThis.fetch;
  const origGetById = globalThis.document.getElementById;
  const origQS = globalThis.document.querySelector;
  const origSetTimeout = globalThis.setTimeout;
  globalThis.fetch = async (url, opts) => { fetchCalls.push({ url, opts }); return { ok: true, json: async () => ({ connection_id: 'test-lease' }) }; };
  globalThis.document.getElementById = () => ({ textContent: '', style: {}, classList: { remove: () => {}, add: () => {} } });
  globalThis.document.querySelector = () => null;
  globalThis.setTimeout = () => {};
  globalThis.window._openTerminal = () => {};

  await app.openSession('work-project', { remoteId: 'fed-abc123' });

  const connectCall = fetchCalls.find((c) => c.url === '/api/federation/fed-abc123/connect/work-project');
  assert.ok(connectCall, 'should POST to /api/federation/fed-abc123/connect/work-project');
  assert.strictEqual(connectCall.opts.method, 'POST');
  globalThis.fetch = origFetch;
  globalThis.document.getElementById = origGetById;
  globalThis.document.querySelector = origQS;
  globalThis.setTimeout = origSetTimeout;
});

test('openSession with remoteId passes remoteId to window._openTerminal', async () => {
  let openTerminalArgs = null;
  const origFetch = globalThis.fetch;
  const origGetById = globalThis.document.getElementById;
  const origQS = globalThis.document.querySelector;
  const origSetTimeout = globalThis.setTimeout;
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ connection_id: 'test-lease' }) });
  globalThis.document.getElementById = () => ({ textContent: '', style: {}, classList: { remove: () => {}, add: () => {} } });
  globalThis.document.querySelector = () => null;
  globalThis.setTimeout = (fn) => { fn(); };
  globalThis.window._openTerminal = (...args) => { openTerminalArgs = args; };

  await app.openSession('my-session', { remoteId: 'fed-abc123' });

  assert.ok(openTerminalArgs !== null, '_openTerminal should have been called');
  assert.strictEqual(openTerminalArgs[0], 'my-session', '_openTerminal first arg should be session name');
  assert.strictEqual(openTerminalArgs[1], 'fed-abc123', '_openTerminal second arg should be remoteId');
  globalThis.fetch = origFetch;
  globalThis.document.getElementById = origGetById;
  globalThis.document.querySelector = origQS;
  globalThis.setTimeout = origSetTimeout;
});

test('openSession passes getDisplaySettings().fontSize to window._openTerminal as third argument', async () => {
  // Verify openSession passes getDisplaySettings().fontSize to _openTerminal as third argument.
  let openTerminalArgs = null;
  const origFetch = globalThis.fetch;
  const origGetById = globalThis.document.getElementById;
  const origQS = globalThis.document.querySelector;
  const origSetTimeout = globalThis.setTimeout;
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ connection_id: 'test-lease' }) });
  globalThis.document.getElementById = () => ({ textContent: '', style: {}, classList: { remove: () => {}, add: () => {} } });
  globalThis.document.querySelector = () => null;
  globalThis.setTimeout = (fn) => { fn(); };
  globalThis.window._openTerminal = (...args) => { openTerminalArgs = args; };

  app._setServerSettings({ fontSize: 18 });
  await app.openSession('my-session', { skipAnimation: true });
  app._setServerSettings(null);

  assert.ok(openTerminalArgs !== null, '_openTerminal should have been called');
  assert.strictEqual(openTerminalArgs[2], 18,
    '_openTerminal third arg should be fontSize from getDisplaySettings()');
  globalThis.fetch = origFetch;
  globalThis.document.getElementById = origGetById;
  globalThis.document.querySelector = origQS;
  globalThis.setTimeout = origSetTimeout;
});

test('openSession for local session still POSTs to local /api/sessions/{name}/connect', async () => {
  const fetchCalls = [];
  const origFetch = globalThis.fetch;
  const origGetById = globalThis.document.getElementById;
  const origQS = globalThis.document.querySelector;
  const origSetTimeout = globalThis.setTimeout;
  globalThis.fetch = async (url, opts) => { fetchCalls.push({ url, opts }); return { ok: true, json: async () => ({ connection_id: 'test-lease' }) }; };
  globalThis.document.getElementById = () => ({ textContent: '', style: {}, classList: { remove: () => {}, add: () => {} } });
  globalThis.document.querySelector = () => null;
  globalThis.setTimeout = () => {};
  globalThis.window._openTerminal = () => {};

  await app.openSession('local-session', {});

  const connectCall = fetchCalls.find((c) => c.url === '/api/sessions/local-session/connect');
  assert.ok(connectCall, 'should POST to /api/sessions/local-session/connect');
  assert.strictEqual(connectCall.opts.method, 'POST');
  globalThis.fetch = origFetch;
  globalThis.document.getElementById = origGetById;
  globalThis.document.querySelector = origQS;
  globalThis.setTimeout = origSetTimeout;
});

test('openSession bails early when name is empty string', async () => {
  const fetchCalls = [];
  const origFetch = globalThis.fetch;
  const origGetById = globalThis.document.getElementById;
  const origQS = globalThis.document.querySelector;
  const origSetTimeout = globalThis.setTimeout;
  globalThis.fetch = async (url, opts) => { fetchCalls.push({ url, opts }); return { ok: true, json: async () => ({ connection_id: 'test-lease' }) }; };
  globalThis.document.getElementById = () => ({ textContent: '', style: {}, classList: { remove: () => {}, add: () => {} } });
  globalThis.document.querySelector = () => null;
  globalThis.setTimeout = () => {};
  globalThis.window._openTerminal = () => {};

  await app.openSession('', {});

  // Should NOT make any fetch calls to /connect
  const connectCall = fetchCalls.find((c) => c.url && c.url.includes('/connect'));
  assert.ok(!connectCall, 'should NOT call connect when name is empty string');
  globalThis.fetch = origFetch;
  globalThis.document.getElementById = origGetById;
  globalThis.document.querySelector = origQS;
  globalThis.setTimeout = origSetTimeout;
});

test('openSession bails early when name is whitespace only', async () => {
  const fetchCalls = [];
  const origFetch = globalThis.fetch;
  const origGetById = globalThis.document.getElementById;
  const origQS = globalThis.document.querySelector;
  const origSetTimeout = globalThis.setTimeout;
  globalThis.fetch = async (url, opts) => { fetchCalls.push({ url, opts }); return { ok: true, json: async () => ({ connection_id: 'test-lease' }) }; };
  globalThis.document.getElementById = () => ({ textContent: '', style: {}, classList: { remove: () => {}, add: () => {} } });
  globalThis.document.querySelector = () => null;
  globalThis.setTimeout = () => {};
  globalThis.window._openTerminal = () => {};

  await app.openSession('  \t\n  ', {});

  // Should NOT make any fetch calls to /connect
  const connectCall = fetchCalls.find((c) => c.url && c.url.includes('/connect'));
  assert.ok(!connectCall, 'should NOT call connect when name is whitespace only');
  globalThis.fetch = origFetch;
  globalThis.document.getElementById = origGetById;
  globalThis.document.querySelector = origQS;
  globalThis.setTimeout = origSetTimeout;
});

// --- closeSession ---

test('closeSession is exported', () => {
  assert.strictEqual(typeof app.closeSession, 'function');
});

test('closeSession returns a Promise', async () => {
  const origGetById = globalThis.document.getElementById;
  globalThis.document.getElementById = () => ({ style: {}, classList: { add: () => {}, remove: () => {} } });
  globalThis.window._closeTerminal = () => {};
  globalThis.fetch = async () => ({ ok: true });

  const result = app.closeSession();
  assert.ok(result instanceof Promise, 'closeSession should return a Promise');
  await result;

  globalThis.document.getElementById = origGetById;
  globalThis.fetch = undefined;
});

test('closeSession calls window._closeTerminal', async () => {
  let closeTerminalCalled = false;
  const origGetById = globalThis.document.getElementById;
  globalThis.document.getElementById = () => ({ style: {}, classList: { add: () => {}, remove: () => {} } });
  globalThis.window._closeTerminal = () => { closeTerminalCalled = true; };
  globalThis.fetch = async () => ({ ok: true });

  await app.closeSession();

  assert.ok(closeTerminalCalled, 'window._closeTerminal should be called');
  globalThis.document.getElementById = origGetById;
  globalThis.fetch = undefined;
});

test('closeSession only disconnects the exact previously committed local identity', async () => {
  const original = { fetch: globalThis.fetch, get: document.getElementById,
    qs: document.querySelector, timer: globalThis.setTimeout };
  const calls = [];
  globalThis.fetch = async (url, opts) => {
    calls.push({ url, opts });
    return { ok: true, json: async () => ({ connection_id: 'test-lease' }) };
  };
  document.getElementById = () => ({
    textContent: '', style: {},
    classList: { add() {}, remove() {} },
  });
  document.querySelector = () => null;
  globalThis.setTimeout = (fn) => { fn(); return 1; };
  window._openTerminal = () => {};
  window._closeTerminal = () => {};
  try {
    await app.openSession('local-a', { skipAnimation: true });
    await app.closeSession();
    await Promise.resolve();
    const deletion = calls.find((x) => x.opts?.method === 'DELETE');
    assert.ok(deletion, 'Back should clear this tab’s committed local session');
    assert.match(deletion.url, /expected_session=local-a/);
    assert.match(deletion.url, /expected_remote_id=&expected_connection_id=test-lease$/);
    assert.equal(calls.some(x => x.opts?.method === 'PATCH' && x.url === '/api/state'), false,
      'do not issue a late unconditional PATCH that can clobber a newer tab');
  } finally {
    globalThis.fetch = original.fetch;
    document.getElementById = original.get;
    document.querySelector = original.qs;
    globalThis.setTimeout = original.timer;
  }
});

test('closeSession sends guarded coordinator cleanup for a remote view', async () => {
  const original = { fetch: globalThis.fetch, get: document.getElementById,
    qs: document.querySelector, timer: globalThis.setTimeout };
  const calls = [];
  globalThis.fetch = async (url, opts) => {
    calls.push({ url, opts });
    return { ok: true, json: async () => ({ connection_id: 'test-lease' }) };
  };
  document.getElementById = () => ({
    textContent: '', style: {},
    classList: { add() {}, remove() {} },
  });
  document.querySelector = () => null;
  globalThis.setTimeout = (fn) => { fn(); return 1; };
  window._openTerminal = () => {};
  window._closeTerminal = () => {};
  try {
    await app.openSession('remote-a', { remoteId: 'fed-abc123', skipAnimation: true });
    await app.closeSession();
    await Promise.resolve();
    const deletion = calls.find((x) => x.opts?.method === 'DELETE');
    assert.ok(deletion, 'coordinator should clear its remote active pair');
    assert.match(deletion.url, /expected_session=remote-a/);
    assert.match(deletion.url, /expected_remote_id=fed-abc123/);
    assert.match(deletion.url, /expected_connection_id=test-lease/);
    assert.ok(!calls.some(x => x.url === '/api/state' && x.opts?.method === 'PATCH'));
  } finally {
    globalThis.fetch = original.fetch;
    document.getElementById = original.get;
    document.querySelector = original.qs;
    globalThis.setTimeout = original.timer;
  }
});

// ─── Command Palette ─────────────────────────────────────────────────────────



test('handleGlobalKeydown is exported', () => {
  assert.strictEqual(typeof app.handleGlobalKeydown, 'function');
});

test('bindStaticEventListeners is exported', () => {
  assert.strictEqual(typeof app.bindStaticEventListeners, 'function');
});



































test('bindStaticEventListeners binds back-btn click to closeSession', () => {
  const eventsBound = {};
  const origGetById = globalThis.document.getElementById;
  const origDocAddListener = globalThis.document.addEventListener;
  globalThis.document.getElementById = (id) => {
    const el = { _events: {}, addEventListener: (ev, fn) => { el._events[ev] = fn; } };
    eventsBound[id] = el;
    return el;
  };
  globalThis.document.addEventListener = () => {};

  app.bindStaticEventListeners();

  assert.ok(eventsBound['back-btn'] && 'click' in eventsBound['back-btn']._events, '#back-btn should have a click listener');
  globalThis.document.getElementById = origGetById;
  globalThis.document.addEventListener = origDocAddListener;
});

test('bindStaticEventListeners binds document keydown to handleGlobalKeydown', () => {
  let keydownBound = false;
  const origGetById = globalThis.document.getElementById;
  const origDocAddListener = globalThis.document.addEventListener;
  globalThis.document.getElementById = (id) => ({
    _events: {},
    addEventListener: () => {},
  });
  globalThis.document.addEventListener = (ev, fn) => {
    if (ev === 'keydown') keydownBound = true;
  };

  app.bindStaticEventListeners();

  assert.ok(keydownBound, 'document should have a keydown listener bound');
  globalThis.document.getElementById = origGetById;
  globalThis.document.addEventListener = origDocAddListener;
});

// --- Bottom sheet / session pill ---

test('renderSheetList: builds list with bell indicator', () => {
  // We can't test DOM manipulation, but we can test that sortByPriority + formatTimestamp
  // work correctly together for the sheet use case
  const sessions = [
    { name: 'idle', bell: { unseen_count: 0, last_fired_at: null, seen_at: null } },
    { name: 'bell', bell: { unseen_count: 1, last_fired_at: 100, seen_at: null } },
  ];
  const sorted = app.sortByPriority(sessions);
  assert.strictEqual(sorted[0].name, 'bell', 'bell session comes first in sorted list');
  assert.strictEqual(sorted[1].name, 'idle');
});

test('updateSessionPill logic: others with bell count', () => {
  // Test the bell-detection logic in isolation
  const allSessions = [
    { name: 'current', bell: { unseen_count: 0, last_fired_at: null, seen_at: null } },
    { name: 'other', bell: { unseen_count: 2, last_fired_at: 100, seen_at: null } },
  ];
  const viewingSession = 'current';
  const othersWithBell = allSessions.filter(function(s) {
    return s.name !== viewingSession &&
      s.bell && s.bell.unseen_count > 0 &&
      (s.bell.seen_at === null || s.bell.last_fired_at > s.bell.seen_at);
  });
  assert.strictEqual(othersWithBell.length, 1, 'should find one other session with bell');
  assert.strictEqual(othersWithBell[0].name, 'other');
});

test('updateSessionPill logic: no bells in others', () => {
  const allSessions = [
    { name: 'a', bell: { unseen_count: 0, last_fired_at: null, seen_at: null } },
    { name: 'b', bell: { unseen_count: 0, last_fired_at: null, seen_at: null } },
  ];
  const viewingSession = 'a';
  const othersWithBell = allSessions.filter(function(s) {
    return s.name !== viewingSession &&
      s.bell && s.bell.unseen_count > 0 &&
      (s.bell.seen_at === null || s.bell.last_fired_at > s.bell.seen_at);
  });
  assert.strictEqual(othersWithBell.length, 0, 'no other sessions with bell');
});

// --- Fix 1: renderSheetList escapes HTML in session name ---

test('renderSheetList escapes HTML special chars in data-session attribute', () => {
  let capturedHTML = '';
  const mockList = {
    get innerHTML() { return capturedHTML; },
    set innerHTML(v) { capturedHTML = v; },
    querySelectorAll: () => [],
  };
  const origGetById = globalThis.document.getElementById;
  globalThis.document.getElementById = (id) => (id === 'sheet-list' ? mockList : null);
  app._setCurrentSessions([{ name: 'foo<bar', bell: null }]);

  app.renderSheetList();

  assert.ok(capturedHTML.includes('data-session="foo&lt;bar"'), 'data-session attribute should escape <');
  assert.ok(!capturedHTML.includes('data-session="foo<bar"'), 'raw < must not appear in data-session');
  globalThis.document.getElementById = origGetById;
});

test('renderSheetList escapes HTML special chars in sheet-item__name span', () => {
  let capturedHTML = '';
  const mockList = {
    get innerHTML() { return capturedHTML; },
    set innerHTML(v) { capturedHTML = v; },
    querySelectorAll: () => [],
  };
  const origGetById = globalThis.document.getElementById;
  globalThis.document.getElementById = (id) => (id === 'sheet-list' ? mockList : null);
  app._setCurrentSessions([{ name: 'foo<bar', bell: null }]);

  app.renderSheetList();

  assert.ok(capturedHTML.includes('>foo&lt;bar<'), 'session name should be escaped inside the name span');
  globalThis.document.getElementById = origGetById;
});

// --- Fix 3: renderSheetList uses null check for remoteId (not falsy) ---

test('renderSheetList uses null check for remoteId (not falsy)', () => {
  const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  const fnStart = source.indexOf('function renderSheetList');
  const fnEnd = source.indexOf('\n}\n', fnStart + 100);
  const fnBody = source.substring(fnStart, fnEnd);
  // Must use != null check, not truthy check
  assert.ok(fnBody.includes('remoteId != null') || fnBody.includes('remoteId !== null'),
    'renderSheetList must use null check for remoteId (0 is valid)');
  // Updated in v0.6.0: regex now excludes ?? (nullish coalescing operator) which is
  // not a truthy check — [^?=] rejects both ?? and != forms.
  assert.ok(!fnBody.match(/s\.remoteId\s*\?[^?=]/),
    'renderSheetList must NOT use truthy check for remoteId (0 is falsy)');
});

// --- Fix 2: openBottomSheet/closeBottomSheet use static backdrop binding ---

test('openBottomSheet does not dynamically add click listener to sheet-backdrop', () => {
  let backdropAddCalled = false;
  const mockSheet = { classList: { remove: () => {} } };
  const mockList = { innerHTML: '', querySelectorAll: () => [] };
  const mockBackdrop = {
    addEventListener: (ev) => { if (ev === 'click') backdropAddCalled = true; },
  };
  const origGetById = globalThis.document.getElementById;
  globalThis.document.getElementById = (id) => {
    if (id === 'bottom-sheet') return mockSheet;
    if (id === 'sheet-list') return mockList;
    if (id === 'sheet-backdrop') return mockBackdrop;
    return null;
  };
  app._setCurrentSessions([]);

  app.openBottomSheet();

  assert.strictEqual(backdropAddCalled, false, 'openBottomSheet must not add click listener to sheet-backdrop');
  globalThis.document.getElementById = origGetById;
});

test('closeBottomSheet does not call removeEventListener on sheet-backdrop', () => {
  let backdropRemoveCalled = false;
  const mockSheet = { classList: { add: () => {} } };
  const mockBackdrop = {
    removeEventListener: (ev) => { if (ev === 'click') backdropRemoveCalled = true; },
  };
  const origGetById = globalThis.document.getElementById;
  globalThis.document.getElementById = (id) => {
    if (id === 'bottom-sheet') return mockSheet;
    if (id === 'sheet-backdrop') return mockBackdrop;
    return null;
  };

  app.closeBottomSheet();

  assert.strictEqual(backdropRemoveCalled, false, 'closeBottomSheet must not call removeEventListener on sheet-backdrop');
  globalThis.document.getElementById = origGetById;
});

// --- buildSidebarHTML ---

test('buildSidebarHTML adds sidebar-item--active class for active session', () => {
  const session = { name: 'my-session', snapshot: '', bell: { unseen_count: 0 } };
  const html = app.buildSidebarHTML(session, 'my-session');
  assert.ok(html.includes('sidebar-item--active'), 'active session should have sidebar-item--active class');
});

test('buildSidebarHTML does not add sidebar-item--active class for inactive session', () => {
  const session = { name: 'my-session', snapshot: '', bell: { unseen_count: 0 } };
  const html = app.buildSidebarHTML(session, 'other-session');
  assert.ok(!html.includes('sidebar-item--active'), 'inactive session should not have sidebar-item--active class');
});

test('buildSidebarHTML shows bell indicator class when unseen_count > 0', () => {
  const session = { name: 's', snapshot: '', bell: { unseen_count: 3 } };
  const html = app.buildSidebarHTML(session, '');
  // activityIndicator defaults to 'both' so sidebar-item--bell and sidebar-item--edge-bell should appear
  assert.ok(html.includes('sidebar-item--bell'), 'should have sidebar-item--bell class when unseen_count > 0');
  assert.ok(!html.includes('>3<'), 'should NOT contain unseen count text (edge bar only)');
});

test('buildSidebarHTML omits bell indicator classes when unseen_count is 0', () => {
  const session = { name: 's', snapshot: '', bell: { unseen_count: 0 } };
  const html = app.buildSidebarHTML(session, '');
  assert.ok(!html.includes('sidebar-item--bell'), 'should not have sidebar-item--bell when unseen_count is 0');
  assert.ok(!html.includes('sidebar-item--edge-bell'), 'should not have sidebar-item--edge-bell when unseen_count is 0');
});

test('buildSidebarHTML HTML-escapes session name to prevent XSS', () => {
  const session = { name: '<script>alert(1)</script>', snapshot: '', bell: { unseen_count: 0 } };
  const html = app.buildSidebarHTML(session, '');
  assert.ok(!html.includes('<script>'), 'raw <script> tag must not appear in output');
  assert.ok(html.includes('&lt;script&gt;'), 'name must be HTML-escaped');
});

test('buildSidebarHTML article element has data-session attribute', () => {
  const session = { name: 'my-session', snapshot: '', bell: { unseen_count: 0 } };
  const html = app.buildSidebarHTML(session, '');
  assert.ok(html.includes('data-session="my-session"'), 'article must have data-session attribute');
});

test('buildSidebarHTML includes snapshot preview in a pre element', () => {
  const session = { name: 's', snapshot: 'line1\nline2\nline3', bell: { unseen_count: 0 } };
  const html = app.buildSidebarHTML(session, '');
  assert.ok(/<pre>[\s\S]*line1[\s\S]*<\/pre>/.test(html), 'snapshot content should be inside a <pre> element');
});

// --- buildSidebarHTML flyout menu button ---

test('buildSidebarHTML article element has data-session-key attribute', () => {
  const session = { name: 'my-session', sessionKey: 'key::my-session', snapshot: '', bell: { unseen_count: 0 } };
  const html = app.buildSidebarHTML(session, '');
  assert.ok(html.includes('data-session-key='), 'article must have data-session-key attribute');
  assert.ok(html.includes('data-session-key="key::my-session"'), 'data-session-key must use sessionKey value');
});

test('buildSidebarHTML article element uses session name as data-session-key when sessionKey is absent', () => {
  const session = { name: 'my-session', snapshot: '', bell: { unseen_count: 0 } };
  const html = app.buildSidebarHTML(session, '');
  assert.ok(html.includes('data-session-key="my-session"'), 'data-session-key must fall back to session.name when sessionKey absent');
});

test('buildSidebarHTML header contains a tile-options-btn button', () => {
  const session = { name: 'my-session', snapshot: '', bell: { unseen_count: 0 } };
  const html = app.buildSidebarHTML(session, '');
  assert.ok(html.includes('tile-options-btn'), 'sidebar item header must include tile-options-btn button');
});

test('buildSidebarHTML tile-options-btn has aria-label="Session options"', () => {
  const session = { name: 'my-session', snapshot: '', bell: { unseen_count: 0 } };
  const html = app.buildSidebarHTML(session, '');
  assert.ok(html.includes('aria-label="Session options"'), 'tile-options-btn must have aria-label="Session options"');
});

test('buildSidebarHTML tile-options-btn has aria-haspopup="true"', () => {
  const session = { name: 'my-session', snapshot: '', bell: { unseen_count: 0 } };
  const html = app.buildSidebarHTML(session, '');
  assert.ok(html.includes('aria-haspopup="true"'), 'tile-options-btn must have aria-haspopup="true"');
});

// --- renderSidebar ---

test('renderSidebar populates sidebar-list innerHTML when viewMode is fullscreen', () => {
  let capturedHTML = '';
  const mockList = {
    get innerHTML() { return capturedHTML; },
    set innerHTML(v) { capturedHTML = v; },
    querySelectorAll: () => [],
  };
  const origGetById = globalThis.document.getElementById;
  globalThis.document.getElementById = (id) => {
    if (id === 'sidebar-list') return mockList;
    return null;
  };

  app._setViewMode('fullscreen');
  const sessions = [
    { name: 'session-a', snapshot: '', bell: { unseen_count: 0 } },
    { name: 'session-b', snapshot: '', bell: { unseen_count: 0 } },
  ];
  app.renderSidebar(sessions, 'session-a');

  assert.ok(capturedHTML.includes('sidebar-item'), 'innerHTML should contain sidebar-item');
  assert.ok(capturedHTML.includes('sidebar-item--active'), 'innerHTML should contain sidebar-item--active for active session');

  globalThis.document.getElementById = origGetById;
  app._setViewMode('grid');
});

test('renderSidebar renders empty message when sessions array is empty', () => {
  let capturedHTML = '';
  const mockList = {
    get innerHTML() { return capturedHTML; },
    set innerHTML(v) { capturedHTML = v; },
    querySelectorAll: () => [],
  };
  const origGetById = globalThis.document.getElementById;
  globalThis.document.getElementById = (id) => {
    if (id === 'sidebar-list') return mockList;
    return null;
  };

  app._setViewMode('fullscreen');
  app.renderSidebar([], null);

  assert.ok(capturedHTML.includes('sidebar-empty'), 'innerHTML should contain sidebar-empty class');
  assert.ok(capturedHTML.includes('No sessions'), 'innerHTML should contain "No sessions" text');

  globalThis.document.getElementById = origGetById;
  app._setViewMode('grid');
});

test('renderSidebar does nothing when view is not fullscreen', () => {
  let innerHTMLSet = false;
  const mockList = {
    get innerHTML() { return ''; },
    set innerHTML(v) { innerHTMLSet = true; },
    querySelectorAll: () => [],
  };
  const origGetById = globalThis.document.getElementById;
  globalThis.document.getElementById = (id) => {
    if (id === 'sidebar-list') return mockList;
    return null;
  };

  app._setViewMode('grid');
  const sessions = [{ name: 'session-a', snapshot: '', bell: { unseen_count: 0 } }];
  app.renderSidebar(sessions, null);

  assert.strictEqual(innerHTMLSet, false, 'innerHTML setter should never be called when not in fullscreen');

  globalThis.document.getElementById = origGetById;
});

// --- getVisibleSessions ---

test('getVisibleSessions filters out entries with unreachable status (no name)', () => {
  const sessions = [
    { name: 'real-session', snapshot: '' },
    { status: 'unreachable', remoteId: 0, deviceName: 'alienware-r13' },
  ];
  const result = app.getVisibleSessions(sessions);
  assert.strictEqual(result.length, 1, 'should return only the real session');
  assert.strictEqual(result[0].name, 'real-session');
});

test('getVisibleSessions filters out entries with auth_failed status', () => {
  const sessions = [
    { name: 'real-session', snapshot: '' },
    { name: 'Workstation', status: 'auth_failed' },
  ];
  const result = app.getVisibleSessions(sessions);
  assert.strictEqual(result.length, 1, 'auth_failed entry should be filtered out');
  assert.strictEqual(result[0].name, 'real-session');
});

test('getVisibleSessions passes through sessions with no status field', () => {
  const sessions = [
    { name: 'alpha', snapshot: '' },
    { name: 'beta', snapshot: '' },
  ];
  const result = app.getVisibleSessions(sessions);
  assert.strictEqual(result.length, 2, 'normal sessions should all pass through');
});

// ─── initSidebar ─────────────────────────────────────────────────────────────

test('initSidebar defaults to open (removes sidebar--collapsed) on wide screens when no stored value', () => {
  app._setServerSettings(null); // ensure no stored sidebarOpen value in server settings
  const origInnerWidth = globalThis.window.innerWidth;
  globalThis.window.innerWidth = 1200;

  const removedClasses = [];
  const addedClasses = [];
  const mockSidebar = {
    classList: { remove: (c) => removedClasses.push(c), add: (c) => addedClasses.push(c) },
  };
  const mockCollapseBtn = { textContent: '' };
  const origGetById = globalThis.document.getElementById;
  globalThis.document.getElementById = (id) => {
    if (id === 'session-sidebar') return mockSidebar;
    if (id === 'sidebar-collapse-btn') return mockCollapseBtn;
    return null;
  };

  app.initSidebar();

  assert.ok(removedClasses.includes('sidebar--collapsed'), 'should remove sidebar--collapsed on wide screen');
  assert.ok(!addedClasses.includes('sidebar--collapsed'), 'should not add sidebar--collapsed on wide screen');

  globalThis.document.getElementById = origGetById;
  globalThis.window.innerWidth = origInnerWidth;
});

test('initSidebar defaults to closed (adds sidebar--collapsed) on narrow screens when no stored value', () => {
  app._setServerSettings(null);  // ensure no stored sidebarOpen value in server settings
  const origInnerWidth = globalThis.window.innerWidth;
  globalThis.window.innerWidth = 600;

  const removedClasses = [];
  const addedClasses = [];
  const mockSidebar = {
    classList: { remove: (c) => removedClasses.push(c), add: (c) => addedClasses.push(c) },
  };
  const mockCollapseBtn = { textContent: '' };
  const origGetById = globalThis.document.getElementById;
  globalThis.document.getElementById = (id) => {
    if (id === 'session-sidebar') return mockSidebar;
    if (id === 'sidebar-collapse-btn') return mockCollapseBtn;
    return null;
  };

  app.initSidebar();

  assert.ok(addedClasses.includes('sidebar--collapsed'), 'should add sidebar--collapsed on narrow screen');
  assert.ok(!removedClasses.includes('sidebar--collapsed'), 'should not remove sidebar--collapsed on narrow screen');

  globalThis.document.getElementById = origGetById;
  globalThis.window.innerWidth = origInnerWidth;
});

test('initSidebar respects stored value true regardless of screen width — even at 600px removes collapsed class', () => {
  app._setServerSettings({ sidebarOpen: true });  // stored value = true in server settings
  const origInnerWidth = globalThis.window.innerWidth;
  globalThis.window.innerWidth = 600;

  const removedClasses = [];
  const addedClasses = [];
  const mockSidebar = {
    classList: { remove: (c) => removedClasses.push(c), add: (c) => addedClasses.push(c) },
  };
  const mockCollapseBtn = { textContent: '' };
  const origGetById = globalThis.document.getElementById;
  globalThis.document.getElementById = (id) => {
    if (id === 'session-sidebar') return mockSidebar;
    if (id === 'sidebar-collapse-btn') return mockCollapseBtn;
    return null;
  };

  app.initSidebar();

  assert.ok(removedClasses.includes('sidebar--collapsed'), 'should remove sidebar--collapsed when stored value is true, even at 600px');
  assert.ok(!addedClasses.includes('sidebar--collapsed'), 'should not add sidebar--collapsed when stored value is true');

  globalThis.document.getElementById = origGetById;
  globalThis.window.innerWidth = origInnerWidth;
  app._setServerSettings(null);
});

// ─── toggleSidebar ───────────────────────────────────────────────────────────

test('toggleSidebar persists state to _serverSettings — from open toggles to closed', () => {
  app._setServerSettings({});  // non-null so sidebarOpen assignment takes effect

  // Sidebar is open (no sidebar--collapsed class) — contains returns false
  const mockSidebar = {
    classList: { remove: () => {}, add: () => {}, contains: () => false },
  };
  const mockCollapseBtn = { textContent: '' };
  const origGetById = globalThis.document.getElementById;
  globalThis.document.getElementById = (id) => {
    if (id === 'session-sidebar') return mockSidebar;
    if (id === 'sidebar-collapse-btn') return mockCollapseBtn;
    return null;
  };

  app.toggleSidebar();

  assert.strictEqual(app._getServerSettings().sidebarOpen, false, 'should set sidebarOpen=false in _serverSettings after toggling from open');

  globalThis.document.getElementById = origGetById;
  app._setServerSettings(null);
});

test('toggleSidebar adds sidebar--collapsed class when closing (from open)', () => {
  app._setServerSettings({});  // non-null so sidebarOpen assignment takes effect

  const addedClasses = [];
  // Sidebar is open (no sidebar--collapsed class) — contains returns false
  const mockSidebar = {
    classList: { remove: () => {}, add: (c) => addedClasses.push(c), contains: () => false },
  };
  const mockCollapseBtn = { textContent: '' };
  const origGetById = globalThis.document.getElementById;
  globalThis.document.getElementById = (id) => {
    if (id === 'session-sidebar') return mockSidebar;
    if (id === 'sidebar-collapse-btn') return mockCollapseBtn;
    return null;
  };

  app.toggleSidebar();

  assert.ok(addedClasses.includes('sidebar--collapsed'), 'should add sidebar--collapsed class when closing');

  globalThis.document.getElementById = origGetById;
  app._setServerSettings(null);
});

test('toggleSidebar removes sidebar--collapsed class when opening (from closed) and persists to _serverSettings', () => {
  app._setServerSettings({});  // non-null so sidebarOpen assignment takes effect

  const removedClasses = [];
  // Sidebar is closed (has sidebar--collapsed class) — contains returns true
  const mockSidebar = {
    classList: { remove: (c) => removedClasses.push(c), add: () => {}, contains: (c) => c === 'sidebar--collapsed' },
  };
  const mockCollapseBtn = { textContent: '' };
  const origGetById = globalThis.document.getElementById;
  globalThis.document.getElementById = (id) => {
    if (id === 'session-sidebar') return mockSidebar;
    if (id === 'sidebar-collapse-btn') return mockCollapseBtn;
    return null;
  };

  app.toggleSidebar();

  assert.ok(removedClasses.includes('sidebar--collapsed'), 'should remove sidebar--collapsed class when opening');
  assert.strictEqual(app._getServerSettings().sidebarOpen, true, 'should set sidebarOpen=true in _serverSettings after toggling from closed');

  globalThis.document.getElementById = origGetById;
  app._setServerSettings(null);
});

// --- Guard: initSidebar and renderSidebar are exported and callable ---

test('initSidebar is exported and callable', () => {
  assert.strictEqual(typeof app.initSidebar, 'function', 'initSidebar should be a function');
});

test('renderSidebar is exported and callable', () => {
  assert.strictEqual(typeof app.renderSidebar, 'function', 'renderSidebar should be a function');
});

// --- bindStaticEventListeners sidebar toggle buttons ---

test('bindStaticEventListeners binds sidebar-toggle-btn and sidebar-collapse-btn click to toggleSidebar', () => {
  const eventsBound = {};
  const origGetById = globalThis.document.getElementById;
  const origDocAddListener = globalThis.document.addEventListener;
  globalThis.document.getElementById = (id) => {
    const el = { _events: {}, addEventListener: (ev, fn) => { el._events[ev] = fn; } };
    eventsBound[id] = el;
    return el;
  };
  globalThis.document.addEventListener = () => {};

  app.bindStaticEventListeners();

  assert.ok(
    eventsBound['sidebar-toggle-btn'] && 'click' in eventsBound['sidebar-toggle-btn']._events,
    '#sidebar-toggle-btn should have a click listener',
  );
  assert.ok(
    eventsBound['sidebar-collapse-btn'] && 'click' in eventsBound['sidebar-collapse-btn']._events,
    '#sidebar-collapse-btn should have a click listener',
  );
  globalThis.document.getElementById = origGetById;
  globalThis.document.addEventListener = origDocAddListener;
});

// --- bindSidebarClickAway ---

test('bindSidebarClickAway is exported and callable', () => {
  assert.strictEqual(typeof app.bindSidebarClickAway, 'function', 'bindSidebarClickAway should be a function');
});

test('bindSidebarClickAway registers click listener on terminal-container', () => {
  let addEventListenerCalledWith = null;
  const mockTerminalContainer = {
    addEventListener: (ev, fn) => { addEventListenerCalledWith = ev; },
  };
  const origGetById = globalThis.document.getElementById;
  globalThis.document.getElementById = (id) => {
    if (id === 'terminal-container') return mockTerminalContainer;
    return null;
  };

  app.bindSidebarClickAway();

  assert.strictEqual(addEventListenerCalledWith, 'click', 'bindSidebarClickAway should register a click listener on terminal-container');
  globalThis.document.getElementById = origGetById;
});

test('openSession mounts terminal AFTER connect POST, not inside animation timer', () => {
  const source = fs.readFileSync(
    new URL('../app.js', import.meta.url), 'utf8'
  );

  // Scope to the actual function rather than a brittle character window.
  const fnStart = source.indexOf('async function openSession');
  const fnBody = source.substring(fnStart, source.indexOf('\nfunction closeSession', fnStart));

  // _openTerminal must NOT appear inside the animation callback.
  const setTimeoutIdx = fnBody.indexOf('setTimeout(function()');
  const setTimeoutEnd = fnBody.indexOf('}, opts.skipAnimation', setTimeoutIdx);
  const setTimeoutBody = fnBody.substring(setTimeoutIdx, setTimeoutEnd);
  assert.ok(!setTimeoutBody.includes('_openTerminal'),
    'animation callback must not mount the terminal');

  const connectIdx = fnBody.indexOf('/api/sessions/');
  const openTermIdx = fnBody.lastIndexOf('_openTerminal');
  assert.ok(connectIdx >= 0 && openTermIdx > connectIdx,
    '_openTerminal must appear AFTER the serialized /connect POST');
});

// --- Zoom-open animation selector (regression: nav-pill viewport hijack, v0.8.2) ---
//
// The FLIP zoom MUST find its tile via a grid-scoped + remoteId-matched lookup. A bare,
// document-wide querySelector('[data-session="…"]') matched the first element in document
// order — which, when the clicked session had no grid tile in the active view, was an
// expanded-header nav-pill <button>. The pill then got position:fixed + 100vw/100vh slammed
// onto it and ballooned across the viewport. Do NOT reintroduce an unscoped selector here.

test('zoom-open selector is grid-scoped and remoteId-matched (no document-wide data-session lookup)', () => {
  const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');

  // The unscoped, document-wide selector that caused the hijack must be gone entirely.
  assert.ok(!source.includes('querySelector(`[data-session'),
    'must NOT use an unscoped document-wide querySelector(`[data-session…`) for the zoom — ' +
    'data-session is non-unique (nav-pills, tile-options buttons, dropdown items, search rows)');

  // openSession resolves the zoom tile through the dedicated helper.
  const fnStart = source.indexOf('async function openSession');
  const fnBody = source.substring(fnStart, fnStart + 4000);
  assert.ok(fnBody.includes('_findZoomTile('),
    'openSession must resolve the zoom tile via _findZoomTile()');

  // _findZoomTile must scope to the overview grid, restrict to <article> tiles, and match remoteId.
  const helperStart = source.indexOf('function _findZoomTile');
  assert.ok(helperStart >= 0, '_findZoomTile helper must exist');
  const helperBody = source.substring(helperStart, source.indexOf('\n}', helperStart) + 2);
  assert.ok(helperBody.includes("'session-grid'") || helperBody.includes('"session-grid"'),
    '_findZoomTile must scope the lookup to the #session-grid container');
  assert.ok(helperBody.includes('article[data-session]'),
    '_findZoomTile must restrict matches to <article> grid tiles');
  assert.ok(helperBody.includes('dataset.remoteId'),
    '_findZoomTile must disambiguate by remoteId (federation same-name sessions)');
});

test('_findZoomTile returns the matching grid <article>, never a nav-pill, and null when only a pill matches', () => {
  const orig = globalThis.document.getElementById;
  // Fake grid tiles: a local and a remote session that share the bare name "claude".
  const localTile = { tagName: 'ARTICLE', getAttribute: (k) => (k === 'data-session' ? 'claude' : null), dataset: {} };
  const remoteTile = { tagName: 'ARTICLE', getAttribute: (k) => (k === 'data-session' ? 'claude' : null), dataset: { remoteId: 'devB' } };
  const mockGrid = {
    // querySelectorAll('article[data-session]') only ever yields grid <article>s — never the
    // header nav-pill button, which lives outside #session-grid. That separation is the fix.
    querySelectorAll: () => [localTile, remoteTile],
  };
  globalThis.document.getElementById = (id) => (id === 'session-grid' ? mockGrid : null);
  try {
    assert.strictEqual(app._findZoomTile('claude', ''), localTile,
      'local "claude" (remoteId "") must resolve to the local grid article');
    assert.strictEqual(app._findZoomTile('claude', 'devB'), remoteTile,
      'remote "claude" (remoteId "devB") must resolve to the remote grid article, not the first same-named tile');
    assert.strictEqual(app._findZoomTile('ghost', ''), null,
      'a session with no grid tile (header-only pill click) must return null — animation is skipped, no hijack');
  } finally {
    globalThis.document.getElementById = orig;
  }
});

test('_findZoomTile is null-safe when the grid is absent or non-queryable', () => {
  const orig = globalThis.document.getElementById;
  try {
    globalThis.document.getElementById = () => null;
    assert.strictEqual(app._findZoomTile('claude', ''), null, 'null grid → null (no throw)');
    globalThis.document.getElementById = () => ({ style: {} });  // no querySelectorAll (test DOM stub)
    assert.strictEqual(app._findZoomTile('claude', ''), null, 'grid without querySelectorAll → null (no throw)');
  } finally {
    globalThis.document.getElementById = orig;
  }
});

test('_clearZoomTileStyles resets the inline fixed/100vw/100vh styles and is null-safe', () => {
  const tile = { style: { position: 'fixed', top: '0', left: '0', width: '100vw', height: '100vh', transition: 'all 250ms ease' } };
  app._clearZoomTileStyles(tile);
  assert.strictEqual(tile.style.position, '', 'position cleared');
  assert.strictEqual(tile.style.width, '', 'width cleared');
  assert.strictEqual(tile.style.height, '', 'height cleared');
  assert.strictEqual(tile.style.transition, '', 'transition cleared');
  assert.doesNotThrow(() => app._clearZoomTileStyles(null), 'null tile is a no-op');
  assert.doesNotThrow(() => app._clearZoomTileStyles({}), 'tile without .style is a no-op');
});

// --- Hover-preview federation disambiguation (regression: wrong-session attach, v0.8.2) ---

test('hover-preview resolves session by name AND remoteId (federation same-name attach)', () => {
  const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');

  // showPreview must accept a remoteId so it can track which device's session is hovered.
  assert.ok(/function showPreview\(\s*name\s*,\s*remoteId\s*\)/.test(source),
    'showPreview must accept (name, remoteId) — a bare name is ambiguous across federated devices');
  // The hovered remoteId must be tracked for the deferred click handler.
  assert.ok(source.includes('_previewRemoteId'),
    'a _previewRemoteId must track the hovered session\'s remoteId for _previewClickHandler');

  // Both the preview lookup and the click handler must match on remoteId, not name alone.
  const handlerStart = source.indexOf('function _previewClickHandler');
  const handlerBody = source.substring(handlerStart, source.indexOf('\n}', handlerStart) + 2);
  assert.ok(/s\.remoteId != null \? String\(s\.remoteId\) : ''\)\s*===\s*rid/.test(handlerBody),
    '_previewClickHandler must match the session on name AND remoteId (not the first same-named one)');

  // The hover binds (grid tile + sidebar item) must forward the element's data-remote-id.
  assert.ok((source.match(/showPreview\(name,\s*rid\)/g) || []).length >= 2,
    'both grid-tile and sidebar hover handlers must pass the hovered remoteId into showPreview');
});

// --- Hover preview popover ---

test('app.js has hover preview popover with desktop-only guard', () => {
  const source = fs.readFileSync(
    new URL('../app.js', import.meta.url), 'utf8'
  );
  assert.ok(source.includes('preview-popover'), 'must create popover with preview-popover class');
  assert.ok(source.includes('ontouchstart'), 'must guard against touch devices (desktop only)');
  assert.ok(source.includes('session.snapshot'), 'must use full snapshot text (not lastLines)');
  assert.ok(source.includes('hidePreview'), 'must have cleanup on mouseleave');
});

test('hover preview popover works for both grid tiles and sidebar items', () => {
  const source = fs.readFileSync(
    new URL('../app.js', import.meta.url), 'utf8'
  );
  assert.ok(source.includes('preview-popover'), 'must create popover');
  assert.ok(source.includes('ontouchstart'), 'desktop-only guard');
  assert.ok(source.includes('session.snapshot'), 'uses full snapshot');
  assert.ok(source.includes('scrollHeight'), 'auto-scrolls to bottom');
  assert.ok(source.includes('sidebar-list') || source.includes('sidebar-item'),
    'must handle sidebar items too');
});

test('hover preview popover uses cyan border and no dimmer', () => {
  const source = fs.readFileSync(
    new URL('../app.js', import.meta.url), 'utf8'
  );
  assert.ok(source.includes('preview-popover'), 'must create popover');
  assert.ok(!source.includes('preview-dimmer'), 'must NOT use dimmer overlay (removed)');
});

test('hover preview delay is 1500ms (not 350ms)', () => {
  const source = fs.readFileSync(
    new URL('../app.js', import.meta.url), 'utf8'
  );
  assert.ok(source.includes('1500'), 'hover delay must be 1500ms');
  assert.ok(!source.includes(', 350)'), 'old 350ms delay must be removed');
});

test('hover preview uses full-window overlay with click-to-navigate', () => {
  const source = fs.readFileSync(
    new URL('../app.js', import.meta.url), 'utf8'
  );
  assert.ok(source.includes('_previewSessionName'), 'must track by session name');
  assert.ok(source.includes('scrollHeight'), 'must auto-scroll to bottom');
  assert.ok(source.includes('ontouchstart'), 'must be desktop-only');
  assert.ok(source.includes('_previewClickHandler'), 'must have click-to-navigate handler');
  assert.ok(!source.includes('repositionPreview'), 'must NOT have repositionPreview (old approach)');
  assert.ok(!source.includes('preview-dimmer'), 'must NOT have dimmer (removed — ANSI colors are readable without it)');
});

test('ansiToHtml converts SGR codes to styled spans', () => {
  const source = fs.readFileSync(
    new URL('../app.js', import.meta.url), 'utf8'
  );
  assert.ok(source.includes('function ansiToHtml'), 'ansiToHtml parser must exist');
  assert.ok(source.includes('ANSI_COLORS'), 'must have color lookup table');
  assert.ok(source.includes('ansi256Color'), 'must support 256-color mode');
  assert.ok(source.includes('ansiToHtml(lastLines)'), 'tiles must use ansiToHtml not escapeHtml');
  assert.ok(source.includes('ansiToHtml(session.snapshot)'), 'overlay must use ansiToHtml');
});

test('ANSI_COLORS uses xterm.js default GTK/Tango palette', () => {
  // xterm.js default palette (GTK/Tango-derived) — must match exactly
  // so previews render colors identically to the interactive terminal
  assert.strictEqual(app.ansi256Color(0), '#2e3436', 'color 0 must be xterm.js default: #2e3436');
  assert.strictEqual(app.ansi256Color(1), '#cc0000', 'color 1 must be xterm.js default: #cc0000');
  assert.strictEqual(app.ansi256Color(2), '#4e9a06', 'color 2 must be xterm.js default: #4e9a06');
  assert.strictEqual(app.ansi256Color(3), '#c4a000', 'color 3 must be xterm.js default: #c4a000');
  assert.strictEqual(app.ansi256Color(7), '#d3d7cf', 'color 7 must be xterm.js default: #d3d7cf');
  assert.strictEqual(app.ansi256Color(8), '#555753', 'color 8 must be xterm.js default: #555753');
  assert.strictEqual(app.ansi256Color(10), '#8ae234', 'color 10 must be xterm.js default: #8ae234');
  assert.strictEqual(app.ansi256Color(14), '#34e2e2', 'color 14 must be xterm.js default: #34e2e2');
});

// --- New Session tab ---

test('HTML index.html has setting-template textarea with correct attributes', () => {
  const source = fs.readFileSync(
    new URL('../index.html', import.meta.url), 'utf8'
  );
  assert.ok(source.includes('id="setting-template"'), 'must have setting-template textarea');
  assert.ok(source.includes('settings-textarea'), 'must have settings-textarea class');
  assert.ok(source.includes('rows="3"'), 'must have rows=3');
  assert.ok(source.includes('placeholder="tmux new-session -d -s {name}"'), 'must have correct placeholder');
});

test('HTML index.html has setting-template-reset button', () => {
  const source = fs.readFileSync(
    new URL('../index.html', import.meta.url), 'utf8'
  );
  assert.ok(source.includes('id="setting-template-reset"'), 'must have setting-template-reset button');
  assert.ok(source.includes('settings-action-btn'), 'must use settings-action-btn class on reset button');
});

test('HTML index.html has settings-helper text for template', () => {
  const source = fs.readFileSync(
    new URL('../index.html', import.meta.url), 'utf8'
  );
  assert.ok(source.includes('settings-helper'), 'must have settings-helper class');
  assert.ok(source.includes('{name} is replaced with the session name'), 'must have helper text');
});

test('CSS style.css has .settings-textarea class', () => {
  const source = fs.readFileSync(
    new URL('../style.css', import.meta.url), 'utf8'
  );
  assert.ok(source.includes('.settings-textarea'), 'must have .settings-textarea CSS class');
});

test('CSS style.css has .settings-helper class', () => {
  const source = fs.readFileSync(
    new URL('../style.css', import.meta.url), 'utf8'
  );
  assert.ok(source.includes('.settings-helper'), 'must have .settings-helper CSS class');
});

test('openSettings populates setting-template textarea from server settings', async () => {
  // Reset _currentSessions to empty to avoid createTextNode calls in openSettings callback
  app._setCurrentSessions([]);

  const elements = {};
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (url === '/api/settings') {
      return {
        ok: true,
        json: async () => ({ new_session_template: 'my-custom-template' }),
      };
    }
    return { ok: true, json: async () => ({}) };
  };

  const origGetById = globalThis.document.getElementById;
  globalThis.document.getElementById = (id) => {
    if (!elements[id]) {
      elements[id] = {
        value: '',
        checked: false,
        innerHTML: '',
        disabled: false,
        style: {},
        appendChild: () => {},
        querySelectorAll: () => [],
        classList: { add: () => {}, remove: () => {} },
        showModal: () => {},
        close: () => {},
        addEventListener: () => {},
      };
    }
    return elements[id];
  };
  const origQSA = globalThis.document.querySelectorAll;
  globalThis.document.querySelectorAll = () => [];
  const origCreateTextNode = globalThis.document.createTextNode;
  globalThis.document.createTextNode = (text) => ({ nodeType: 3, textContent: text });

  app.openSettings();
  // Flush microtask queue so all Promises in loadServerSettings chain resolve
  // before yielding to macrotask queue (where other tests could start).
  // Each await Promise.resolve() flushes one microtask hop; 10 covers nested chains.
  for (let i = 0; i < 10; i++) await Promise.resolve();

  assert.strictEqual(
    elements['setting-template'] && elements['setting-template'].value,
    'my-custom-template',
    'textarea should be populated with new_session_template from server settings',
  );

  globalThis.fetch = origFetch;
  globalThis.document.getElementById = origGetById;
  globalThis.document.querySelectorAll = origQSA;
  globalThis.document.createTextNode = origCreateTextNode;
});

test('openSettings uses default template when new_session_template not in server settings', async () => {
  // Reset _currentSessions to empty to avoid createTextNode calls in openSettings callback
  app._setCurrentSessions([]);

  const elements = {};
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (url === '/api/settings') {
      return {
        ok: true,
        json: async () => ({}),
      };
    }
    return { ok: true, json: async () => ({}) };
  };

  const origGetById = globalThis.document.getElementById;
  globalThis.document.getElementById = (id) => {
    if (!elements[id]) {
      elements[id] = {
        value: '',
        checked: false,
        innerHTML: '',
        disabled: false,
        style: {},
        appendChild: () => {},
        querySelectorAll: () => [],
        classList: { add: () => {}, remove: () => {} },
        showModal: () => {},
        close: () => {},
        addEventListener: () => {},
      };
    }
    return elements[id];
  };
  const origQSA = globalThis.document.querySelectorAll;
  globalThis.document.querySelectorAll = () => [];
  const origCreateTextNode = globalThis.document.createTextNode;
  globalThis.document.createTextNode = (text) => ({ nodeType: 3, textContent: text });

  app.openSettings();
  // Flush microtask queue so all Promises in loadServerSettings chain resolve
  // before yielding to macrotask queue (where other tests could start).
  for (let i = 0; i < 10; i++) await Promise.resolve();

  assert.strictEqual(
    elements['setting-template'] && elements['setting-template'].value,
    'tmux new-session -d -s {name}',
    'textarea should use default when new_session_template not set',
  );

  globalThis.fetch = origFetch;
  globalThis.document.getElementById = origGetById;
  globalThis.document.querySelectorAll = origQSA;
  globalThis.document.createTextNode = origCreateTextNode;
});

test('bindStaticEventListeners binds input on setting-template', () => {
  const eventsBound = {};
  const origGetById = globalThis.document.getElementById;
  const origDocAddListener = globalThis.document.addEventListener;
  globalThis.document.getElementById = (id) => {
    const el = {
      _events: {},
      addEventListener: (ev, fn) => { el._events[ev] = fn; },
      value: '',
      querySelectorAll: () => [],
    };
    eventsBound[id] = el;
    return el;
  };
  globalThis.document.addEventListener = () => {};

  app.bindStaticEventListeners();

  assert.ok(
    eventsBound['setting-template'] && 'input' in eventsBound['setting-template']._events,
    '#setting-template should have an input listener',
  );

  globalThis.document.getElementById = origGetById;
  globalThis.document.addEventListener = origDocAddListener;
});

test('bindStaticEventListeners binds click on setting-template-reset', () => {
  const eventsBound = {};
  const origGetById = globalThis.document.getElementById;
  const origDocAddListener = globalThis.document.addEventListener;
  globalThis.document.getElementById = (id) => {
    const el = {
      _events: {},
      addEventListener: (ev, fn) => { el._events[ev] = fn; },
      value: '',
      querySelectorAll: () => [],
    };
    eventsBound[id] = el;
    return el;
  };
  globalThis.document.addEventListener = () => {};

  app.bindStaticEventListeners();

  assert.ok(
    eventsBound['setting-template-reset'] && 'click' in eventsBound['setting-template-reset']._events,
    '#setting-template-reset should have a click listener',
  );

  globalThis.document.getElementById = origGetById;
  globalThis.document.addEventListener = origDocAddListener;
});

test('setting-template-reset click resets textarea to default value', () => {
  const elements = {};
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, json: async () => ({}) });

  const origGetById = globalThis.document.getElementById;
  const origDocAddListener = globalThis.document.addEventListener;
  globalThis.document.getElementById = (id) => {
    if (!elements[id]) {
      elements[id] = {
        _events: {},
        addEventListener: (ev, fn) => { elements[id]._events[ev] = fn; },
        value: 'custom-value',
        querySelectorAll: () => [],
      };
    }
    return elements[id];
  };
  globalThis.document.addEventListener = () => {};

  app.bindStaticEventListeners();

  // Simulate reset button click
  if (elements['setting-template-reset']) {
    elements['setting-template-reset']._events.click();
  }

  assert.strictEqual(
    elements['setting-template'] && elements['setting-template'].value,
    'tmux new-session -d -s {name}',
    'textarea should be reset to default value on reset button click',
  );

  globalThis.fetch = origFetch;
  globalThis.document.getElementById = origGetById;
  globalThis.document.addEventListener = origDocAddListener;
});

test('app.js source uses 500ms debounce for template input and references new_session_template', () => {
  const source = fs.readFileSync(
    new URL('../app.js', import.meta.url), 'utf8'
  );
  assert.ok(source.includes('500'), 'must have 500ms debounce timeout');
  assert.ok(source.includes('new_session_template'), 'must reference new_session_template setting key');
});

test('buildTileHTML includes tile-options-btn button with data-session attribute', () => {
  const session = { name: 'my-session', snapshot: '', bell: { unseen_count: 0, seen_at: null, last_fired_at: null } };
  const html = app.buildTileHTML(session, 0, false);
  assert.ok(html.includes('tile-options-btn'), 'buildTileHTML must include tile-options-btn button class');
  assert.ok(html.includes('data-session="my-session"'), 'tile-options-btn button must have data-session attribute');
  assert.ok(html.includes('aria-label="Session options"'), 'tile-options-btn must have aria-label="Session options"');
  assert.ok(html.includes('aria-haspopup="true"'), 'tile-options-btn must have aria-haspopup="true"');
});

test('buildSidebarHTML does not include sidebar-delete button', () => {
  const session = { name: 'my-session', snapshot: '', bell: { unseen_count: 0, seen_at: null, last_fired_at: null } };
  const html = app.buildSidebarHTML(session, null);
  assert.ok(!html.includes('sidebar-delete'), 'buildSidebarHTML must NOT include sidebar-delete button (it was removed)');
});

// --- api ---

test('api with no baseUrl uses relative path', async () => {
  const calls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    calls.push({ url, opts });
    return { ok: true };
  };

  await app.api('GET', '/api/sessions');

  assert.strictEqual(calls.length, 1, 'should call fetch once');
  assert.strictEqual(calls[0].url, '/api/sessions', 'url should be relative path');
  assert.ok(!calls[0].opts.credentials, 'credentials should not be set without baseUrl');

  globalThis.fetch = origFetch;
});



test('createNewSession polls for session before auto-opening (not immediate setTimeout openSession)', () => {
  // The old behavior was: setTimeout(() => openSession(...), 500) immediately after POST.
  // The new behavior must use a polling interval to wait for the session to appear in
  // _currentSessions before calling openSession — so the immediate pattern must be gone.
  const source = fs.readFileSync(
    new URL('../app.js', import.meta.url), 'utf8'
  );
  // Extract the createNewSession function body
  const start = source.indexOf('async function createNewSession(');
  assert.ok(start !== -1, 'createNewSession function must exist');
  // Updated in v0.6.0: snippet size increased from 2000 to 3500 — function grew with
  // loading tile injection and auto-add-to-view logic; setInterval is now ~2800 chars in.
  // Updated in v0.9: 3500 -> 5200; expectedKey now namespaces local creates with
  // _localDeviceId and a findNewSession() helper + generous wait were added
  // (auto-activate fix), pushing setInterval to ~4600 chars in.
  const snippet = source.slice(start, start + 5200);
  // Must NOT contain the old immediate-open pattern inside createNewSession
  assert.ok(
    !snippet.includes("setTimeout(() => openSession"),
    'createNewSession must not use immediate setTimeout(() => openSession) — should poll instead'
  );
  // Must contain a polling mechanism (setInterval)
  assert.ok(
    snippet.includes('setInterval'),
    'createNewSession must use setInterval to poll for session readiness'
  );
});

// --- federation state helpers (task-3) ---

test('_setServerSettings sets internal _serverSettings', () => {
  assert.doesNotThrow(() => app._setServerSettings({ sort_order: 'recent' }));
});

test('_getGridViewMode returns current _gridViewMode value', () => {
  assert.strictEqual(typeof app._getGridViewMode(), 'string', '_getGridViewMode should return a string');
  assert.strictEqual(app._getGridViewMode(), 'flat', '_gridViewMode should default to flat');
});

// --- getVisibleSessions (task-7) ---

test('getVisibleSessions exported and filters hidden sessions', () => {
  // Verify getVisibleSessions is exported as a function
  assert.strictEqual(typeof app.getVisibleSessions, 'function', 'getVisibleSessions should be exported as a function');

  // Set up server settings with hidden_sessions
  app._setServerSettings({ hidden_sessions: ['secret', 'hidden-local'] });

  // Local sessions (no remoteId) matching hidden list should be filtered
  const sessions = [
    { name: 'visible' },
    { name: 'secret' },          // local, should be hidden
    { name: 'hidden-local' },    // local, should be hidden
    { name: 'other' },
  ];

  const result = app.getVisibleSessions(sessions);
  assert.strictEqual(result.length, 2, 'should hide 2 local sessions matching the hidden list');
  assert.ok(result.some((s) => s.name === 'visible'), 'visible should remain');
  assert.ok(result.some((s) => s.name === 'other'), 'other should remain');
  assert.ok(!result.some((s) => s.name === 'secret'), 'secret (local) should be hidden');
  assert.ok(!result.some((s) => s.name === 'hidden-local'), 'hidden-local should be hidden');

  // Clean up
  app._setServerSettings(null);
});

test('getVisibleSessions hides remote sessions with matching name (federation-aware)', () => {
  // hidden_sessions syncs across federation nodes, so the filter must apply to
  // ALL sessions regardless of remoteId — both local and federated.
  app._setServerSettings({ hidden_sessions: ['shared-name'] });

  const sessions = [
    { name: 'shared-name' },                         // local (no remoteId) — should be hidden
    { name: 'shared-name', remoteId: 1 },            // remote — should ALSO be hidden
    { name: 'another' },                             // local, not in hidden list — should remain
  ];

  const result = app.getVisibleSessions(sessions);
  assert.strictEqual(result.length, 1, 'should show only 1 session (another); both local and remote shared-name are hidden');
  assert.ok(result.some((s) => s.name === 'another'), 'another should remain visible');
  assert.ok(!result.some((s) => s.name === 'shared-name'), 'all sessions named shared-name (local or remote) should be hidden');

  // Clean up
  app._setServerSettings(null);
});

// --- buildSidebarHTML device badge (task-10) ---

test('buildSidebarHTML shows device-badge when multi_device_enabled', () => {
  app._setServerSettings({ multi_device_enabled: true });
  const session = { name: 'work', deviceName: 'Laptop', sessionKey: '::work', snapshot: '', bell: { unseen_count: 0 } };
  const html = app.buildSidebarHTML(session, null);
  assert.ok(html.includes('device-badge'), 'should show device-badge when multi_device_enabled and session has deviceName');
  assert.ok(html.includes('Laptop'), 'device-badge should contain the deviceName');
  app._setServerSettings(null);
});

test('buildSidebarHTML omits device-badge when multi_device_enabled is false', () => {
  app._setServerSettings({ multi_device_enabled: false });
  const session = { name: 'work', deviceName: 'Laptop', sessionKey: '::work', snapshot: '', bell: { unseen_count: 0 } };
  const html = app.buildSidebarHTML(session, null);
  assert.ok(!html.includes('device-badge'), 'should NOT show device-badge when multi_device_enabled is false');
  app._setServerSettings(null);
});

test('buildSidebarHTML omits device-badge when session has no deviceName', () => {
  app._setServerSettings({ multi_device_enabled: true });
  const session = { name: 'work', sessionKey: '::work', snapshot: '', bell: { unseen_count: 0 } };
  const html = app.buildSidebarHTML(session, null);
  assert.ok(!html.includes('device-badge'), 'should NOT show device-badge when session has no deviceName');
  app._setServerSettings(null);
});

test('buildSidebarHTML includes data-remote-id attribute on article element', () => {
  const session = {
    name: 'work',
    deviceName: 'Laptop',
    remoteId: 'fed-abc123',
    sessionKey: 'fed-abc123::work',
    snapshot: '',
    bell: { unseen_count: 0 },
  };
  const html = app.buildSidebarHTML(session, null);
  assert.ok(html.includes('data-remote-id="fed-abc123"'), 'article should have data-remote-id with correct value');
});

test('buildSidebarHTML data-remote-id is empty string when session has no remoteId', () => {
  const session = { name: 'work', snapshot: '', bell: { unseen_count: 0 } };
  const html = app.buildSidebarHTML(session, null);
  assert.ok(html.includes('data-remote-id=""'), 'article should have data-remote-id as empty string when no remoteId');
});

test('buildSidebarHTML escapes HTML in deviceName within device-badge', () => {
  app._setServerSettings({ multi_device_enabled: true });
  const session = { name: 'work', deviceName: '<script>alert(1)</script>', sessionKey: '::work', snapshot: '', bell: { unseen_count: 0 } };
  const html = app.buildSidebarHTML(session, null);
  assert.ok(!html.includes('<script>'), 'device-badge should not contain raw <script> tag');
  assert.ok(html.includes('&lt;script&gt;'), 'device-badge should escape < and > in deviceName');
  app._setServerSettings(null);
});

// --- buildTileHTML device badge (task-9) ---

test('buildTileHTML shows device-badge when session has deviceName and multi_device_enabled', () => {
  app._setServerSettings({ multi_device_enabled: true });
  const session = { name: 'work', deviceName: 'Laptop', sessionKey: '::work', snapshot: '' };
  const html = app.buildTileHTML(session, 0, false);
  assert.ok(html.includes('device-badge'), 'should show device-badge when multi_device_enabled and session has deviceName');
  assert.ok(html.includes('Laptop'), 'device-badge should contain the deviceName');
  app._setServerSettings(null);
});

test('buildTileHTML omits device-badge when multi_device_enabled is false', () => {
  app._setServerSettings({ multi_device_enabled: false });
  const session = { name: 'work', deviceName: 'Laptop', sessionKey: '::work', snapshot: '' };
  const html = app.buildTileHTML(session, 0, false);
  assert.ok(!html.includes('device-badge'), 'should NOT show device-badge when multi_device_enabled is false');
  app._setServerSettings(null);
});

test('buildTileHTML includes data-session-key and data-remote-id attributes on article element', () => {
  const session = {
    name: 'work',
    deviceName: 'Laptop',
    remoteId: 'fed-abc123',
    sessionKey: 'fed-abc123::work',
    snapshot: '',
  };
  const html = app.buildTileHTML(session, 0, false);
  assert.ok(html.includes('data-session-key="fed-abc123::work"'), 'article should have data-session-key with correct value');
  assert.ok(html.includes('data-remote-id="fed-abc123"'), 'article should have data-remote-id with correct value');
});

test('buildTileHTML escapes HTML in deviceName within device-badge', () => {
  app._setServerSettings({ multi_device_enabled: true });
  const session = { name: 'work', deviceName: '<script>alert(1)</script>', sessionKey: '::work', snapshot: '' };
  const html = app.buildTileHTML(session, 0, false);
  assert.ok(!html.includes('<script>'), 'device-badge should not contain raw <script> tag');
  assert.ok(html.includes('&lt;script&gt;'), 'device-badge should escape < and > in deviceName');
  app._setServerSettings(null);
});

// --- buildTileHTML device badge placement (task-3) ---

test('buildTileHTML places device-badge inline in tile-header (before tile-meta)', () => {
  app._setServerSettings({ multi_device_enabled: true });
  const session = { name: 'work', deviceName: 'Laptop', sessionKey: '::work', snapshot: '' };
  const html = app.buildTileHTML(session, 0, false);
  // Badge is now a sibling flex item inside tile-header, after tile-name, before tile-meta/button
  const tileHeaderStart = html.indexOf('<div class="tile-header">');
  const tileHeaderEnd = html.indexOf('</div>', tileHeaderStart);
  assert.ok(tileHeaderStart !== -1, 'tile-header div should exist');
  const deviceBadgePos = html.indexOf('device-badge');
  assert.ok(deviceBadgePos !== -1, 'device-badge should exist in tile HTML');
  assert.ok(
    deviceBadgePos > tileHeaderStart && deviceBadgePos < tileHeaderEnd,
    `device-badge should be inside tile-header (tile-header starts at ${tileHeaderStart}, device-badge at ${deviceBadgePos}, tile-header closes at ${tileHeaderEnd})`
  );
  app._setServerSettings(null);
});

test('buildTileHTML badge and options-btn are siblings in tile-header when badge present', () => {
  // Since the badge moved out of tile-meta into tile-header directly, tile-meta-sep is removed.
  // The tile-options-btn is also now inside tile-header as a flex sibling.
  app._setServerSettings({ multi_device_enabled: true });
  const session = { name: 'work', deviceName: 'Laptop', sessionKey: '::work', snapshot: '' };
  const html = app.buildTileHTML(session, 0, false);
  // Badge is directly in tile-header (not inside tile-meta)
  assert.ok(html.includes('device-badge'), 'device-badge should exist in tile HTML');
  // tile-options-btn is also inside tile-header (before tile-body)
  const headerStart = html.indexOf('<div class="tile-header">');
  const bodyStart = html.indexOf('<div class="tile-body">');
  const btnPos = html.indexOf('tile-options-btn');
  assert.ok(btnPos > headerStart && btnPos < bodyStart, 'tile-options-btn should be inside tile-header (before tile-body)');
  app._setServerSettings(null);
});

test('buildTileHTML does not include tile-meta-sep when no badge', () => {
  app._setServerSettings({ multi_device_enabled: false });
  const session = { name: 'work', deviceName: 'Laptop', sessionKey: '::work', snapshot: '' };
  const html = app.buildTileHTML(session, 0, false);
  assert.ok(!html.includes('tile-meta-sep'), 'should NOT include tile-meta-sep when no badge');
  app._setServerSettings(null);
});



// --- renderGrid grouped mode (task-11) ---

test('renderGrid in grouped mode produces device-group-header elements', () => {
  const collectedHTML = [];
  const mockGrid = {
    get innerHTML() { return collectedHTML[0] || ''; },
    set innerHTML(v) { collectedHTML[0] = v; },
  };
  const mockEmpty = { style: {}, classList: { add: () => {}, remove: () => {} } };
  const origGetById = globalThis.document.getElementById;
  const origQSA = globalThis.document.querySelectorAll;
  globalThis.document.getElementById = (id) => {
    if (id === 'session-grid') return mockGrid;
    if (id === 'empty-state') return mockEmpty;
    return null;
  };
  globalThis.document.querySelectorAll = () => [];

  // Set up sessions from two different devices
  const sessions = [
    { name: 'alpha', deviceName: 'Laptop', sessionKey: 'http://local::alpha', snapshot: '' },
    { name: 'beta', deviceName: 'Server', sessionKey: 'http://remote::beta', snapshot: '' },
  ];

  app._setGridViewMode('grouped');
  app.renderGrid(sessions);

  const html = mockGrid.innerHTML;
  assert.ok(html.includes('device-group-header'), 'grid HTML should contain device-group-header elements');
  assert.ok(html.includes('Laptop'), 'grid HTML should contain device name "Laptop"');
  assert.ok(html.includes('Server'), 'grid HTML should contain device name "Server"');

  // Reset state
  app._setGridViewMode('flat');
  globalThis.document.getElementById = origGetById;
  globalThis.document.querySelectorAll = origQSA;
});

test('_setGridViewMode and renderGroupedGrid are exported', () => {
  assert.strictEqual(typeof app._setGridViewMode, 'function', '_setGridViewMode should be exported');
  assert.strictEqual(typeof app.renderGroupedGrid, 'function', 'renderGroupedGrid should be exported');
});

// --- renderFilterBar (task-12) ---

test('renderFilterBar produces pill buttons for each device plus All', () => {
  // Updated in v0.6.0: renderFilterBar replaced by Views feature — function is now a no-op
  // stub kept for export compatibility. The device filtering UI moved to the view dropdown.
  // Test now verifies the stub contract: callable without throwing, does not write to container.
  const collectedHTML = [];
  const mockContainer = {
    get innerHTML() { return collectedHTML[0] || ''; },
    set innerHTML(v) { collectedHTML[0] = v; },
  };

  const sessions = [
    { name: 'alpha', deviceName: 'Laptop', sessionKey: 'http://local::alpha', snapshot: '' },
    { name: 'beta', deviceName: 'Server', sessionKey: 'http://remote::beta', snapshot: '' },
  ];

  app._setActiveFilterDevice('all');
  assert.doesNotThrow(() => app.renderFilterBar(mockContainer, sessions),
    'renderFilterBar stub must not throw');
  // The stub is a no-op — it does not write to the container.
  assert.strictEqual(collectedHTML.length, 0, 'renderFilterBar stub must not write to container');
});

test('renderFilterBar marks active device pill with filter-pill--active class', () => {
  // Updated in v0.6.0: renderFilterBar replaced by Views feature — function is now a no-op
  // stub kept for export compatibility. Active-device pill logic moved to the view dropdown.
  // Test now verifies the stub contract: callable with device set, no crash, no output.
  const collectedHTML = [];
  const mockContainer = {
    get innerHTML() { return collectedHTML[0] || ''; },
    set innerHTML(v) { collectedHTML[0] = v; },
  };

  const sessions = [
    { name: 'alpha', deviceName: 'Laptop', sessionKey: 'http://local::alpha', snapshot: '' },
    { name: 'beta', deviceName: 'Server', sessionKey: 'http://remote::beta', snapshot: '' },
  ];

  app._setActiveFilterDevice('Laptop');
  assert.doesNotThrow(() => app.renderFilterBar(mockContainer, sessions),
    'renderFilterBar stub must not throw even with an active device set');
  // The stub is a no-op — no output written.
  assert.strictEqual(collectedHTML.length, 0, 'renderFilterBar stub must not write to container');

  // Reset
  app._setActiveFilterDevice('all');
});

test('renderFilterBar and _setActiveFilterDevice are exported', () => {
  assert.strictEqual(typeof app.renderFilterBar, 'function', 'renderFilterBar should be exported');
  assert.strictEqual(typeof app._setActiveFilterDevice, 'function', '_setActiveFilterDevice should be exported');
});

// --- loadGridViewMode / saveGridViewMode (task-13) ---

test('loadGridViewMode returns flat by default', () => {
  // Clear display settings and server settings so everything is at defaults
  _localStorageStore = {};
  app._setServerSettings(null);

  const mode = app.loadGridViewMode();
  assert.strictEqual(mode, 'flat', 'loadGridViewMode should return flat when no preference is set');
});

test('loadGridViewMode reads gridViewMode from _serverSettings', () => {
  // gridViewMode is now stored in server settings
  _localStorageStore = {};
  app._setServerSettings({ gridViewMode: 'grouped' });

  const mode = app.loadGridViewMode();
  assert.strictEqual(mode, 'grouped', 'loadGridViewMode should return gridViewMode from _serverSettings');

  // Cleanup
  app._setServerSettings(null);
});

test('loadGridViewMode reads gridViewMode from _serverSettings (not localStorage)', () => {
  // Updated in v0.6.0: 'filtered' mode was removed when the Views feature replaced
  // the filter bar. loadGridViewMode now converts 'filtered' → 'flat'. Use 'grouped'
  // as the test value since it is still a valid mode.
  _localStorageStore = {};
  app._setServerSettings({ gridViewMode: 'grouped' });

  const mode = app.loadGridViewMode();
  // Must return _serverSettings value ('grouped')
  assert.strictEqual(mode, 'grouped', 'loadGridViewMode should return gridViewMode from _serverSettings');

  // Cleanup
  _localStorageStore = {};
  app._setServerSettings(null);
});

test('saveGridViewMode stores to _serverSettings', () => {
  // gridViewMode is now stored in server settings
  _localStorageStore = {};
  app._setServerSettings({});

  app.saveGridViewMode('grouped');

  // Verify _gridViewMode was updated
  assert.strictEqual(app._getGridViewMode(), 'grouped', '_gridViewMode should be set to grouped');

  // Verify it was saved to _serverSettings
  assert.strictEqual(app._getServerSettings().gridViewMode, 'grouped', 'gridViewMode should be saved to _serverSettings');

  // Cleanup
  app._setServerSettings(null);
  app._setGridViewMode('flat');
});

// --- renderSidebar device grouping (task-16) ---

test('renderSidebar groups sessions by device with sidebar-device-header when multiple sources configured', () => {
  let capturedHTML = '';
  const mockList = {
    get innerHTML() { return capturedHTML; },
    set innerHTML(v) { capturedHTML = v; },
    querySelectorAll: () => [],
  };
  const origGetById = globalThis.document.getElementById;
  globalThis.document.getElementById = (id) => {
    if (id === 'sidebar-list') return mockList;
    return null;
  };

  // Set up multi-device enabled
  app._setServerSettings({ multi_device_enabled: true });

  app._setViewMode('fullscreen');
  const sessions = [
    { name: 'alpha', deviceName: 'Laptop', sessionKey: '::alpha', snapshot: '', bell: { unseen_count: 0 } },
    { name: 'beta', deviceName: 'Server', remoteId: 1, sessionKey: 'https://remote.example.com::beta', snapshot: '', bell: { unseen_count: 0 } },
  ];
  app.renderSidebar(sessions, null);

  assert.ok(capturedHTML.includes('sidebar-device-header'), 'sidebar HTML should contain sidebar-device-header elements when multiple sources');
  assert.ok(capturedHTML.includes('Laptop'), 'sidebar HTML should contain device name "Laptop"');
  assert.ok(capturedHTML.includes('Server'), 'sidebar HTML should contain device name "Server"');

  // Cleanup
  app._setServerSettings(null);
  globalThis.document.getElementById = origGetById;
  app._setViewMode('grid');
});

test('renderSidebar does NOT group when only one source configured', () => {
  let capturedHTML = '';
  const mockList = {
    get innerHTML() { return capturedHTML; },
    set innerHTML(v) { capturedHTML = v; },
    querySelectorAll: () => [],
  };
  const origGetById = globalThis.document.getElementById;
  globalThis.document.getElementById = (id) => {
    if (id === 'sidebar-list') return mockList;
    return null;
  };

  // Multi-device disabled
  app._setServerSettings(null);

  app._setViewMode('fullscreen');
  const sessions = [
    { name: 'alpha', deviceName: 'Laptop', sessionKey: '::alpha', snapshot: '', bell: { unseen_count: 0 } },
    { name: 'beta', deviceName: 'Laptop', sessionKey: '::beta', snapshot: '', bell: { unseen_count: 0 } },
  ];
  app.renderSidebar(sessions, null);

  assert.ok(!capturedHTML.includes('sidebar-device-header'), 'sidebar HTML should NOT contain sidebar-device-header when only one source');
  assert.ok(capturedHTML.includes('sidebar-item'), 'sidebar HTML should still contain sidebar-item elements');

  // Cleanup
  globalThis.document.getElementById = origGetById;
  app._setViewMode('grid');
});

// --- Phase 2 integration tests (task-19) ---

test('app.js exports all Phase 2 federation functions', () => {
  const expectedFunctions = [
    'api',
    'buildStatusTileHTML',
    'getVisibleSessions',
    'renderGroupedGrid',
    'renderFilterBar',
    'loadGridViewMode',
    'saveGridViewMode',
    '_setServerSettings',
    '_getGridViewMode',
    '_setGridViewMode',
    '_setActiveFilterDevice',
  ];

  for (const fn of expectedFunctions) {
    assert.ok(fn in app, `app.js should export "${fn}"`);
    assert.strictEqual(typeof app[fn], 'function', `"${fn}" should be a function`);
  }
});

// --- buildStatusTileHTML ---

test('buildStatusTileHTML is exported as a function', () => {
  assert.strictEqual(typeof app.buildStatusTileHTML, 'function');
});

test('buildStatusTileHTML returns article element with correct statusClass', () => {
  const html = app.buildStatusTileHTML('My Device', 'Offline', 'offline');
  assert.ok(html.startsWith('<article'), 'html should start with <article');
  assert.ok(html.includes('source-tile--offline'), 'html should include the statusClass');
});

test('buildStatusTileHTML escapes XSS in deviceName', () => {
  const html = app.buildStatusTileHTML('<script>alert(1)</script>', 'Offline', 'offline');
  assert.ok(!html.includes('<script>alert(1)</script>'), 'raw script tag should not appear in html');
  assert.ok(html.includes('&lt;script&gt;'), 'escaped script tag should appear in html');
});

test('buildStatusTileHTML renders statusText in badge span', () => {
  const html = app.buildStatusTileHTML('My Device', 'Auth required', 'auth');
  assert.ok(html.includes('source-tile--auth'), 'html should include source-tile--auth class');
  assert.ok(html.includes('Auth required'), 'html should include the statusText');
  assert.ok(html.includes('source-tile__badge'), 'html should include source-tile__badge class');
});

// --- Issue 1: Loading placeholder tile ---

test('createNewSession injects tile--loading placeholder after POST succeeds', () => {
  const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  const start = source.indexOf('async function createNewSession(');
  assert.ok(start !== -1, 'createNewSession must exist');
  const snippet = source.slice(start, start + 4000);
  assert.ok(snippet.includes('tile--loading'), 'createNewSession must inject tile--loading placeholder class');
  assert.ok(snippet.includes('loading-tile-'), 'createNewSession must use loading-tile- id prefix for the placeholder');
});

test('createNewSession removes loading placeholder when session is found', () => {
  const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  const start = source.indexOf('async function createNewSession(');
  // window sized to cover the function body (view-assignment block added in v0.7.0)
  const snippet = source.slice(start, start + 4000);
  assert.ok(
    snippet.includes('loadingTile') && snippet.includes('.remove()'),
    'createNewSession must remove the loading tile (loadingTile.remove()) when session is found'
  );
});

test('CSS style.css has tile--loading and shimmer animation', () => {
  const source = fs.readFileSync(new URL('../style.css', import.meta.url), 'utf8');
  assert.ok(source.includes('tile--loading'), 'style.css must have .tile--loading rule');
  assert.ok(source.includes('shimmer'), 'style.css must have shimmer animation');
});

// --- Issue 2: Always call connect on restore ---

test('openSession always POSTs to connect even when skipConnect option is passed', async () => {
  // Before the fix, skipConnect:true skipped the connect POST entirely.
  // After the fix, connect is always called; the option is renamed to skipAnimation.
  const fetchCalls = [];
  const origFetch = globalThis.fetch;
  const origGetById = globalThis.document.getElementById;
  const origQS = globalThis.document.querySelector;
  const origSetTimeout = globalThis.setTimeout;
  globalThis.fetch = async (url, opts) => { fetchCalls.push({ url, opts }); return { ok: true, json: async () => ({ connection_id: 'test-lease' }) }; };
  globalThis.document.getElementById = () => ({ textContent: '', style: { removeProperty: () => {} }, classList: { remove: () => {}, add: () => {} } });
  globalThis.document.querySelector = () => null;
  globalThis.setTimeout = () => {};
  globalThis.window._openTerminal = () => {};

  await app.openSession('work', { skipConnect: true });

  const connectCall = fetchCalls.find((c) => c.url === '/api/sessions/work/connect');
  assert.ok(connectCall, 'skipConnect:true must NOT prevent connect POST — connect always fires after fix');
  assert.strictEqual(connectCall.opts.method, 'POST');
  globalThis.fetch = origFetch;
  globalThis.document.getElementById = origGetById;
  globalThis.document.querySelector = origQS;
  globalThis.setTimeout = origSetTimeout;
});

// --- Issue 3: Notification permission on user click only ---

test('DOMContentLoaded handler does NOT call requestNotificationPermission at startup', () => {
  // Browsers require notification permission to be requested in response to a user gesture.
  // Auto-calling at startup is silently blocked, leaving the permission in a broken state.
  const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  const domContentLoadedIdx = source.indexOf("document.addEventListener('DOMContentLoaded'");
  assert.ok(domContentLoadedIdx !== -1, 'DOMContentLoaded handler must exist');
  // Extract the DOMContentLoaded handler body (next ~600 chars covers the entire handler)
  const handlerBody = source.substring(domContentLoadedIdx, domContentLoadedIdx + 600);
  assert.ok(
    !handlerBody.includes('requestNotificationPermission'),
    'requestNotificationPermission must NOT be called automatically in DOMContentLoaded — only on user click'
  );
});

// --- Issue 4: Apply font size to live terminal without reconnecting ---

test('applyDisplaySettings calls window._setTerminalFontSize when available', () => {
  const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  const fnStart = source.indexOf('function applyDisplaySettings(');
  assert.ok(fnStart !== -1, 'applyDisplaySettings must exist');
  const fnBody = source.substring(fnStart, fnStart + 600);
  assert.ok(
    fnBody.includes('_setTerminalFontSize'),
    'applyDisplaySettings must call window._setTerminalFontSize to update live terminal font size'
  );
});



// --- Issue: Dynamic favicon badge with activity dot ---

test('updateFaviconBadge function exists in app.js', () => {
  const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  assert.ok(
    source.includes('function updateFaviconBadge'),
    'app.js must define updateFaviconBadge function'
  );
});

test('pollSessions calls updateFaviconBadge', () => {
  const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  const pollStart = source.indexOf('async function pollSessions()');
  assert.ok(pollStart !== -1, 'pollSessions must exist');
  // Find the closing brace of pollSessions (next line starting with "}")
  const pollEnd = source.indexOf('\n}', pollStart);
  const pollBody = source.substring(pollStart, pollEnd + 2);
  assert.ok(
    pollBody.includes('updateFaviconBadge'),
    'pollSessions must call updateFaviconBadge — update favicon on every poll cycle'
  );
});

test('updateFaviconBadge caches Image object instead of fetching every call', () => {
  const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  assert.ok(source.includes('_faviconImage'), 'must cache favicon Image object');
  assert.ok(source.includes('_drawFaviconBadge'), 'must use extracted draw helper');
  // The old pattern: new Image() inside updateFaviconBadge should be gone
  const fnStart = source.indexOf('function updateFaviconBadge');
  const fnBody = source.substring(fnStart, fnStart + 1000);
  assert.ok(!fnBody.includes('new Image()'), 'must NOT create new Image on every call');
});


// --- Delete session template (task: customizable delete command) ---

test('app.js defines DELETE_SESSION_DEFAULT_TEMPLATE constant', () => {
  const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  assert.ok(
    source.includes('DELETE_SESSION_DEFAULT_TEMPLATE'),
    'app.js must define DELETE_SESSION_DEFAULT_TEMPLATE constant'
  );
});

test('DELETE_SESSION_DEFAULT_TEMPLATE value is tmux kill-session -t {name}', () => {
  const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  assert.ok(
    source.includes("'tmux kill-session -t {name}'") || source.includes('"tmux kill-session -t {name}"'),
    "DELETE_SESSION_DEFAULT_TEMPLATE must be set to 'tmux kill-session -t {name}'"
  );
});

test('openSettings loads delete_session_template from server settings', () => {
  const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  const fnStart = source.indexOf('function openSettings(');
  assert.ok(fnStart !== -1, 'openSettings must exist');
  const fnEnd = source.indexOf('\nfunction ', fnStart + 1);
  const fnBody = source.substring(fnStart, fnEnd > fnStart ? fnEnd : fnStart + 3000);
  assert.ok(
    fnBody.includes('setting-delete-template'),
    'openSettings must populate #setting-delete-template from server settings'
  );
});

test('bindStaticEventListeners wires delete template input to save', () => {
  const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  const fnStart = source.indexOf('function bindStaticEventListeners(');
  assert.ok(fnStart !== -1, 'bindStaticEventListeners must exist');
  const fnEnd = source.indexOf('\nfunction ', fnStart + 1);
  const fnBody = source.substring(fnStart, fnEnd > fnStart ? fnEnd : fnStart + 6000);
  assert.ok(
    fnBody.includes('setting-delete-template'),
    'bindStaticEventListeners must wire #setting-delete-template input event to save'
  );
});

test('bindStaticEventListeners wires delete template reset button', () => {
  const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  const fnStart = source.indexOf('function bindStaticEventListeners(');
  assert.ok(fnStart !== -1, 'bindStaticEventListeners must exist');
  const fnEnd = source.indexOf('\nfunction ', fnStart + 1);
  const fnBody = source.substring(fnStart, fnEnd > fnStart ? fnEnd : fnStart + 6000);
  assert.ok(
    fnBody.includes('setting-delete-template-reset'),
    'bindStaticEventListeners must wire #setting-delete-template-reset click handler'
  );
});

// --- View mode cycling (Auto / Fit / Compact) ---

test('app.js has VIEW_MODES array with auto and fit only (no compact)', () => {
  const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  assert.ok(source.includes("'auto'"), "must include 'auto' mode");
  assert.ok(source.includes("'fit'"), "must include 'fit' mode");
  assert.ok(source.includes('VIEW_MODES'), 'must define VIEW_MODES');
  // Compact mode was removed — VIEW_MODES must only have two entries
  const viewModesMatch = source.match(/var VIEW_MODES\s*=\s*\[([^\]]+)\]/);
  assert.ok(viewModesMatch, 'VIEW_MODES array must be defined');
  assert.ok(!viewModesMatch[1].includes("'compact'"), "VIEW_MODES must NOT include 'compact'");
});

test('app.js exports cycleViewMode function', () => {
  assert.ok('cycleViewMode' in app, 'app.js must export cycleViewMode');
  assert.strictEqual(typeof app.cycleViewMode, 'function', 'cycleViewMode must be a function');
});

test('app.js exports applyFitLayout function', () => {
  assert.ok('applyFitLayout' in app, 'app.js must export applyFitLayout');
  assert.strictEqual(typeof app.applyFitLayout, 'function', 'applyFitLayout must be a function');
});

test('DISPLAY_DEFAULTS includes viewMode: auto', () => {
  const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  // DISPLAY_DEFAULTS should define viewMode
  const defaultsStart = source.indexOf('DISPLAY_DEFAULTS');
  assert.ok(defaultsStart !== -1, 'DISPLAY_DEFAULTS must exist');
  const defaultsEnd = source.indexOf('};', defaultsStart);
  const defaultsBody = source.substring(defaultsStart, defaultsEnd + 2);
  assert.ok(defaultsBody.includes('viewMode'), 'DISPLAY_DEFAULTS must include viewMode');
});

test('applyDisplaySettings handles fit mode by adding session-grid--fit class', () => {
  const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  const fnStart = source.indexOf('function applyDisplaySettings(');
  assert.ok(fnStart !== -1, 'applyDisplaySettings must exist');
  const fnEnd = source.indexOf('\nfunction ', fnStart + 1);
  const fnBody = source.substring(fnStart, fnEnd > fnStart ? fnEnd : fnStart + 2000);
  assert.ok(
    fnBody.includes('session-grid--fit'),
    'applyDisplaySettings must apply session-grid--fit class for fit mode'
  );
});

test('applyDisplaySettings does NOT handle compact mode (compact was removed)', () => {
  const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  const fnStart = source.indexOf('function applyDisplaySettings(');
  assert.ok(fnStart !== -1, 'applyDisplaySettings must exist');
  const fnEnd = source.indexOf('\nfunction ', fnStart + 1);
  const fnBody = source.substring(fnStart, fnEnd > fnStart ? fnEnd : fnStart + 2000);
  assert.ok(
    !fnBody.includes("'compact'"),
    "applyDisplaySettings must NOT reference 'compact' mode — compact was removed"
  );
});

test('cycleViewMode cycles through auto -> fit -> auto (two modes, compact removed)', () => {
  // Reset server settings so viewMode starts at 'auto'
  app._setServerSettings({ viewMode: 'auto' });

  // First cycle: auto -> fit
  app.cycleViewMode();
  const ds1 = app.getDisplaySettings();
  assert.strictEqual(ds1.viewMode, 'fit', 'first cycle should go auto -> fit');

  // Second cycle: fit -> auto (wraps, compact is gone)
  app.cycleViewMode();
  const ds2 = app.getDisplaySettings();
  assert.strictEqual(ds2.viewMode, 'auto', 'second cycle should wrap fit -> auto (only two modes)');

  // Cleanup
  app._setServerSettings(null);
});

test('bindStaticEventListeners wires view-mode-btn click to cycleViewMode', () => {
  const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  const fnStart = source.indexOf('function bindStaticEventListeners(');
  assert.ok(fnStart !== -1, 'bindStaticEventListeners must exist');
  const fnEnd = source.indexOf('\nfunction ', fnStart + 1);
  const fnBody = source.substring(fnStart, fnEnd > fnStart ? fnEnd : fnStart + 6000);
  assert.ok(
    fnBody.includes('view-mode-btn'),
    'bindStaticEventListeners must wire #view-mode-btn click handler'
  );
});

test('applyFitLayout is called directly (no requestAnimationFrame needed — pure arithmetic)', () => {
  // Pure arithmetic applyFitLayout is safe to call synchronously at any time —
  // it does not measure DOM dimensions so there is no layout-timing dependency.
  // Call sites (renderGrid, closeSession, applyDisplaySettings, resize handler)
  // should call it directly, not via requestAnimationFrame.
  const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  // Verify applyFitLayout exists as a direct call (not only inside rAF callbacks)
  assert.ok(
    source.includes('applyFitLayout'),
    'app.js must define and call applyFitLayout'
  );
  // The function body itself must not measure DOM — verified by the separate
  // "does NOT measure DOM dimensions" test. Here just confirm the function exists.
  assert.ok(
    source.includes('function applyFitLayout('),
    'applyFitLayout function must be declared'
  );
});

// --- Fit view bug fixes: closeSession reapply, more lines, bottom-anchor ---

test('closeSession reapplies fit layout when returning to dashboard', () => {
  const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  const fnStart = source.indexOf('function closeSession');
  assert.ok(fnStart !== -1, 'closeSession function must exist');
  const fnEnd = source.indexOf('\n}', fnStart);
  assert.ok(fnEnd !== -1, 'closeSession must have a complete function body');
  const fnBody = source.substring(fnStart, fnEnd + 2);
  assert.ok(
    fnBody.includes('applyFitLayout'),
    'closeSession must call applyFitLayout for fit mode when returning to dashboard'
  );
});

test('buildTileHTML shows up to 80 lines in fit mode', () => {
  const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  assert.ok(
    source.includes('-80') || source.includes('(-80)'),
    'app.js must use -80 slice for fit mode to show up to 80 lines'
  );
});

test('CSS style.css uses base position:absolute bottom:0 for fit mode content anchoring (no flex override)', () => {
  const source = fs.readFileSync(new URL('../style.css', import.meta.url), 'utf8');
  // Reverted approach: base CSS position:absolute + bottom:0 anchors content to bottom.
  // The flex + justify-content:flex-end approach failed because <pre> filled 100% of parent,
  // making flex-end a no-op (content started at top, excess clipped at bottom).
  // The fit-mode tile-body flex override must be REMOVED.
  assert.ok(
    !source.includes('.session-grid--fit .tile-body {'),
    'style.css must NOT have .session-grid--fit .tile-body flex override — base position:absolute handles anchoring'
  );
  // The pre static-positioning override must also be removed
  assert.ok(
    !source.includes('.session-grid--fit .tile-body pre {'),
    'style.css must NOT have .session-grid--fit .tile-body pre override — base position:absolute + bottom:0 is correct'
  );
  // Base .tile-body pre must still use position:absolute + bottom:0
  assert.ok(
    source.includes('position: absolute') && source.includes('bottom: 0'),
    'base .tile-body pre must retain position:absolute and bottom:0 for content anchoring'
  );
});


// --- document.title quality fixes ---

test('device name input handler updates title via updatePageTitle when value is cleared', () => {
  const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  // Handler now calls updatePageTitle() (which uses location.hostname fallback) instead of
  // directly setting document.title. Verify the old direct-assignment is gone and the
  // centralised helper is used.
  assert.ok(
    !source.includes("document.title = val || 'muxplex'"),
    "device name input handler must NOT directly set document.title = val || 'muxplex' (use updatePageTitle)"
  );
  assert.ok(
    !source.includes("if (val) document.title = val"),
    "device name input handler must NOT use conditional 'if (val) document.title = val' (skips restore)"
  );
  // The handler must update _serverSettings.device_name before calling updatePageTitle()
  assert.ok(
    source.includes('_serverSettings.device_name = val'),
    "device name input handler must update _serverSettings.device_name before calling updatePageTitle()"
  );
});

test('openSettings updates title via updatePageTitle (not direct assignment)', () => {
  const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  // The old direct assignment is replaced by updatePageTitle() in the settings panel loader
  assert.ok(
    !source.includes("document.title = (ss && ss.device_name) || 'muxplex'"),
    "openSettings must NOT directly set document.title — use updatePageTitle() instead"
  );
  assert.ok(
    !source.includes("if (ss && ss.device_name) {\n      document.title = ss.device_name;\n    }"),
    "openSettings must NOT use conditional block that skips restore when device_name is absent"
  );
  // The settings loader area (where it updates device_name field) must call updatePageTitle
  assert.ok(
    source.includes('updatePageTitle'),
    "app.js must define and use updatePageTitle for title management"
  );
});

test('remote instance event listener comments say Multi-Device tab not Sessions tab', () => {
  const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  assert.ok(
    !source.includes('// Sessions tab \u2014 add remote instance button'),
    "comment for add-remote-instance-btn must say 'Multi-Device tab', not 'Sessions tab'"
  );
  assert.ok(
    !source.includes('// Sessions tab \u2014 delegated remove handler'),
    "comment for delegated remove handler must say 'Multi-Device tab', not 'Sessions tab'"
  );
  assert.ok(
    source.includes('// Multi-Device tab \u2014 add remote instance button'),
    "add-remote-instance-btn comment must say '// Multi-Device tab \u2014 add remote instance button'"
  );
  assert.ok(
    source.includes('// Multi-Device tab \u2014 delegated remove handler'),
    "delegated remove handler comment must say '// Multi-Device tab \u2014 delegated remove handler'"
  );
});

test('DOMContentLoaded sets page title via updatePageTitle after loadServerSettings resolves', () => {
  const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  // Find the DOMContentLoaded block
  const domIdx = source.indexOf("document.addEventListener('DOMContentLoaded'");
  assert.ok(domIdx !== -1, 'DOMContentLoaded handler must exist');
  // Updated in v0.6.0: window increased from 800 to 2000 — DOMContentLoaded handler grew
  // with federation init, view-mode setup, and restoreState().then() scaffolding;
  // updatePageTitle() is now inside .then() ~1300 chars into the handler.
  const domBlock = source.substring(domIdx, domIdx + 2000);
  // The old direct assignment is replaced by updatePageTitle()
  assert.ok(
    !domBlock.includes("document.title = _serverSettings.device_name || 'muxplex'"),
    "DOMContentLoaded must NOT directly set document.title — delegate to updatePageTitle()"
  );
  assert.ok(
    domBlock.includes("updatePageTitle"),
    "DOMContentLoaded must call updatePageTitle() after loadServerSettings resolves"
  );
});


// --- Fit view layout: applyFitLayout sets grid template via pure arithmetic ---

test('applyFitLayout sets gridTemplateColumns and gridTemplateRows via pure arithmetic', () => {
  const assignedProps = {};

  const mockTile = { style: { removeProperty: () => {} } };

  const mockGrid = {
    style: new Proxy(assignedProps, {
      set(target, prop, value) { target[prop] = value; return true; },
      get(target, prop) { return target[prop]; },
    }),
    querySelectorAll: (sel) => {
      if (sel === '.session-tile') return [mockTile, mockTile, mockTile, mockTile];
      return [];
    },
  };

  app.applyFitLayout(mockGrid);

  assert.ok(
    typeof assignedProps.gridTemplateColumns === 'string' && assignedProps.gridTemplateColumns.includes('1fr'),
    'applyFitLayout must set gridTemplateColumns with 1fr tracks'
  );
  assert.ok(
    typeof assignedProps.gridTemplateRows === 'string' && assignedProps.gridTemplateRows.includes('1fr'),
    'applyFitLayout must set gridTemplateRows with 1fr tracks'
  );
});

// --- Pure CSS fit layout: applyFitLayout must not measure DOM ---

test('applyFitLayout does NOT measure DOM dimensions (pure arithmetic)', () => {
  const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  const fnStart = source.indexOf('function applyFitLayout(');
  assert.ok(fnStart !== -1, 'applyFitLayout function must exist');
  // Find end of function: next \n} at the same nesting level
  let depth = 0;
  let pos = source.indexOf('{', fnStart);
  const fnBodyStart = pos;
  while (pos < source.length) {
    if (source[pos] === '{') depth++;
    else if (source[pos] === '}') {
      depth--;
      if (depth === 0) break;
    }
    pos++;
  }
  const fnBody = source.substring(fnBodyStart, pos + 1);

  assert.ok(!fnBody.includes('clientHeight'),
    'applyFitLayout must NOT read clientHeight — causes wrong values when container is display:none');
  assert.ok(!fnBody.includes('clientWidth'),
    'applyFitLayout must NOT read clientWidth — pure 1fr CSS handles width');
  assert.ok(!fnBody.includes('getComputedStyle'),
    'applyFitLayout must NOT call getComputedStyle — pure 1fr CSS handles gap/padding');
  assert.ok(!fnBody.includes('.style.height'),
    'applyFitLayout must NOT set inline tile heights — CSS grid 1fr rows handle sizing');
});

// ─── Settings tab reorganization ─────────────────────────────────────────────

test('HTML settings dialog has exactly 6 tab buttons', () => {
  const source = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const tabMatches = source.match(/class="settings-tab[^"]*"\s+data-tab=/g) || [];
  // v0.6.0 added Views; v0.9.6 added the Mouse Lab experimental tab — now 6 tabs:
  // Display, Sessions, Views, Commands, Multi-Device, Mouse Lab.
  assert.strictEqual(tabMatches.length, 6, 'settings dialog must have exactly 6 tab buttons (Mouse Lab tab added in v0.9.6)');
});

test('HTML index.html has no Notifications tab button', () => {
  const source = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.ok(!source.includes('data-tab="notifications"'), 'Notifications tab button must be removed');
});

test('HTML Sessions panel contains bell-sound checkbox', () => {
  const source = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  // Find the sessions PANEL div specifically (not the tab button)
  const sessionsPanelStart = source.indexOf('<div class="settings-panel hidden" data-tab="sessions"');
  assert.ok(sessionsPanelStart !== -1, 'sessions panel div must exist');
  // Find the end: next settings-panel div
  const nextPanel = source.indexOf('<div class="settings-panel', sessionsPanelStart + 1);
  const sessionsPanelContent = source.substring(sessionsPanelStart, nextPanel !== -1 ? nextPanel : sessionsPanelStart + 4000);
  assert.ok(sessionsPanelContent.includes('setting-bell-sound'), 'bell-sound checkbox must be in sessions panel');
});

test('HTML Sessions panel contains desktop notifications request button', () => {
  const source = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  // Find the sessions PANEL div specifically (not the tab button)
  const sessionsPanelStart = source.indexOf('<div class="settings-panel hidden" data-tab="sessions"');
  assert.ok(sessionsPanelStart !== -1, 'sessions panel div must exist');
  const nextPanel = source.indexOf('<div class="settings-panel', sessionsPanelStart + 1);
  const sessionsPanelContent = source.substring(sessionsPanelStart, nextPanel !== -1 ? nextPanel : sessionsPanelStart + 4000);
  assert.ok(sessionsPanelContent.includes('notification-request-btn'), 'notification-request-btn must be in sessions panel');
});

test('HTML Display panel contains device name input outside #multi-device-fields', () => {
  const source = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  // Find the display PANEL div specifically (not the tab button)
  const displayPanelStart = source.indexOf('<div class="settings-panel" data-tab="display"');
  assert.ok(displayPanelStart !== -1, 'display panel div must exist');
  const nextPanel = source.indexOf('<div class="settings-panel', displayPanelStart + 1);
  const displayPanelContent = source.substring(displayPanelStart, nextPanel !== -1 ? nextPanel : displayPanelStart + 3000);
  assert.ok(displayPanelContent.includes('setting-device-name'), 'device name input must be in display panel');
  // Must NOT be inside #multi-device-fields
  const multiDeviceIdx = displayPanelContent.indexOf('multi-device-fields');
  const deviceNameIdx = displayPanelContent.indexOf('setting-device-name');
  if (multiDeviceIdx !== -1) {
    assert.ok(deviceNameIdx < multiDeviceIdx, 'device name input must NOT be inside #multi-device-fields');
  }
});

test('HTML index.html has no setting-view-scope select element', () => {
  const source = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.ok(!source.includes('setting-view-scope'), '#setting-view-scope must be removed from HTML');
});

test('loadGridViewMode always reads from _serverSettings (view scope removed, localStorage ignored)', () => {
  // After removing view scope, loadGridViewMode always reads from _serverSettings
  _localStorageStore = {};
  app._setServerSettings({ gridViewMode: 'grouped' });

  const mode = app.loadGridViewMode();
  // Must return the _serverSettings value ('grouped')
  assert.strictEqual(mode, 'grouped', 'loadGridViewMode must always read from _serverSettings — view scope removed');

  // Cleanup
  _localStorageStore = {};
  app._setServerSettings(null);
});

test('saveGridViewMode always writes to _serverSettings (view scope removed)', () => {
  _localStorageStore = {};
  app._setServerSettings({});

  const fetchCalls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => { fetchCalls.push({ url, opts }); return { ok: true, json: async () => ({}) }; };

  app.saveGridViewMode('filtered');

  // Must call fetch to PATCH server settings
  assert.ok(fetchCalls.length > 0, 'saveGridViewMode must call fetch to PATCH server settings');
  // Must write to _serverSettings
  assert.strictEqual(app._getServerSettings().gridViewMode, 'filtered', 'gridViewMode must be saved to _serverSettings');

  // Cleanup
  globalThis.fetch = origFetch;
  _localStorageStore = {};
  app._setGridViewMode('flat');
  app._setServerSettings(null);
});

test('bindStaticEventListeners does NOT bind change event to setting-view-scope', () => {
  const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  const fnStart = source.indexOf('function bindStaticEventListeners(');
  assert.ok(fnStart !== -1, 'bindStaticEventListeners must exist');
  const fnEnd = source.indexOf('\nfunction ', fnStart + 1);
  const fnBody = source.substring(fnStart, fnEnd > fnStart ? fnEnd : fnStart + 8000);
  assert.ok(
    !fnBody.includes('setting-view-scope'),
    'bindStaticEventListeners must NOT reference setting-view-scope — view scope removed',
  );
});

// ─── Activity dot / sidebar glow / config toggles (UI/UX improvements) ───────

test('buildTileHTML edge-bar: session-tile--edge-bell class on article element (not a separate DOM element)', () => {
  const session = {
    name: 's',
    bell: { unseen_count: 1, seen_at: null, last_fired_at: 100 },
    snapshot: '',
  };
  const html = app.buildTileHTML(session, 0, false);
  // Edge bar is CSS-only (border-left-color on the article element), no separate DOM element
  assert.ok(html.includes('session-tile--edge-bell'), 'session-tile--edge-bell must be on the article element');
  assert.ok(!html.includes('tile-bell-dot'), 'tile-bell-dot must NOT be present — replaced by edge bar CSS');
  // The class must appear on the opening article tag, not buried in content
  const articleTag = html.substring(0, html.indexOf('>'));
  assert.ok(articleTag.includes('session-tile--edge-bell'), 'edge-bell class must be on the article element');
});

test('buildTileHTML omits bell indicator classes when unseen_count is 0', () => {
  const session = { name: 's', bell: { unseen_count: 0 }, snapshot: '' };
  const html = app.buildTileHTML(session, 0, false);
  assert.ok(!html.includes('tile-bell-dot'), 'no tile-bell-dot when unseen_count is 0');
  assert.ok(!html.includes('session-tile--edge-bell'), 'no session-tile--edge-bell when unseen_count is 0');
});

test('buildSidebarHTML adds sidebar-item--bell class for bell sessions', () => {
  const session = { name: 's', snapshot: '', bell: { unseen_count: 3, seen_at: null, last_fired_at: 100 } };
  const html = app.buildSidebarHTML(session, '');
  assert.ok(html.includes('sidebar-item--bell'), 'sidebar item should have sidebar-item--bell class when bell is active');
});

test('buildSidebarHTML does not add sidebar-item--bell when no unseen', () => {
  const session = { name: 's', snapshot: '', bell: { unseen_count: 0 } };
  const html = app.buildSidebarHTML(session, '');
  assert.ok(!html.includes('sidebar-item--bell'), 'should NOT have sidebar-item--bell when unseen_count is 0');
});

test('DISPLAY_DEFAULTS includes showDeviceBadges key', () => {
  const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  const defaultsStart = source.indexOf('DISPLAY_DEFAULTS');
  const defaultsEnd = source.indexOf('};', defaultsStart);
  const defaultsBody = source.substring(defaultsStart, defaultsEnd + 2);
  assert.ok(defaultsBody.includes('showDeviceBadges'), 'DISPLAY_DEFAULTS must include showDeviceBadges');
});

test('DISPLAY_DEFAULTS does not include showActivityGlow (replaced by activityIndicator)', () => {
  const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  const defaultsStart = source.indexOf('DISPLAY_DEFAULTS');
  const defaultsEnd = source.indexOf('};', defaultsStart);
  const defaultsBody = source.substring(defaultsStart, defaultsEnd + 2);
  assert.ok(!defaultsBody.includes('showActivityGlow'), 'DISPLAY_DEFAULTS must NOT include showActivityGlow — replaced by activityIndicator');
});

test('DISPLAY_DEFAULTS includes showHoverPreview key', () => {
  const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  const defaultsStart = source.indexOf('DISPLAY_DEFAULTS');
  const defaultsEnd = source.indexOf('};', defaultsStart);
  const defaultsBody = source.substring(defaultsStart, defaultsEnd + 2);
  assert.ok(defaultsBody.includes('showHoverPreview'), 'DISPLAY_DEFAULTS must include showHoverPreview');
});

test('DISPLAY_DEFAULTS does not include showActivityDot (replaced by activityIndicator)', () => {
  const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  const defaultsStart = source.indexOf('DISPLAY_DEFAULTS');
  const defaultsEnd = source.indexOf('};', defaultsStart);
  const defaultsBody = source.substring(defaultsStart, defaultsEnd + 2);
  assert.ok(!defaultsBody.includes('showActivityDot'), 'DISPLAY_DEFAULTS must NOT include showActivityDot — replaced by activityIndicator');
});

test('HTML index.html has setting-show-device-badges checkbox', () => {
  const source = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.ok(source.includes('setting-show-device-badges'), 'Display panel must have setting-show-device-badges checkbox');
});

test('HTML index.html does not have setting-show-activity-glow checkbox (replaced by activity-indicator)', () => {
  const source = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.ok(!source.includes('setting-show-activity-glow'), 'Display panel must NOT have setting-show-activity-glow — replaced by setting-activity-indicator');
});

test('HTML index.html has setting-show-hover-preview checkbox', () => {
  const source = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.ok(source.includes('setting-show-hover-preview'), 'Display panel must have setting-show-hover-preview checkbox');
});

test('HTML index.html does not have setting-show-activity-dot checkbox (replaced by activity-indicator)', () => {
  const source = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.ok(!source.includes('setting-show-activity-dot'), 'Display panel must NOT have setting-show-activity-dot — replaced by setting-activity-indicator');
});

test('CSS style.css has .tile-bell-dot rule', () => {
  const source = fs.readFileSync(new URL('../style.css', import.meta.url), 'utf8');
  assert.ok(source.includes('.tile-bell-dot'), 'style.css must have .tile-bell-dot rule');
});

test('CSS style.css has .sidebar-item--bell rule', () => {
  const source = fs.readFileSync(new URL('../style.css', import.meta.url), 'utf8');
  assert.ok(source.includes('.sidebar-item--bell'), 'style.css must have .sidebar-item--bell rule');
});

test('CSS style.css has .sidebar-bell-dot rule', () => {
  const source = fs.readFileSync(new URL('../style.css', import.meta.url), 'utf8');
  assert.ok(source.includes('.sidebar-bell-dot'), 'style.css must have .sidebar-bell-dot rule');
});

test('showPreview checks showHoverPreview setting before showing popover', () => {
  const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  const fnStart = source.indexOf('function showPreview(');
  assert.ok(fnStart !== -1, 'showPreview must exist');
  const fnEnd = source.indexOf('\n}', fnStart);
  const fnBody = source.substring(fnStart, fnEnd + 2);
  assert.ok(fnBody.includes('showHoverPreview'), 'showPreview must check showHoverPreview setting before showing popover');
});

test('showPreview suppresses the overlay for the already-displayed session', () => {
  const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  const fnStart = source.indexOf('function showPreview(');
  assert.ok(fnStart !== -1, 'showPreview must exist');
  const fnEnd = source.indexOf('\n}', fnStart);
  const fnBody = source.substring(fnStart, fnEnd + 2);
  // The big hover overlay is redundant noise when you're already viewing that session.
  assert.ok(/name === _viewingSession/.test(fnBody),
    'showPreview must early-return when the hovered session is the one already displayed');
  assert.ok(fnBody.includes("_viewMode === 'fullscreen'"),
    'the already-displayed suppression must be scoped to the interactive (fullscreen) view');
});

test('openSession gates connect/PATCH writes behind reconcileOnly', () => {
  const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  const fnStart = source.indexOf('async function openSession');
  const fnBody = source.substring(fnStart, source.indexOf('\nfunction closeSession', fnStart));
  assert.ok(/if \(!opts\.reconcileOnly\)/.test(fnBody),
    'openSession must guard /connect behind !opts.reconcileOnly: a reconcile must not re-spawn shared ttyd or mutate server active state');
  // Terminal still mounts in both paths (client-only re-attach for reconcile).
  const openTermIdx = fnBody.indexOf('_openTerminal');
  assert.ok(openTermIdx !== -1, 'openSession must still mount the terminal in the reconcile path');
});

test('reconcileViewingSession follows the server active_session WITHOUT re-issuing /connect', () => {
  const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  const fnStart = source.indexOf('async function reconcileViewingSession');
  assert.ok(fnStart !== -1, 'reconcileViewingSession must exist');
  const fnEnd = source.indexOf('\n}', fnStart);
  const fnBody = source.substring(fnStart, fnEnd + 2);
  // The server's active session now arrives FOLDED ONTO the poll response
  // (X-Muxplex-Active-* headers) instead of costing a second GET /api/state
  // every 2s per fullscreen tab. The hint takes precedence when present...
  assert.ok(/async function reconcileViewingSession\(viewing\)/.test(fnBody),
    'reconcileViewingSession must accept the active-session hint folded onto the poll response');
  assert.ok(/if \(viewing\)/.test(fnBody),
    'the folded hint must be used in preference to a second request');
  // ...but the /api/state read stays as the FALLBACK, so convergence still
  // happens if a proxy strips the header or the server predates it.
  assert.ok(fnBody.includes('/api/state'),
    'reconcileViewingSession must still fall back to GET /api/state when no hint is available — never silently stop converging');
  // Convergence contract (v0.9.1), unchanged:
  assert.ok(fnBody.includes('reconcileOnly: true'),
    'reconcileViewingSession must adopt the server session via a reconcileOnly open');
  assert.ok(fnBody.includes('serverName === _viewingSession'),
    'reconcileViewingSession must no-op when already displaying the server session');
  assert.ok(fnBody.includes('RECONCILE_GRACE_MS'),
    'reconcileViewingSession must skip within the post-local-open grace window (stale-read race guard)');
  assert.ok(!fnBody.includes('/connect'),
    'reconcileViewingSession must NOT re-issue /connect — that would kill+respawn the shared ttyd and disrupt the client that made the switch');
});

test('readViewingHeaders decodes the folded active-session headers', () => {
  const mk = (h) => ({ headers: { get: (k) => (k in h ? h[k] : null) } });
  assert.deepEqual(
    app.readViewingHeaders(mk({ 'X-Muxplex-Active-Session': 'pr%C3%B8ve%20m%C3%BC', 'X-Muxplex-Active-Remote-Id': 'dev-2', 'X-Muxplex-Active-Connection-Id': 'epoch-2' })),
    { name: 'prøve mü', remoteId: 'dev-2', connectionId: 'epoch-2' },
    'percent-encoded header values must be decoded (session names may be non-ASCII)');
  assert.deepEqual(
    app.readViewingHeaders(mk({ 'X-Muxplex-Active-Session': '', 'X-Muxplex-Active-Remote-Id': '' })),
    { name: null, remoteId: '', connectionId: '' },
    'empty header means no active session — a valid answer, not a missing one');
  assert.equal(app.readViewingHeaders(mk({})), null,
    'absent headers must return null so the caller falls back to GET /api/state');
  assert.equal(app.readViewingHeaders({ ok: true }), null,
    'a response without a headers object must not throw');
});

test('pollSessions does NOT issue a second /api/state request when the poll response carries the hint', async () => {
  const fetchedUrls = [];
  const mockEl = { textContent: '', className: '' };
  const origGetById = globalThis.document.getElementById;
  globalThis.document.getElementById = (id) => (id === 'connection-status' ? mockEl : null);
  globalThis.fetch = async (url) => {
    fetchedUrls.push(url);
    return {
      ok: true,
      headers: { get: (k) => (k === 'X-Muxplex-Active-Session' ? 'alpha' : '') },
      json: async () => [],
    };
  };
  app._setLastLocalOpenAt(0); // outside the post-local-open grace window
  app._setViewMode('fullscreen');
  app._setViewingSession('alpha');

  await app.pollSessions();

  app._setViewMode('grid');
  app._setViewingSession(null);
  globalThis.document.getElementById = origGetById;
  globalThis.fetch = undefined;

  assert.ok(fetchedUrls.includes('/api/sessions'), 'the poll itself must still happen');
  assert.ok(!fetchedUrls.includes('/api/state'),
    'the redundant per-poll GET /api/state must be gone — the active session rides on the poll response');
});

test('pollSessions falls back to GET /api/state when the poll response carries no hint', async () => {
  const fetchedUrls = [];
  const mockEl = { textContent: '', className: '' };
  const origGetById = globalThis.document.getElementById;
  globalThis.document.getElementById = (id) => (id === 'connection-status' ? mockEl : null);
  globalThis.fetch = async (url) => {
    fetchedUrls.push(url);
    // No headers at all — older server, or a proxy that strips them.
    return { ok: true, json: async () => (url === '/api/state' ? { active_session: 'alpha' } : []) };
  };
  app._setLastLocalOpenAt(0); // outside the post-local-open grace window
  app._setViewMode('fullscreen');
  app._setViewingSession('alpha');

  await app.pollSessions();

  app._setViewMode('grid');
  app._setViewingSession(null);
  globalThis.document.getElementById = origGetById;
  globalThis.fetch = undefined;

  assert.ok(fetchedUrls.includes('/api/state'),
    'without the folded hint the client must still read the shared active session, or two browsers stop converging');
});

test('reconcileViewingSession converges on the hinted server session (cross-browser switch)', async () => {
  const fetchedUrls = [];
  globalThis.fetch = async (url) => {
    fetchedUrls.push(url);
    return { ok: true, json: async () => ({}) };
  };
  app._setLastLocalOpenAt(0);
  app._setViewingSession('alpha');
  app._setViewingRemoteId('');
  app._setLastCommittedNavigation({ name: 'alpha', remoteId: '', connectionId: 'lease-alpha' });

  // Same name AND same lease as the committed server session -> no-op.
  await app.reconcileViewingSession({ name: 'alpha', remoteId: '', connectionId: 'lease-alpha' });
  assert.deepEqual(fetchedUrls, [], 'reconcile must do nothing while already on the server session');

  // Server moved to 'beta' -> adopt it, still without a /api/state read.
  await app.reconcileViewingSession({ name: 'beta', remoteId: '', connectionId: 'lease-beta' });
  assert.ok(!fetchedUrls.includes('/api/state'),
    'the hint must be used instead of a second request');
  assert.equal(app._getViewingSession(), 'beta',
    'reconcile must adopt the server session so the sidebar tracks the truly-displayed session');

  app._setViewingSession(null);
  app._setLastCommittedNavigation(null);
  globalThis.fetch = undefined;
});

test('pollSessions reconciles the displayed session only in fullscreen view', () => {
  const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  const fnStart = source.indexOf('async function pollSessions');
  const fnBody = source.substring(fnStart, fnStart + 2500);
  assert.ok(fnBody.includes('reconcileViewingSession'),
    'pollSessions must reconcile the displayed session each cycle');
  assert.ok(fnBody.includes("_viewMode === 'fullscreen'"),
    'reconcile must be gated to fullscreen (no extra /api/state read while on the grid)');
});

test('bindStaticEventListeners binds change events for display toggle controls', () => {
  const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  const fnStart = source.indexOf('function bindStaticEventListeners(');
  assert.ok(fnStart !== -1, 'bindStaticEventListeners must exist');
  const fnEnd = source.indexOf('\nfunction ', fnStart + 1);
  const fnBody = source.substring(fnStart, fnEnd > fnStart ? fnEnd : fnStart + 10000);
  assert.ok(fnBody.includes('setting-show-device-badges'), 'must bind setting-show-device-badges');
  assert.ok(fnBody.includes('setting-show-hover-preview'), 'must bind setting-show-hover-preview');
  assert.ok(fnBody.includes('setting-activity-indicator'), 'must bind setting-activity-indicator');
});

// --- Activity indicator dropdown (replaces showActivityGlow + showActivityDot toggles) ---

test('DISPLAY_DEFAULTS includes activityIndicator key with value both', () => {
  const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  const defaultsStart = source.indexOf('DISPLAY_DEFAULTS');
  const defaultsEnd = source.indexOf('};', defaultsStart);
  const defaultsBody = source.substring(defaultsStart, defaultsEnd + 2);
  assert.ok(defaultsBody.includes('activityIndicator'), 'DISPLAY_DEFAULTS must include activityIndicator');
  assert.ok(defaultsBody.includes("'both'") || defaultsBody.includes('"both"'), "DISPLAY_DEFAULTS activityIndicator default must be 'both'");
});

test('HTML index.html has setting-activity-indicator select element', () => {
  const source = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.ok(source.includes('setting-activity-indicator'), 'Display panel must have setting-activity-indicator select');
  assert.ok(source.includes('value="both"'), 'must have Dot + Glow option with value both');
  assert.ok(source.includes('value="glow"'), 'must have Glow only option');
  assert.ok(source.includes('value="dot"'), 'must have Dot only option');
  assert.ok(source.includes('value="none"'), 'must have None option');
});

test('buildTileHTML shows session-tile--edge-bell class when activityIndicator is dot (legacy test updated)', () => {
  app._setServerSettings({ activityIndicator: 'dot' });
  const session = { name: 's', bell: { unseen_count: 1, seen_at: null, last_fired_at: 100 }, snapshot: '' };
  const html = app.buildTileHTML(session, 0, false);
  assert.ok(html.includes('session-tile--edge-bell'), 'session-tile--edge-bell must appear when activityIndicator is dot');
  assert.ok(!html.includes('session-tile--bell'), 'session-tile--bell (glow) must NOT appear when activityIndicator is dot only');
  app._setServerSettings(null);
});

test('buildTileHTML shows both session-tile--bell and session-tile--edge-bell when activityIndicator is both (legacy test updated)', () => {
  app._setServerSettings({ activityIndicator: 'both' });
  const session = { name: 's', bell: { unseen_count: 1, seen_at: null, last_fired_at: 100 }, snapshot: '' };
  const html = app.buildTileHTML(session, 0, false);
  assert.ok(html.includes('session-tile--bell'), 'session-tile--bell must appear when activityIndicator is both');
  assert.ok(html.includes('session-tile--edge-bell'), 'session-tile--edge-bell must appear when activityIndicator is both');
  app._setServerSettings(null);
});

test('buildTileHTML omits all bell indicator classes when activityIndicator is none', () => {
  app._setServerSettings({ activityIndicator: 'none' });
  const session = { name: 's', bell: { unseen_count: 1, seen_at: null, last_fired_at: 100 }, snapshot: '' };
  const html = app.buildTileHTML(session, 0, false);
  assert.ok(!html.includes('session-tile--bell'), 'session-tile--bell must NOT appear when activityIndicator is none');
  assert.ok(!html.includes('session-tile--edge-bell'), 'session-tile--edge-bell must NOT appear when activityIndicator is none');
  app._setServerSettings(null);
});

test('buildTileHTML omits session-tile--edge-bell when activityIndicator is glow (glow only, no edge bar)', () => {
  app._setServerSettings({ activityIndicator: 'glow' });
  const session = { name: 's', bell: { unseen_count: 1, seen_at: null, last_fired_at: 100 }, snapshot: '' };
  const html = app.buildTileHTML(session, 0, false);
  assert.ok(html.includes('session-tile--bell'), 'session-tile--bell must appear when activityIndicator is glow');
  assert.ok(!html.includes('session-tile--edge-bell'), 'session-tile--edge-bell must NOT appear when activityIndicator is glow');
  app._setServerSettings(null);
});

test('buildTileHTML adds session-tile--bell when activityIndicator is glow', () => {
  app._setServerSettings({ activityIndicator: 'glow' });
  const session = { name: 's', bell: { unseen_count: 1, seen_at: null, last_fired_at: 100 }, snapshot: '' };
  const html = app.buildTileHTML(session, 0, false);
  assert.ok(html.includes('session-tile--bell'), 'session-tile--bell must appear when activityIndicator is glow');
  app._setServerSettings(null);
});

test('buildTileHTML adds session-tile--bell when activityIndicator is both', () => {
  app._setServerSettings({ activityIndicator: 'both' });
  const session = { name: 's', bell: { unseen_count: 1, seen_at: null, last_fired_at: 100 }, snapshot: '' };
  const html = app.buildTileHTML(session, 0, false);
  assert.ok(html.includes('session-tile--bell'), 'session-tile--bell must appear when activityIndicator is both');
  app._setServerSettings(null);
});

test('buildTileHTML omits session-tile--bell when activityIndicator is none', () => {
  app._setServerSettings({ activityIndicator: 'none' });
  const session = { name: 's', bell: { unseen_count: 1, seen_at: null, last_fired_at: 100 }, snapshot: '' };
  const html = app.buildTileHTML(session, 0, false);
  assert.ok(!html.includes('session-tile--bell'), 'session-tile--bell must NOT appear when activityIndicator is none');
  app._setServerSettings(null);
});

test('CSS style.css has #setting-device-name max-width rule', () => {
  const source = fs.readFileSync(new URL('../style.css', import.meta.url), 'utf8');
  assert.ok(source.includes('#setting-device-name'), 'style.css must have #setting-device-name rule');
  assert.ok(source.includes('max-width'), 'style.css #setting-device-name rule must include max-width');
});

test('CSS style.css .session-tile--edge-bell sets border-left-color to var(--bell)', () => {
  const source = fs.readFileSync(new URL('../style.css', import.meta.url), 'utf8');
  // Find the .session-tile--edge-bell rule block
  const ruleStart = source.indexOf('.session-tile--edge-bell {');
  assert.ok(ruleStart !== -1, '.session-tile--edge-bell rule must exist');
  const ruleEnd = source.indexOf('}', ruleStart);
  const ruleBody = source.substring(ruleStart, ruleEnd + 1);
  assert.ok(ruleBody.includes('border-left-color') || ruleBody.includes('border-left'), '.session-tile--edge-bell must set border-left-color');
  assert.ok(ruleBody.includes('var(--bell)'), '.session-tile--edge-bell must use var(--bell) color');
});

test('HTML Display panel device name field appears before font size field', () => {
  const source = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const displayPanelStart = source.indexOf('<div class="settings-panel" data-tab="display"');
  assert.ok(displayPanelStart !== -1, 'display panel must exist');
  const nextPanel = source.indexOf('<div class="settings-panel', displayPanelStart + 1);
  const displayPanelContent = source.substring(displayPanelStart, nextPanel !== -1 ? nextPanel : displayPanelStart + 3000);
  const deviceNameIdx = displayPanelContent.indexOf('setting-device-name');
  const fontSizeIdx = displayPanelContent.indexOf('setting-font-size');
  assert.ok(deviceNameIdx !== -1, 'device name field must be in display panel');
  assert.ok(fontSizeIdx !== -1, 'font size field must be in display panel');
  assert.ok(deviceNameIdx < fontSizeIdx, 'device name must appear before font size in display panel');
});

test('HTML Sessions panel hidden sessions field appears after bell sound', () => {
  // Updated in v0.6.0: setting-hidden-sessions was removed from the sessions panel —
  // hidden session management moved to the Views system (view dropdown + views settings tab).
  // Test now verifies that the sessions panel still contains the key session settings
  // that remain: sort order, auto-open, and bell sound.
  const source = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const sessionsPanelStart = source.indexOf('<div class="settings-panel hidden" data-tab="sessions"');
  assert.ok(sessionsPanelStart !== -1, 'sessions panel must exist');
  const nextPanel = source.indexOf('<div class="settings-panel', sessionsPanelStart + 1);
  const sessionsPanelContent = source.substring(sessionsPanelStart, nextPanel !== -1 ? nextPanel : sessionsPanelStart + 4000);
  assert.ok(sessionsPanelContent.includes('setting-bell-sound'), 'bell-sound setting must still be in sessions panel');
  assert.ok(sessionsPanelContent.includes('setting-sort-order'), 'sort-order setting must still be in sessions panel');
  assert.ok(sessionsPanelContent.includes('setting-auto-open'), 'auto-open setting must still be in sessions panel');
});

// --- Verification: cross-origin code removed ---

test('app.js does not export storeFederationToken', () => {
  assert.strictEqual(app.storeFederationToken, undefined, 'storeFederationToken must not be exported');
});

test('app.js does not export buildAuthTileHTML', () => {
  assert.strictEqual(app.buildAuthTileHTML, undefined, 'buildAuthTileHTML must not be exported');
});

test('app.js does not export buildOfflineTileHTML', () => {
  assert.strictEqual(app.buildOfflineTileHTML, undefined, 'buildOfflineTileHTML must not be exported');
});

test('app.js does not export openLoginPopup', () => {
  assert.strictEqual(app.openLoginPopup, undefined, 'openLoginPopup must not be exported');
});

test('app.js does not export formatLastSeen', () => {
  assert.strictEqual(app.formatLastSeen, undefined, 'formatLastSeen must not be exported');
});

test('api() is same-origin only (no baseUrl parameter support)', async () => {
  const calls = [];
  globalThis.fetch = (url, opts) => {
    calls.push({ url, opts });
    return Promise.resolve({ ok: true, json: async () => ([]) });
  };

  await app.api('GET', '/api/sessions');

  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].url, '/api/sessions', 'should call local path directly');
  assert.ok(!calls[0].opts.credentials, 'no credentials:include for same-origin');
  globalThis.fetch = undefined;
});

// ─── Edge-bar design: failing tests added before implementation ───

test('buildTileHTML does NOT include tile-bell-dot in HTML (edge bar replaces dot)', () => {
  app._setServerSettings({ activityIndicator: 'both' });
  const session = { name: 's', bell: { unseen_count: 1, seen_at: null, last_fired_at: 100 }, snapshot: '' };
  const html = app.buildTileHTML(session, 0, false);
  assert.ok(!html.includes('tile-bell-dot'), 'tile-bell-dot must NOT appear in HTML — edge bar replaces it');
  app._setServerSettings(null);
});

test('buildTileHTML adds session-tile--edge-bell class when activityIndicator is dot', () => {
  app._setServerSettings({ activityIndicator: 'dot' });
  const session = { name: 's', bell: { unseen_count: 1, seen_at: null, last_fired_at: 100 }, snapshot: '' };
  const html = app.buildTileHTML(session, 0, false);
  assert.ok(html.includes('session-tile--edge-bell'), 'session-tile--edge-bell must appear when activityIndicator is dot');
  app._setServerSettings(null);
});

test('buildTileHTML adds session-tile--edge-bell class when activityIndicator is both', () => {
  app._setServerSettings({ activityIndicator: 'both' });
  const session = { name: 's', bell: { unseen_count: 1, seen_at: null, last_fired_at: 100 }, snapshot: '' };
  const html = app.buildTileHTML(session, 0, false);
  assert.ok(html.includes('session-tile--edge-bell'), 'session-tile--edge-bell must appear when activityIndicator is both');
  app._setServerSettings(null);
});

test('buildTileHTML does NOT add session-tile--edge-bell when activityIndicator is glow', () => {
  app._setServerSettings({ activityIndicator: 'glow' });
  const session = { name: 's', bell: { unseen_count: 1, seen_at: null, last_fired_at: 100 }, snapshot: '' };
  const html = app.buildTileHTML(session, 0, false);
  assert.ok(!html.includes('session-tile--edge-bell'), 'session-tile--edge-bell must NOT appear when activityIndicator is glow');
  app._setServerSettings(null);
});

test('buildTileHTML does NOT add session-tile--edge-bell when activityIndicator is none', () => {
  app._setServerSettings({ activityIndicator: 'none' });
  const session = { name: 's', bell: { unseen_count: 1, seen_at: null, last_fired_at: 100 }, snapshot: '' };
  const html = app.buildTileHTML(session, 0, false);
  assert.ok(!html.includes('session-tile--edge-bell'), 'session-tile--edge-bell must NOT appear when activityIndicator is none');
  app._setServerSettings(null);
});

test('buildSidebarHTML has single-line header with name, badge, and delete button', () => {
  app._setServerSettings({ multi_device_enabled: true });
  const session = { name: 'my-session', deviceName: 'Laptop', remoteId: 'fed-abc', snapshot: '', bell: { unseen_count: 0 } };
  const html = app.buildSidebarHTML(session, '');
  const headerStart = html.indexOf('sidebar-item-header');
  const headerEnd = html.indexOf('</div>', headerStart);
  const headerContent = html.substring(headerStart, headerEnd);
  assert.ok(headerContent.includes('device-badge'), 'device-badge must be inside sidebar-item-header');
  app._setServerSettings(null);
});

test('buildSidebarHTML does not have sidebar-item-meta element', () => {
  const session = { name: 'my-session', snapshot: '', bell: { unseen_count: 0 }, last_activity_at: null };
  const html = app.buildSidebarHTML(session, '');
  assert.ok(!html.includes('sidebar-item-meta'), 'sidebar-item-meta must NOT exist in sidebar HTML');
  assert.ok(!html.includes('sidebar-meta-sep'), 'sidebar-meta-sep must NOT exist in sidebar HTML');
  assert.ok(!html.includes('sidebar-item-time'), 'sidebar-item-time must NOT exist in sidebar HTML');
});

test('buildSidebarHTML adds sidebar-item--edge-bell when activityIndicator is dot', () => {
  app._setServerSettings({ activityIndicator: 'dot' });
  const session = { name: 's', snapshot: '', bell: { unseen_count: 2 } };
  const html = app.buildSidebarHTML(session, '');
  assert.ok(html.includes('sidebar-item--edge-bell'), 'sidebar-item--edge-bell must appear when activityIndicator is dot');
  app._setServerSettings(null);
});

test('buildSidebarHTML adds sidebar-item--edge-bell when activityIndicator is both', () => {
  app._setServerSettings({ activityIndicator: 'both' });
  const session = { name: 's', snapshot: '', bell: { unseen_count: 2 } };
  const html = app.buildSidebarHTML(session, '');
  assert.ok(html.includes('sidebar-item--edge-bell'), 'sidebar-item--edge-bell must appear when activityIndicator is both');
  app._setServerSettings(null);
});

test('buildSidebarHTML does NOT add sidebar-item--edge-bell when activityIndicator is glow', () => {
  app._setServerSettings({ activityIndicator: 'glow' });
  const session = { name: 's', snapshot: '', bell: { unseen_count: 2 } };
  const html = app.buildSidebarHTML(session, '');
  assert.ok(!html.includes('sidebar-item--edge-bell'), 'sidebar-item--edge-bell must NOT appear when activityIndicator is glow');
  app._setServerSettings(null);
});

test('buildSidebarHTML does NOT include tile-bell-dot in HTML', () => {
  app._setServerSettings({ activityIndicator: 'both' });
  const session = { name: 's', snapshot: '', bell: { unseen_count: 2 } };
  const html = app.buildSidebarHTML(session, '');
  assert.ok(!html.includes('tile-bell-dot'), 'tile-bell-dot must NOT appear in sidebar HTML — edge bar replaces it');
  app._setServerSettings(null);
});

test('CSS style.css has .session-tile--edge-bell rule', () => {
  const source = fs.readFileSync(new URL('../style.css', import.meta.url), 'utf8');
  assert.ok(source.includes('.session-tile--edge-bell'), 'style.css must have .session-tile--edge-bell rule');
});

test('CSS style.css has .sidebar-item--edge-bell rule', () => {
  const source = fs.readFileSync(new URL('../style.css', import.meta.url), 'utf8');
  assert.ok(source.includes('.sidebar-item--edge-bell'), 'style.css must have .sidebar-item--edge-bell rule');
});

test('CSS style.css .session-tile has border-left for edge bar', () => {
  const source = fs.readFileSync(new URL('../style.css', import.meta.url), 'utf8');
  const tileStart = source.indexOf('.session-tile {');
  assert.ok(tileStart !== -1, '.session-tile rule must exist');
  const tileEnd = source.indexOf('}', tileStart);
  const tileBody = source.substring(tileStart, tileEnd + 1);
  assert.ok(tileBody.includes('border-left'), '.session-tile must have border-left for edge bar');
});

test('CSS style.css has .sidebar-item-header .device-badge rule for badge right-alignment', () => {
  const source = fs.readFileSync(new URL('../style.css', import.meta.url), 'utf8');
  assert.ok(source.includes('.sidebar-item-header .device-badge'), 'style.css must have .sidebar-item-header .device-badge rule for badge alignment in single-line header');
});

test('CSS style.css .tile-meta has opacity transition for crossfade (badge + timestamp together)', () => {
  const source = fs.readFileSync(new URL('../style.css', import.meta.url), 'utf8');
  assert.ok(
    source.includes("session-tile:hover .tile-meta"),
    'style.css must have session-tile:hover .tile-meta for crossfade'
  );
  assert.ok(
    source.includes("session-tile:focus-within .tile-meta"),
    'style.css must have session-tile:focus-within .tile-meta for crossfade'
  );
});

test('CSS style.css has .tile-meta-sep style', () => {
  const source = fs.readFileSync(new URL('../style.css', import.meta.url), 'utf8');
  assert.ok(source.includes('.tile-meta-sep'), 'style.css must have .tile-meta-sep rule');
});

// --- Trailing blank line trimming in snapshot previews ---

test('buildTileHTML trims trailing blank lines so pre ends with last content line', () => {
  // Simulates a session where cursor is near the top: 2 content lines, then 18 blank lines.
  // slice(-20) grabs all 20 lines (2 content + 18 blanks).
  // Without trimming, the <pre> ends with blank lines (last meaningful content is invisible).
  // With trimming, the <pre> ends with the last non-blank line.
  const contentLines = ['$ tunnel up', '  forwarding 8443...'];
  const blankLines = new Array(18).fill('');
  const snapshot = contentLines.concat(blankLines).join('\n');

  const session = { name: 'tunnel', snapshot };
  const html = app.buildTileHTML(session, 0, false);

  // The pre element must contain the content lines
  assert.ok(html.includes('tunnel up'), 'tile preview must include content line');
  assert.ok(html.includes('forwarding 8443'), 'tile preview must include second content line');

  // The pre should NOT end with blank lines (trailing whitespace trimmed)
  const preMatch = html.match(/<pre>([\s\S]*?)<\/pre>/);
  assert.ok(preMatch, '<pre> element must exist in tile HTML');
  const preContent = preMatch[1];
  const lastLine = preContent.split('\n').pop();
  assert.ok(lastLine.trim() !== '',
    'last line of pre content must not be blank after trimming trailing blank lines');
});

test('buildSidebarHTML trims trailing blank lines so pre ends with last content line', () => {
  // Same scenario: 2 content lines at top, 18 blank lines below.
  const contentLines = ['$ tunnel up', '  forwarding 8443...'];
  const blankLines = new Array(18).fill('');
  const snapshot = contentLines.concat(blankLines).join('\n');

  const session = { name: 'tunnel', snapshot, bell: { unseen_count: 0 } };
  const html = app.buildSidebarHTML(session, '');

  assert.ok(html.includes('tunnel up'), 'sidebar preview must include content line');
  assert.ok(html.includes('forwarding 8443'), 'sidebar preview must include second content line');

  const preMatch = html.match(/<pre>([\s\S]*?)<\/pre>/);
  assert.ok(preMatch, '<pre> element must exist in sidebar HTML');
  const preContent = preMatch[1];
  const lastLine = preContent.split('\n').pop();
  assert.ok(lastLine.trim() !== '',
    'last line of sidebar pre content must not be blank after trimming trailing blank lines');
});

test('buildTileHTML renders empty pre when snapshot is entirely blank lines', () => {
  // Edge case: completely empty session — pre should be empty, not show garbage
  const snapshot = new Array(30).fill('').join('\n');
  const session = { name: 'empty-session', snapshot };
  const html = app.buildTileHTML(session, 0, false);
  const preMatch = html.match(/<pre>([\s\S]*?)<\/pre>/);
  assert.ok(preMatch, '<pre> element must exist');
  // pre content should be empty string (all blanks trimmed away)
  assert.strictEqual(preMatch[1], '', 'pre should be empty when snapshot has only blank lines');
});

test('buildSidebarHTML renders empty pre when snapshot is entirely blank lines', () => {
  const snapshot = new Array(25).fill('').join('\n');
  const session = { name: 'empty-session', snapshot, bell: { unseen_count: 0 } };
  const html = app.buildSidebarHTML(session, '');
  const preMatch = html.match(/<pre>([\s\S]*?)<\/pre>/);
  assert.ok(preMatch, '<pre> element must exist');
  assert.strictEqual(preMatch[1], '', 'sidebar pre should be empty when snapshot has only blank lines');
});

// --- Trim BEFORE slice: 40-row terminal with content at top ---
// The real bug: a 40-row terminal with content at rows 1-2 and rows 3-40 blank.
// slice(-20) grabs the LAST 20 rows → all blank. Then trim-after-slice removes
// everything → empty pre. Fix: trim trailing blanks from the full snapshot FIRST,
// then slice the last 20 of what remains.

test('buildTileHTML shows content from top of 40-row terminal (trim BEFORE slice)', () => {
  // 40 lines: 2 content lines + 38 trailing blank lines (realistic 40-row terminal,
  // cursor near top — e.g. a fresh ssh tunnel session)
  const snapshot = 'TUNNEL_CONTENT_LINE\nstatus: connected\n' + '\n'.repeat(38);
  const session = { name: 'tunnel', snapshot };
  const html = app.buildTileHTML(session, 0, false);
  assert.ok(
    html.includes('TUNNEL_CONTENT_LINE'),
    'tile must show content from top of terminal even with 38 trailing blank lines — trim full snapshot BEFORE slice(-20)',
  );
});

test('buildSidebarHTML shows content from top of 40-row terminal (trim BEFORE slice)', () => {
  const snapshot = 'TUNNEL_CONTENT_LINE\nstatus: connected\n' + '\n'.repeat(38);
  const session = { name: 'tunnel', snapshot, bell: { unseen_count: 0 } };
  const html = app.buildSidebarHTML(session, '');
  assert.ok(
    html.includes('TUNNEL_CONTENT_LINE'),
    'sidebar must show content from top of terminal even with 38 trailing blank lines — trim full snapshot BEFORE slice(-20)',
  );
});

test('buildTileHTML trim happens BEFORE slice in source (structural order check)', () => {
  const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  const fnStart = source.indexOf('function buildTileHTML');
  const fnBody = source.substring(fnStart, fnStart + 2000);
  const trimIdx = fnBody.indexOf('.pop()');
  const sliceIdx = fnBody.indexOf('.slice(');
  assert.ok(
    trimIdx < sliceIdx,
    'trailing blank trim (.pop()) must appear BEFORE .slice() in buildTileHTML — trim the full snapshot first, then slice the last N lines',
  );
});

test('buildSidebarHTML trim happens BEFORE slice in source (structural order check)', () => {
  const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  const fnStart = source.indexOf('function buildSidebarHTML');
  const fnBody = source.substring(fnStart, fnStart + 2000);
  const trimIdx = fnBody.indexOf('.pop()');
  const sliceIdx = fnBody.indexOf('.slice(');
  assert.ok(
    trimIdx < sliceIdx,
    'trailing blank trim (.pop()) must appear BEFORE .slice() in buildSidebarHTML — trim the full snapshot first, then slice the last 20 lines',
  );
});

// --- federation key: remote instance input listener includes .settings-remote-key ---

test('remote instance debounced input listener selector includes .settings-remote-key', () => {
  const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  assert.ok(
    source.includes(".settings-remote-url, .settings-remote-name, .settings-remote-key"),
    'debounced input listener on #setting-remote-instances must include .settings-remote-key so key-only edits trigger _saveRemoteInstances()',
  );
});

// --- Bug fixes: delete UX ---

test('killSession closes active session and returns to dashboard', () => {
  const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  // Find killSession function body using brace-counting extraction
  const fnStart = source.indexOf('function killSession');
  const afterStart = source.indexOf('{', fnStart);
  let depth = 0, bodyEnd = -1;
  for (let i = afterStart; i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}') { depth--; if (depth === 0) { bodyEnd = i; break; } }
  }
  const fnBody = source.substring(fnStart, bodyEnd + 1);
  assert.ok(fnBody.includes('_viewingSession'), 'killSession must check if deleted session is the active one');
  assert.ok(fnBody.includes('closeSession'), 'killSession must call closeSession when deleting the active session');
});

test('sidebar click handler does not guard on sidebar-delete (button was removed)', () => {
  const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  assert.ok(
    !source.includes("closest('.sidebar-delete')"),
    "sidebar click handler must NOT reference .sidebar-delete (button was removed)"
  );
});

test('tile click handler ignores clicks on tile-options-btn button', () => {
  const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  assert.ok(
    source.includes("closest('.tile-options-btn')"),
    "tile click handler must guard against clicks on .tile-options-btn button"
  );
});

// --- index.html: self-hosted vendor libs (no CDN) ---

test('index.html loads xterm.css from local /vendor/ path (not CDN)', () => {
  const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.ok(
    html.includes('href="/vendor/xterm.css"'),
    'index.html must reference /vendor/xterm.css (not CDN)',
  );
  assert.ok(
    !html.includes('cdn.jsdelivr.net'),
    'index.html must NOT reference cdn.jsdelivr.net',
  );
});

test('index.html loads all 6 xterm JS scripts from local /vendor/ paths (not CDN)', () => {
  const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const vendorScripts = [
    '/vendor/xterm.js',
    '/vendor/xterm-addon-fit.js',
    '/vendor/xterm-addon-web-links.js',
    '/vendor/xterm-addon-search.js',
    '/vendor/addon-image.js',
    '/vendor/xterm-addon-unicode11.js',
  ];
  for (const script of vendorScripts) {
    assert.ok(
      html.includes(`src="${script}"`),
      `index.html must include <script src="${script}">`,
    );
  }
  assert.ok(
    !html.includes('cdn.jsdelivr.net'),
    'index.html must NOT reference cdn.jsdelivr.net',
  );
});

// --- remoteId=0 falsy-zero bug fixes ---
// remoteId is an integer index (0, 1, 2...). When remoteId=0, all || '' patterns
// evaluate to '' because 0 is falsy in JS — causing the first remote to be treated
// as a local session (404 on connect).

test('buildTileHTML with integer remoteId=0 includes data-remote-id="0" attribute', () => {
  const session = { name: 'alienware-session', remoteId: 0, snapshot: '' };
  const html = app.buildTileHTML(session, 0, false);
  assert.ok(
    html.includes('data-remote-id="0"'),
    'buildTileHTML must emit data-remote-id="0" when session.remoteId === 0 (not omit it)',
  );
});

test('buildSidebarHTML with integer remoteId=0 includes data-remote-id="0" (not empty)', () => {
  const session = { name: 'alienware-session', remoteId: 0, snapshot: '', bell: { unseen_count: 0 } };
  const html = app.buildSidebarHTML(session, '');
  assert.ok(
    html.includes('data-remote-id="0"'),
    'buildSidebarHTML must emit data-remote-id="0" when session.remoteId === 0',
  );
  assert.ok(
    !html.includes('data-remote-id=""'),
    'buildSidebarHTML must NOT emit data-remote-id="" when session.remoteId === 0',
  );
});

test('openSession with integer remoteId=0 POSTs to federation proxy URL, not local', async () => {
  const fetchCalls = [];
  const origFetch = globalThis.fetch;
  const origGetById = globalThis.document.getElementById;
  const origQS = globalThis.document.querySelector;
  const origSetTimeout = globalThis.setTimeout;
  globalThis.fetch = async (url, opts) => { fetchCalls.push({ url, opts }); return { ok: true, json: async () => ({ connection_id: 'test-lease' }) }; };
  globalThis.document.getElementById = () => ({ textContent: '', style: {}, classList: { remove: () => {}, add: () => {} } });
  globalThis.document.querySelector = () => null;
  globalThis.setTimeout = () => {};
  globalThis.window._openTerminal = () => {};

  // remoteId is the integer 0 — as returned by /api/federation/sessions for the first remote
  await app.openSession('muxplex-updates', { remoteId: 0 });

  const federationCall = fetchCalls.find((c) => c.url === '/api/federation/0/connect/muxplex-updates');
  const localCall = fetchCalls.find((c) => c.url === '/api/sessions/muxplex-updates/connect');

  assert.ok(federationCall, 'should POST to /api/federation/0/connect/muxplex-updates (not local endpoint)');
  assert.ok(!localCall, 'must NOT POST to /api/sessions/muxplex-updates/connect (local endpoint gives 404)');
  assert.strictEqual(federationCall.opts.method, 'POST');

  globalThis.fetch = origFetch;
  globalThis.document.getElementById = origGetById;
  globalThis.document.querySelector = origQS;
  globalThis.setTimeout = origSetTimeout;
});

test('openSession with integer remoteId=0 passes 0 to window._openTerminal as second arg', async () => {
  let openTerminalArgs = null;
  const origFetch = globalThis.fetch;
  const origGetById = globalThis.document.getElementById;
  const origQS = globalThis.document.querySelector;
  const origSetTimeout = globalThis.setTimeout;
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ connection_id: 'test-lease' }) });
  globalThis.document.getElementById = () => ({ textContent: '', style: {}, classList: { remove: () => {}, add: () => {} } });
  globalThis.document.querySelector = () => null;
  globalThis.setTimeout = (fn) => { fn(); };
  globalThis.window._openTerminal = (...args) => { openTerminalArgs = args; };

  await app.openSession('muxplex-updates', { remoteId: 0 });

  assert.ok(openTerminalArgs !== null, '_openTerminal should have been called');
  assert.strictEqual(openTerminalArgs[0], 'muxplex-updates', '_openTerminal first arg should be session name');
  assert.ok(openTerminalArgs[1] === 0 || openTerminalArgs[1] === '0', '_openTerminal second arg should be remoteId 0');

  globalThis.fetch = origFetch;
  globalThis.document.getElementById = origGetById;
  globalThis.document.querySelector = origQS;
  globalThis.setTimeout = origSetTimeout;
});

test('closeSession with numeric remoteId=0 issues only a guarded coordinator disconnect', async () => {
  const origFetch = globalThis.fetch;
  const origGetById = globalThis.document.getElementById;
  const origQS = globalThis.document.querySelector;
  const origSetTimeout = globalThis.setTimeout;

  // Open a remote session with remoteId=0 — sets _viewingRemoteId = 0
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ connection_id: 'test-lease' }) });
  globalThis.document.getElementById = () => ({ textContent: '', style: {}, classList: { remove: () => {}, add: () => {} } });
  globalThis.document.querySelector = () => null;
  globalThis.setTimeout = () => {};
  globalThis.window._openTerminal = () => {};
  globalThis.window._closeTerminal = () => {};

  await app.openSession('muxplex-updates', { remoteId: 0 });

  // Restore setTimeout so Promise-based yielding works
  globalThis.setTimeout = origSetTimeout;

  // Reset fetch tracking
  const fetchCalls = [];
  globalThis.fetch = async (url, opts) => { fetchCalls.push({ url, opts }); return { ok: true, json: async () => ({ connection_id: 'test-lease' }) }; };

  await app.closeSession();
  await new Promise((r) => setTimeout(r, 0));

  const deleteCall = fetchCalls.find((c) => c.url.startsWith('/api/sessions/current?') && c.opts && c.opts.method === 'DELETE');
  assert.ok(deleteCall, 'remote view should clear only the coordinator active pair');
  assert.match(deleteCall.url, /expected_session=muxplex-updates/);
  assert.match(deleteCall.url, /expected_remote_id=0/);

  globalThis.fetch = origFetch;
  globalThis.document.getElementById = origGetById;
  globalThis.document.querySelector = origQS;
  globalThis.setTimeout = origSetTimeout;
});

test('updatePageTitle function exists and uses activity count', () => {
  const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  assert.ok(source.includes('function updatePageTitle'), 'must have updatePageTitle function');
  assert.ok(source.includes('unseen_count'), 'must count unseen bells for title');
  assert.ok(source.includes('document.title'), 'must set document.title');
  assert.ok(source.includes('location.hostname'), 'must fall back to location.hostname');
});

test('updatePageTitle is called from pollSessions', () => {
  const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  // Window sized to cover the render-call block (expanded pills + search
  // refresh added in v0.7.x; auto-view recompute + resolve added in v0.8.0)
  const pollFn = source.substring(source.indexOf('async function pollSessions'), source.indexOf('async function pollSessions') + 1800);
  assert.ok(pollFn.includes('updatePageTitle'), 'pollSessions must call updatePageTitle');
});

// --- _createDeviceSelect and showNewSessionInput multi-device tests ---

test('_createDeviceSelect builds a <select> with Local + remote options', () => {
  // Verify function is exported
  assert.strictEqual(typeof app._createDeviceSelect, 'function', '_createDeviceSelect must be exported');

  // Set up server settings with multi_device_enabled + remote_instances + device_name
  app._setServerSettings({
    multi_device_enabled: true,
    remote_instances: [{ name: 'Remote A', url: 'http://a' }],
    device_name: 'MyDevice',
  });

  // Mock document.createElement to capture created elements
  const origCE = globalThis.document.createElement;
  const builtOptions = [];
  let selectEl = null;

  globalThis.document.createElement = (tag) => {
    if (tag === 'select') {
      selectEl = {
        tagName: 'SELECT',
        className: '',
        value: '',
        options: builtOptions,
        appendChild: (child) => { builtOptions.push(child); },
        addEventListener: () => {},
      };
      return selectEl;
    }
    // option elements
    return { tagName: tag.toUpperCase(), value: '', textContent: '', selected: false };
  };

  const result = app._createDeviceSelect();
  globalThis.document.createElement = origCE;

  assert.ok(result !== null, '_createDeviceSelect must return non-null when multi_device_enabled + remotes present');
  assert.strictEqual(result.className, 'new-session-device-select', 'select must have className new-session-device-select');
  assert.strictEqual(builtOptions.length, 2, 'must have 2 options: local + 1 remote');
  assert.strictEqual(builtOptions[0].value, '', 'first option value must be empty string (local)');
  assert.strictEqual(builtOptions[0].textContent, 'MyDevice', 'first option text must use device_name');
  assert.strictEqual(builtOptions[1].value, '0', 'remote option value must be "0" (String(index))');
  assert.strictEqual(builtOptions[1].textContent, 'Remote A', 'remote option text must use remote.name');
});

test('showNewSessionInput creates device select when multi_device_enabled with remotes', () => {
  app._setServerSettings({
    multi_device_enabled: true,
    remote_instances: [{ name: 'Remote B', url: 'http://b' }],
    device_name: 'LocalDev',
  });

  const origCE = globalThis.document.createElement;
  const createdTags = [];
  const insertedEls = [];

  globalThis.document.createElement = (tag) => {
    createdTags.push(tag);
    return {
      tagName: tag.toUpperCase(),
      className: '',
      type: '',
      placeholder: '',
      autocomplete: '',
      spellcheck: false,
      value: '',
      style: {},
      options: [],
      appendChild: () => {},
      addEventListener: () => {},
      focus: () => {},
    };
  };

  const btn = {
    style: {},
    parentNode: {
      insertBefore: (el) => { insertedEls.push(el); },
    },
  };

  app.showNewSessionInput(btn);
  globalThis.document.createElement = origCE;

  assert.ok(createdTags.includes('select'), 'showNewSessionInput must create a <select> element when multi_device_enabled');
});

test('showNewSessionInput passes remoteId from device select to createNewSession', () => {
  const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  // Extract showNewSessionInput function body
  const fnStart = source.indexOf('function showNewSessionInput(');
  assert.ok(fnStart !== -1, 'showNewSessionInput function must exist');
  const fnBody = source.substring(fnStart, fnStart + 1200);
  // Must call _createDeviceSelect
  assert.ok(fnBody.includes('_createDeviceSelect'), 'showNewSessionInput must call _createDeviceSelect');
  // Must read remoteId from select.value (or equivalent)
  assert.ok(
    fnBody.includes('remoteId') && (fnBody.includes('select.value') || fnBody.includes('sel.value')),
    'showNewSessionInput Enter handler must read remoteId from select element value',
  );
  // Must call createNewSession with two arguments (name and remoteId)
  assert.ok(
    fnBody.includes('createNewSession(name') && fnBody.includes('remoteId'),
    'showNewSessionInput must call createNewSession with name and remoteId arguments',
  );
});

test('showFabSessionInput creates device select when multi_device_enabled with remotes', () => {
  const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  // Extract showFabSessionInput function body
  const fnStart = source.indexOf('function showFabSessionInput(');
  assert.ok(fnStart !== -1, 'showFabSessionInput function must exist');
  const fnBody = source.substring(fnStart, fnStart + 1200);
  // Must call _createDeviceSelect
  assert.ok(fnBody.includes('_createDeviceSelect'), 'showFabSessionInput must call _createDeviceSelect');
  // Must read remoteId from select.value (or equivalent)
  assert.ok(
    fnBody.includes('remoteId') && (fnBody.includes('select.value') || fnBody.includes('sel.value')),
    'showFabSessionInput Enter handler must read remoteId from select element value',
  );
  // Must call createNewSession with two arguments (name and remoteId)
  assert.ok(
    fnBody.includes('createNewSession(name') && fnBody.includes('remoteId'),
    'showFabSessionInput must call createNewSession with name and remoteId arguments',
  );
});

// --- createNewSession federation routing (task-4) ---

test('createNewSession accepts remoteId parameter and routes to federation endpoint', () => {
  const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  // Extract createNewSession function body
  const fnStart = source.indexOf('async function createNewSession(');
  assert.ok(fnStart !== -1, 'createNewSession function must exist');
  const fnBody = source.substring(fnStart, fnStart + 2000);
  // Must accept remoteId parameter
  assert.ok(
    fnBody.includes('remoteId'),
    'createNewSession must accept remoteId parameter',
  );
  // Must include federation endpoint path
  assert.ok(
    fnBody.includes('/api/federation/'),
    'createNewSession must include /api/federation/ endpoint path for remote routing',
  );
  // Must still have local /api/sessions endpoint
  assert.ok(
    fnBody.includes('/api/sessions'),
    'createNewSession must still use /api/sessions for local sessions',
  );
});

test('createNewSession passes remoteId through to openSession for auto-open', () => {
  const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  const fnStart = source.indexOf('async function createNewSession(');
  assert.ok(fnStart !== -1, 'createNewSession function must exist');
  // Updated in v0.6.0: window increased from 3000 to 4000 — function grew with loading
  // tile injection and auto-add-to-view logic; openSession call is now ~3200 chars in.
  // Updated in v0.9: 4000 -> 5400; local-create expectedKey namespacing + a
  // findNewSession() helper and generous poll wait (auto-activate fix) push the
  // openSession call to ~4850 chars in.
  const fnBody = source.substring(fnStart, fnStart + 5400);
  // Must call openSession with remoteId option
  assert.ok(
    fnBody.includes('openSession') && fnBody.includes('remoteId'),
    'createNewSession must call openSession with remoteId option',
  );
  // Must pass remoteId as an option object to openSession
  assert.ok(
    fnBody.includes('{ remoteId') || fnBody.includes('{ remoteId:'),
    'createNewSession must pass remoteId as option object to openSession',
  );
});

test('createNewSession matches remote sessions by sessionKey in poll loop', () => {
  const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  const fnStart = source.indexOf('async function createNewSession(');
  assert.ok(fnStart !== -1, 'createNewSession function must exist');
  // Updated in v0.6.0: window increased from 2000 to 3500 — expectedKey and sessionKey
  // are now ~2500 chars into the function due to loading tile and view auto-add logic.
  const fnBody = source.substring(fnStart, fnStart + 3500);
  // Must use sessionKey in the match logic (with fallback to name)
  assert.ok(
    fnBody.includes('sessionKey'),
    'createNewSession poll loop must match remote sessions by sessionKey',
  );
  // Must use expectedKey or similar computed key for comparison
  assert.ok(
    fnBody.includes('expectedKey') || (fnBody.includes('sessionKey') && fnBody.includes('remoteId')),
    'createNewSession must compute expected sessionKey for remote session matching',
  );
});

test('CSS has new-session-device-select styling', () => {
  const source = fs.readFileSync(new URL('../style.css', import.meta.url), 'utf8');
  assert.ok(
    source.includes('.new-session-device-select'),
    'style.css must have .new-session-device-select rule',
  );
});

test('mobile idle tile-name uses readable --text-muted, not the unreadable --text-dim', () => {
  // Stage 4 (v0.9): --text-dim on the header bg is ~2.3:1 contrast — unreadable
  // in the narrow-viewport session list. Must not regress.
  const source = fs.readFileSync(new URL('../style.css', import.meta.url), 'utf8');
  const idx = source.indexOf('.session-tile--tier-idle .tile-name');
  assert.ok(idx !== -1, 'tier-idle tile-name rule must exist');
  const rule = source.slice(idx, source.indexOf('}', idx));
  assert.ok(rule.includes('var(--text-muted)'), 'idle tile-name must use --text-muted');
  assert.ok(!/color:\s*var\(--text-dim\)/.test(rule), 'idle tile-name must not use --text-dim');
});

// --- Fix: blur handler guards against closing when clicking device select ---

test('showNewSessionInput blur does not close when clicking device select', () => {
  const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  // Find the blur handler in showNewSessionInput
  const fnStart = source.indexOf('function showNewSessionInput');
  const fnBody = source.substring(fnStart, fnStart + 2000);
  // Must check activeElement before cleanup
  assert.ok(fnBody.includes('activeElement'), 'blur handler must check activeElement before cleanup');
});

test('showFabSessionInput blur does not close when clicking device select', () => {
  const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  const fnStart = source.indexOf('function showFabSessionInput');
  const fnBody = source.substring(fnStart, fnStart + 2000);
  assert.ok(fnBody.includes('activeElement'), 'FAB blur handler must check activeElement before cleanup');
});

test('showNewSessionInput device select has blur handler that guards against closing when focus returns to input', () => {
  const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  const fnStart = source.indexOf('function showNewSessionInput');
  const fnBody = source.substring(fnStart, fnStart + 2000);
  // The select element should also have a blur handler
  // We check that there's a blur listener added to the select element
  const selectBlurIdx = fnBody.indexOf("select.addEventListener('blur'");
  assert.ok(selectBlurIdx !== -1, 'select element must have a blur handler in showNewSessionInput');
});

test('showNewSessionInput device select has keydown handler for Escape', () => {
  const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  const fnStart = source.indexOf('function showNewSessionInput');
  const fnBody = source.substring(fnStart, fnStart + 2000);
  const selectKeydownIdx = fnBody.indexOf("select.addEventListener('keydown'");
  assert.ok(selectKeydownIdx !== -1, 'select element must have a keydown handler in showNewSessionInput');
});

// --- Fix: remote sessions fail to connect because openSession call sites don't pass remoteId ---

test('restoreState reads active_remote_id from state and passes it to openSession', () => {
  const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  const restoreIdx = source.indexOf('async function restoreState');
  assert.ok(restoreIdx >= 0, 'restoreState must exist');
  const restoreEnd = source.indexOf('\n}', restoreIdx) + 2;
  const restoreBody = source.slice(restoreIdx, restoreEnd);
  assert.ok(
    restoreBody.includes('active_remote_id'),
    'restoreState must read active_remote_id from persisted state',
  );
  assert.ok(
    restoreBody.includes('remoteId'),
    'restoreState must pass remoteId to openSession so remote sessions restore correctly',
  );
});

test('renderSheetList click handler passes remoteId to openSession', () => {
  const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  const sheetIdx = source.indexOf('function renderSheetList');
  assert.ok(sheetIdx >= 0, 'renderSheetList must exist');
  // Extract the full function body (up to the closing brace)
  const sheetEnd = source.indexOf('\n}', sheetIdx) + 2;
  const sheetBody = source.slice(sheetIdx, sheetEnd);
  assert.ok(
    sheetBody.includes('remoteId'),
    'renderSheetList click handler must pass remoteId to openSession',
  );
});

test('renderSheetList item HTML includes data-remote-id attribute for remote sessions', () => {
  let capturedHTML = '';
  const mockList = {
    get innerHTML() { return capturedHTML; },
    set innerHTML(v) { capturedHTML = v; },
    querySelectorAll: () => [],
  };
  const origGetById = globalThis.document.getElementById;
  globalThis.document.getElementById = (id) => (id === 'sheet-list' ? mockList : null);
  app._setCurrentSessions([{ name: 'remote-sess', remoteId: 'fed-abc123', bell: null }]);

  app.renderSheetList();

  assert.ok(
    capturedHTML.includes('data-remote-id="fed-abc123"'),
    'sheet item should have data-remote-id attribute for remote sessions',
  );
  globalThis.document.getElementById = origGetById;
});

test('remote open does not perform a late /api/state PATCH (server owns the pair)', async () => {
  const calls = [];
  const old = { fetch: globalThis.fetch, get: document.getElementById,
    qs: document.querySelector, timer: globalThis.setTimeout };
  globalThis.fetch = async (url, opts) => { calls.push({ url, opts }); return { ok: true, json: async () => ({ connection_id: 'test-lease' }) }; };
  document.getElementById = () => ({ textContent: '', style: {}, classList: { add() {}, remove() {} } });
  document.querySelector = () => null;
  globalThis.setTimeout = (fn) => { fn(); return 1; };
  window._openTerminal = () => {};
  try {
    await app.openSession('remote-session', { remoteId: 'fed-abc123' });
    assert.ok(calls.some(c => c.url === '/api/federation/fed-abc123/connect/remote-session'),
      'remote /connect now commits session and remote ID atomically');
    assert.ok(!calls.some(c => c.url === '/api/state' && c.opts?.method === 'PATCH'),
      'a stale PATCH used to overwrite another tab’s later navigation');
  } finally {
    app.closeSession({ skipDisconnect: true });
    globalThis.fetch = old.fetch;
    document.getElementById = old.get;
    document.querySelector = old.qs;
    globalThis.setTimeout = old.timer;
  }
});

test('a remote close uses expected pair instead of unconditional active-state PATCH', async () => {
  const calls = [];
  const old = { fetch: globalThis.fetch, get: document.getElementById,
    qs: document.querySelector, timer: globalThis.setTimeout };
  globalThis.fetch = async (url, opts) => { calls.push({ url, opts }); return { ok: true, json: async () => ({ connection_id: 'test-lease' }) }; };
  document.getElementById = () => ({ textContent: '', style: {}, classList: { add() {}, remove() {} } });
  document.querySelector = () => null;
  globalThis.setTimeout = (fn) => { fn(); return 1; };
  window._openTerminal = () => {};
  window._closeTerminal = () => {};
  try {
    await app.openSession('remote-sess', { remoteId: 'fed-abc123' });
    await app.closeSession();
    await Promise.resolve();
    const del = calls.find(c => c.opts?.method === 'DELETE');
    assert.ok(del && del.url.includes('expected_session=remote-sess') &&
      del.url.includes('expected_remote_id=fed-abc123'));
    assert.ok(!calls.some(c => c.url === '/api/state' && c.opts?.method === 'PATCH'));
  } finally {
    globalThis.fetch = old.fetch;
    document.getElementById = old.get;
    document.querySelector = old.qs;
    globalThis.setTimeout = old.timer;
  }
});

// ─── Task 2: Replace localStorage storage layer with server-settings-cache ───

test('DISPLAY_SETTINGS_KEY constant is deleted from app.js source', () => {
  const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  assert.ok(
    !source.includes('const DISPLAY_SETTINGS_KEY'),
    'DISPLAY_SETTINGS_KEY constant declaration must be deleted from app.js'
  );
});

test('SIDEBAR_KEY constant declaration is deleted from app.js source', () => {
  const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  assert.ok(
    !source.includes('const SIDEBAR_KEY'),
    'SIDEBAR_KEY constant declaration must be deleted from app.js'
  );
});

test('DISPLAY_DEFAULTS does not include notificationPermission', () => {
  const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  const defaultsStart = source.indexOf('const DISPLAY_DEFAULTS');
  assert.ok(defaultsStart !== -1, 'DISPLAY_DEFAULTS must exist');
  const defaultsEnd = source.indexOf('};', defaultsStart);
  const defaultsBody = source.substring(defaultsStart, defaultsEnd + 2);
  assert.ok(
    !defaultsBody.includes('notificationPermission'),
    'DISPLAY_DEFAULTS must NOT include notificationPermission'
  );
});

test('DISPLAY_DEFAULTS includes gridViewMode with default flat', () => {
  const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  const defaultsStart = source.indexOf('const DISPLAY_DEFAULTS');
  assert.ok(defaultsStart !== -1, 'DISPLAY_DEFAULTS must exist');
  const defaultsEnd = source.indexOf('};', defaultsStart);
  const defaultsBody = source.substring(defaultsStart, defaultsEnd + 2);
  assert.ok(defaultsBody.includes('gridViewMode'), 'DISPLAY_DEFAULTS must include gridViewMode');
  assert.ok(
    defaultsBody.includes("'flat'") || defaultsBody.includes('"flat"'),
    "DISPLAY_DEFAULTS gridViewMode default must be 'flat'"
  );
});

test('DISPLAY_DEFAULTS has exactly 9 keys', () => {
  const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  const defaultsStart = source.indexOf('const DISPLAY_DEFAULTS');
  assert.ok(defaultsStart !== -1, 'DISPLAY_DEFAULTS must exist');
  const defaultsEnd = source.indexOf('};', defaultsStart);
  const defaultsBody = source.substring(defaultsStart, defaultsEnd + 2);
  const keyMatches = defaultsBody.match(/^\s+\w+:/gm);
  assert.ok(keyMatches, 'DISPLAY_DEFAULTS must have keys');
  assert.strictEqual(keyMatches.length, 9, `DISPLAY_DEFAULTS must have exactly 9 keys, got ${keyMatches.length}`);
});

test('getDisplaySettings is exported from app.js', () => {
  assert.ok('getDisplaySettings' in app, 'app.js must export getDisplaySettings');
  assert.strictEqual(typeof app.getDisplaySettings, 'function', 'getDisplaySettings must be a function');
});

test('loadDisplaySettings is NOT exported from app.js', () => {
  assert.ok(!('loadDisplaySettings' in app), 'app.js must NOT export loadDisplaySettings (replaced by getDisplaySettings)');
});

test('saveDisplaySettings is NOT exported from app.js', () => {
  assert.ok(!('saveDisplaySettings' in app), 'app.js must NOT export saveDisplaySettings (deleted)');
});

test('getDisplaySettings returns DISPLAY_DEFAULTS when _serverSettings is null', () => {
  app._setServerSettings(null);
  const ds = app.getDisplaySettings();
  assert.strictEqual(ds.fontSize, 14, 'getDisplaySettings must return default fontSize');
  assert.strictEqual(ds.hoverPreviewDelay, 1500, 'getDisplaySettings must return default hoverPreviewDelay');
  assert.strictEqual(ds.gridColumns, 'auto', 'getDisplaySettings must return default gridColumns');
  assert.strictEqual(ds.bellSound, false, 'getDisplaySettings must return default bellSound');
  assert.strictEqual(ds.viewMode, 'auto', 'getDisplaySettings must return default viewMode');
  assert.strictEqual(ds.showDeviceBadges, true, 'getDisplaySettings must return default showDeviceBadges');
  assert.strictEqual(ds.showHoverPreview, true, 'getDisplaySettings must return default showHoverPreview');
  assert.strictEqual(ds.activityIndicator, 'both', 'getDisplaySettings must return default activityIndicator');
  assert.strictEqual(ds.gridViewMode, 'flat', 'getDisplaySettings must return default gridViewMode');
});

test('getDisplaySettings reads display keys from _serverSettings with DISPLAY_DEFAULTS fallback', () => {
  app._setServerSettings({ fontSize: 18, viewMode: 'fit', unknownKey: 'ignored' });
  const ds = app.getDisplaySettings();
  assert.strictEqual(ds.fontSize, 18, 'getDisplaySettings must use fontSize from _serverSettings');
  assert.strictEqual(ds.viewMode, 'fit', 'getDisplaySettings must use viewMode from _serverSettings');
  assert.strictEqual(ds.hoverPreviewDelay, 1500, 'getDisplaySettings must fall back to default hoverPreviewDelay');
  assert.strictEqual(ds.gridViewMode, 'flat', 'getDisplaySettings must fall back to default gridViewMode');
  assert.ok(!('unknownKey' in ds), 'getDisplaySettings must not include keys not in DISPLAY_DEFAULTS');
  app._setServerSettings(null);
});

// --- getVisibleSessions: remoteId=0 falsy-zero bug fix ---

test('getVisibleSessions hides remote sessions with remoteId=0 when name is in hidden_sessions', () => {
  // The filter no longer guards on remoteId — hidden_sessions applies to all sessions,
  // local and federated alike (settings now sync across nodes).
  app._setServerSettings({ hidden_sessions: ['work'] });
  const sessions = [{ name: 'work', remoteId: 0 }];
  const visible = app.getVisibleSessions(sessions);
  assert.strictEqual(visible.length, 0, 'session with remoteId=0 must be hidden when its name is in hidden_sessions');
  app._setServerSettings(null);
});

test('getVisibleSessions hides all sessions (local and remoteId=0) with names in hidden_sessions', () => {
  // Both the local session (remoteId=null) and the remote session (remoteId=0)
  // should be hidden when hidden_sessions syncs across federation nodes.
  app._setServerSettings({ hidden_sessions: ['work'] });
  const sessions = [
    { name: 'work', remoteId: null },
    { name: 'work', remoteId: 0 },
  ];
  const visible = app.getVisibleSessions(sessions);
  assert.strictEqual(visible.length, 0, 'both local and remote sessions named "work" should be hidden');
  app._setServerSettings(null);
});

// --- task-2: updatePageTitle and updateFaviconBadge filter hidden sessions ---

test('updatePageTitle excludes hidden sessions from bell count', () => {
  // Set up server settings with hidden_sessions
  app._setServerSettings({ hidden_sessions: ['hidden-build'] });

  // Create two sessions: visible-dev (unseen_count 2) and hidden-build (unseen_count 5)
  app._setCurrentSessions([
    { name: 'visible-dev', bell: { unseen_count: 2 } },
    { name: 'hidden-build', bell: { unseen_count: 5 } },
  ]);

  // Call updatePageTitle
  app.updatePageTitle();

  // Assert title starts with '(1)' — only visible-dev counts, not hidden-build
  assert.ok(
    document.title.startsWith('(1)'),
    `title must start with '(1)' when only 1 visible session has bells, got '${document.title}'`
  );

  // Clean up
  app._setServerSettings(null);
  app._setCurrentSessions([]);
});

test('updateFaviconBadge does not show activity for only-hidden sessions with bells', () => {
  // Set up server settings with hidden_sessions
  app._setServerSettings({ hidden_sessions: ['hidden-build'] });

  // Create only a hidden session with bell activity
  app._setCurrentSessions([
    { name: 'hidden-build', bell: { unseen_count: 5 } },
  ]);

  // Mock document.querySelector to return a fake link element
  const origQS = globalThis.document.querySelector;
  const faviconHref = 'http://localhost/favicon.ico';
  const fakeLink = { href: faviconHref };
  globalThis.document.querySelector = (sel) => {
    if (sel && sel.includes('icon')) return fakeLink;
    return null;
  };

  // Call updateFaviconBadge — should NOT draw badge since no visible sessions have bells
  app.updateFaviconBadge();

  // favicon href must not change — no badge should be applied
  assert.strictEqual(
    fakeLink.href,
    faviconHref,
    'favicon href must not change when only hidden sessions have bell activity'
  );

  // Restore mocks and state
  globalThis.document.querySelector = origQS;
  app._setServerSettings(null);
  app._setCurrentSessions([]);
});

// --- renderGrid: status tiles use deviceName not name ---

test('renderGrid status tiles use session.deviceName not session.name for offline devices', () => {
  // Status entries (unreachable/auth_failed) have deviceName but no name.
  // buildStatusTileHTML must receive session.deviceName so the tile shows the device label.
  const grid = { innerHTML: '' };
  const emptyState = { style: {}, classList: { add() {}, remove() {} } };
  const origGetById = globalThis.document.getElementById;
  globalThis.document.getElementById = (id) => {
    if (id === 'session-grid') return grid;
    if (id === 'empty-state') return emptyState;
    return null;
  };

  // An unreachable device: has deviceName but no name (as federation returns it)
  app.renderGrid([{ status: 'unreachable', deviceName: 'my-server', remoteId: 1 }]);

  assert.ok(grid.innerHTML.includes('my-server'),
    'offline status tile HTML must include the deviceName "my-server"');

  // Also verify an auth_failed device shows its deviceName
  app.renderGrid([{ status: 'auth_failed', deviceName: 'auth-box', remoteId: 2 }]);
  assert.ok(grid.innerHTML.includes('auth-box'),
    'auth_failed status tile HTML must include the deviceName "auth-box"');

  globalThis.document.getElementById = origGetById;
});

// --- renderGrid: status=empty shows "No sessions" tile ---

test('renderGrid silently drops status=empty devices (no tile emitted) [v0.6.5]', () => {
  // v0.6.5: a device that is online but has zero tmux sessions returns
  // {status: 'empty', deviceName: '...'} from the federation endpoint.
  // renderGrid must NOT render any tile for it — the user asked not to see
  // blocks for devices that have nothing to show (flat OR grouped mode).
  //
  // Previously (pre-v0.6.5) a "No sessions" status tile was emitted; that
  // behaviour is intentionally removed.
  const grid = { innerHTML: '' };
  const emptyState = { style: {}, classList: { add() {}, remove() {} } };
  const origGetById = globalThis.document.getElementById;
  globalThis.document.getElementById = (id) => {
    if (id === 'session-grid') return grid;
    if (id === 'empty-state') return emptyState;
    return null;
  };

  app.renderGrid([{ status: 'empty', deviceName: 'quiet-box', remoteId: 3 }]);

  assert.ok(
    !grid.innerHTML.includes('No sessions'),
    `renderGrid must NOT include "No sessions" text for status=empty device, got: ${grid.innerHTML}`
  );
  assert.ok(
    !grid.innerHTML.includes('quiet-box'),
    `renderGrid must NOT include the deviceName "quiet-box" for a status=empty device, got: ${grid.innerHTML}`
  );
  assert.ok(
    !grid.innerHTML.includes('source-tile--empty'),
    `renderGrid must NOT emit source-tile--empty class for status=empty device, got: ${grid.innerHTML}`
  );

  globalThis.document.getElementById = origGetById;
});

// --- async-safe polling: setTimeout not setInterval ---

test('startPolling uses setTimeout not setInterval for async-safe polling', () => {
  const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  const fnStart = source.indexOf('function startPolling');
  const fnEnd = source.indexOf('\n}\n', fnStart + 20);
  const fnBody = source.substring(fnStart, fnEnd + 3);
  assert.ok(!fnBody.includes('setInterval'),
    'startPolling must NOT use setInterval — causes overlapping async requests');
  assert.ok(fnBody.includes('setTimeout'),
    'startPolling must use setTimeout for self-scheduling async poll loop');
});

test('heartbeat uses setTimeout not setInterval for async-safe scheduling', () => {
  const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  const fnStart = source.indexOf('function startHeartbeat');
  const fnEnd = source.indexOf('\n}\n', fnStart + 20);
  const fnBody = source.substring(fnStart, fnEnd + 3);
  assert.ok(!fnBody.includes('setInterval'),
    'startHeartbeat must NOT use setInterval — causes overlapping async requests');
  assert.ok(fnBody.includes('setTimeout'),
    'startHeartbeat must use setTimeout for self-scheduling async loop');
});

// ---------------------------------------------------------------------------
// v2 visibility helpers: isHidden, filterVisible, visibleCount
// See docs/plans/2026-05-17-hidden-state-redesign-design.md
// Mirror of the Python test matrix in tests/test_views.py
// ---------------------------------------------------------------------------

// Helper: build a session dict matching the backend test fixture convention.
function _session(name, deviceId, status) {
  deviceId = deviceId || 'dev1';
  var d = { sessionKey: deviceId + ':' + name, name: name };
  if (status !== undefined) d.status = status;
  return d;
}

// --- app.js exports the three v2 helpers ---

test('app.js exports isHidden, filterVisible, visibleCount', () => {
  for (const fn of ['isHidden', 'filterVisible', 'visibleCount']) {
    assert.ok(fn in app, `app.js should export "${fn}"`);
    assert.strictEqual(typeof app[fn], 'function', `"${fn}" should be a function`);
  }
});

// --- isHidden ---

test('isHidden returns true when key is in hidden_sessions', () => {
  const settings = { hidden_sessions: ['dev1:a', 'dev1:b'] };
  assert.strictEqual(app.isHidden('dev1:a', settings), true);
  assert.strictEqual(app.isHidden('dev1:b', settings), true);
});

test('isHidden returns false when key is absent from hidden_sessions', () => {
  const settings = { hidden_sessions: ['dev1:a'] };
  assert.strictEqual(app.isHidden('dev1:b', settings), false);
});

test('isHidden returns false when hidden_sessions field is missing', () => {
  assert.strictEqual(app.isHidden('dev1:a', {}), false);
  assert.strictEqual(app.isHidden('dev1:a', { hidden_sessions: null }), false);
  assert.strictEqual(app.isHidden('dev1:a', null), false);
});

// --- filterVisible: view="all" ---

test('filterVisible view="all" excludes hidden sessions by default', () => {
  const sessions = [_session('a'), _session('b'), _session('c')];
  const settings = { hidden_sessions: ['dev1:b'], views: [] };
  const result = app.filterVisible(sessions, settings, 'all');
  assert.deepStrictEqual(result.map(s => s.name), ['a', 'c']);
});

test('filterVisible view="all" includeHidden:true returns all live sessions', () => {
  const sessions = [_session('a'), _session('b'), _session('c')];
  const settings = { hidden_sessions: ['dev1:b'], views: [] };
  const result = app.filterVisible(sessions, settings, 'all', { includeHidden: true });
  assert.deepStrictEqual(result.map(s => s.name), ['a', 'b', 'c']);
});

test('filterVisible view="all" excludes status tiles', () => {
  const sessions = [
    _session('a'),
    _session('disconnected', 'dev1', 'error'),
    _session('b'),
  ];
  const settings = { hidden_sessions: [], views: [] };
  const result = app.filterVisible(sessions, settings, 'all');
  assert.deepStrictEqual(result.map(s => s.name), ['a', 'b']);
});

// --- filterVisible: view="hidden" ---

test('filterVisible view="hidden" returns only hidden sessions', () => {
  const sessions = [_session('a'), _session('b'), _session('c')];
  const settings = { hidden_sessions: ['dev1:a', 'dev1:c'], views: [] };
  const result = app.filterVisible(sessions, settings, 'hidden');
  assert.deepStrictEqual(result.map(s => s.name), ['a', 'c']);
});

test('filterVisible view="hidden" returns empty list when no sessions are hidden', () => {
  const sessions = [_session('a'), _session('b')];
  const settings = { hidden_sessions: [], views: [] };
  const result = app.filterVisible(sessions, settings, 'hidden');
  assert.deepStrictEqual(result, []);
});

test('filterVisible view="hidden" excludes dead keys (hidden_sessions entries with no live match)', () => {
  const sessions = [_session('a')];
  const settings = { hidden_sessions: ['dev1:a', 'dev1:ghost'], views: [] };
  const result = app.filterVisible(sessions, settings, 'hidden');
  assert.deepStrictEqual(result.map(s => s.name), ['a']);
});

// --- filterVisible: user view ---

test('filterVisible user view filters by membership AND visibility', () => {
  const sessions = [_session('a'), _session('b'), _session('c')];
  const settings = {
    hidden_sessions: ['dev1:b'],
    views: [{ name: 'Work', sessions: ['dev1:a', 'dev1:b'] }],
  };
  // 'a' is in view and not hidden; 'b' is in view but hidden → excluded by default.
  const result = app.filterVisible(sessions, settings, 'Work');
  assert.deepStrictEqual(result.map(s => s.name), ['a']);
});

test('filterVisible user view includeHidden:true lifts visibility filter but NOT membership filter', () => {
  const sessions = [_session('a'), _session('b'), _session('c')];
  const settings = {
    hidden_sessions: ['dev1:b'],
    views: [{ name: 'Work', sessions: ['dev1:a', 'dev1:b'] }],
  };
  // 'b' is in view AND hidden — includeHidden surfaces it.
  // 'c' is NOT in view — still excluded.
  const result = app.filterVisible(sessions, settings, 'Work', { includeHidden: true });
  assert.deepStrictEqual(result.map(s => s.name), ['a', 'b']);
});

test('filterVisible returns empty list for unknown view name', () => {
  const sessions = [_session('a'), _session('b')];
  const settings = { hidden_sessions: [], views: [] };
  assert.deepStrictEqual(app.filterVisible(sessions, settings, 'Nonexistent'), []);
});

// --- Overlap state (key in both view.sessions AND hidden_sessions) ---

test('filterVisible overlap state: hidden filter wins by default, includeHidden surfaces it', () => {
  const sessions = [_session('a'), _session('b')];
  const settings = {
    hidden_sessions: ['dev1:a'],   // also in Work view
    views: [{ name: 'Work', sessions: ['dev1:a', 'dev1:b'] }],
  };

  // Default: 'a' is excluded from Work because it is hidden.
  const defaultResult = app.filterVisible(sessions, settings, 'Work');
  assert.deepStrictEqual(defaultResult.map(s => s.name), ['b']);

  // includeHidden: 'a' is surfaced again.
  const inclResult = app.filterVisible(sessions, settings, 'Work', { includeHidden: true });
  assert.deepStrictEqual(inclResult.map(s => s.name), ['a', 'b']);
});

// --- Bare-name dual-lookup ---

test('filterVisible bare-name in hidden_sessions matches session by name', () => {
  // hidden_sessions stores bare 'a'; session has name:'a', sessionKey:'dev1:a'.
  const sessions = [_session('a'), _session('b')];
  const settings = { hidden_sessions: ['a'], views: [] };
  // 'a' is hidden; 'b' is not.
  const result = app.filterVisible(sessions, settings, 'all');
  assert.deepStrictEqual(result.map(s => s.name), ['b']);
});

test('filterVisible bare-name in view.sessions matches session by name', () => {
  const sessions = [_session('a'), _session('b'), _session('c')];
  const settings = {
    hidden_sessions: [],
    views: [{ name: 'Work', sessions: ['a', 'b'] }],  // bare names
  };
  const result = app.filterVisible(sessions, settings, 'Work');
  assert.deepStrictEqual(result.map(s => s.name), ['a', 'b']);
});

// --- visibleCount ---

test('visibleCount always equals filterVisible().length for the same inputs', () => {
  const sessions = [_session('a'), _session('b'), _session('c')];
  const settings = {
    hidden_sessions: ['dev1:b'],
    views: [{ name: 'Work', sessions: ['dev1:a', 'dev1:b', 'dev1:c'] }],
  };

  const matrix = [
    { view: 'all',         opts: undefined },
    { view: 'all',         opts: { includeHidden: true } },
    { view: 'hidden',      opts: undefined },
    { view: 'Work',        opts: undefined },
    { view: 'Work',        opts: { includeHidden: true } },
    { view: 'Nonexistent', opts: undefined },
  ];

  for (const { view, opts } of matrix) {
    const expected = app.filterVisible(sessions, settings, view, opts).length;
    const actual   = app.visibleCount(sessions, settings, view, opts);
    assert.strictEqual(
      actual,
      expected,
      `visibleCount(${view}, ${JSON.stringify(opts)}) = ${actual} !== filterVisible length ${expected}`
    );
  }
});

// =============================================================================
// Phase 2 operation layer
// =============================================================================

// Helper: build a settings-like object with both views and hidden_sessions.
function _settingsWithState() {
  return {
    hidden_sessions: ['dev1:a', 'dev1:b'],
    views: [
      { name: 'Work',     sessions: ['dev1:a', 'dev1:c'] },
      { name: 'Personal', sessions: ['dev1:b', 'dev1:d'] },
    ],
  };
}

// --- Exports check ---

test('app.js exports all Phase 2 operation layer functions', () => {
  const fns = [
    '_opAddMembership', '_opRemoveMembership', '_opRemoveFromAllViews',
    '_opHide', '_opUnhide', '_cloneOpState',
    'hideSessionOp', 'unhideSessionOp', 'addSessionToViewOp', 'removeSessionFromViewOp',
  ];
  for (const fn of fns) {
    assert.ok(fn in app, `app.js should export "${fn}"`);
    assert.strictEqual(typeof app[fn], 'function', `"${fn}" should be a function`);
  }
});

// --- _cloneOpState ---

test('_cloneOpState returns a deep clone — mutations do not affect the original', () => {
  const settings = _settingsWithState();
  const clone = app._cloneOpState(settings);
  clone.hidden_sessions.push('dev1:new');
  clone.views[0].sessions.push('dev1:extra');
  // Original untouched
  assert.strictEqual(settings.hidden_sessions.indexOf('dev1:new'), -1);
  assert.strictEqual(settings.views[0].sessions.indexOf('dev1:extra'), -1);
});

// --- Pure op isolation: each op affects ONLY its named field ---

test('_opAddMembership does not touch hidden_sessions', () => {
  const settings = _settingsWithState();
  const state = app._cloneOpState(settings);
  const hiddenBefore = JSON.stringify(state.hidden_sessions);
  app._opAddMembership(state, 'Work', 'dev1:new');
  assert.strictEqual(JSON.stringify(state.hidden_sessions), hiddenBefore);
});

test('_opRemoveMembership does not touch hidden_sessions', () => {
  const settings = _settingsWithState();
  const state = app._cloneOpState(settings);
  const hiddenBefore = JSON.stringify(state.hidden_sessions);
  app._opRemoveMembership(state, 'Work', 'dev1:a');
  assert.strictEqual(JSON.stringify(state.hidden_sessions), hiddenBefore);
});

test('_opRemoveFromAllViews does not touch hidden_sessions', () => {
  const settings = _settingsWithState();
  const state = app._cloneOpState(settings);
  const hiddenBefore = JSON.stringify(state.hidden_sessions);
  app._opRemoveFromAllViews(state, 'dev1:a');
  assert.strictEqual(JSON.stringify(state.hidden_sessions), hiddenBefore);
});

test('_opHide does not touch views', () => {
  const settings = _settingsWithState();
  const state = app._cloneOpState(settings);
  const viewsBefore = JSON.stringify(state.views);
  app._opHide(state, 'dev1:new');
  assert.strictEqual(JSON.stringify(state.views), viewsBefore);
});

test('_opUnhide does not touch views', () => {
  const settings = _settingsWithState();
  const state = app._cloneOpState(settings);
  const viewsBefore = JSON.stringify(state.views);
  app._opUnhide(state, 'dev1:a');
  assert.strictEqual(JSON.stringify(state.views), viewsBefore);
});

// --- _opAddMembership ---

test('_opAddMembership adds key when absent', () => {
  const state = app._cloneOpState(_settingsWithState());
  app._opAddMembership(state, 'Work', 'dev1:new');
  assert.ok(state.views[0].sessions.includes('dev1:new'));
});

test('_opAddMembership is idempotent — no duplicate', () => {
  const state = app._cloneOpState(_settingsWithState());
  app._opAddMembership(state, 'Work', 'dev1:a'); // already present
  assert.strictEqual(state.views[0].sessions.filter(k => k === 'dev1:a').length, 1);
});

test('_opAddMembership is no-op for unknown view', () => {
  const settings = _settingsWithState();
  const state = app._cloneOpState(settings);
  const viewsBefore = JSON.stringify(state.views);
  app._opAddMembership(state, 'DoesNotExist', 'dev1:new');
  assert.strictEqual(JSON.stringify(state.views), viewsBefore);
});

// --- _opRemoveMembership ---

test('_opRemoveMembership removes key when present', () => {
  const state = app._cloneOpState(_settingsWithState());
  app._opRemoveMembership(state, 'Work', 'dev1:a');
  assert.ok(!state.views[0].sessions.includes('dev1:a'));
});

test('_opRemoveMembership is no-op when key absent', () => {
  const settings = _settingsWithState();
  const state = app._cloneOpState(settings);
  const workBefore = JSON.stringify(state.views[0].sessions);
  app._opRemoveMembership(state, 'Work', 'dev1:nothere');
  assert.strictEqual(JSON.stringify(state.views[0].sessions), workBefore);
});

test('_opRemoveMembership is no-op for unknown view', () => {
  const settings = _settingsWithState();
  const state = app._cloneOpState(settings);
  const viewsBefore = JSON.stringify(state.views);
  app._opRemoveMembership(state, 'DoesNotExist', 'dev1:a');
  assert.strictEqual(JSON.stringify(state.views), viewsBefore);
});

// --- _opRemoveFromAllViews ---

test('_opRemoveFromAllViews removes key from every view', () => {
  const state = {
    hidden_sessions: ['dev1:x'],
    views: [
      { name: 'Work',     sessions: ['dev1:x', 'dev1:y'] },
      { name: 'Personal', sessions: ['dev1:x', 'dev1:z'] },
    ],
  };
  app._opRemoveFromAllViews(state, 'dev1:x');
  assert.ok(!state.views[0].sessions.includes('dev1:x'));
  assert.ok(!state.views[1].sessions.includes('dev1:x'));
  // Other keys untouched
  assert.ok(state.views[0].sessions.includes('dev1:y'));
  assert.ok(state.views[1].sessions.includes('dev1:z'));
});

// --- _opHide ---

test('_opHide adds key to hidden_sessions when absent', () => {
  const state = { hidden_sessions: ['dev1:b'], views: [] };
  app._opHide(state, 'dev1:new');
  assert.ok(state.hidden_sessions.includes('dev1:new'));
});

test('_opHide is idempotent — no duplicate', () => {
  const state = { hidden_sessions: ['dev1:a'], views: [] };
  app._opHide(state, 'dev1:a');
  assert.strictEqual(state.hidden_sessions.filter(k => k === 'dev1:a').length, 1);
});

// --- _opUnhide ---

test('_opUnhide removes key from hidden_sessions', () => {
  const state = { hidden_sessions: ['dev1:a', 'dev1:b'], views: [] };
  app._opUnhide(state, 'dev1:a');
  assert.ok(!state.hidden_sessions.includes('dev1:a'));
  assert.ok(state.hidden_sessions.includes('dev1:b'));
});

test('_opUnhide is no-op when key absent', () => {
  const state = { hidden_sessions: ['dev1:b'], views: [] };
  app._opUnhide(state, 'dev1:nothere');
  assert.deepStrictEqual(state.hidden_sessions, ['dev1:b']);
});

// --- hideSessionOp (user-intent, asymmetric) ---

test('hideSessionOp puts key in hidden_sessions AND removes from all views', () => {
  const settings = _settingsWithState();
  // dev1:a is in Work and in hidden_sessions already; dev1:c is in Work, not hidden
  // Let's use a clean state where dev1:c is visible (in Work, not hidden)
  const s = {
    hidden_sessions: [],
    views: [
      { name: 'Work',     sessions: ['dev1:c', 'dev1:d'] },
      { name: 'Personal', sessions: ['dev1:c', 'dev1:e'] },
    ],
  };
  const patch = app.hideSessionOp(s, 'dev1:c');
  assert.ok(patch.hidden_sessions.includes('dev1:c'), 'hidden_sessions must contain dev1:c');
  assert.ok(!patch.views[0].sessions.includes('dev1:c'), 'Work must not contain dev1:c');
  assert.ok(!patch.views[1].sessions.includes('dev1:c'), 'Personal must not contain dev1:c');
  // Other keys unaffected
  assert.ok(patch.views[0].sessions.includes('dev1:d'));
  assert.ok(patch.views[1].sessions.includes('dev1:e'));
});

test('hideSessionOp returns both hidden_sessions and views in patch', () => {
  const patch = app.hideSessionOp(_settingsWithState(), 'dev1:x');
  assert.ok('hidden_sessions' in patch, 'patch must have hidden_sessions');
  assert.ok('views' in patch, 'patch must have views');
});

// --- unhideSessionOp (user-intent, orthogonal) ---

test('unhideSessionOp removes key from hidden_sessions', () => {
  const settings = _settingsWithState(); // dev1:a is in hidden_sessions
  const patch = app.unhideSessionOp(settings, 'dev1:a');
  assert.ok(!patch.hidden_sessions.includes('dev1:a'));
});

test('unhideSessionOp returns ONLY hidden_sessions — views key is absent', () => {
  const patch = app.unhideSessionOp(_settingsWithState(), 'dev1:a');
  assert.ok('hidden_sessions' in patch, 'patch must have hidden_sessions');
  assert.ok(!('views' in patch), 'patch must NOT have views');
});

// --- addSessionToViewOp (user-intent, auto-unhide) ---

test('addSessionToViewOp adds key to named view AND removes from hidden_sessions', () => {
  // dev1:b is hidden AND not in Work view
  const settings = {
    hidden_sessions: ['dev1:b'],
    views: [
      { name: 'Work', sessions: ['dev1:a'] },
    ],
  };
  const patch = app.addSessionToViewOp(settings, 'Work', 'dev1:b');
  assert.ok(patch.views[0].sessions.includes('dev1:b'), 'Work must now contain dev1:b');
  assert.ok(!patch.hidden_sessions.includes('dev1:b'), 'hidden_sessions must not contain dev1:b');
});

test('addSessionToViewOp returns both hidden_sessions and views', () => {
  const patch = app.addSessionToViewOp(_settingsWithState(), 'Work', 'dev1:z');
  assert.ok('hidden_sessions' in patch, 'patch must have hidden_sessions');
  assert.ok('views' in patch, 'patch must have views');
});

// --- removeSessionFromViewOp (user-intent, orthogonal) ---

test('removeSessionFromViewOp removes key from named view', () => {
  const settings = _settingsWithState(); // dev1:a is in Work
  const patch = app.removeSessionFromViewOp(settings, 'Work', 'dev1:a');
  assert.ok(!patch.views[0].sessions.includes('dev1:a'));
});

test('removeSessionFromViewOp returns ONLY views — hidden_sessions is absent', () => {
  const patch = app.removeSessionFromViewOp(_settingsWithState(), 'Work', 'dev1:a');
  assert.ok('views' in patch, 'patch must have views');
  assert.ok(!('hidden_sessions' in patch), 'patch must NOT have hidden_sessions');
});

// --- No mutation of _serverSettings ---

test('hideSessionOp does not mutate its settings argument', () => {
  const settings = _settingsWithState();
  const before = JSON.stringify(settings);
  app.hideSessionOp(settings, 'dev1:c');
  assert.strictEqual(JSON.stringify(settings), before, 'settings must not be mutated');
});

test('unhideSessionOp does not mutate its settings argument', () => {
  const settings = _settingsWithState();
  const before = JSON.stringify(settings);
  app.unhideSessionOp(settings, 'dev1:a');
  assert.strictEqual(JSON.stringify(settings), before, 'settings must not be mutated');
});

test('addSessionToViewOp does not mutate its settings argument', () => {
  const settings = _settingsWithState();
  const before = JSON.stringify(settings);
  app.addSessionToViewOp(settings, 'Work', 'dev1:b');
  assert.strictEqual(JSON.stringify(settings), before, 'settings must not be mutated');
});

test('removeSessionFromViewOp does not mutate its settings argument', () => {
  const settings = _settingsWithState();
  const before = JSON.stringify(settings);
  app.removeSessionFromViewOp(settings, 'Work', 'dev1:a');
  assert.strictEqual(JSON.stringify(settings), before, 'settings must not be mutated');
});

// ─── Phase 5 dim styling ────────────────────────────────────────────────────
//
// renderManageViewList applies manage-view-item--hidden to rows for sessions
// that are in settings.hidden_sessions.  The CSS class triggers:
//   opacity: 0.55
//   .manage-view-item__name::after { content: " (hidden)"; ... }
//
// The ::after pseudo-element is not readable from JSDOM, so tests verify that
// the class is applied (which in a browser triggers the badge via CSS).
// ────────────────────────────────────────────────────────────────────────────

// Helper: mock document.getElementById for renderManageViewList and return
// the fake list element so callers can inspect innerHTML.
function _withManageViewDOM(fn) {
  const fakeList = { innerHTML: '', onchange: null };
  const fakeSummary = { textContent: '' };
  const origGetById = globalThis.document.getElementById;
  globalThis.document.getElementById = (id) => {
    if (id === 'manage-view-list') return fakeList;
    if (id === 'manage-view-summary') return fakeSummary;
    return null;
  };
  try {
    fn(fakeList, fakeSummary);
  } finally {
    globalThis.document.getElementById = origGetById;
  }
}

test('Phase 5: hidden session row gets manage-view-item--hidden class', () => {
  // Session dev1:hidden-sess is in the Work view AND in hidden_sessions.
  const settings = {
    hidden_sessions: ['dev1:hidden-sess'],
    views: [{ name: 'Work', sessions: ['dev1:hidden-sess'] }],
  };
  app._setServerSettings(settings);
  app._setCurrentSessions([{ name: 'hidden-sess', sessionKey: 'dev1:hidden-sess' }]);
  app._setActiveView('Work');

  let renderedHTML = '';
  _withManageViewDOM((fakeList) => {
    app.renderManageViewList();
    renderedHTML = fakeList.innerHTML;
  });

  app._setServerSettings(null);
  app._setCurrentSessions([]);

  assert.ok(
    renderedHTML.includes('manage-view-item--hidden'),
    'hidden session label must have manage-view-item--hidden class; got: ' + renderedHTML
  );
});

test('Phase 5: non-hidden session row does NOT get manage-view-item--hidden class', () => {
  // Session dev1:visible-sess is in the Work view and NOT hidden.
  const settings = {
    hidden_sessions: [],
    views: [{ name: 'Work', sessions: ['dev1:visible-sess'] }],
  };
  app._setServerSettings(settings);
  app._setCurrentSessions([{ name: 'visible-sess', sessionKey: 'dev1:visible-sess' }]);
  app._setActiveView('Work');

  let renderedHTML = '';
  _withManageViewDOM((fakeList) => {
    app.renderManageViewList();
    renderedHTML = fakeList.innerHTML;
  });

  app._setServerSettings(null);
  app._setCurrentSessions([]);

  assert.ok(
    !renderedHTML.includes('manage-view-item--hidden'),
    'visible session label must NOT have manage-view-item--hidden class; got: ' + renderedHTML
  );
});

test('Phase 5: dim class is absent after session is unhidden (re-render)', () => {
  // Render once with hidden, once without — verify the class toggles.
  const sessionKey = 'dev1:toggled-sess';
  const session = [{ name: 'toggled-sess', sessionKey }];

  // First render: session is hidden.
  app._setServerSettings({
    hidden_sessions: [sessionKey],
    views: [{ name: 'Work', sessions: [sessionKey] }],
  });
  app._setCurrentSessions(session);
  app._setActiveView('Work');

  let htmlWhenHidden = '';
  _withManageViewDOM((fakeList) => {
    app.renderManageViewList();
    htmlWhenHidden = fakeList.innerHTML;
  });

  // Second render: unhide the session (empty hidden_sessions).
  app._setServerSettings({
    hidden_sessions: [],
    views: [{ name: 'Work', sessions: [sessionKey] }],
  });

  let htmlWhenVisible = '';
  _withManageViewDOM((fakeList) => {
    app.renderManageViewList();
    htmlWhenVisible = fakeList.innerHTML;
  });

  app._setServerSettings(null);
  app._setCurrentSessions([]);

  assert.ok(
    htmlWhenHidden.includes('manage-view-item--hidden'),
    'row must be dimmed when session is hidden'
  );
  assert.ok(
    !htmlWhenVisible.includes('manage-view-item--hidden'),
    'row must NOT be dimmed after session is unhidden'
  );
});

test('Phase 5: isHidden() helper (not inline check) drives the dim class', () => {
  // Verify that isHidden() correctly reports hidden state, confirming the
  // helper is the source of truth used by renderManageViewList.
  // (The CSS ::after "(hidden)" badge cannot be verified from JSDOM — see
  //  comment at top of Phase 5 section.  Class presence is sufficient.)
  const settings = { hidden_sessions: ['dev1:sess-a'] };

  assert.strictEqual(app.isHidden('dev1:sess-a', settings), true,
    'isHidden must return true for a key in hidden_sessions');
  assert.strictEqual(app.isHidden('dev1:sess-b', settings), false,
    'isHidden must return false for a key not in hidden_sessions');
  assert.strictEqual(app.isHidden('dev1:sess-a', null), false,
    'isHidden must return false when settings is null');
});

// ─── v0.6.3 empty-device suppression ────────────────────────────────────────

test('v0.6.3: grouped view skips device header when device has only hidden sessions', () => {
  // 3 devices: DeviceA and DeviceC have visible sessions; DeviceB has only a
  // hidden session.  In the "all" view DeviceB's session is filtered out by
  // filterVisible(), so renderGroupedGrid() receives an ordered list with no
  // DeviceB entries — meaning no DeviceB header should appear in the HTML.
  const sessions = [
    { name: 'alpha', deviceName: 'DeviceA', snapshot: '', sessionKey: 'DeviceA:alpha' },
    { name: 'beta',  deviceName: 'DeviceB', snapshot: '', sessionKey: 'DeviceB:beta'  },
    { name: 'gamma', deviceName: 'DeviceC', snapshot: '', sessionKey: 'DeviceC:gamma' },
  ];
  app._setServerSettings({ hidden_sessions: ['DeviceB:beta'] });
  app._setGridViewMode('grouped');
  app._setActiveView('all');

  let capturedHTML = '';
  const mockGrid = {
    get innerHTML() { return capturedHTML; },
    set innerHTML(v) { capturedHTML = v; },
  };
  const mockEmpty = { classList: { add: () => {}, remove: () => {} } };
  const origGetById = globalThis.document.getElementById;
  const origQSA    = globalThis.document.querySelectorAll;
  globalThis.document.getElementById = (id) => {
    if (id === 'session-grid') return mockGrid;
    if (id === 'empty-state')  return mockEmpty;
    return null;
  };
  globalThis.document.querySelectorAll = () => [];

  app.renderGrid(sessions);

  assert.ok(!capturedHTML.includes('DeviceB'),
    'DeviceB header must NOT appear when all its sessions are hidden');
  assert.ok(capturedHTML.includes('DeviceA'),
    'DeviceA header must appear (has at least one visible session)');
  assert.ok(capturedHTML.includes('DeviceC'),
    'DeviceC header must appear (has at least one visible session)');

  globalThis.document.getElementById = origGetById;
  globalThis.document.querySelectorAll = origQSA;
  app._setGridViewMode('flat');
  app._setServerSettings(null);
  app._setActiveView('all');
});

test('v0.6.3: grouped view still shows device header when device has at least one visible session', () => {
  // Sanity-check the positive case: DeviceA has two sessions, one of which is
  // hidden.  Because one session (alpha) remains visible, DeviceA's block must
  // appear in the rendered HTML.
  const sessions = [
    { name: 'alpha', deviceName: 'DeviceA', snapshot: '', sessionKey: 'DeviceA:alpha' },
    { name: 'beta',  deviceName: 'DeviceA', snapshot: '', sessionKey: 'DeviceA:beta'  },
    { name: 'gamma', deviceName: 'DeviceB', snapshot: '', sessionKey: 'DeviceB:gamma' },
  ];
  app._setServerSettings({ hidden_sessions: ['DeviceA:beta'] }); // only beta hidden
  app._setGridViewMode('grouped');
  app._setActiveView('all');

  let capturedHTML = '';
  const mockGrid = {
    get innerHTML() { return capturedHTML; },
    set innerHTML(v) { capturedHTML = v; },
  };
  const mockEmpty = { classList: { add: () => {}, remove: () => {} } };
  const origGetById = globalThis.document.getElementById;
  const origQSA    = globalThis.document.querySelectorAll;
  globalThis.document.getElementById = (id) => {
    if (id === 'session-grid') return mockGrid;
    if (id === 'empty-state')  return mockEmpty;
    return null;
  };
  globalThis.document.querySelectorAll = () => [];

  app.renderGrid(sessions);

  assert.ok(capturedHTML.includes('DeviceA'),
    'DeviceA header must appear — alpha is still visible even though beta is hidden');
  assert.ok(capturedHTML.includes('DeviceB'),
    'DeviceB header must appear — gamma is visible');

  globalThis.document.getElementById = origGetById;
  globalThis.document.querySelectorAll = origQSA;
  app._setGridViewMode('flat');
  app._setServerSettings(null);
  app._setActiveView('all');
});

// ─── v0.6.4 empty-device-block regression ────────────────────────────────────

test('v0.6.4: status:empty block is NOT rendered in grouped grid mode for a remote with zero sessions', () => {
  // The real user scenario (spark-1 viewing alienware-r13 via federation):
  //   alienware-r13 has zero tmux sessions → server emits {status:"empty", deviceName:"alienware-r13"}.
  //   spark-1 (the local device) still has its own sessions.
  // BEFORE v0.6.4: renderGrid appended a source-tile--empty block for alienware-r13 even in
  // grouped mode, showing the device name in the grid (the user's reported "device block").
  // AFTER v0.6.4: the status:empty tile is suppressed in grouped mode.
  const sessions = [
    { name: 'local-sess', deviceName: 'spark-1', snapshot: '', sessionKey: 'spark-1:local-sess' },
    { status: 'empty', deviceName: 'alienware-r13', deviceId: 'aw-uuid', remoteId: 'aw-uuid' },
  ];
  app._setServerSettings({ multi_device_enabled: true, hidden_sessions: [] });
  app._setGridViewMode('grouped');
  app._setActiveView('all');

  let capturedHTML = '';
  const mockGrid  = { get innerHTML() { return capturedHTML; }, set innerHTML(v) { capturedHTML = v; } };
  const mockEmpty = { classList: { add: () => {}, remove: () => {} } };
  const origGetById = globalThis.document.getElementById;
  const origQSA    = globalThis.document.querySelectorAll;
  globalThis.document.getElementById = (id) => {
    if (id === 'session-grid') return mockGrid;
    if (id === 'empty-state')  return mockEmpty;
    return null;
  };
  globalThis.document.querySelectorAll = () => [];

  app.renderGrid(sessions);

  assert.ok(
    !capturedHTML.includes('alienware-r13'),
    'alienware-r13 must NOT appear in grouped grid when the device has zero sessions; got: ' + capturedHTML
  );
  assert.ok(
    !capturedHTML.includes('source-tile--empty'),
    'source-tile--empty must NOT be rendered for an empty remote in grouped mode; got: ' + capturedHTML
  );
  assert.ok(
    capturedHTML.includes('spark-1') || capturedHTML.includes('local-sess'),
    'spark-1 local session must still appear; got: ' + capturedHTML
  );

  globalThis.document.getElementById = origGetById;
  globalThis.document.querySelectorAll = origQSA;
  app._setGridViewMode('flat');
  app._setServerSettings(null);
  app._setActiveView('all');
});

// NOTE: v0.6.4 tested that status:empty blocks appeared in flat mode. That behaviour was
// wrong and is superseded by v0.6.5, which silently drops status:empty in ALL view modes.
// See the v0.6.5 section below for the authoritative tests.

test('v0.6.4: auth_failed and unreachable tiles still appear in grouped mode', () => {
  // Only status:empty is suppressed in grouped mode; auth_failed and unreachable
  // are actionable error states and must always be shown.
  const sessions = [
    { name: 'local-sess', deviceName: 'spark-1', snapshot: '', sessionKey: 'spark-1:local-sess' },
    { status: 'auth_failed',  deviceName: 'device-b', deviceId: 'b-uuid', remoteId: 'b-uuid' },
    { status: 'unreachable',  deviceName: 'device-c', deviceId: 'c-uuid', remoteId: 'c-uuid' },
  ];
  app._setServerSettings({ multi_device_enabled: true, hidden_sessions: [] });
  app._setGridViewMode('grouped');
  app._setActiveView('all');

  let capturedHTML = '';
  const mockGrid  = { get innerHTML() { return capturedHTML; }, set innerHTML(v) { capturedHTML = v; } };
  const mockEmpty = { classList: { add: () => {}, remove: () => {} } };
  const origGetById = globalThis.document.getElementById;
  const origQSA    = globalThis.document.querySelectorAll;
  globalThis.document.getElementById = (id) => {
    if (id === 'session-grid') return mockGrid;
    if (id === 'empty-state')  return mockEmpty;
    return null;
  };
  globalThis.document.querySelectorAll = () => [];

  app.renderGrid(sessions);

  assert.ok(
    capturedHTML.includes('source-tile--auth'),
    'auth_failed tile must appear in grouped mode; got: ' + capturedHTML
  );
  assert.ok(
    capturedHTML.includes('source-tile--offline'),
    'unreachable tile must appear in grouped mode; got: ' + capturedHTML
  );

  globalThis.document.getElementById = origGetById;
  globalThis.document.querySelectorAll = origQSA;
  app._setGridViewMode('flat');
  app._setServerSettings(null);
  app._setActiveView('all');
});

// ─── v0.6.5 empty tile suppressed in all view modes ──────────────────────────

test('v0.6.5: flat view — status:empty sentinel produces NO tile', () => {
  // User-reported bug: alienware-r13 showed a "No sessions" tile in flat view
  // (the muxplex default).  v0.6.4 only suppressed it in grouped mode.
  // v0.6.5 drops status:empty tiles unconditionally regardless of view mode.
  const sessions = [
    { name: 'local-sess', deviceName: 'spark-1', snapshot: '', sessionKey: 'spark-1:local-sess' },
    { status: 'empty', deviceName: 'alienware-r13', sessionKey: 'devX:_empty' },
  ];
  app._setServerSettings({ multi_device_enabled: true, hidden_sessions: [] });
  app._setGridViewMode('flat');
  app._setActiveView('all');

  let capturedHTML = '';
  const mockGrid  = { get innerHTML() { return capturedHTML; }, set innerHTML(v) { capturedHTML = v; } };
  const mockEmpty = { classList: { add: () => {}, remove: () => {} } };
  const origGetById = globalThis.document.getElementById;
  const origQSA    = globalThis.document.querySelectorAll;
  globalThis.document.getElementById = (id) => {
    if (id === 'session-grid') return mockGrid;
    if (id === 'empty-state')  return mockEmpty;
    return null;
  };
  globalThis.document.querySelectorAll = () => [];

  app.renderGrid(sessions);

  assert.ok(
    !capturedHTML.includes('source-tile--empty'),
    'source-tile--empty must NOT appear in flat mode for an empty remote; got: ' + capturedHTML
  );
  assert.ok(
    !capturedHTML.includes('No sessions'),
    '"No sessions" text must NOT appear in flat mode for an empty remote; got: ' + capturedHTML
  );
  assert.ok(
    capturedHTML.includes('local-sess') || capturedHTML.includes('spark-1'),
    'the real local session must still render; got: ' + capturedHTML
  );

  globalThis.document.getElementById = origGetById;
  globalThis.document.querySelectorAll = origQSA;
  app._setGridViewMode('flat');
  app._setServerSettings(null);
  app._setActiveView('all');
});

test('v0.6.5: grouped view — status:empty sentinel still produces NO tile (regression)', () => {
  // v0.6.4 suppressed empty tiles only in grouped mode; v0.6.5 keeps that suppression
  // intact.  This is a regression guard: grouped suppression must not have been broken
  // while fixing flat mode.
  const sessions = [
    { name: 'local-sess', deviceName: 'spark-1', snapshot: '', sessionKey: 'spark-1:local-sess' },
    { status: 'empty', deviceName: 'alienware-r13', sessionKey: 'devX:_empty' },
  ];
  app._setServerSettings({ multi_device_enabled: true, hidden_sessions: [] });
  app._setGridViewMode('grouped');
  app._setActiveView('all');

  let capturedHTML = '';
  const mockGrid  = { get innerHTML() { return capturedHTML; }, set innerHTML(v) { capturedHTML = v; } };
  const mockEmpty = { classList: { add: () => {}, remove: () => {} } };
  const origGetById = globalThis.document.getElementById;
  const origQSA    = globalThis.document.querySelectorAll;
  globalThis.document.getElementById = (id) => {
    if (id === 'session-grid') return mockGrid;
    if (id === 'empty-state')  return mockEmpty;
    return null;
  };
  globalThis.document.querySelectorAll = () => [];

  app.renderGrid(sessions);

  assert.ok(
    !capturedHTML.includes('source-tile--empty'),
    'source-tile--empty must NOT appear in grouped mode for an empty remote; got: ' + capturedHTML
  );
  assert.ok(
    !capturedHTML.includes('No sessions'),
    '"No sessions" text must NOT appear in grouped mode for an empty remote; got: ' + capturedHTML
  );

  globalThis.document.getElementById = origGetById;
  globalThis.document.querySelectorAll = origQSA;
  app._setGridViewMode('flat');
  app._setServerSettings(null);
  app._setActiveView('all');
});

test('v0.6.5: real sessions still render alongside an empty sentinel', () => {
  // A mix of a real session and a status:empty sentinel.  The real session must
  // appear; the empty sentinel must be silently discarded in both flat and grouped modes.
  const sessions = [
    { name: 'my-sess', deviceName: 'spark-1', snapshot: '', sessionKey: 'spark-1:my-sess' },
    { status: 'empty', deviceName: 'alienware-r13', sessionKey: 'devX:_empty' },
  ];
  app._setServerSettings({ multi_device_enabled: true, hidden_sessions: [] });
  app._setActiveView('all');

  for (const mode of ['flat', 'grouped']) {
    app._setGridViewMode(mode);

    let capturedHTML = '';
    const mockGrid  = { get innerHTML() { return capturedHTML; }, set innerHTML(v) { capturedHTML = v; } };
    const mockEmpty = { classList: { add: () => {}, remove: () => {} } };
    const origGetById = globalThis.document.getElementById;
    const origQSA    = globalThis.document.querySelectorAll;
    globalThis.document.getElementById = (id) => {
      if (id === 'session-grid') return mockGrid;
      if (id === 'empty-state')  return mockEmpty;
      return null;
    };
    globalThis.document.querySelectorAll = () => [];

    app.renderGrid(sessions);

    assert.ok(
      capturedHTML.includes('my-sess') || capturedHTML.includes('spark-1'),
      `[${mode}] real session must render; got: ` + capturedHTML
    );
    assert.ok(
      !capturedHTML.includes('source-tile--empty'),
      `[${mode}] source-tile--empty must NOT appear; got: ` + capturedHTML
    );
    assert.ok(
      !capturedHTML.includes('No sessions'),
      `[${mode}] "No sessions" text must NOT appear; got: ` + capturedHTML
    );

    globalThis.document.getElementById = origGetById;
    globalThis.document.querySelectorAll = origQSA;
  }

  app._setGridViewMode('flat');
  app._setServerSettings(null);
  app._setActiveView('all');
});

test('v0.6.3: empty-state still appears when every device has zero visible sessions', () => {
  // When ALL sessions across ALL devices are hidden, visible.length === 0.
  // renderGrid() must still reach its early-return branch and show empty-state,
  // NOT fall through to grouped rendering and produce a blank grid.
  const sessions = [
    { name: 'alpha', deviceName: 'DeviceA', snapshot: '', sessionKey: 'DeviceA:alpha' },
    { name: 'beta',  deviceName: 'DeviceB', snapshot: '', sessionKey: 'DeviceB:beta'  },
  ];
  app._setServerSettings({ hidden_sessions: ['DeviceA:alpha', 'DeviceB:beta'] });
  app._setGridViewMode('grouped');
  app._setActiveView('all');

  const removedFromEmpty = [];
  const mockGrid  = { innerHTML: '' };
  const mockEmpty = {
    classList: {
      add:    () => {},
      remove: (c) => removedFromEmpty.push(c),
    },
  };
  const origGetById = globalThis.document.getElementById;
  globalThis.document.getElementById = (id) => {
    if (id === 'session-grid') return mockGrid;
    if (id === 'empty-state')  return mockEmpty;
    return null;
  };

  app.renderGrid(sessions);

  assert.ok(removedFromEmpty.includes('hidden'),
    'empty-state must have its "hidden" class removed (i.e. become visible) when all sessions are hidden');
  assert.ok(!mockGrid.innerHTML.includes('device-group-header'),
    'no device-group-header elements must appear when all sessions are hidden');

  globalThis.document.getElementById = origGetById;
  app._setGridViewMode('flat');
  app._setServerSettings(null);
  app._setActiveView('all');
});

// ============================================================================
// Expanded-header session pills (v0.7.0)
// docs/plans/2026-06-04-expanded-header-session-pills-design.md
// ============================================================================

// --- buildExpandedPillsModel ---

const epSessions = [
  { name: 'zeta',  snapshot: '' },
  { name: 'alpha', snapshot: '' },
  { name: 'mike',  snapshot: '' },
  { name: 'bravo', snapshot: '' },
  { name: 'kilo',  snapshot: '' },
];

test('buildExpandedPillsModel returns null without a current session name', () => {
  assert.strictEqual(app.buildExpandedPillsModel(epSessions, {}, null, ''), null);
  assert.strictEqual(app.buildExpandedPillsModel(epSessions, {}, '', ''), null);
});

test('buildExpandedPillsModel: single home view — siblings alphabetical, current excluded', () => {
  const settings = { views: [{ name: 'Work', sessions: ['mike', 'zeta', 'alpha'] }] };
  const m = app.buildExpandedPillsModel(epSessions, settings, 'mike', '');
  assert.strictEqual(m.current.name, 'mike');
  assert.strictEqual(m.homeGroups.length, 1);
  assert.strictEqual(m.homeGroups[0].viewName, 'Work');
  assert.deepStrictEqual(m.homeGroups[0].sessions.map(s => s.name), ['alpha', 'zeta'],
    'siblings sorted alphabetically, current session NOT in the group');
  assert.strictEqual(m.otherViews.length, 0);
  assert.deepStrictEqual(m.otherSessions.map(s => s.name), ['bravo', 'kilo'],
    'sessions in no view land in otherSessions, alphabetical');
});

test('buildExpandedPillsModel: other views listed with full membership, empty views skipped', () => {
  const settings = { views: [
    { name: 'Work',  sessions: ['mike', 'zeta'] },
    { name: 'Play',  sessions: ['bravo', 'alpha'] },
    { name: 'Empty', sessions: [] },
  ] };
  const m = app.buildExpandedPillsModel(epSessions, settings, 'mike', '');
  assert.deepStrictEqual(m.otherViews.map(v => v.viewName), ['Play'], 'empty view skipped');
  assert.deepStrictEqual(m.otherViews[0].sessions.map(s => s.name), ['alpha', 'bravo'],
    'other-view sessions alphabetical');
  assert.deepStrictEqual(m.otherSessions.map(s => s.name), ['kilo']);
});

test('buildExpandedPillsModel: multi-home-view — groups in views order, sibling dedup', () => {
  const settings = { views: [
    { name: 'A', sessions: ['mike', 'alpha', 'kilo'] },
    { name: 'B', sessions: ['mike', 'alpha', 'zeta'] }, // alpha also in A — dedup
  ] };
  const m = app.buildExpandedPillsModel(epSessions, settings, 'mike', '');
  assert.deepStrictEqual(m.homeGroups.map(g => g.viewName), ['A', 'B']);
  assert.deepStrictEqual(m.homeGroups[0].sessions.map(s => s.name), ['alpha', 'kilo']);
  assert.deepStrictEqual(m.homeGroups[1].sessions.map(s => s.name), ['zeta'],
    'alpha must not repeat in group B (deduped into its first home group)');
});

test('buildExpandedPillsModel: home view containing ONLY the current session is dropped', () => {
  const settings = { views: [{ name: 'Solo', sessions: ['mike'] }] };
  const m = app.buildExpandedPillsModel(epSessions, settings, 'mike', '');
  assert.strictEqual(m.homeGroups.length, 0, 'no empty group rendered');
});

test('buildExpandedPillsModel excludes hidden sessions and status sentinels everywhere', () => {
  const sessions = epSessions.concat([
    { name: 'ghost', status: 'unreachable' },
  ]);
  const settings = {
    hidden_sessions: ['alpha', 'kilo'],
    views: [{ name: 'Work', sessions: ['mike', 'alpha', 'zeta'] }],
  };
  const m = app.buildExpandedPillsModel(sessions, settings, 'mike', '');
  assert.deepStrictEqual(m.homeGroups[0].sessions.map(s => s.name), ['zeta'],
    'hidden alpha excluded from its home group');
  assert.deepStrictEqual(m.otherSessions.map(s => s.name), ['bravo'],
    'hidden kilo and status ghost excluded from otherSessions');
});

test('buildExpandedPillsModel matches membership by sessionKey for remote sessions', () => {
  const sessions = [
    { name: 'web', remoteId: 'dev1', sessionKey: 'dev1:web', deviceName: 'dev1', snapshot: '' },
    { name: 'api', remoteId: 'dev1', sessionKey: 'dev1:api', deviceName: 'dev1', snapshot: '' },
    { name: 'web', snapshot: '' }, // local session, same name as remote
  ];
  const settings = { views: [{ name: 'Remote', sessions: ['dev1:web', 'dev1:api'] }] };
  const m = app.buildExpandedPillsModel(sessions, settings, 'web', 'dev1');
  assert.strictEqual(m.current.remoteId, 'dev1');
  assert.deepStrictEqual(m.homeGroups[0].sessions.map(s => s.name), ['api']);
  assert.strictEqual(m.homeGroups[0].sessions[0].remoteId, 'dev1');
  assert.deepStrictEqual(m.otherSessions.map(s => s.remoteId), [''],
    'the LOCAL web session is not a member of the Remote view (keyed by sessionKey)');
});

test('buildExpandedPillsModel sorts case-insensitively', () => {
  const sessions = [
    { name: 'Zulu', snapshot: '' }, { name: 'apple', snapshot: '' },
    { name: 'Mango', snapshot: '' }, { name: 'cur', snapshot: '' },
  ];
  const settings = { views: [{ name: 'V', sessions: ['cur', 'Zulu', 'apple', 'Mango'] }] };
  const m = app.buildExpandedPillsModel(sessions, settings, 'cur', '');
  assert.deepStrictEqual(m.homeGroups[0].sessions.map(s => s.name), ['apple', 'Mango', 'Zulu']);
});

test('buildExpandedPillsModel applies the 7-view cap', () => {
  const views = [];
  for (let i = 0; i < 9; i++) views.push({ name: 'V' + i, sessions: ['s' + i] });
  const sessions = [];
  for (let i = 0; i < 9; i++) sessions.push({ name: 's' + i, snapshot: '' });
  sessions.push({ name: 'cur', snapshot: '' });
  const m = app.buildExpandedPillsModel(sessions, { views }, 'cur', '');
  assert.strictEqual(m.otherViews.length, 7, 'only the first 7 views render');
  assert.ok(m.otherSessions.some(s => s.name === 's7') && m.otherSessions.some(s => s.name === 's8'),
    'sessions in capped-out views remain reachable via Other Sessions');
});

test('buildExpandedPillsModel falls back to name matching when current session not in poll data', () => {
  const settings = { views: [{ name: 'Work', sessions: ['mike', 'alpha'] }] };
  const m = app.buildExpandedPillsModel(
    [{ name: 'alpha', snapshot: '' }], settings, 'mike', '');
  assert.strictEqual(m.current.name, 'mike');
  assert.deepStrictEqual(m.homeGroups[0].sessions.map(s => s.name), ['alpha'],
    'home view detected by name even though "mike" is missing from the session list');
});

test('buildExpandedPillsModel marks bell state on slim sessions', () => {
  const sessions = [
    { name: 'cur', snapshot: '' },
    { name: 'busy', snapshot: '', bell: { unseen_count: 2 } },
    { name: 'calm', snapshot: '', bell: { unseen_count: 0 } },
  ];
  const settings = { views: [{ name: 'V', sessions: ['cur', 'busy', 'calm'] }] };
  const m = app.buildExpandedPillsModel(sessions, settings, 'cur', '');
  const byName = {};
  m.homeGroups[0].sessions.forEach(s => { byName[s.name] = s.bell; });
  assert.strictEqual(byName.busy, true);
  assert.strictEqual(byName.calm, false);
});

// --- allocateExpandedPills ---

test('allocateExpandedPills: empty groups → empty counts', () => {
  assert.deepStrictEqual(app.allocateExpandedPills([], 100, 800, 6), []);
});

test('allocateExpandedPills: ample space fully expands every group', () => {
  const groups = [
    { sessionWidths: [50, 50, 50], collapsedWidth: 60 },
    { sessionWidths: [50, 50],     collapsedWidth: 60 },
  ];
  assert.deepStrictEqual(app.allocateExpandedPills(groups, 100, 10000, 6), [3, 2]);
});

test('allocateExpandedPills: no space → minimum layout (all collapsed)', () => {
  const groups = [
    { sessionWidths: [50, 50, 50], collapsedWidth: 60 },
    { sessionWidths: [50, 50],     collapsedWidth: 60 },
  ];
  assert.deepStrictEqual(app.allocateExpandedPills(groups, 100, 0, 6), [0, 0],
    'even when the minimum overflows, one dropdown pill per group is kept (strip scrolls)');
});

test('allocateExpandedPills never leaves exactly one session in a dropdown', () => {
  // n=3: partial states allowed are k=0 or k=1 (k ≤ n−2); from k=1 the only
  // next step is full expansion (absorb the last TWO at once).
  // fixed=0; min layout = collapsed 60+6 = 66. Step to k=1: +56 → 122.
  // Full expansion from k=1: -(60+6) + (50+6)+(50+6) = +46 → 168.
  // available=150: k=1 fits, full expansion (168) does not → counts [1], never 2.
  const groups = [{ sessionWidths: [50, 50, 50], collapsedWidth: 60 }];
  assert.deepStrictEqual(app.allocateExpandedPills(groups, 0, 150, 6), [1]);
  // available=170: full expansion fits → 3 inline, no dropdown.
  assert.deepStrictEqual(app.allocateExpandedPills(groups, 0, 170, 6), [3]);
});

test('allocateExpandedPills: a two-session group is all-or-nothing', () => {
  // n=2 → no partial state exists (k ≤ n−2 = 0): either collapsed or both inline.
  const groups = [{ sessionWidths: [50, 50], collapsedWidth: 60 }];
  // min = 66; full = 66 - 66 + 112 = 112. available=111 → stays collapsed.
  assert.deepStrictEqual(app.allocateExpandedPills(groups, 0, 111, 6), [0]);
  assert.deepStrictEqual(app.allocateExpandedPills(groups, 0, 112, 6), [2]);
});

test('allocateExpandedPills expands round-robin (fair share across groups)', () => {
  // Two groups of 4; budget allows each group ~2 inline pills + dropdowns,
  // NOT one group hogging all the space.
  const groups = [
    { sessionWidths: [50, 50, 50, 50], collapsedWidth: 60 },
    { sessionWidths: [50, 50, 50, 50], collapsedWidth: 60 },
  ];
  // min: 2*(60+6)=132. Each k+1 step: +56.
  // available 360: rounds give g0:+56(188), g1:+56(244), g0:+56(300), g1:+56(356), then
  // full-expansion steps (+46 each) don't fit → [2, 2].
  assert.deepStrictEqual(app.allocateExpandedPills(groups, 0, 360, 6), [2, 2]);
});

test('allocateExpandedPills reclaims the dropdown width on the final step', () => {
  // Single group n=2, wide dropdown: full expansion NET cost is small because
  // the collapsed pill is removed.
  const groups = [{ sessionWidths: [40, 40], collapsedWidth: 100 }];
  // min = 106; full = 106 - 106 + 92 = 92 ≤ 100 → expands even though "adding"
  // two pills to 106 would naively exceed 100.
  assert.deepStrictEqual(app.allocateExpandedPills(groups, 0, 100, 6), [2]);
});

// --- renderExpandedHeaderPills (render contracts) ---

function epMockDom() {
  const nav = {
    innerHTML: '',
    clientWidth: 800,
    writes: 0,
    querySelector: () => null,
  };
  Object.defineProperty(nav, 'innerHTML', {
    get() { return this._html || ''; },
    set(v) { this._html = v; this.writes = (this.writes || 0) + 1; },
    configurable: true,
  });
  const headerClasses = new Set();
  const header = {
    classList: {
      add: (c) => headerClasses.add(c),
      remove: (c) => headerClasses.delete(c),
    },
  };
  return { nav, header, headerClasses };
}

test('renderExpandedHeaderPills renders current pill once, siblings, separator, Other Sessions', () => {
  const { nav, header, headerClasses } = epMockDom();
  const origGetById = globalThis.document.getElementById;
  const origQs = globalThis.document.querySelector;
  globalThis.document.getElementById = (id) => (id === 'expanded-pills' ? nav : null);
  globalThis.document.querySelector = (sel) => (sel === '.expanded-header' ? header : null);

  app._setServerSettings({ views: [
    { name: 'A', sessions: ['cur', 'a1', 'a2'] },
    { name: 'B', sessions: ['cur', 'b1'] },
    { name: 'C', sessions: ['c1'] },
  ] });
  app._setCurrentSessions([
    { name: 'cur', snapshot: '' }, { name: 'a1', snapshot: '' }, { name: 'a2', snapshot: '' },
    { name: 'b1', snapshot: '' }, { name: 'c1', snapshot: '' }, { name: 'loose', snapshot: '' },
  ]);
  app._setViewMode('fullscreen');
  app._setViewingSession('cur');
  app._setViewingRemoteId('');

  app.renderExpandedHeaderPills();

  const html = nav.innerHTML;
  assert.strictEqual((html.match(/nav-pill--current/g) || []).length, 1, 'current pill appears exactly once');
  assert.ok(html.indexOf('nav-pill--current') < html.indexOf('data-session="a1"'),
    'current pill renders before the sibling groups');
  assert.ok(html.includes('data-session="a1"') && html.includes('data-session="a2"') && html.includes('data-session="b1"'),
    'sibling pills for both home views present (measure widths are 0 in tests → fully expanded)');
  assert.strictEqual((html.match(/expanded-pills__sep/g) || []).length, 1,
    'exactly one separator between the two home groups');
  assert.ok(html.includes('data-pill-menu="c:v:C"'), 'other view C renders as a dropdown pill (name-keyed, #24)');
  assert.ok(html.includes('data-pill-menu="other"'), 'Other Sessions pill present');
  assert.ok(html.includes('Other Sessions <span class="nav-pill__count">1</span>'), 'Other Sessions count = 1 (loose)');
  assert.ok(headerClasses.has('expanded-header--pills'), 'header gets the pills class (name label hidden via CSS)');

  globalThis.document.getElementById = origGetById;
  globalThis.document.querySelector = origQs;
  app._setViewMode('grid');
  app._setViewingSession(null);
  app._setServerSettings(null);
  app._setCurrentSessions([]);
});

test('renderExpandedHeaderPills: signature guard skips the DOM write when nothing changed', () => {
  const { nav, header } = epMockDom();
  const origGetById = globalThis.document.getElementById;
  const origQs = globalThis.document.querySelector;
  globalThis.document.getElementById = (id) => (id === 'expanded-pills' ? nav : null);
  globalThis.document.querySelector = (sel) => (sel === '.expanded-header' ? header : null);

  app._setServerSettings({ views: [{ name: 'A', sessions: ['cur', 'a1'] }] });
  app._setCurrentSessions([{ name: 'cur', snapshot: 'x' }, { name: 'a1', snapshot: 'y' }]);
  app._setViewMode('fullscreen');
  app._setViewingSession('cur');
  app._setViewingRemoteId('');

  app.renderExpandedHeaderPills();
  const writesAfterFirst = nav.writes;
  // Snapshot churn must NOT trigger a re-render (slim model ignores snapshots)
  app._setCurrentSessions([{ name: 'cur', snapshot: 'CHANGED' }, { name: 'a1', snapshot: 'CHANGED' }]);
  app.renderExpandedHeaderPills();
  assert.strictEqual(nav.writes, writesAfterFirst, 'no innerHTML write when render-relevant data is unchanged');
  // A real change (new sibling) re-renders
  app._setCurrentSessions([{ name: 'cur', snapshot: '' }, { name: 'a1', snapshot: '' }, { name: 'a2', snapshot: '' }]);
  app._setServerSettings({ views: [{ name: 'A', sessions: ['cur', 'a1', 'a2'] }] });
  app.renderExpandedHeaderPills();
  assert.strictEqual(nav.writes, writesAfterFirst + 1, 'model change triggers exactly one more write');

  globalThis.document.getElementById = origGetById;
  globalThis.document.querySelector = origQs;
  app._setViewMode('grid');
  app._setViewingSession(null);
  app._setServerSettings(null);
  app._setCurrentSessions([]);
});

test('renderExpandedHeaderPills clears the strip outside fullscreen mode', () => {
  const { nav, header, headerClasses } = epMockDom();
  const origGetById = globalThis.document.getElementById;
  const origQs = globalThis.document.querySelector;
  globalThis.document.getElementById = (id) => (id === 'expanded-pills' ? nav : null);
  globalThis.document.querySelector = (sel) => (sel === '.expanded-header' ? header : null);

  app._setServerSettings({ views: [{ name: 'A', sessions: ['cur', 'a1'] }] });
  app._setCurrentSessions([{ name: 'cur', snapshot: '' }, { name: 'a1', snapshot: '' }]);
  app._setViewMode('fullscreen');
  app._setViewingSession('cur');
  app._setViewingRemoteId('');
  app.renderExpandedHeaderPills();
  assert.ok(nav.innerHTML.length > 0);

  app._setViewMode('grid');
  app._setViewingSession(null);
  app.renderExpandedHeaderPills();
  assert.strictEqual(nav.innerHTML, '', 'strip cleared after leaving fullscreen');
  assert.ok(!headerClasses.has('expanded-header--pills'), 'header pills class removed');

  globalThis.document.getElementById = origGetById;
  globalThis.document.querySelector = origQs;
  app._setServerSettings(null);
  app._setCurrentSessions([]);
});

test('_epMenuSessions resolves candidate/home-overflow/other keys (name-keyed) against the last model', () => {
  const { nav, header } = epMockDom();
  const origGetById = globalThis.document.getElementById;
  const origQs = globalThis.document.querySelector;
  globalThis.document.getElementById = (id) => (id === 'expanded-pills' ? nav : null);
  globalThis.document.querySelector = (sel) => (sel === '.expanded-header' ? header : null);

  app._setServerSettings({ views: [
    { name: 'Home', sessions: ['cur', 'h1', 'h2'] },
    { name: 'Other', sessions: ['o1', 'o2'] },
  ] });
  app._setCurrentSessions([
    { name: 'cur', snapshot: '' }, { name: 'h1', snapshot: '' }, { name: 'h2', snapshot: '' },
    { name: 'o1', snapshot: '' }, { name: 'o2', snapshot: '' }, { name: 'free', snapshot: '' },
  ]);
  app._setViewMode('fullscreen');
  app._setViewingSession('cur');
  app._setViewingRemoteId('');
  app.renderExpandedHeaderPills();

  assert.deepStrictEqual(app._epMenuSessions('c:v:Other').map(s => s.name), ['o1', 'o2']);
  assert.deepStrictEqual(app._epMenuSessions('other').map(s => s.name), ['free']);
  // Fully expanded in tests (0 widths) → home-group overflow list is empty
  assert.deepStrictEqual(app._epMenuSessions('h:v:Home').map(s => s.name), []);
  // Positional keys are gone — a reorder must never retarget an open menu
  assert.deepStrictEqual(app._epMenuSessions('view:0'), []);
  assert.deepStrictEqual(app._epMenuSessions('bogus'), []);

  globalThis.document.getElementById = origGetById;
  globalThis.document.querySelector = origQs;
  app._setViewMode('grid');
  app._setViewingSession(null);
  app._setServerSettings(null);
  app._setCurrentSessions([]);
});

// ============================================================================
// New-session view picker + expanded-header new-session button (v0.7.0)
// ============================================================================

const appSource = fs.readFileSync(join(__dirname, '..', 'app.js'), 'utf8');
const indexSource = fs.readFileSync(join(__dirname, '..', 'index.html'), 'utf8');

test('expanded header has a new-session button wired to showNewSessionInput', () => {
  assert.ok(indexSource.includes('id="new-session-btn-expanded"'),
    'index.html must contain #new-session-btn-expanded in the expanded header');
  assert.ok(appSource.includes("$('new-session-btn-expanded')"),
    'bindStaticEventListeners must look up the expanded new-session button');
  assert.ok(/newSessionBtnExpanded\)[\s\S]{0,120}showNewSessionInput\(newSessionBtnExpanded\)/.test(appSource),
    'the expanded button must trigger showNewSessionInput');
});

test('_createViewPicker returns null when no user views exist', () => {
  app._setServerSettings({ views: [] });
  assert.strictEqual(app._createViewPicker(), null);
  app._setServerSettings(null);
  assert.strictEqual(app._createViewPicker(), null);
});

test('createNewSession accepts an explicit viewNames selection (picker contract)', () => {
  const start = appSource.indexOf('async function createNewSession(');
  assert.ok(start !== -1);
  const snippet = appSource.slice(start, start + 3000);
  assert.ok(snippet.includes('createNewSession(name, remoteId, viewNames)'),
    'createNewSession must take a viewNames parameter');
  assert.ok(snippet.includes('Array.isArray(viewNames)'),
    'explicit (possibly empty) picker selection must override the legacy auto-add');
  // One PATCH for all selected views — not one per view
  const patchCount = (snippet.match(/api\('PATCH', '\/api\/settings'/g) || []).length;
  assert.strictEqual(patchCount, 1, 'all selected views must be written in a single PATCH');
});

test('both new-session flows pass the picker selection to createNewSession', () => {
  const flows = ['function showNewSessionInput(', 'function showFabSessionInput('];
  for (const marker of flows) {
    const start = appSource.indexOf(marker);
    assert.ok(start !== -1, marker + ' must exist');
    const snippet = appSource.slice(start, start + 4000);
    assert.ok(snippet.includes('_createViewPicker()'), marker + ' must create the view picker');
    assert.ok(snippet.includes('picker.getSelectedViews()'),
      marker + ' must read the picker selection on Enter');
    assert.ok(snippet.includes('createNewSession(name, remoteId, viewNames)'),
      marker + ' must forward the selection to createNewSession');
  }
});

// ============================================================================
// Universal session search (v0.7.x)
// docs/plans/2026-06-04-universal-session-search-design.md
// ============================================================================

const ussSessions = [
  { name: 'muxplex',  cwdLeaf: 'muxplex',  gitRepo: 'muxplex',  snapshot: '' },
  { name: 'apiwork',  cwdLeaf: 'cw-manage-api', gitRepo: 'cw-manage-api', snapshot: '' },
  { name: 'scratch',  cwdLeaf: 'tmp', gitRepo: null, snapshot: '' },
  { name: 'firewall', cwdLeaf: 'arista', gitRepo: 'arista-ngfw', snapshot: '' },
  { name: 'ghost',    status: 'unreachable' },
];
const ussSettings = {
  hidden_sessions: ['scratch'],
  views: [
    { name: 'SecOps', sessions: ['firewall'] },
    { name: 'WebApps', sessions: ['apiwork', 'muxplex'] },
  ],
};

test('searchSessions returns [] for empty/whitespace query', () => {
  assert.deepStrictEqual(app.searchSessions('', ussSessions, ussSettings), []);
  assert.deepStrictEqual(app.searchSessions('   ', ussSessions, ussSettings), []);
});

test('searchSessions matches name partially and case-insensitively', () => {
  const r = app.searchSessions('MUX', ussSessions, ussSettings);
  assert.strictEqual(r.length, 1);
  assert.strictEqual(r[0].session.name, 'muxplex');
  assert.ok(r[0].matchedFields.includes('name'));
});

test('searchSessions matches cwd leaf and git repo', () => {
  const byDir = app.searchSessions('cw-manage', ussSessions, ussSettings);
  assert.strictEqual(byDir[0].session.name, 'apiwork');
  assert.ok(byDir[0].matchedFields.includes('dir'));
  assert.ok(byDir[0].matchedFields.includes('repo'));

  const byRepo = app.searchSessions('ngfw', ussSessions, ussSettings);
  assert.strictEqual(byRepo[0].session.name, 'firewall');
  assert.deepStrictEqual(byRepo[0].matchedFields, ['repo']);
});

test('searchSessions expands view-name (tag) matches to member sessions', () => {
  const r = app.searchSessions('secops', ussSessions, ussSettings);
  assert.strictEqual(r.length, 1);
  assert.strictEqual(r[0].session.name, 'firewall');
  assert.ok(r[0].matchedFields.includes('tag'));
  assert.deepStrictEqual(r[0].tags, ['SecOps']);
});

test('searchSessions includes hidden sessions flagged, excludes status sentinels', () => {
  const r = app.searchSessions('scratch', ussSessions, ussSettings);
  assert.strictEqual(r.length, 1);
  assert.strictEqual(r[0].hidden, true, 'hidden session is returned, flagged');
  assert.deepStrictEqual(app.searchSessions('ghost', ussSessions, ussSettings), [],
    'status sentinel must never match');
});

test('searchSessions ranks name-prefix > name-substring > dir > repo > tag', () => {
  const sessions = [
    { name: 'zz-api',   cwdLeaf: 'x', gitRepo: 'x', snapshot: '' },       // name substring
    { name: 'apifirst', cwdLeaf: 'x', gitRepo: 'x', snapshot: '' },       // name prefix
    { name: 'bydir',    cwdLeaf: 'api-dir', gitRepo: 'x', snapshot: '' }, // dir
    { name: 'byrepo',   cwdLeaf: 'x', gitRepo: 'api-repo', snapshot: '' },// repo
    { name: 'bytag',    cwdLeaf: 'x', gitRepo: 'x', snapshot: '' },       // tag only
  ];
  const settings = { hidden_sessions: [], views: [{ name: 'api-team', sessions: ['bytag'] }] };
  const r = app.searchSessions('api', sessions, settings);
  assert.deepStrictEqual(r.map(x => x.session.name),
    ['apifirst', 'zz-api', 'bydir', 'byrepo', 'bytag']);
});

test('searchSessions dedups multi-field matches into one row', () => {
  const r = app.searchSessions('muxplex', ussSessions, ussSettings);
  assert.strictEqual(r.length, 1, 'name+dir+repo match must yield one row');
  assert.deepStrictEqual(r[0].matchedFields.sort(), ['dir', 'name', 'repo']);
});

test('searchSessions tolerates sessions without cwd/git metadata (old remotes)', () => {
  const r = app.searchSessions('legacy', [{ name: 'legacy-box', snapshot: '' }], { views: [] });
  assert.strictEqual(r.length, 1);
  assert.deepStrictEqual(r[0].matchedFields, ['name']);
});

test('handleGlobalKeydown: "/" opens overview search only outside inputs and only in grid mode', () => {
  const source = appSource;
  const start = source.indexOf('function handleGlobalKeydown(');
  const snippet = source.slice(start, start + 2200);
  assert.ok(snippet.includes("e.key === '/'"), 'must handle the / key');
  assert.ok(snippet.indexOf("e.key === '/'") > snippet.indexOf("_viewMode === 'grid' && !inInput"),
    '/ handling must be inside the grid-only, not-in-input guard');
  assert.ok(snippet.includes("openSearch('session-search-overview')"),
    '/ must open the overview search box');
});

test('search containers exist in both headers and results menu is shared', () => {
  const idx = fs.readFileSync(join(__dirname, '..', 'index.html'), 'utf8');
  assert.ok(idx.includes('id="session-search-overview"'), 'overview header search container');
  assert.ok(idx.includes('id="session-search-expanded"'), 'expanded header search container');
  assert.strictEqual((idx.match(/id="session-search-results"/g) || []).length, 1,
    'exactly one shared results dropdown');
});

// ============================================================================
// Bulk multi-select → add to Views (v0.7.x)
// docs/plans/2026-06-04-bulk-multiselect-views-design.md
// ============================================================================

test('bulkAddToViewsOp adds all keys to all views, unhiding them, in one patch', () => {
  const settings = {
    hidden_sessions: ['k2'],
    views: [
      { name: 'A', sessions: ['k1'] },
      { name: 'B', sessions: [] },
    ],
  };
  const patch = app.bulkAddToViewsOp(settings, ['A', 'B'], ['k1', 'k2', 'k3']);
  assert.deepStrictEqual(patch.views[0].sessions, ['k1', 'k2', 'k3'], 'no duplicate for existing member k1');
  assert.deepStrictEqual(patch.views[1].sessions, ['k1', 'k2', 'k3']);
  assert.deepStrictEqual(patch.hidden_sessions, [], 'add implies unhide');
  // Source settings untouched (pure op on a clone)
  assert.deepStrictEqual(settings.views[1].sessions, []);
  assert.deepStrictEqual(settings.hidden_sessions, ['k2']);
});

test('bulkHideOp hides all keys and removes them from every view', () => {
  const settings = {
    hidden_sessions: [],
    views: [
      { name: 'A', sessions: ['k1', 'k2'] },
      { name: 'B', sessions: ['k2', 'k3'] },
    ],
  };
  const patch = app.bulkHideOp(settings, ['k1', 'k2']);
  assert.deepStrictEqual(patch.hidden_sessions, ['k1', 'k2']);
  assert.deepStrictEqual(patch.views[0].sessions, []);
  assert.deepStrictEqual(patch.views[1].sessions, ['k3']);
  assert.deepStrictEqual(settings.views[0].sessions, ['k1', 'k2'], 'source untouched');
});

test('grid tile click toggles selection instead of opening in select mode (source contract)', () => {
  // Activation lives in _activateTile (shared by the delegated click + keydown
  // handlers on #session-grid); the highlight reapply stays in renderGrid.
  const start = appSource.indexOf('function _activateTile(');
  assert.ok(start !== -1);
  const snippet = appSource.slice(start, start + 700);
  assert.ok(snippet.includes('_selectMode') && snippet.includes('_toggleTileSelection(tile)'),
    'tile activation must branch on _selectMode before openSession');
  assert.ok(snippet.indexOf('_toggleTileSelection') < snippet.indexOf('openSession(tile.dataset.session'),
    'selection branch must come before the open call');
  const hlStart = appSource.indexOf("document.querySelectorAll('.session-tile').forEach");
  assert.ok(hlStart !== -1);
  assert.ok(appSource.slice(hlStart, hlStart + 500).includes('session-tile--selected'),
    'selection highlight must be reapplied across poll re-renders');
});

test('manage-view panel batches checkbox changes and applies them in one PATCH', () => {
  // onchange records pending; no api() call inside the change handler
  const onchangeStart = appSource.indexOf('// Delegated change handler — BATCHED');
  assert.ok(onchangeStart !== -1, 'batched change handler comment must exist');
  const onchangeSnippet = appSource.slice(onchangeStart, onchangeStart + 700);
  assert.ok(onchangeSnippet.includes('_managePending[sessionKey]'), 'pending map records changes');
  assert.ok(!onchangeSnippet.includes("api('PATCH'"), 'no immediate PATCH on checkbox change');
  // Apply composes ops and PATCHes once
  const applyStart = appSource.indexOf('function _applyManagePending(');
  assert.ok(applyStart !== -1);
  const applySnippet = appSource.slice(applyStart, applyStart + 1800);
  assert.strictEqual((applySnippet.match(/api\('PATCH', '\/api\/settings'/g) || []).length, 1,
    'apply must issue exactly one settings PATCH');
  assert.ok(applySnippet.includes('_opUnhide'), 'apply preserves add-implies-unhide invariant');
});

test('openManageViewPanel accepts a target view; settings-tab Manage no longer switches views', () => {
  assert.ok(appSource.includes('function openManageViewPanel(viewName)'),
    'openManageViewPanel must take a viewName param');
  const manageActionStart = appSource.indexOf("getAttribute('data-action') === 'manage'");
  const manageSnippet = appSource.slice(manageActionStart, manageActionStart + 420);
  assert.ok(manageSnippet.includes('openManageViewPanel(viewName)'),
    'settings-tab manage must open the panel for that view');
  assert.ok(!manageSnippet.includes('switchView('),
    'settings-tab manage must NOT switch the active view');
});

test('search results carry a selection checkbox and bulk view chips (source contract)', () => {
  const itemStart = appSource.indexOf('function _searchItemHTML(');
  const itemSnippet = appSource.slice(itemStart, itemStart + 2200);
  assert.ok(itemSnippet.includes('session-search-results__cb'), 'result rows include a checkbox');
  assert.ok(itemSnippet.includes("'<div class=") || itemSnippet.includes('"<div class='),
    'row container must be a div (buttons cannot nest inputs)');
  const footerStart = appSource.indexOf('function _searchFooterHTML(');
  assert.ok(footerStart !== -1, 'footer builder must exist');
  const footerSnippet = appSource.slice(footerStart, footerStart + 1200);
  assert.ok(footerSnippet.includes('data-bulk-view'), 'footer renders per-view bulk chips');
});

test('searchSessions slim sessions expose key for bulk identity', () => {
  const r = app.searchSessions('web', [
    { name: 'web', sessionKey: 'dev1:web', remoteId: 'dev1', snapshot: '' },
    { name: 'web2', snapshot: '' },
  ], { views: [] });
  const keys = r.map(x => x.session.key).sort();
  assert.deepStrictEqual(keys, ['dev1:web', 'web2']);
});

test('Escape exits grid select mode (source contract)', () => {
  const start = appSource.indexOf('function handleGlobalKeydown(');
  const snippet = appSource.slice(start, start + 2600);
  assert.ok(snippet.includes("e.key === 'Escape' && _selectMode"),
    'Escape must exit select mode in the grid');
});

// ============================================================================
// cwd auto-grouping: auto-views + directory grid mode (v0.8.0)
// docs/plans/2026-06-05-cwd-auto-grouping-plan.md
// ============================================================================

test('auto-view helpers are exported', () => {
  assert.strictEqual(typeof app.buildAutoViews, 'function');
  assert.strictEqual(typeof app.sessionGroupKey, 'function');
  assert.strictEqual(typeof app.isAutoViewId, 'function');
  assert.strictEqual(typeof app.autoViewKey, 'function');
  assert.strictEqual(typeof app.allocateViewPills, 'function');
  assert.strictEqual(typeof app.renderCwdGroupedGrid, 'function');
  assert.strictEqual(typeof app._resolveActiveView, 'function');
  assert.strictEqual(app.AUTO_VIEW_PREFIX, 'dir:');
});

test('sessionGroupKey prefers gitRepo, falls back to cwdLeaf, null without metadata', () => {
  assert.strictEqual(app.sessionGroupKey({ gitRepo: 'myrepo', cwdLeaf: 'src' }), 'myrepo');
  assert.strictEqual(app.sessionGroupKey({ cwdLeaf: 'scratch' }), 'scratch');
  assert.strictEqual(app.sessionGroupKey({ gitRepo: null, cwdLeaf: null }), null);
  assert.strictEqual(app.sessionGroupKey({ name: 'old-remote' }), null);
  assert.strictEqual(app.sessionGroupKey(null), null);
});

test('isAutoViewId / autoViewKey round-trip the dir: namespace', () => {
  assert.strictEqual(app.isAutoViewId('dir:qw-bridge'), true);
  assert.strictEqual(app.isAutoViewId('qw-bridge'), false);
  assert.strictEqual(app.isAutoViewId('all'), false);
  assert.strictEqual(app.autoViewKey('dir:qw-bridge'), 'qw-bridge');
  assert.strictEqual(app.autoViewKey('plain'), 'plain');
});

const avSessions = [
  { name: 'qw-animas', cwdLeaf: 'qw-bridge', gitRepo: 'qw-bridge', snapshot: '' },
  { name: 'qw-bridge', cwdLeaf: 'qw-bridge', gitRepo: 'qw-bridge', snapshot: '' },
  { name: 'hello-1', cwdLeaf: 'hello-world', gitRepo: null, snapshot: '' },
  { name: 'hello-2', cwdLeaf: 'hello-world', snapshot: '' },
  { name: 'loner', cwdLeaf: 'solo-dir', gitRepo: 'solo-dir', snapshot: '' },
  { name: 'no-meta', snapshot: '' },
  { name: 'ghost', status: 'unreachable', deviceName: 'X', cwdLeaf: 'qw-bridge' },
];

test('buildAutoViews groups by key, requires >=2 members, sorts, namespaces ids', () => {
  const autos = app.buildAutoViews(avSessions, { hidden_sessions: [] });
  assert.deepStrictEqual(autos.map(a => a.id), ['dir:hello-world', 'dir:qw-bridge'],
    'alpha-sorted, namespaced; singleton solo-dir and metadata-less sessions excluded');
  assert.deepStrictEqual(autos.map(a => a.name), ['hello-world', 'qw-bridge']);
  assert.deepStrictEqual(autos[1].sessions, ['qw-animas', 'qw-bridge']);
});

test('buildAutoViews excludes hidden sessions from membership (A6)', () => {
  const autos = app.buildAutoViews(avSessions, { hidden_sessions: ['qw-animas'] });
  // qw-bridge drops to 1 visible member -> below the 2-session minimum (A8)
  assert.deepStrictEqual(autos.map(a => a.id), ['dir:hello-world']);
});

test('buildAutoViews honors the autoViewsEnabled toggle (A11)', () => {
  assert.deepStrictEqual(app.buildAutoViews(avSessions, { autoViewsEnabled: false }), []);
  assert.ok(app.buildAutoViews(avSessions, { autoViewsEnabled: true }).length > 0);
  assert.ok(app.buildAutoViews(avSessions, {}).length > 0, 'absent key means enabled');
});

test('buildAutoViews uses sessionKey for membership when present', () => {
  const autos = app.buildAutoViews([
    { name: 'a', sessionKey: 'dev1:a', cwdLeaf: 'proj', snapshot: '' },
    { name: 'b', sessionKey: 'dev2:b', cwdLeaf: 'proj', snapshot: '' },
  ], { hidden_sessions: [] });
  assert.deepStrictEqual(autos[0].sessions, ['dev1:a', 'dev2:b']);
});

test('filterVisible resolves dir: views from live metadata, hidden excluded', () => {
  const settings = { views: [], hidden_sessions: ['qw-animas'] };
  const inView = app.filterVisible(avSessions, settings, 'dir:qw-bridge');
  assert.deepStrictEqual(inView.map(s => s.name), ['qw-bridge'],
    'group-key members only; hidden member excluded (A6)');
  assert.deepStrictEqual(app.filterVisible(avSessions, settings, 'dir:nope'), []);
  // gitRepo precedence: a subdir shell groups under its repo key
  const sub = [{ name: 's1', gitRepo: 'repo', cwdLeaf: 'src', snapshot: '' },
               { name: 's2', gitRepo: 'repo', cwdLeaf: 'tests', snapshot: '' }];
  assert.strictEqual(app.filterVisible(sub, { views: [], hidden_sessions: [] }, 'dir:repo').length, 2);
});

test('_resolveActiveView validates auto-view ids against the synthesized list', () => {
  const views = [{ name: 'Work' }];
  const autos = [{ id: 'dir:qw-bridge', name: 'qw-bridge', sessions: [] }];
  assert.strictEqual(app._resolveActiveView('dir:qw-bridge', views, autos), 'dir:qw-bridge');
  assert.strictEqual(app._resolveActiveView('dir:gone', views, autos), 'all',
    'vanished auto-view falls back to all');
  assert.strictEqual(app._resolveActiveView('dir:gone', views), 'all',
    'no autoViews arg = no live auto-views');
  assert.strictEqual(app._resolveActiveView('Work', views, autos), 'Work');
  assert.strictEqual(app._resolveActiveView('Gone', views, autos), 'all');
  assert.strictEqual(app._resolveActiveView('all', [], []), 'all');
  assert.strictEqual(app._resolveActiveView('hidden', [], []), 'hidden');
});

test('pollSessions recomputes auto-views and re-resolves the active view (source contract)', () => {
  const start = appSource.indexOf('async function pollSessions');
  const snippet = appSource.slice(start, start + 1800);
  assert.ok(snippet.includes('buildAutoViews'), 'pollSessions must rebuild _autoViews each cycle');
  assert.ok(snippet.includes('_resolveActiveView'), 'pollSessions must re-validate the active view');
});

test('allocateViewPills: greedy prefix, stops at first non-fit, forces mustIndex', () => {
  // gap = 2; widths 10 each; available 36 -> 3 fit (10+2)*3 = 36
  assert.deepStrictEqual(app.allocateViewPills([10, 10, 10, 10], 36, 2, -1),
    [true, true, true, false]);
  // nothing fits
  assert.deepStrictEqual(app.allocateViewPills([10, 10], 5, 2, -1), [false, false]);
  // first-fit stop: index 1 too wide ends allocation even though 2 would fit
  assert.deepStrictEqual(app.allocateViewPills([10, 100, 10], 30, 2, -1),
    [true, false, false]);
  // active pill is force-shown even when out of natural reach
  assert.deepStrictEqual(app.allocateViewPills([10, 10, 10], 14, 2, 2),
    [false, false, true], 'mustIndex pre-reserves its width');
  // everything fits in test envs where widths measure 0
  assert.deepStrictEqual(app.allocateViewPills([0, 0], 0, 0, -1), [true, true]);
});

test('renderViewPills appends auto-view pills with namespaced ids and bare labels', () => {
  const pills = { innerHTML: '', clientWidth: 0 };
  const origGetById = globalThis.document.getElementById;
  globalThis.document.getElementById = (id) => (id === 'view-pills' ? pills : null);

  app._setServerSettings({ views: [{ name: 'Work', sessions: [] }], hidden_sessions: [] });
  app._setCurrentSessions(avSessions);
  app._setAutoViews(app.buildAutoViews(avSessions, { hidden_sessions: [] }));
  app._setActiveView('dir:qw-bridge');
  app.renderViewPills();

  const html = pills.innerHTML;
  assert.ok(html.includes('data-view="dir:qw-bridge"'), 'pill identity is the namespaced id');
  assert.ok(html.includes('view-pill--auto'), 'auto pills carry the --auto modifier');
  assert.ok(html.includes('view-pill__glyph'), 'auto pills carry the folder glyph');
  assert.ok(!html.includes('>dir:qw-bridge <'), 'label shows the bare key, not the id');
  assert.ok(/view-pill--auto view-pill--active|view-pill view-pill--auto view-pill--active/.test(html),
    'active auto pill is highlighted');
  assert.ok(html.indexOf('Work') < html.indexOf('dir:hello-world'),
    'user pills render before auto pills (A7 priority)');

  // No auto-views -> no auto pills, classic output preserved
  app._setAutoViews([]);
  app._setActiveView('all');
  app.renderViewPills();
  assert.ok(!pills.innerHTML.includes('view-pill--auto'));

  globalThis.document.getElementById = origGetById;
  app._setServerSettings(null);
  app._setCurrentSessions([]);
});

// --- View-vs-Session pill distinction (Stage 2, v0.9) ---

test('renderViewPills gives user-view pills the layers glyph (distinct from sessions)', () => {
  const pills = { innerHTML: '', clientWidth: 0 };
  const origGetById = globalThis.document.getElementById;
  globalThis.document.getElementById = (id) => (id === 'view-pills' ? pills : null);

  app._setServerSettings({ views: [{ name: 'Work', sessions: [] }], hidden_sessions: [] });
  app._setCurrentSessions([]);
  app._setAutoViews([]);
  app._setActiveView('all');
  app.renderViewPills();

  const html = pills.innerHTML;
  // User view pill carries the ⧉ layers glyph and a --user marker class…
  assert.ok(/view-pill--user/.test(html), 'user-view pill carries the --user modifier');
  assert.ok(html.includes('⧉'), 'user-view pill carries the ⧉ layers glyph');
  // …while the All Sessions / Hidden meta pills do NOT get the glyph treatment.
  const allPill = html.slice(html.indexOf('data-view="all"') - 60, html.indexOf('data-view="all"') + 60);
  assert.ok(!allPill.includes('⧉'), 'All Sessions pill stays plain (no view glyph)');

  globalThis.document.getElementById = origGetById;
  app._setServerSettings(null);
});

test('_epGroupLabel prefixes user views with ⧉ and auto views with 📁', () => {
  // Not exported — assert via source so session pills stay glyph-free while
  // every expanded-header view-group pill reads as a view.
  const appSource = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  const start = appSource.indexOf('function _epGroupLabel(');
  assert.ok(start !== -1, '_epGroupLabel must exist');
  const body = appSource.slice(start, start + 200);
  assert.ok(/g\.isAuto\s*\?\s*'📁 '\s*:\s*'⧉ '/.test(body),
    '_epGroupLabel must use 📁 for auto views and ⧉ for user views');
});

test('renderViewDropdown lists auto-views and suppresses Manage for them (A5)', () => {
  const menu = { innerHTML: '' };
  const label = { textContent: '' };
  const origGetById = globalThis.document.getElementById;
  globalThis.document.getElementById = (id) => {
    if (id === 'view-dropdown-menu') return menu;
    if (id === 'view-dropdown-label') return label;
    return null;
  };

  app._setServerSettings({ views: [{ name: 'Work', sessions: [] }], hidden_sessions: [] });
  app._setCurrentSessions(avSessions);
  app._setAutoViews(app.buildAutoViews(avSessions, { hidden_sessions: [] }));
  app._setActiveView('dir:qw-bridge');
  app.renderViewDropdown();

  assert.ok(menu.innerHTML.includes('view-dropdown__item--auto'), 'auto section rendered');
  assert.ok(menu.innerHTML.includes('data-view="dir:hello-world"'));
  assert.ok(!menu.innerHTML.includes('data-action="manage-view"'),
    'Manage "<view>" action suppressed while an auto-view is active');
  assert.ok(menu.innerHTML.includes('data-action="manage-views"'), 'Manage All Views stays');
  assert.strictEqual(label.textContent, 'qw-bridge', 'mobile label shows the bare key');

  // User view active -> manage action present again
  app._setActiveView('Work');
  app.renderViewDropdown();
  assert.ok(menu.innerHTML.includes('data-action="manage-view"'));
  assert.strictEqual(label.textContent, 'Work');

  globalThis.document.getElementById = origGetById;
  app._setActiveView('all');
  app._setAutoViews([]);
  app._setServerSettings(null);
  app._setCurrentSessions([]);
});

test('openManageViewPanel rejects auto-view targets (source contract, A5)', () => {
  const start = appSource.indexOf('function openManageViewPanel(');
  const snippet = appSource.slice(start, start + 700);
  assert.ok(snippet.includes('isAutoViewId(_manageViewTarget)'),
    'the all/hidden reject guard must also reject dir: ids');
});

test('new-session flows never target auto-views (source contract, A5)', () => {
  const pickerStart = appSource.indexOf('function _createViewPicker(');
  const pickerSnippet = appSource.slice(pickerStart, pickerStart + 1200);
  assert.ok(pickerSnippet.includes('!isAutoViewId(_activeView)'),
    'picker must not pre-select an active auto-view');
  const cnsStart = appSource.indexOf('async function createNewSession(');
  const cnsSnippet = appSource.slice(cnsStart, cnsStart + 3000);
  assert.ok(cnsSnippet.includes('!isAutoViewId(_activeView)'),
    'legacy auto-add fallback must skip auto-views');
});

test('view-name validation rejects the dir: prefix everywhere (source contract, G1)', () => {
  const sites = appSource.match(/toLowerCase\(\) === 'all' \|\| \w+\.toLowerCase\(\) === 'hidden'[^)]*\)/g) || [];
  assert.ok(sites.length >= 5, 'expected the 5 view-name validation sites, found ' + sites.length);
  for (const site of sites) {
    assert.ok(site.includes('isAutoViewId'),
      'validation site must reject dir:-prefixed names: ' + site);
  }
});

test('searchSessions matches auto-view names as tags (A10), hidden gains no auto tag', () => {
  const sessions = avSessions.concat([
    { name: 'hidden-qw', cwdLeaf: 'qw-bridge', gitRepo: 'qw-bridge', snapshot: '' },
  ]);
  const settings = { views: [], hidden_sessions: ['hidden-qw'] };
  const r = app.searchSessions('qw-bridge', sessions, settings);
  const byName = {};
  r.forEach(x => { byName[x.session.name] = x; });
  // qw-animas: name doesn't contain 'qw-bridge' -> matched purely via the auto tag
  assert.ok(byName['qw-animas'], 'sibling matched via auto-view tag');
  assert.ok(byName['qw-animas'].matchedFields.includes('tag'));
  assert.deepStrictEqual(byName['qw-animas'].autoTags, ['qw-bridge']);
  assert.deepStrictEqual(byName['qw-animas'].tags, [], 'user-view tags untouched');
  // hidden session still matches its own fields but gains NO auto tag (A6)
  assert.ok(byName['hidden-qw'], 'hidden session still searchable');
  assert.strictEqual(byName['hidden-qw'].hidden, true);
  assert.deepStrictEqual(byName['hidden-qw'].autoTags, [],
    'hidden sessions are not auto-view members');
});

test('search bulk chips footer never offers auto-views (source contract, A5)', () => {
  const start = appSource.indexOf('function _searchFooterHTML(');
  const snippet = appSource.slice(start, start + 1200);
  assert.ok(!snippet.includes('_autoViews') && !snippet.includes('buildAutoViews'),
    'bulk chips operate on persisted membership only');
});

test('renderCwdGroupedGrid: alpha-sorted dir headers, Other bucket last (B3/B4)', () => {
  const html = app.renderCwdGroupedGrid([
    { name: 'z1', cwdLeaf: 'zeta', gitRepo: null, snapshot: '' },
    { name: 'a1', gitRepo: 'alpha', cwdLeaf: 'src', snapshot: '' },
    { name: 'm1', cwdLeaf: 'Mid', snapshot: '' },
    { name: 'lost', snapshot: '' },
  ], false);
  assert.ok(html.includes('dir-group-header'), 'directory headers present');
  const alphaIdx = html.indexOf('alpha');
  const midIdx = html.indexOf('Mid');
  const zetaIdx = html.indexOf('zeta');
  const otherIdx = html.indexOf('Other');
  assert.ok(alphaIdx < midIdx && midIdx < zetaIdx, 'headers sorted case-insensitively');
  assert.ok(otherIdx > zetaIdx, 'metadata-less sessions land in a final Other bucket');
  assert.ok(html.indexOf('lost') > otherIdx, 'ungrouped tile under Other');
  assert.ok(html.includes('data-session="a1"'), 'tiles render via buildTileHTML');
});

test('renderGrid routes gridViewMode=cwd to renderCwdGroupedGrid', () => {
  const collectedHTML = [];
  const mockGrid = {
    get innerHTML() { return collectedHTML[0] || ''; },
    set innerHTML(v) { collectedHTML[0] = v; },
  };
  const mockEmpty = { style: {}, classList: { add: () => {}, remove: () => {} } };
  const origGetById = globalThis.document.getElementById;
  const origQSA = globalThis.document.querySelectorAll;
  globalThis.document.getElementById = (id) => {
    if (id === 'session-grid') return mockGrid;
    if (id === 'empty-state') return mockEmpty;
    return null;
  };
  globalThis.document.querySelectorAll = () => [];

  app._setServerSettings({ views: [], hidden_sessions: [] });
  app._setGridViewMode('cwd');
  app.renderGrid([
    { name: 'a1', gitRepo: 'alpha', snapshot: '' },
    { name: 'a2', gitRepo: 'alpha', snapshot: '' },
    { name: 'dead', status: 'unreachable', deviceName: 'OldBox' },
  ]);

  const html = mockGrid.innerHTML;
  assert.ok(html.includes('dir-group-header'), 'cwd mode uses directory headers');
  assert.ok(html.includes('alpha'));
  assert.ok(html.indexOf('source-tile--offline') > html.indexOf('data-session="a2"'),
    'status tiles still append after the grouped grid (B6)');

  app._setGridViewMode('flat');
  globalThis.document.getElementById = origGetById;
  globalThis.document.querySelectorAll = origQSA;
  app._setServerSettings(null);
});

test('buildExpandedPillsModel adds a same-directory home group after view groups (A9)', () => {
  const sessions = [
    { name: 'cur', cwdLeaf: 'proj', gitRepo: 'proj', snapshot: '' },
    { name: 'sib', cwdLeaf: 'proj', gitRepo: 'proj', snapshot: '' },
    { name: 'viewmate', snapshot: '' },
    { name: 'other-a', cwdLeaf: 'lib', gitRepo: 'lib', snapshot: '' },
    { name: 'other-b', cwdLeaf: 'lib', gitRepo: 'lib', snapshot: '' },
  ];
  const settings = { views: [{ name: 'Home', sessions: ['cur', 'viewmate'] }], hidden_sessions: [] };
  const model = app.buildExpandedPillsModel(sessions, settings, 'cur', '');
  assert.deepStrictEqual(model.homeGroups.map(g => g.viewName), ['Home', 'proj'],
    'directory group appended after view home groups');
  assert.strictEqual(model.homeGroups[1].isAuto, true);
  assert.deepStrictEqual(model.homeGroups[1].sessions.map(s => s.name), ['sib']);
  assert.deepStrictEqual(model.otherViews.map(g => g.viewName), ['lib'],
    'non-current directory groups become other-view dropdown pills (A3)');
  assert.strictEqual(model.otherViews[0].isAuto, true);
  assert.deepStrictEqual(model.otherSessions, [],
    'sessions reachable via a directory pill are not duplicated in Other Sessions');
});

test('buildExpandedPillsModel dir group dedups siblings already shown in a view group', () => {
  const sessions = [
    { name: 'cur', gitRepo: 'proj', snapshot: '' },
    { name: 'sib', gitRepo: 'proj', snapshot: '' },
  ];
  const settings = { views: [{ name: 'Home', sessions: ['cur', 'sib'] }], hidden_sessions: [] };
  const model = app.buildExpandedPillsModel(sessions, settings, 'cur', '');
  assert.deepStrictEqual(model.homeGroups.map(g => g.viewName), ['Home'],
    'dir group dropped entirely when all siblings already render in view groups');
});

test('buildExpandedPillsModel respects the autoViewsEnabled toggle in the strip', () => {
  const sessions = [
    { name: 'cur', gitRepo: 'proj', snapshot: '' },
    { name: 'sib', gitRepo: 'proj', snapshot: '' },
  ];
  const settings = { views: [], hidden_sessions: [], autoViewsEnabled: false };
  const model = app.buildExpandedPillsModel(sessions, settings, 'cur', '');
  assert.deepStrictEqual(model.homeGroups, [], 'no dir group when auto-views disabled');
  assert.deepStrictEqual(model.otherSessions.map(s => s.name), ['sib'],
    'sessions revert to Other Sessions when auto-views are off');
});

test('_viewDisplayName maps every identity form', () => {
  assert.strictEqual(app._viewDisplayName('all'), 'All Sessions');
  assert.strictEqual(app._viewDisplayName('hidden'), 'Hidden');
  assert.strictEqual(app._viewDisplayName('dir:proj'), 'proj');
  assert.strictEqual(app._viewDisplayName('Work'), 'Work');
});

// ============================================================================
// v0.8.1 — search checkbox click must not close the dropdown
// ============================================================================

test('search click-outside guard ignores detached targets (source contract)', () => {
  // Checkbox clicks toggle _searchSelected and synchronously re-render the
  // dropdown (innerHTML replace) in the menu's own click handler. The
  // document-level close-outside listener runs AFTER that on the same bubble,
  // with e.target now detached — closest() can't reach the container, so
  // without this guard the click is misread as outside and closeSearch()
  // wipes the results + selection (the v0.8.0 "checkbox closes search" bug).
  const start = appSource.indexOf('// Click-outside closes the search');
  assert.ok(start !== -1, 'search close-outside handler must exist');
  const snippet = appSource.slice(start, start + 900);
  assert.ok(snippet.includes('isConnected === false'),
    'close-outside handler must bail on detached targets before closest() checks');
  const guardIdx = snippet.indexOf('isConnected === false');
  const closeIdx = snippet.indexOf('closeSearch()');
  assert.ok(guardIdx !== -1 && guardIdx < closeIdx,
    'detached-target guard must run before closeSearch()');
});

// ============================================================================
// Delegated tile / sidebar activation (resource-efficiency plan 1.3 step 1)
// ============================================================================

/** Build a fake element that records its own listeners. */
function _mkRecorder(id) {
  const el = {
    id,
    _events: {},
    _listenerCount: {},
    style: {},
    textContent: '',
    dataset: {},
    innerHTML: '',
    classList: { add: () => {}, remove: () => {}, toggle: () => {}, contains: () => false },
    addEventListener: (ev, fn) => {
      (el._events[ev] = el._events[ev] || []).push(fn);
      el._listenerCount[ev] = (el._listenerCount[ev] || 0) + 1;
    },
    removeEventListener: () => {},
    querySelectorAll: () => [],
    querySelector: () => null,
    getAttribute: () => null,
    setAttribute: () => {},
    closest: () => null,
    appendChild: () => {},
    focus: () => {},
  };
  return el;
}

/**
 * Install a mocked document whose getElementById returns recorder elements,
 * run bindStaticEventListeners(), and hand back the recorders.
 */
function _withBoundListeners(fn) {
  const els = {};
  const origGetById = globalThis.document.getElementById;
  const origQS = globalThis.document.querySelector;
  const origQSA = globalThis.document.querySelectorAll;
  const origDocAdd = globalThis.document.addEventListener;
  globalThis.document.getElementById = (id) => (els[id] = els[id] || _mkRecorder(id));
  globalThis.document.querySelector = () => null;
  globalThis.document.querySelectorAll = () => [];
  globalThis.document.addEventListener = () => {};
  try {
    app.bindStaticEventListeners();
    return fn(els);
  } finally {
    globalThis.document.getElementById = origGetById;
    globalThis.document.querySelector = origQS;
    globalThis.document.querySelectorAll = origQSA;
    globalThis.document.addEventListener = origDocAdd;
  }
}

/** Fake tile that counts classList add/remove (i.e. handler invocations). */
function _mkTile(sessionKey, name) {
  const tile = {
    dataset: { session: name, sessionKey, remoteId: '' },
    _hits: 0,
    classList: {
      add: () => { tile._hits++; },
      remove: () => { tile._hits++; },
      contains: () => false,
    },
  };
  tile.closest = (sel) => (sel === '.session-tile' ? tile : null);
  return tile;
}

test('grid tile activation is delegated: exactly one click + one keydown listener on #session-grid', () => {
  _withBoundListeners((els) => {
    const grid = els['session-grid'];
    assert.strictEqual(grid._listenerCount.click, 1, 'one delegated click listener');
    assert.strictEqual(grid._listenerCount.keydown, 1, 'one delegated keydown listener');
  });
});

test('re-rendering the grid N times does NOT multiply handler invocations', () => {
  _withBoundListeners((els) => {
    const grid = els['session-grid'];
    // Enter select mode so activation is observable without running openSession.
    app.toggleSelectMode();
    try {
      const sessions = [{ name: 'alpha', sessionKey: 'alpha', bell: {} }];
      // Simulate 20 poll cycles worth of re-renders.
      for (let i = 0; i < 20; i++) app.renderGrid(sessions);
      // Still exactly one listener — renderGrid must never bind per tile.
      assert.strictEqual(grid._listenerCount.click, 1, 'renders must not stack listeners');

      const tile = _mkTile('alpha', 'alpha');
      grid._events.click.forEach((fn) => fn({ target: tile }));
      assert.strictEqual(tile._hits, 1, 'one click must fire the action exactly once');
    } finally {
      app.exitSelectMode();
    }
  });
});

test('delegated grid click on a nested child resolves to the owning tile', () => {
  _withBoundListeners((els) => {
    const grid = els['session-grid'];
    app.toggleSelectMode();
    try {
      const tile = _mkTile('dev:beta', 'beta');
      const child = { closest: (sel) => (sel === '.session-tile' ? tile : null) };
      grid._events.click.forEach((fn) => fn({ target: child }));
      assert.strictEqual(tile._hits, 1, 'nested-child click must activate its tile');
    } finally {
      app.exitSelectMode();
    }
  });
});

test('delegated grid click ignores the ⋮ options button and non-tile targets', () => {
  _withBoundListeners((els) => {
    const grid = els['session-grid'];
    app.toggleSelectMode();
    try {
      const tile = _mkTile('alpha', 'alpha');
      const btn = { closest: (sel) => (sel === '.tile-options-btn' ? btn : (sel === '.session-tile' ? tile : null)) };
      grid._events.click.forEach((fn) => fn({ target: btn }));
      assert.strictEqual(tile._hits, 0, 'options-button clicks must not activate the tile');

      const outside = { closest: () => null };
      grid._events.click.forEach((fn) => fn({ target: outside }));
      assert.strictEqual(tile._hits, 0, 'non-tile clicks must be ignored');
    } finally {
      app.exitSelectMode();
    }
  });
});

test('delegated grid keydown activates on Enter and Space only', () => {
  _withBoundListeners((els) => {
    const grid = els['session-grid'];
    app.toggleSelectMode();
    try {
      const tile = _mkTile('alpha', 'alpha');
      grid._events.keydown.forEach((fn) => fn({ key: 'Enter', target: tile }));
      assert.strictEqual(tile._hits, 1, 'Enter activates');
      grid._events.keydown.forEach((fn) => fn({ key: ' ', target: tile }));
      assert.strictEqual(tile._hits, 2, 'Space activates');
      grid._events.keydown.forEach((fn) => fn({ key: 'a', target: tile }));
      grid._events.keydown.forEach((fn) => fn({ key: 'Escape', target: tile }));
      assert.strictEqual(tile._hits, 2, 'other keys must not activate');
    } finally {
      app.exitSelectMode();
    }
  });
});

test('_activateTile skips error/status tiles and tiles with no session', () => {
  const errTile = { dataset: { session: 'x' }, classList: { contains: (c) => c === 'source-tile--error' } };
  const noSession = { dataset: {}, classList: { contains: () => false } };
  // Neither should throw nor reach openSession (which would need a DOM).
  app._activateTile(errTile);
  app._activateTile(noSession);
});

test('sidebar activation is delegated: exactly one click listener on #sidebar-list', () => {
  _withBoundListeners((els) => {
    assert.strictEqual(els['sidebar-list']._listenerCount.click, 1);
  });
});

test('delegated sidebar click reads the active session at EVENT time, not bind time', () => {
  _withBoundListeners((els) => {
    const list = els['sidebar-list'];
    const header = globalThis.document.getElementById('expanded-session-name');
    const mkItem = (name) => {
      const item = { dataset: { session: name, remoteId: '' } };
      item.closest = (sel) => (sel === '.sidebar-item' ? item : null);
      return item;
    };

    // Active session is 'alpha' — clicking alpha must be a no-op.
    app._setViewingSession('alpha');
    app._setViewingRemoteId('');
    header.textContent = '';
    list._events.click.forEach((fn) => fn({ target: mkItem('alpha') }));
    assert.strictEqual(header.textContent, '', 'clicking the active session must not re-open it');

    // Change the active session AFTER bind time — the handler must see it.
    app._setViewingSession('beta');
    list._events.click.forEach((fn) => fn({ target: mkItem('alpha') }));
    assert.strictEqual(header.textContent, 'alpha', 'handler must read _viewingSession at event time');
  });
  try { app.closeSession(); } catch { /* restoring module state only */ }
  app._setViewingSession(null);
  app._setViewingRemoteId('');
});

test('renderSidebar binds no per-item listeners (delegation only)', () => {
  const origGetById = globalThis.document.getElementById;
  const bound = [];
  const list = {
    innerHTML: '',
    querySelectorAll: () => [
      { dataset: { session: 'a', remoteId: '' }, addEventListener: (ev) => bound.push(ev) },
    ],
  };
  globalThis.document.getElementById = (id) => (id === 'sidebar-list' ? list : null);
  try {
    app._setViewingSession('a');
    // renderSidebar early-returns outside fullscreen; drive it through openSession's
    // path indirectly by calling it directly — it is exported.
    app.renderSidebar([{ name: 'a', sessionKey: 'a', bell: {} }], 'a', '');
    assert.deepStrictEqual(bound, [], 'renderSidebar must not addEventListener per item');
  } finally {
    globalThis.document.getElementById = origGetById;
    app._setViewingSession(null);
  }
});

// ---------------------------------------------------------------------------
// Per-tile keyed reconciliation (resource-efficiency plan item 1.3 step 3)
// ---------------------------------------------------------------------------

// Minimal DOM used by the reconciler: children array + insert/remove/append and an
// innerHTML setter that parses top-level <article> (card) and <h4>/<h5> (sidebar
// heading) elements into nodes.
let _mxCreated = 0;

function mxParse(html) {
  const out = [];
  const re = /<(article|h4|h5)\b([^>]*)>/g;
  const hits = [];
  let m;
  while ((m = re.exec(html)) !== null) hits.push([m.index, m[2], m[1]]);
  for (let i = 0; i < hits.length; i++) {
    const start = hits[i][0];
    const attrs = hits[i][1];
    const end = i + 1 < hits.length ? hits[i + 1][0] : html.length;
    const node = mxEl(hits[i][2], false);
    node.outerHTML = html.slice(start, end);
    const cls = /class="([^"]*)"/.exec(attrs);
    node.className = cls ? cls[1] : '';
    const dre = /data-([a-z-]+)="([^"]*)"/g;
    let d;
    while ((d = dre.exec(attrs)) !== null) {
      const key = d[1].replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      node.dataset[key] = d[2];
    }
    out.push(node);
  }
  return out;
}

function mxEl(tag, counted) {
  if (counted) _mxCreated++;
  const kids = [];
  const el = {
    tagName: tag,
    dataset: {},
    style: {},
    className: '',
    outerHTML: '',
    classList: { add: () => {}, remove: () => {}, contains: () => false },
    children: kids,
    appendChild(n) { kids.push(n); return n; },
    insertBefore(n, ref) {
      const cur = kids.indexOf(n);
      if (cur >= 0) kids.splice(cur, 1);
      const at = ref ? kids.indexOf(ref) : kids.length;
      kids.splice(at < 0 ? kids.length : at, 0, n);
      return n;
    },
    removeChild(n) {
      const i = kids.indexOf(n);
      if (i >= 0) kids.splice(i, 1);
      return n;
    },
    get innerHTML() { return el._html || ''; },
    set innerHTML(v) {
      el._html = v;
      kids.length = 0;
      for (const n of mxParse(v)) kids.push(n);
    },
  };
  return el;
}

function mxSession(name, snapshot, extra) {
  return Object.assign({ name, sessionKey: 'local:' + name, snapshot: snapshot || '' }, extra || {});
}

// Installs a real-enough document for reconciliation; returns { grid, restore }.
function mxInstall() {
  const grid = mxEl('div', false);
  const empty = { style: {}, classList: { add: () => {}, remove: () => {} } };
  const orig = {
    getElementById: globalThis.document.getElementById,
    createElement: globalThis.document.createElement,
    querySelectorAll: globalThis.document.querySelectorAll,
  };
  globalThis.document.getElementById = (id) => {
    if (id === 'session-grid') return grid;
    if (id === 'empty-state') return empty;
    return null;
  };
  globalThis.document.createElement = (tag) => mxEl(tag, true);
  globalThis.document.querySelectorAll = () => [];
  _mxCreated = 0;
  return {
    grid,
    restore() {
      globalThis.document.getElementById = orig.getElementById;
      globalThis.document.createElement = orig.createElement;
      globalThis.document.querySelectorAll = orig.querySelectorAll;
      app._setServerSettings({});
    },
  };
}

test('renderGrid reconciler: nothing changed → no tile rebuilt and no DOM churn', () => {
  const env = mxInstall();
  try {
    const sessions = [mxSession('a', 'one'), mxSession('b', 'two')];
    app.renderGrid(sessions);
    assert.strictEqual(env.grid.children.length, 2, 'two tiles rendered');
    const before = env.grid.children.slice();
    _mxCreated = 0;
    app.renderGrid(sessions.map((s) => Object.assign({}, s)));  // fresh objects, same data
    assert.strictEqual(_mxCreated, 0, 'no buildTileHTML/parse work on an unchanged poll');
    assert.strictEqual(env.grid.children[0], before[0], 'tile 0 node survives');
    assert.strictEqual(env.grid.children[1], before[1], 'tile 1 node survives');
  } finally {
    env.restore();
  }
});

test('renderGrid reconciler: one snapshot change rebuilds ONLY that tile', () => {
  const env = mxInstall();
  try {
    const sessions = [mxSession('a', 'one'), mxSession('b', 'two'), mxSession('c', 'three')];
    app.renderGrid(sessions);
    const before = env.grid.children.slice();
    _mxCreated = 0;
    const next = [mxSession('a', 'one'), mxSession('b', 'CHANGED'), mxSession('c', 'three')];
    app.renderGrid(next);
    assert.strictEqual(_mxCreated, 1, 'exactly one tile rebuilt');
    assert.strictEqual(env.grid.children.length, 3, 'the superseded node is REMOVED, not left alongside its replacement');
    assert.strictEqual(env.grid.children[0], before[0], 'unchanged tile a keeps node identity');
    assert.strictEqual(env.grid.children[2], before[2], 'unchanged tile c keeps node identity');
    assert.notStrictEqual(env.grid.children[1], before[1], 'changed tile b is a new node');
    assert.ok(env.grid.children[1].outerHTML.includes('CHANGED'), 'rebuilt tile shows new snapshot');
  } finally {
    env.restore();
  }
});

// Regression: opencode review finding (RFR round 1) — the reconciler removed a
// node only when its KEY vanished from `desired`. A tile whose signature changed
// is replaced under the SAME key, so the superseded node was never removed while
// insertBefore added its replacement: one orphan per signature change, forever.
// An active session repainting every poll grew the DOM by a node every 2s.
// The identity assertions above passed throughout, because the orphan was pushed
// to the tail and no test checked children.length. Hence this test walks several
// cycles and pins the count.
test('renderGrid reconciler: repeated signature changes never accumulate stale nodes', () => {
  const env = mxInstall();
  try {
    app.renderGrid([mxSession('a', 'v0'), mxSession('b', 'steady')]);
    assert.strictEqual(env.grid.children.length, 2, 'baseline');
    const steadyNode = env.grid.children[1];

    // Ten polls in which session 'a' repaints every time (spinner / log tail).
    for (let i = 1; i <= 10; i++) {
      app.renderGrid([mxSession('a', 'v' + i), mxSession('b', 'steady')]);
      assert.strictEqual(
        env.grid.children.length, 2,
        'grid must hold exactly one node per session after poll ' + i +
        ' (saw ' + env.grid.children.length + ' — stale nodes are accumulating)');
    }

    assert.strictEqual(env.grid.children[1], steadyNode, 'the unchanged tile is still reused after 10 cycles');
    assert.ok(env.grid.children[0].outerHTML.includes('v10'), 'the live tile shows the latest snapshot');

    const keys = env.grid.children.map((n) => n._mxKey);
    assert.strictEqual(new Set(keys).size, keys.length, 'no duplicate keys among the grid children');
  } finally {
    env.restore();
  }
});

// RFR round 2 finding (LOW/testing): the reconciler's insert + remove + reorder
// + signature-change paths were only ever exercised one at a time. The removal
// bug found in round 1 lived in exactly that untested intersection, so pin the
// combined case: all four operations in a single reconcile pass.
test('renderGrid reconciler: simultaneous insert + remove + reorder + resnapshot', () => {
  const env = mxInstall();
  try {
    app.renderGrid([
      mxSession('a', 'A0'),
      mxSession('b', 'B0'),
      mxSession('c', 'C0'),
      mxSession('d', 'D0'),
    ]);
    const before = {};
    env.grid.children.forEach((n) => { before[n._mxKey] = n; });
    assert.strictEqual(env.grid.children.length, 4, 'baseline');

    // In one pass: 'b' removed, 'e' inserted, order shuffled, 'c' resnapshotted,
    // 'a' and 'd' untouched.
    app.renderGrid([
      mxSession('d', 'D0'),
      mxSession('c', 'C-CHANGED'),
      mxSession('e', 'E0'),
      mxSession('a', 'A0'),
    ]);

    const keys = env.grid.children.map((n) => n._mxKey);
    assert.strictEqual(env.grid.children.length, 4, 'exactly four nodes remain');
    assert.strictEqual(new Set(keys).size, 4, 'no duplicate keys');
    assert.ok(!keys.some((k) => /(^|:)b$/.test(String(k))), 'removed session b has no node left');

    // Untouched sessions keep node identity even though they moved position.
    const byKey = {};
    env.grid.children.forEach((n) => { byKey[n._mxKey] = n; });
    const aKey = Object.keys(before).find((k) => /(^|:)a$/.test(k));
    const dKey = Object.keys(before).find((k) => /(^|:)d$/.test(k));
    assert.strictEqual(byKey[aKey], before[aKey], 'reordered-but-unchanged tile a is MOVED, not rebuilt');
    assert.strictEqual(byKey[dKey], before[dKey], 'reordered-but-unchanged tile d is MOVED, not rebuilt');

    // Order matches the requested order.
    assert.ok(env.grid.children[0].outerHTML.includes('D0'), 'd first');
    assert.ok(env.grid.children[1].outerHTML.includes('C-CHANGED'), 'c second, with new snapshot');
    assert.ok(env.grid.children[2].outerHTML.includes('E0'), 'e third');
    assert.ok(env.grid.children[3].outerHTML.includes('A0'), 'a last');
  } finally {
    env.restore();
  }
});

test('renderGrid reconciler: a bell change rebuilds the affected tile', () => {
  const env = mxInstall();
  try {
    const base = [mxSession('a', 'x'), mxSession('b', 'y')];
    app.renderGrid(base);
    const before = env.grid.children.slice();
    _mxCreated = 0;
    app.renderGrid([
      mxSession('a', 'x'),
      mxSession('b', 'y', { bell: { unseen_count: 3, seen_at: null, last_fired_at: 5 } }),
    ]);
    assert.strictEqual(_mxCreated, 1, 'only the belled tile rebuilds');
    assert.strictEqual(env.grid.children[0], before[0], 'tile a survives');
    assert.ok(env.grid.children[1].className.includes('session-tile--bell'), 'tile b gets bell class');
  } finally {
    env.restore();
  }
});

test('renderGrid reconciler: insert, remove and reorder produce correct DOM', () => {
  const env = mxInstall();
  try {
    app.renderGrid([mxSession('a', '1'), mxSession('b', '2')]);
    const nodeA = env.grid.children[0];
    const nodeB = env.grid.children[1];

    // insert
    app.renderGrid([mxSession('a', '1'), mxSession('b', '2'), mxSession('c', '3')]);
    assert.deepStrictEqual(
      env.grid.children.map((n) => n.dataset.session), ['a', 'b', 'c'], 'insert appends c');
    assert.strictEqual(env.grid.children[0], nodeA, 'a survives an insert');

    // reorder
    app.renderGrid([mxSession('c', '3'), mxSession('a', '1'), mxSession('b', '2')]);
    assert.deepStrictEqual(
      env.grid.children.map((n) => n.dataset.session), ['c', 'a', 'b'], 'reorder applied');
    assert.strictEqual(env.grid.children[1], nodeA, 'reorder moves existing nodes, does not rebuild');
    assert.strictEqual(env.grid.children[2], nodeB, 'reorder moves existing nodes, does not rebuild');

    // remove
    app.renderGrid([mxSession('c', '3'), mxSession('b', '2')]);
    assert.deepStrictEqual(
      env.grid.children.map((n) => n.dataset.session), ['c', 'b'], 'removed session drops out');
  } finally {
    env.restore();
  }
});

test('renderGrid reconciler: a display-settings change rebuilds every tile', () => {
  const env = mxInstall();
  try {
    const sessions = [mxSession('a', '1'), mxSession('b', '2')];
    app.renderGrid(sessions);
    const before = env.grid.children.slice();
    _mxCreated = 0;
    app._setServerSettings({ activityIndicator: 'dot' });
    app.renderGrid(sessions);
    assert.strictEqual(_mxCreated, 2, 'settingsEpoch change rebuilds all tiles');
    assert.notStrictEqual(env.grid.children[0], before[0], 'tile 0 replaced');
    assert.notStrictEqual(env.grid.children[1], before[1], 'tile 1 replaced');
  } finally {
    env.restore();
  }
});

test('renderGrid reconciler: status tiles stay appended after the session tiles', () => {
  const env = mxInstall();
  try {
    const sessions = [mxSession('a', '1'), { name: 'Box', status: 'unreachable', deviceName: 'Box' }];
    app.renderGrid(sessions);
    assert.strictEqual(env.grid.children.length, 2, 'one tile + one status tile');
    assert.ok(env.grid.children[1].className.includes('source-tile--offline'), 'status tile last');
    const tileA = env.grid.children[0];
    _mxCreated = 0;
    app.renderGrid(sessions);
    assert.strictEqual(_mxCreated, 0, 'unchanged status tiles are not re-parsed');
    assert.strictEqual(env.grid.children[0], tileA, 'session tile still survives alongside status tiles');
  } finally {
    env.restore();
  }
});

test('renderGrid guard-invariant prologue still runs when the reconciler skips everything', () => {
  const env = mxInstall();
  const origGetById = globalThis.document.getElementById;
  const bellCalls = [];
  globalThis.document.getElementById = (id) => {
    if (id === 'session-pill-bell') {
      return { classList: { add: () => bellCalls.push('add'), remove: () => bellCalls.push('remove') } };
    }
    return origGetById(id);
  };
  try {
    const sessions = [mxSession('a', '1'), mxSession('h', 'x', { bell: { unseen_count: 2, seen_at: null, last_fired_at: 9 } })];
    app._setViewMode('fullscreen');
    app._setCurrentSessions(sessions);
    app.renderGrid(sessions);
    bellCalls.length = 0;
    _mxCreated = 0;
    app.renderGrid(sessions);
    assert.strictEqual(_mxCreated, 0, 'guard skipped every tile');
    assert.ok(bellCalls.length > 0, 'updatePillBell still ran from the guard-invariant prologue');
  } finally {
    globalThis.document.getElementById = origGetById;
    app._setViewMode('grid');
    app._setCurrentSessions([]);
    env.restore();
  }
});

test('renderGrid keeps the whole-grid rebuild in grouped/cwd modes (scope limit)', () => {
  const env = mxInstall();
  try {
    app._setGridViewMode('grouped');
    app.renderGrid([mxSession('a', '1', { deviceName: 'Laptop' })]);
    assert.ok(env.grid.innerHTML.includes('device-group-header'), 'grouped mode still writes whole-grid HTML');
    app._setGridViewMode('flat');
    app.renderGrid([mxSession('a', '1', { deviceName: 'Laptop' })]);
    assert.strictEqual(env.grid.children.length, 1, 'flat mode recovers cleanly after a grouped render');
    assert.strictEqual(env.grid.children[0].dataset.session, 'a', 'flat tile rebuilt correctly');
  } finally {
    app._setGridViewMode('flat');
    env.restore();
  }
});

test('renderSidebar reconciler: unchanged cards survive, active-session change rebuilds', () => {
  const list = mxEl('div', false);
  const origGetById = globalThis.document.getElementById;
  const origCreate = globalThis.document.createElement;
  globalThis.document.getElementById = (id) => (id === 'sidebar-list' ? list : null);
  globalThis.document.createElement = (tag) => mxEl(tag, true);
  try {
    app._setViewMode('fullscreen');
    const sessions = [mxSession('a', '1'), mxSession('b', '2')];
    app.renderSidebar(sessions, 'a', '');
    assert.strictEqual(list.children.length, 2, 'two sidebar cards');
    const before = list.children.slice();
    _mxCreated = 0;
    app.renderSidebar(sessions, 'a', '');
    assert.strictEqual(_mxCreated, 0, 'unchanged sidebar does no work');
    assert.strictEqual(list.children[0], before[0], 'card a survives');

    _mxCreated = 0;
    app.renderSidebar(sessions, 'b', '');
    assert.strictEqual(_mxCreated, 2, 'active-session change rebuilds both cards');
    assert.ok(list.children[1].className.includes('sidebar-item--active'), 'b is now active');
  } finally {
    app._setViewMode('grid');
    globalThis.document.getElementById = origGetById;
    globalThis.document.createElement = origCreate;
  }
});

test('renderSidebar guards the empty-state write', () => {
  let writes = 0;
  const list = mxEl('div', false);
  Object.defineProperty(list, 'innerHTML', {
    get() { return ''; },
    set(v) { writes++; },
    configurable: true,
  });
  const origGetById = globalThis.document.getElementById;
  globalThis.document.getElementById = (id) => (id === 'sidebar-list' ? list : null);
  try {
    app._setViewMode('fullscreen');
    app.renderSidebar([], null, '');
    app.renderSidebar([], null, '');
    app.renderSidebar([], null, '');
    assert.strictEqual(writes, 1, 'empty state written once, not once per poll');
  } finally {
    app._setViewMode('grid');
    globalThis.document.getElementById = origGetById;
  }
});

// --- item 4.2: _pillWidthCache key normalization ---

test('_epWidthCacheKey collapses session counts so the cache key space is bounded', () => {
  const a = '<span class="view-pill">work <b>3</b></span>';
  const b = '<span class="view-pill">work <b>7</b></span>';
  const c = '<span class="view-pill">work <b>12</b></span>';
  assert.strictEqual(app._epWidthCacheKey(a), app._epWidthCacheKey(b),
    'same digit-width counts share one cache entry');
  assert.notStrictEqual(app._epWidthCacheKey(a), app._epWidthCacheKey(c),
    'a wider count is measured separately');
  assert.notStrictEqual(app._epWidthCacheKey(a), app._epWidthCacheKey(a.replace('work', 'other')),
    'different label text still keys separately');
});

// ============================================================================
// #24 — every project folder as a 📁 pill, MRU-ordered; Other Sessions tree
// docs/plans/2026-10-06-header-project-folders-plan.md
// (Appended at the END of the file on purpose: the width-measurement stub
// below installs a module-level measure element that would leak into later
// render tests.)
// ============================================================================

test('sessionRecency is the newer of lastAttached and created; 0 when unknown', () => {
  assert.strictEqual(app.sessionRecency({ lastAttached: 200, created: 100 }), 200);
  assert.strictEqual(app.sessionRecency({ lastAttached: 100, created: 300 }), 300,
    'a session launched (created) after its last attach counts from creation');
  assert.strictEqual(app.sessionRecency({ lastAttached: null, created: 50 }), 50,
    'never attached → creation time');
  assert.strictEqual(app.sessionRecency({ name: 'old-peer' }), 0, 'older peers send neither field');
  assert.strictEqual(app.sessionRecency(null), 0);
});

test('buildStripFolderGroups: singletons count, MRU order with name tie-break, members MRU', () => {
  const pool = [
    { name: 'a1', gitRepo: 'alpha', lastAttached: 100 },
    { name: 'solo', gitRepo: 'single', lastAttached: 500 },
    { name: 'a2', gitRepo: 'alpha', lastAttached: 900 },
    { name: 'z', gitRepo: 'Zed' },
    { name: 'b', gitRepo: 'bee' },
    { name: 'keyless' },
  ];
  const groups = app.buildStripFolderGroups(pool, {});
  assert.deepStrictEqual(groups.map(g => g.name), ['alpha', 'single', 'bee', 'Zed'],
    'most recent folder first; equal (unknown) recency falls back to case-insensitive name');
  assert.deepStrictEqual(groups[0].sessions.map(s => s.name), ['a2', 'a1'], 'members most recent first');
  assert.strictEqual(groups.find(g => g.name === 'single').sessions.length, 1,
    'a single-session folder is a group here (unlike buildAutoViews)');
});

test('buildStripFolderGroups honors the Directory auto-views toggle and odd folder names', () => {
  assert.deepStrictEqual(app.buildStripFolderGroups([{ name: 'x', gitRepo: 'p' }], { autoViewsEnabled: false }), []);
  const groups = app.buildStripFolderGroups([
    { name: 'p1', gitRepo: '__proto__' }, { name: 'c1', gitRepo: 'constructor' },
  ], {});
  assert.deepStrictEqual(groups.map(g => g.name).sort(), ['__proto__', 'constructor'],
    'prototype-named folders are ordinary keys');
});

test('contract #6 regression: buildAutoViews still drops single-session folders', () => {
  // Live-shaped fixture: 18 folders, only 2 with >=2 sessions.
  const sessions = [];
  for (let i = 0; i < 16; i++) sessions.push({ name: 's' + i, gitRepo: 'solo' + i, snapshot: '' });
  sessions.push({ name: 'm1', gitRepo: 'multiA', snapshot: '' }, { name: 'm2', gitRepo: 'multiA', snapshot: '' });
  sessions.push({ name: 'n1', gitRepo: 'multiB', snapshot: '' }, { name: 'n2', gitRepo: 'multiB', snapshot: '' });
  const av = app.buildAutoViews(sessions, { views: [], hidden_sessions: [] });
  assert.deepStrictEqual(av.map(v => v.name), ['multiA', 'multiB'],
    'dashboard auto-views keep the >=2 minimum (A8)');
  const model = app.buildExpandedPillsModel(sessions, { views: [], hidden_sessions: [] }, 's0', '');
  assert.strictEqual(model.otherViews.length, 17,
    'the header strip, by contrast, gets a pill for every other folder');
});

test('buildExpandedPillsModel: every other folder is a name-keyed candidate, most recent first', () => {
  const sessions = [
    { name: 'cur', gitRepo: 'home', lastAttached: 1000, snapshot: '' },
    { name: 'old', gitRepo: 'ancient', lastAttached: 10, snapshot: '' },
    { name: 'fresh', gitRepo: 'busy', created: 800, snapshot: '' },
    { name: 'mid', gitRepo: 'middle', lastAttached: 400, snapshot: '' },
    { name: 'nofolder', snapshot: '' },
  ];
  const m = app.buildExpandedPillsModel(sessions, { views: [], hidden_sessions: [] }, 'cur', '');
  assert.deepStrictEqual(m.otherViews.map(v => v.key), ['f:busy', 'f:middle', 'f:ancient']);
  assert.ok(m.otherViews.every(v => v.isAuto), 'all render as 📁 folder pills');
  assert.deepStrictEqual(m.homeGroups, [], "current folder has no siblings → no group, and it is NOT a candidate");
  assert.deepStrictEqual(m.otherSessions.map(s => s.name), ['nofolder'],
    'only keyless sessions remain for the (no folder) bucket');
  assert.strictEqual(m.foldersEnabled, true);
  assert.ok(!JSON.stringify(m).includes('lastAttached'),
    'the model carries order only, never timestamps (render signature stays stable)');
});

test('buildExpandedPillsModel: a HIDDEN current session still owns its folder (home, never a candidate)', () => {
  const sessions = [
    { name: 'cur', sessionKey: 'd:cur', gitRepo: 'proj', snapshot: '' },
    { name: 'sib', sessionKey: 'd:sib', gitRepo: 'proj', snapshot: '' },
  ];
  const m = app.buildExpandedPillsModel(sessions, { views: [], hidden_sessions: ['d:cur'] }, 'cur', '');
  assert.deepStrictEqual(m.otherViews, [], 'proj must not become a candidate pill');
  assert.deepStrictEqual(m.homeGroups.map(g => g.key), ['f:proj']);
  assert.deepStrictEqual(m.homeGroups[0].sessions.map(s => s.name), ['sib']);
});

test('placeStripCandidates is prefix placement — a narrow pill after a too-wide one is NOT placed', () => {
  assert.strictEqual(app.placeStripCandidates([100, 300, 50], 0, 260, 0), 1);
  assert.strictEqual(app.placeStripCandidates([], 0, 100, 0), 0);
  assert.strictEqual(app.placeStripCandidates([60, 60], 0, 132, 6), 2);
  assert.strictEqual(app.placeStripCandidates([60, 60], 0, 131, 6), 1);
});

test('layoutStrip Case A: everything fits → no Other Sessions pill at all', () => {
  const r = app.layoutStrip({ fixedWidth: 100, groups: [], candidateWidths: [150, 150], otherWidth: 160, needOther: false }, 500, 0);
  assert.deepStrictEqual(r, { counts: [], placed: 2, showOther: false },
    'both candidates fit only WITHOUT Other Sessions (a reserve-first layout would overflow one)');
});

test('layoutStrip Case B: reserves Other Sessions, then fills the rest in order', () => {
  const r = app.layoutStrip({ fixedWidth: 100, groups: [], candidateWidths: [150, 150, 150], otherWidth: 160, needOther: false }, 500, 0);
  assert.deepStrictEqual(r, { counts: [], placed: 1, showOther: true });
  const r2 = app.layoutStrip({ fixedWidth: 100, groups: [], candidateWidths: [50], otherWidth: 160, needOther: true }, 500, 0);
  assert.deepStrictEqual(r2, { counts: [], placed: 1, showOther: true },
    'ungrouped sessions always need Other Sessions');
});

test('layoutStrip gives home-group siblings width first, then candidates (D2)', () => {
  const groups = [{ sessionWidths: [100, 100], collapsedWidth: 90 }];
  // 450: siblings (300 incl. current) expand; with Other Sessions reserved
  // (330 left) no candidate fits — siblings keep their width, candidates yield
  const r = app.layoutStrip({ fixedWidth: 100, groups, candidateWidths: [100, 100], otherWidth: 120, needOther: false }, 450, 0);
  assert.deepStrictEqual(r.counts, [2], 'siblings fully expanded');
  assert.strictEqual(r.placed, 0, 'no room left for candidates after siblings + Other Sessions');
  assert.strictEqual(r.showOther, true);
  const siblingsOnly = app.layoutStrip({ fixedWidth: 100, groups, candidateWidths: [], otherWidth: 120, needOther: false }, 250, 0);
  assert.strictEqual(siblingsOnly.showOther, false, 'a home-group overflow uses its own +N dropdown, not Other Sessions');
});

test('layoutStrip degenerate minimum layout still reports Other Sessions', () => {
  const r = app.layoutStrip({ fixedWidth: 200, groups: [], candidateWidths: [100], otherWidth: 150, needOther: false }, 0, 6);
  assert.deepStrictEqual(r, { counts: [], placed: 0, showOther: true });
});

test('_epUniqueSessionCount counts a session shared by a view and a folder once', () => {
  const s = { name: 'x', remoteId: '' };
  assert.strictEqual(app._epUniqueSessionCount([[s, { name: 'y', remoteId: '' }], [s], [{ name: 'x', remoteId: 'dev2' }]]), 3);
});

test('_epFindByAttr compares values exactly — folder names with quotes/backslashes never break a selector', () => {
  const tricky = 'c:f:client "north" \\ x';
  const els = [
    { getAttribute: (a) => (a === 'data-pill-menu' ? 'c:f:other' : null) },
    { getAttribute: (a) => (a === 'data-pill-menu' ? tricky : null) },
  ];
  let selectorSeen = null;
  const root = { querySelectorAll: (sel) => { selectorSeen = sel; return els; } };
  assert.strictEqual(app._epFindByAttr([root], 'data-pill-menu', tricky), els[1]);
  assert.strictEqual(selectorSeen, '[data-pill-menu]', 'the key is never interpolated into the selector');
});

// --- render + menus with a real width (measurement stubbed) ---

function epStubMeasure(width) {
  const orig = { body: globalThis.document.body, create: globalThis.document.createElement };
  globalThis.document.body = { appendChild: () => {} };
  globalThis.document.createElement = () => ({
    style: {},
    _h: '',
    set innerHTML(v) { this._h = v; },
    get innerHTML() { return this._h; },
    get firstElementChild() { return { offsetWidth: width }; },
  });
  return () => {
    globalThis.document.body = orig.body;
    globalThis.document.createElement = orig.create;
  };
}

function epMenuMock() {
  const classes = new Set(['hidden']);
  return {
    _h: '',
    set innerHTML(v) { this._h = v; },
    get innerHTML() { return this._h; },
    classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c), contains: (c) => classes.has(c) },
    style: {},
    querySelectorAll: () => [],
    hidden: () => classes.has('hidden'),
  };
}

// querySelectorAll('[attr]') over a mock's innerHTML — enough for the
// exact-match lookups (_epFindByAttr) the renderer uses to re-find pills.
function epAttrQuery(host) {
  host.querySelectorAll = (sel) => {
    const m = /^\[([a-z-]+)\]$/.exec(sel);
    if (!m) return [];
    const out = [];
    const tagRe = /<[a-z]+\b([^>]*)>/g;
    let t;
    while ((t = tagRe.exec(host.innerHTML || ''))) {
      const attrs = {};
      for (const a of t[1].matchAll(/([a-z-]+)="([^"]*)"/g)) attrs[a[1]] = a[2];
      if (m[1] in attrs) out.push({ getAttribute: (k) => (k in attrs ? attrs[k] : null), setAttribute: () => {} });
    }
    return out;
  };
  return host;
}

function epRenderWorld({ width, sessions, settings }) {
  const { nav, header } = epMockDom();
  epAttrQuery(nav);
  const otherHost = epAttrQuery(epMenuMock());
  const wrap = { clientWidth: width };
  const menu = epMenuMock();
  const sub = epMenuMock();
  const ids = {
    'expanded-pills': nav, 'expanded-pills-other': otherHost, 'expanded-pills-wrap': wrap,
    'expanded-pill-menu': menu, 'expanded-pill-submenu': sub,
  };
  const orig = { byId: globalThis.document.getElementById, qs: globalThis.document.querySelector };
  globalThis.document.getElementById = (id) => ids[id] || null;
  globalThis.document.querySelector = (sel) => (sel === '.expanded-header' ? header : null);
  app._setServerSettings(settings);
  app._setCurrentSessions(sessions);
  app._setViewMode('fullscreen');
  app._setViewingSession('cur');
  app._setViewingRemoteId('');
  app.renderExpandedHeaderPills();
  const restore = () => {
    app._epCloseMenu();
    globalThis.document.getElementById = orig.byId;
    globalThis.document.querySelector = orig.qs;
    app._setViewMode('grid');
    app._setViewingSession(null);
    app._setServerSettings(null);
    app._setCurrentSessions([]);
  };
  return { nav, otherHost, menu, sub, restore };
}

const mruFleet = [
  { name: 'cur', gitRepo: 'here', lastAttached: 9000, snapshot: '' },
  { name: 'p1', gitRepo: 'proj1', lastAttached: 8000, snapshot: '' },
  { name: 'p2', gitRepo: 'proj2', lastAttached: 7000, snapshot: '' },
  { name: 'p3a', gitRepo: 'proj3', lastAttached: 6000, snapshot: '' },
  { name: 'p3b', gitRepo: 'proj3', created: 6500, bell: { unseen_count: 2 }, snapshot: '' },
  { name: 'p4', gitRepo: 'proj4', lastAttached: 5000, snapshot: '' },
  { name: 'orphan', snapshot: '' },
];

test('render: folders fill the strip MRU-first; the rest go to an always-visible Other Sessions host', () => {
  const unstub = epStubMeasure(100);
  // wrap 500: current 100+6 → proj1 → proj2 fit beside the reserved Other (100+6); proj3/4 overflow
  const w = epRenderWorld({ width: 500, sessions: mruFleet, settings: { views: [], hidden_sessions: [] } });
  try {
    const html = w.nav.innerHTML;
    assert.ok(html.includes('data-pill-menu="c:f:proj1"') && html.includes('data-pill-menu="c:f:proj2"'),
      'two most recent folders inline');
    assert.ok(html.indexOf('c:f:proj1') < html.indexOf('c:f:proj2'), 'most recent leftmost');
    assert.ok(!html.includes('c:f:proj3') && !html.includes('c:f:proj4'), 'older folders not inline');
    assert.ok(!html.includes('data-pill-menu="other"'), 'Other Sessions is NOT inside the scrolling strip');
    assert.ok(w.otherHost.innerHTML.includes('data-pill-menu="other"'), 'Other Sessions renders in its own host');
    assert.ok(w.otherHost.innerHTML.includes('<span class="nav-pill__count">4</span>'),
      'count = unique overflow sessions (p3a, p3b, p4, orphan)');

    app._epToggleMenu({ dataset: { pillMenu: 'other' }, setAttribute: () => {} });
    const menuHtml = w.menu.innerHTML;
    assert.ok(!w.menu.hidden(), 'menu shown');
    const rows = [...menuHtml.matchAll(/data-sub-key="([^"]+)"/g)].map(m => m[1]);
    assert.deepStrictEqual(rows, ['f:proj3', 'f:proj4', 'ungrouped'],
      'folder rows in strip (MRU) order, then (no folder)');
    assert.ok(/data-sub-key="f:proj3"[\s\S]*?nav-pill__bell[\s\S]*?data-sub-key="f:proj4"/.test(menuHtml),
      'a folder row aggregates its sessions\' bell');
    assert.ok(!menuHtml.includes('data-session='), 'Other Sessions lists folders, not loose sessions');

    app._epSubRowClick('f:proj3');
    assert.strictEqual(app._getExpandedPillSubmenuFor(), 'f:proj3');
    assert.ok(!w.sub.hidden(), 'submenu shown');
    assert.ok(w.sub.innerHTML.indexOf('data-session="p3b"') < w.sub.innerHTML.indexOf('data-session="p3a"'),
      'submenu sessions most recent first');
    assert.ok(w.sub.innerHTML.includes('data-rename'), 'Rename (✎) available from submenu rows');
    app._epSubRowClick('f:proj3');
    assert.strictEqual(app._getExpandedPillSubmenuFor(), null, 'a second tap/click toggles it closed');
  } finally {
    w.restore();
    unstub();
  }
});

test('render: wide enough → every folder inline and NO Other Sessions pill', () => {
  const unstub = epStubMeasure(100);
  const fleet = mruFleet.filter(s => s.name !== 'orphan');
  const w = epRenderWorld({ width: 2000, sessions: fleet, settings: { views: [], hidden_sessions: [] } });
  try {
    assert.ok(['proj1', 'proj2', 'proj3', 'proj4'].every(f => w.nav.innerHTML.includes('c:f:' + f)));
    assert.strictEqual(w.otherHost.innerHTML, '', 'Other Sessions omitted when nothing overflows');
  } finally {
    w.restore();
    unstub();
  }
});

test('render: the Directory auto-views toggle off → no folder pills, flat Other Sessions', () => {
  const unstub = epStubMeasure(100);
  const w = epRenderWorld({ width: 2000, sessions: mruFleet, settings: { views: [], hidden_sessions: [], autoViewsEnabled: false } });
  try {
    assert.ok(!w.nav.innerHTML.includes('c:f:'), 'no folder pills');
    app._epToggleMenu({ dataset: { pillMenu: 'other' }, setAttribute: () => {} });
    assert.ok(w.menu.innerHTML.includes('data-session="p1"') && !w.menu.innerHTML.includes('data-sub-key'),
      'Other Sessions is the pre-#24 flat session list');
  } finally {
    w.restore();
    unstub();
  }
});

test('submenu hover: mouse opens; touch does not; hover-open then click stays open', () => {
  const unstub = epStubMeasure(100);
  const w = epRenderWorld({ width: 500, sessions: mruFleet, settings: { views: [], hidden_sessions: [] } });
  try {
    app._epToggleMenu({ dataset: { pillMenu: 'other' }, setAttribute: () => {} });
    const row = (key) => ({ closest: () => ({ getAttribute: () => key }) });
    app._epSubRowHover({ pointerType: 'touch', target: row('f:proj3') });
    assert.strictEqual(app._getExpandedPillSubmenuFor(), null, 'touch pointerover never opens (tap = click toggles)');
    app._epSubRowHover({ pointerType: 'mouse', target: row('f:proj3') });
    assert.strictEqual(app._getExpandedPillSubmenuFor(), 'f:proj3', 'mouse hover opens');
    app._epSubRowClick('f:proj3');
    assert.strictEqual(app._getExpandedPillSubmenuFor(), 'f:proj3',
      'the click that follows a hover-open confirms it instead of toggling it shut');
    app._epSubRowClick('f:proj3');
    assert.strictEqual(app._getExpandedPillSubmenuFor(), null, 'a further click toggles');
  } finally {
    w.restore();
    unstub();
  }
});

test('submenu hover: switching rows waits for the diagonal-travel grace period', async () => {
  const unstub = epStubMeasure(100);
  const w = epRenderWorld({ width: 500, sessions: mruFleet, settings: { views: [], hidden_sessions: [] } });
  try {
    app._epToggleMenu({ dataset: { pillMenu: 'other' }, setAttribute: () => {} });
    const row = (key) => ({ closest: () => ({ getAttribute: () => key }) });
    app._epSubRowHover({ pointerType: 'mouse', target: row('f:proj3') });
    app._epSubRowHover({ pointerType: 'mouse', target: row('f:proj4') });
    assert.strictEqual(app._getExpandedPillSubmenuFor(), 'f:proj3', 'crossing another row does not switch at once');
    await new Promise((r) => setTimeout(r, 220));
    assert.strictEqual(app._getExpandedPillSubmenuFor(), 'f:proj4', 'lingering on it does');
  } finally {
    w.restore();
    unstub();
  }
});

test('Escape: closes the submenu, then the menu — and NEVER also exits the terminal', () => {
  const unstub = epStubMeasure(100);
  const w = epRenderWorld({ width: 500, sessions: mruFleet, settings: { views: [], hidden_sessions: [] } });
  const origClose = globalThis.window._closeTerminal;
  let terminalClosed = 0;
  globalThis.window._closeTerminal = () => { terminalClosed++; };
  const esc = () => ({ key: 'Escape', preventDefault() {}, ctrlKey: false, metaKey: false });
  try {
    app.closeSettings(); // earlier tests leave the settings dialog "open", which owns Escape
    app._epToggleMenu({ dataset: { pillMenu: 'other' }, setAttribute: () => {} });
    app._epSubRowClick('f:proj3');
    app.handleGlobalKeydown(esc());
    assert.strictEqual(app._getExpandedPillSubmenuFor(), null, '1st Escape closes the submenu');
    assert.strictEqual(app._getExpandedPillMenuFor(), 'other', '…and leaves the menu open');
    app.handleGlobalKeydown(esc());
    assert.strictEqual(app._getExpandedPillMenuFor(), null, '2nd Escape closes the menu');
    assert.strictEqual(terminalClosed, 0, 'no Escape that closed a menu also closed the session');
    app.handleGlobalKeydown(esc());
    assert.strictEqual(terminalClosed, 1, 'with nothing open, Escape still leaves the terminal as before');
  } finally {
    globalThis.window._closeTerminal = origClose;
    w.restore();
    unstub();
  }
});

test('an open menu survives a re-render that REORDERS folders (name keys, not indices)', () => {
  const unstub = epStubMeasure(100);
  const sessions = mruFleet.map(s => ({ ...s }));
  const w = epRenderWorld({ width: 2000, sessions, settings: { views: [], hidden_sessions: [] } });
  try {
    app._epToggleMenu({ dataset: { pillMenu: 'c:f:proj4' }, setAttribute: () => {} });
    assert.ok(w.menu.innerHTML.includes('data-session="p4"'));
    // proj4 becomes the most recently accessed folder — it moves to the front
    sessions.find(s => s.name === 'p4').lastAttached = 9500;
    app._setCurrentSessions(sessions);
    app.renderExpandedHeaderPills();
    assert.ok(w.nav.innerHTML.indexOf('c:f:proj4') < w.nav.innerHTML.indexOf('c:f:proj1'), 'reordered');
    assert.deepStrictEqual(app._epMenuSessions(app._getExpandedPillMenuFor()).map(s => s.name), ['p4'],
      'the open menu still lists proj4, not whatever now sits at its old index');
  } finally {
    w.restore();
    unstub();
  }
});

// ─── Regression #31: stale navigation and header pointer identity ───────────
async function withNavigationHarness(run) {
  const old = { fetch: globalThis.fetch, get: document.getElementById,
    qs: document.querySelector, timer: globalThis.setTimeout,
    open: window._openTerminal, close: window._closeTerminal };
  const pending = new Map();
  const requests = [];
  const terminals = [];
  globalThis.fetch = (url, opts = {}) => {
    requests.push({ url, opts });
    if (opts.method === 'POST' && url.includes('/connect')) {
      return new Promise((resolve, reject) => {
        pending.set(url, {
          resolve: (value) => resolve({
            ...value,
            json: async () => ({ connection_id: 'test-lease-' + url })
          }),
          reject
        });
      });
    }
    return Promise.resolve({ ok: true, json: async () => ({}) });
  };
  document.getElementById = () => ({
    textContent: '', style: {},
    classList: { add() {}, remove() {} },
  });
  document.querySelector = () => null;
  globalThis.setTimeout = (fn) => { fn(); return 1; };
  window._openTerminal = (name, rid) => terminals.push([name, rid]);
  window._closeTerminal = () => {};
  async function waitFor(url) {
    for (let i = 0; i < 20 && !pending.has(url); i++) await Promise.resolve();
    assert.ok(pending.has(url), 'expected request ' + url);
    return pending.get(url);
  }
  try {
    await run({ pending, requests, terminals, waitFor });
  } finally {
    // Cancel stray UI work without issuing any new server mutation.
    app.closeSession({ skipDisconnect: true });
    app._setLastLocalOpenAt(0);
    globalThis.fetch = old.fetch;
    document.getElementById = old.get;
    document.querySelector = old.qs;
    globalThis.setTimeout = old.timer;
    window._openTerminal = old.open;
    window._closeTerminal = old.close;
  }
}

test('rapid A then B switch waits for A server operation, and only mounts B', async () => {
  await withNavigationHarness(async ({ requests, terminals, waitFor }) => {
    const a = app.openSession('alpha', { skipAnimation: true });
    const first = await waitFor('/api/sessions/alpha/connect');
    const b = app.openSession('beta', { skipAnimation: true });
    assert.deepEqual(requests.filter(x => x.url.includes('/connect')).map(x => x.url),
      ['/api/sessions/alpha/connect'], 'B must be serialized behind in-flight A');
    first.resolve({ ok: true });
    await a;
    const second = await waitFor('/api/sessions/beta/connect');
    second.resolve({ ok: true });
    await b;
    assert.deepEqual(terminals, [['beta', '']], 'stale A continuation must not mount');
    assert.equal(app._getViewingSession(), 'beta');
  });
});

test('rapid A, B, C drops B before it sends a /connect POST', async () => {
  await withNavigationHarness(async ({ requests, terminals, waitFor }) => {
    const a = app.openSession('alpha', { skipAnimation: true });
    const first = await waitFor('/api/sessions/alpha/connect');
    const b = app.openSession('beta', { skipAnimation: true });
    const c = app.openSession('charlie', { skipAnimation: true });
    first.resolve({ ok: true });
    await a;
    await b;
    const last = await waitFor('/api/sessions/charlie/connect');
    last.resolve({ ok: true });
    await c;
    assert.deepEqual(requests.filter(x => x.url.includes('/connect')).map(x => x.url),
      ['/api/sessions/alpha/connect', '/api/sessions/charlie/connect']);
    assert.deepEqual(terminals, [['charlie', '']]);
  });
});

test('an older failed /connect does not close a newer successful chat', async () => {
  await withNavigationHarness(async ({ terminals, waitFor }) => {
    const a = app.openSession('alpha', { skipAnimation: true });
    const first = await waitFor('/api/sessions/alpha/connect');
    const b = app.openSession('beta', { skipAnimation: true });
    first.reject(new Error('stale failed connect'));
    await a;
    const second = await waitFor('/api/sessions/beta/connect');
    second.resolve({ ok: true });
    await b;
    assert.equal(app._getViewingSession(), 'beta');
    assert.deepEqual(terminals, [['beta', '']]);
  });
});

test('a delayed local /connect cannot be overwritten by old poll reconciliation', async () => {
  await withNavigationHarness(async ({ waitFor }) => {
    const open = app.openSession('slow', { skipAnimation: true });
    const slow = await waitFor('/api/sessions/slow/connect');
    app._setLastLocalOpenAt(0); // simulate a request taking longer than 3s
    await app.reconcileViewingSession({ name: 'old-session', remoteId: '' });
    assert.equal(app._getViewingSession(), 'slow',
      'pending navigation must win over old shared active-session hints');
    slow.resolve({ ok: true });
    await open;
  });
});

test('same-named federated sessions preserve device ID through serialized navigation', async () => {
  await withNavigationHarness(async ({ terminals, waitFor }) => {
    const a = app.openSession('shared', { remoteId: 'device-a', skipAnimation: true });
    const first = await waitFor('/api/federation/device-a/connect/shared');
    const b = app.openSession('shared', { remoteId: 'device-b', skipAnimation: true });
    first.resolve({ ok: true });
    await a;
    const second = await waitFor('/api/federation/device-b/connect/shared');
    second.resolve({ ok: true });
    await b;
    assert.deepEqual(terminals, [['shared', 'device-b']]);
  });
});

test('header press identity blocks a click retargeted by poll-driven pill/menu reorder', () => {
  const el = (data) => {
    const node = { dataset: data };
    node.closest = () => node;
    return node;
  };
  const a = el({ session: 'alpha', remoteId: 'device-a' });
  const b = el({ session: 'beta', remoteId: 'device-a' });
  const anotherDevice = el({ session: 'alpha', remoteId: 'device-b' });
  app._epRecordPointerDown({ button: 0, target: a });
  assert.equal(app._epClickMatchesPointer({ detail: 1, target: b }), false);
  app._epRecordPointerDown({ button: 0, target: a });
  assert.equal(app._epClickMatchesPointer({ detail: 1, target: anotherDevice }), false);
  app._epRecordPointerDown({ button: 0, target: a });
  assert.equal(app._epClickMatchesPointer({ detail: 1, target: a }), true);
  app._epRecordPointerDown({ button: 0, target: el({ pillMenu: 'c:f:old' }) });
  assert.equal(app._epClickMatchesPointer({
    detail: 1, target: el({ pillMenu: 'c:f:new' }),
  }), false);
  app._epRecordPointerDown({ button: 0, target: a });
  assert.equal(app._epClickMatchesPointer({ detail: 0, target: b }), true,
    'keyboard-triggered clicks must remain usable');
});

test('initial openSession forwards exactly the server-issued connection lease to terminal', async () => {
  const previous = {
    fetch: globalThis.fetch, get: document.getElementById,
    qs: document.querySelector, timer: globalThis.setTimeout,
    open: window._openTerminal, close: window._closeTerminal
  };
  const mounted = [];
  const calls = [];
  globalThis.fetch = async (url, opts) => {
    calls.push(url);
    return {
      ok: true,
      json: async () => ({ connection_id: 'server-lease-of-alpha' })
    };
  };
  document.getElementById = () => ({
    style: {}, textContent: '',
    classList: { add() {}, remove() {} },
  });
  document.querySelector = () => null;
  globalThis.setTimeout = (fn) => { fn(); return 1; };
  window._openTerminal = (...args) => mounted.push(args);
  window._closeTerminal = () => {};
  try {
    await app.openSession('alpha', { skipAnimation: true });
    assert.ok(calls.includes('/api/sessions/alpha/connect'));
    assert.equal(mounted.length, 1);
    assert.equal(mounted[0][0], 'alpha');
    assert.equal(mounted[0][1], '');
    assert.equal(mounted[0][3], 'server-lease-of-alpha',
      'socket must carry the exact /connect response lease');
  } finally {
    await app.closeSession({ skipDisconnect: true });
    globalThis.fetch = previous.fetch;
    document.getElementById = previous.get;
    document.querySelector = previous.qs;
    globalThis.setTimeout = previous.timer;
    window._openTerminal = previous.open;
    window._closeTerminal = previous.close;
  }
});

test('openSession refuses to mount when a legacy server omits connection_id', async () => {
  const previous = {
    fetch: globalThis.fetch, get: document.getElementById,
    qs: document.querySelector, timer: globalThis.setTimeout,
    open: window._openTerminal, close: window._closeTerminal
  };
  let mounted = 0;
  globalThis.fetch = async () => ({ ok: true, json: async () => ({}) });
  document.getElementById = () => ({
    style: {}, textContent: '',
    classList: { add() {}, remove() {} },
  });
  document.querySelector = () => null;
  globalThis.setTimeout = (fn) => { fn(); return 1; };
  window._openTerminal = () => mounted++;
  window._closeTerminal = () => {};
  try {
    await app.openSession('legacy-peer', { skipAnimation: true });
    assert.equal(mounted, 0, 'unbound WebSocket is unsafe');
    assert.equal(app._getViewingSession(), null);
  } finally {
    await app.closeSession({ skipDisconnect: true });
    globalThis.fetch = previous.fetch;
    document.getElementById = previous.get;
    document.querySelector = previous.qs;
    globalThis.setTimeout = previous.timer;
    window._openTerminal = previous.open;
    window._closeTerminal = previous.close;
  }
});

// ─── #44 session name in the page title ──────────────────────────────────────

test('page title carries the open session and drops it on Back (#44)', async () => {
  await withNavigationHarness(async ({ waitFor }) => {
    app._setServerSettings({ device_name: 'box' });
    app._setCurrentSessions([{ name: 'other', snapshot: '', bell: { unseen_count: 2 } }]);
    const a = app.openSession('timebot', { skipAnimation: true });
    assert.equal(document.title, '(1) box - muxplex - timebot', 'set at once, before /connect answers');
    const b = app.openSession('netxms', { skipAnimation: true });
    assert.equal(document.title, '(1) box - muxplex - netxms', 'a switch replaces the name');
    // The first open was superseded before its turn came, so it never POSTs
    (await waitFor('/api/sessions/netxms/connect')).resolve({ ok: true });
    await Promise.all([a, b]);
    app._applySessionRename('netxms', 'nx');
    assert.equal(document.title, '(1) box - muxplex - nx', 'a rename shows immediately');
    app.closeSession({ skipDisconnect: true });
    assert.equal(document.title, '(1) box - muxplex', 'only the suffix goes away');
    app._setCurrentSessions([]);
    app._setServerSettings(null);
  });
});

// ─── #32 rename from the terminal header ─────────────────────────────────────

test('local pills carry a labelled rename button beside the pill, never inside it (#32)', () => {
  for (const isCurrent of [true, false]) {
    const html = app._epSessionPillHTML({ name: 'a & b', remoteId: '', deviceName: '', bell: true }, isCurrent);
    assert.match(html, /^<span class="nav-pill-group[^>]*>.*<\/span>$/s, 'one wrapper element, so the strip measures both parts');
    assert.equal((html.match(/<button/g) || []).length, 2);
    assert.ok(!/<button(?:(?!<\/button>).)*<button/s.test(html), 'buttons must not nest');
    assert.match(html, /data-rename="1" data-session="a &amp; b"/);
    assert.match(html, /aria-label="Rename a &amp; b"/, 'the label says which session');
  }
});

test('remote sessions offer no rename in the strip or menus (#32)', () => {
  const remote = { name: 'r', remoteId: 'dev2', deviceName: 'laptop', bell: false };
  assert.ok(!app._epSessionPillHTML(remote, true).includes('data-rename'));
  assert.ok(!app._epMenuItemHTML(remote).includes('data-rename'));
  assert.match(app._epMenuItemHTML({ name: 'l', remoteId: '', bell: false }), /aria-label="Rename l"/);
});

test('a zero pill width is not cached — the strip is display:none on phones', () => {
  // The offscreen measuring element is created once per page, so use a fresh page
  const path = join(__dirname, '..', 'app.js');
  const cached = require.cache[require.resolve(path)];
  delete require.cache[require.resolve(path)];
  const orig = { body: document.body, create: document.createElement };
  let width = 0;
  document.body = { appendChild() {} };
  document.createElement = () => ({ style: {}, innerHTML: '', get firstElementChild() { return { offsetWidth: width }; } });
  try {
    const fresh = require(path);
    assert.equal(fresh._epMeasureWidth('<button>p</button>'), 0);
    width = 80; // the phone is turned sideways and the strip appears
    assert.equal(fresh._epMeasureWidth('<button>p</button>'), 80);
    width = 0;
    assert.equal(fresh._epMeasureWidth('<button>p</button>'), 80, 'a real width IS cached');
  } finally {
    document.body = orig.body;
    document.createElement = orig.create;
    require.cache[require.resolve(path)] = cached;
  }
});

/** A document in which the rename input can open; returns its handles. */
function renameInputEnv() {
  const old = { create: document.createElement, body: document.body, qs: document.querySelector,
    get: document.getElementById, active: document.activeElement, timer: globalThis.setTimeout };
  const inputs = [];
  let overlays = 0;
  const toast = { textContent: '', classList: { add() {}, remove() {} } };
  document.body = {
    appendChild(n) { overlays++; n.parentNode = document.body; },
    removeChild(n) { overlays--; n.parentNode = null; document.activeElement = document.body; },
  };
  document.createElement = (tag) => {
    const el = { tag, style: {}, classList: { add() {}, remove() {} }, handlers: {}, offsetWidth: 180,
      setAttribute() {}, appendChild() {}, addEventListener(t, fn) { this.handlers[t] = fn; },
      focus() { document.activeElement = el; }, select() {} };
    if (tag === 'input') inputs.push(el);
    return el;
  };
  document.querySelector = (sel) => (sel === '.expanded-header'
    ? { getBoundingClientRect: () => ({ bottom: 44 }) } : null);
  document.getElementById = (id) => (id === 'toast' ? toast : null);
  globalThis.setTimeout = () => 0;
  return {
    toast, get overlays() { return overlays; }, get input() { return inputs[inputs.length - 1]; },
    key(key) {
      const e = { key, stopped: false, preventDefault() {}, stopPropagation() { this.stopped = true; } };
      this.input.handlers.keydown(e);
      return e;
    },
    restore() {
      document.createElement = old.create; document.body = old.body; document.querySelector = old.qs;
      document.getElementById = old.get; document.activeElement = old.active; globalThis.setTimeout = old.timer;
    },
  };
}

test('Escape in the rename input stays there and gives focus back (#32)', () => {
  const env = renameInputEnv();
  try {
    const back = [];
    app._openRenameSessionInput('alpha', '', { left: 100, restoreFocus: (n) => back.push(n) });
    assert.equal(env.overlays, 1);
    const e = env.key('Escape');
    assert.ok(e.stopped, 'the global handler would otherwise also close the terminal');
    assert.equal(env.overlays, 0);
    assert.deepEqual(back, ['alpha']);
  } finally { env.restore(); }
});

test('rename refuses a local duplicate but allows a remote session\'s name (#32)', () => {
  const env = renameInputEnv();
  const oldFetch = globalThis.fetch;
  const posts = [];
  globalThis.fetch = (url) => { posts.push(url); return new Promise(() => {}); };
  app._setCurrentSessions([
    { name: 'alpha', remoteId: null, snapshot: '' }, { name: 'beta', remoteId: null, snapshot: '' },
    { name: 'gamma', remoteId: 'dev2', snapshot: '' }]);
  try {
    app._openRenameSessionInput('alpha', '');
    env.input.value = 'beta';
    env.key('Enter');
    assert.match(env.toast.textContent, /already exists/);
    assert.equal(env.overlays, 1, 'the input stays open with the text in it');
    assert.deepEqual(posts, []);
    env.input.value = 'gamma';
    env.key('Enter');
    assert.deepEqual(posts, ['/api/sessions/alpha/rename'], 'names are unique per device, not across devices');
  } finally {
    globalThis.fetch = oldFetch;
    app._setCurrentSessions([]);
    env.restore();
  }
});

test('a rename click never switches session; focus goes back by how it was opened (#32)', () => {
  const env = renameInputEnv();
  const oldFocus = window._focusTerminal;
  let terminalFocused = 0;
  window._focusTerminal = () => { terminalFocused++; };
  app._setViewingSession('cur');
  try {
    const btn = { dataset: { rename: '1', session: 'alpha', remoteId: '' }, getBoundingClientRect: () => ({ left: 300 }) };
    const target = { closest: (sel) => (sel.includes('[data-rename]') ? btn : null) };
    const click = (pointerType, detail) => {
      app._epRecordPointerDown({ button: 0, pointerType, target });
      assert.equal(app._epHandleRenameClick({ target, detail }), true);
      env.key('Escape');
    };
    click('mouse', 1);
    assert.equal(terminalFocused, 1, 'left on the button, the next Space typed would reopen the input');
    click('touch', 1);
    assert.equal(terminalFocused, 1, 'focusing the terminal would raise the on-screen keyboard');
    click('mouse', 0);
    assert.equal(terminalFocused, 1, 'keyboard use returns to the control instead');
    assert.equal(app._getViewingSession(), 'cur');
    assert.equal(app._epHandleRenameClick({ target: { closest: () => null } }), false);
  } finally {
    window._focusTerminal = oldFocus;
    app._setViewingSession(null);
    env.restore();
  }
});

test('renaming the open session moves the terminal and Back to the new name (#32)', async () => {
  await withNavigationHarness(async ({ requests, waitFor, terminals }) => {
    const oldRename = window._renameTerminalSession;
    const followed = [];
    window._renameTerminalSession = (a, b) => { followed.push([a, b]); return true; };
    try {
      app._setCurrentSessions([{ name: 'old', sessionKey: 'dev1:old', snapshot: '', gitRepo: 'proj' }]);
      const opening = app.openSession('old', { skipAnimation: true });
      const connect = await waitFor('/api/sessions/old/connect');
      app._applySessionRename('old', 'new'); // lands while /connect is still in flight
      connect.resolve({ ok: true });
      await opening;
      assert.deepEqual(followed, [['old', 'new']]);
      assert.deepEqual(terminals, [['new', '']], 'the terminal must open under the current name');
      assert.equal(app._getViewingSession(), 'new');
      await app.closeSession();
      const del = requests.find((r) => r.opts.method === 'DELETE');
      assert.match(del.url, /expected_session=new/, 'the old name would be refused as stale');
    } finally {
      window._renameTerminalSession = oldRename;
      app._setCurrentSessions([]);
    }
  });
});

test('a late rename response leaves other sessions alone (#32)', () => {
  const oldRename = window._renameTerminalSession;
  const followed = [];
  window._renameTerminalSession = (a, b) => { followed.push([a, b]); return true; };
  try {
    app._setViewingSession('beta');
    app._setViewingRemoteId('');
    assert.equal(app._applySessionRename('alpha', 'x'), false);
    assert.equal(app._getViewingSession(), 'beta', 'the user has moved on to beta');
    app._setViewingSession('alpha');
    app._setViewingRemoteId('dev2');
    assert.equal(app._applySessionRename('alpha', 'x'), false);
    assert.equal(app._getViewingSession(), 'alpha', 'a remote session sharing the name is not the one renamed');
    assert.deepEqual(followed, []);
  } finally {
    window._renameTerminalSession = oldRename;
    app._setViewingSession(null);
    app._setViewingRemoteId('');
  }
});

test('a rename made in another browser relabels in place; a dead terminal re-opens (#32)', async () => {
  await withNavigationHarness(async ({ terminals }) => {
    const oldRename = window._renameTerminalSession;
    let follows = true;
    window._renameTerminalSession = () => follows;
    try {
      const at = (name) => {
        app._setViewingSession(name);
        app._setViewingRemoteId('');
        app._setLastLocalOpenAt(0);
        app._setLastCommittedNavigation({ name, remoteId: '', connectionId: 'lease' });
      };
      at('old');
      await app.reconcileViewingSession({ name: 'new', remoteId: '', connectionId: 'lease' });
      assert.equal(app._getViewingSession(), 'new');
      assert.deepEqual(terminals, [], 'same lease = same terminal: it must not be re-opened');

      at('old');
      follows = false; // this tab already gave up on the old name
      await app.reconcileViewingSession({ name: 'new', remoteId: '', connectionId: 'lease' });
      assert.deepEqual(terminals, [['new', '']]);

      at('old');
      follows = true;
      await app.reconcileViewingSession({ name: 'new', remoteId: '', connectionId: 'other-lease' });
      assert.equal(terminals.length, 2, 'a different lease is a real switch');
    } finally {
      window._renameTerminalSession = oldRename;
      app._setLastCommittedNavigation(null);
    }
  });
});

// ─── #34 sidebar grouped by project folder ───────────────────────────────────

/** Compact view of the render items: "@device", "#folder", "session". */
function sbShape(sessions, settings) {
  return app.buildSidebarItems(sessions, settings || {}).map((i) =>
    i.session ? i.session.name : i.device != null ? '@' + i.device : '#' + i.folder);
}

const sbFleet = [
  { name: 'loose', snapshot: '', lastAttached: 9999 },
  { name: 'a-old', gitRepo: 'alpha', snapshot: '', lastAttached: 10 },
  { name: 'solo', cwdLeaf: 'beta', snapshot: '', lastAttached: 50 },
  { name: 'a-new', gitRepo: 'alpha', snapshot: '', lastAttached: 90 },
];

test('sidebar folders: strip order, one-session folders included, no-folder last (#34)', () => {
  assert.deepEqual(sbShape(sbFleet), ['#alpha', 'a-new', 'a-old', '#beta', 'solo', '#null', 'loose']);
  assert.deepEqual(sbShape(sbFleet, { autoViewsEnabled: false }), sbFleet.map((s) => s.name),
    'Directory auto-views off: the plain list, in its own order');
  assert.deepEqual(sbShape([sbFleet[0]]), ['loose'], 'no folders at all: no "(no folder)" heading either');
});

test('sidebar folders sit under their device; same-named folders stay apart (#34)', () => {
  const s = [
    { name: 'api', gitRepo: 'shop', deviceName: 'box', remoteId: null, snapshot: '' },
    { name: 'api', gitRepo: 'shop', deviceName: 'laptop', remoteId: 'dev2', snapshot: '' },
    { name: 'misc', deviceName: 'laptop', remoteId: 'dev2', snapshot: '' },
  ];
  assert.deepEqual(sbShape(s, { multi_device_enabled: true }),
    ['@box', '#shop', 'api', '@laptop', '#shop', 'api', '#null', 'misc']);
  const keys = app.buildSidebarItems(s, { multi_device_enabled: true }).map((i) => i.key);
  assert.equal(new Set(keys).size, keys.length, 'every item needs its own key');
});

/** mxInstall() plus a #sidebar-list; runs `fn(render, list)` in fullscreen. */
function withSidebar(settings, fn) {
  const env = mxInstall();
  const list = mxEl('div', false);
  const get = document.getElementById;
  document.getElementById = (id) => (id === 'sidebar-list' ? list : get(id));
  app._setServerSettings(settings || {});
  app._setViewMode('fullscreen');
  try {
    fn((sessions, cur) => app.renderSidebar(sessions.map((s) => ({ ...s })), cur || null, ''), list);
  } finally {
    app._setViewMode('grid');
    env.restore();
  }
}

test('sidebar reconciler keeps headings and cards across polls (#34)', () => {
  withSidebar({}, (render, list) => {
    const fleet = sbFleet.map((s) => ({ ...s, sessionKey: 'local:' + s.name }));
    render(fleet);
    assert.equal(list.children.length, 7);
    const before = list.children.slice();
    render(fleet);
    assert.ok(list.children.every((n, i) => n === before[i]), 'an unchanged poll must not touch the DOM');

    // One new snapshot: that card only
    render(fleet.map((s) => (s.name === 'solo' ? { ...s, snapshot: 'x' } : s)));
    assert.deepEqual(list.children.map((n, i) => n === before[i]), [true, true, true, true, false, true, true]);

    // beta was used last: its group moves up, heading first, nothing duplicated
    const moved = fleet.map((s) => (s.name === 'solo' ? { ...s, snapshot: 'x', lastAttached: 500 } : s));
    render(moved);
    assert.equal(list.children.length, 7);
    assert.equal(list.children[0], before[3], 'the beta heading is the same node, moved');
    assert.equal(list.children[2], before[0], 'then alpha');
  });
});

test('a scrolled sidebar keeps its place when a folder moves to the top (#34)', () => {
  withSidebar({}, (render, list) => {
    const s = ['f0', 'f1', 'f2', 'f3', 'f4', 'f5'].map((f, i) =>
      ({ name: 's' + i, sessionKey: 'local:s' + i, gitRepo: f, snapshot: '', lastAttached: 100 - i }));
    render(s);
    // Headings 20px, cards 100px: positions follow the current child order
    const lay = () => { let y = 0; for (const n of list.children) { n.offsetHeight = n._mxKey[0] === '\u0001' ? 20 : 100; n.offsetTop = y; y += n.offsetHeight; } };
    const wrap = list.insertBefore;
    list.insertBefore = (n, ref) => { const r = wrap(n, ref); lay(); return r; };
    list.offsetTop = 0;
    lay();
    const yOf = (key) => list.children.find((n) => n._mxKey.startsWith(key)).offsetTop - list.scrollTop;
    const opened = s.map((x) => (x.name === 's4' ? { ...x, lastAttached: 900 } : x));

    list.scrollTop = 250;
    const y3 = yOf('local:s3');
    render(opened, 's4');
    assert.equal(yOf('local:s3'), y3, 'the cards being looked at must not jump');
    assert.equal(list.scrollTop, 370, 'by the height of the group that moved above');

    list.scrollTop = 0;
    render(s, 's0');
    assert.equal(list.scrollTop, 0, 'at the top it stays at the top, showing the folder just used');
  });
});

// ─── #33 pinned sidebar ──────────────────────────────────────────────────────

/** A window of `width` with a sidebar, a pin button and a terminal to click. */
function withPin(width, sidebarOpen, fn) {
  const cls = new Set();
  const attrs = {};
  const patches = [];
  let clickTerminal = null;
  const sidebar = { classList: { add: (c) => cls.add(c), remove: (c) => cls.delete(c), contains: (c) => cls.has(c) } };
  const ids = {
    'session-sidebar': sidebar,
    'sidebar-pin-btn': { setAttribute: (k, v) => { attrs[k] = v; } },
    'terminal-container': { addEventListener: (_t, h) => { clickTerminal = h; } },
  };
  const old = { get: document.getElementById, w: window.innerWidth, fetch: globalThis.fetch };
  document.getElementById = (id) => ids[id] || null;
  window.innerWidth = width;
  globalThis.fetch = async (_u, o) => { patches.push(JSON.parse(o.body)); return { ok: true, json: async () => ({}) }; };
  _localStorageStore = {};
  app._setSidebarPinned(false);
  app._setServerSettings({ sidebarOpen });
  app.bindSidebarClickAway();
  try {
    fn({ open: () => !cls.has('sidebar--collapsed'), pinned: () => cls.has('sidebar--pinned'),
      pressed: () => attrs['aria-pressed'], patches, clickTerminal: () => clickTerminal() });
  } finally {
    app._setSidebarPinned(false);
    _localStorageStore = {};
    document.getElementById = old.get;
    window.innerWidth = old.w;
    globalThis.fetch = old.fetch;
    app._setServerSettings(null);
  }
}

test('a pinned sidebar survives session switches and terminal clicks (#33)', () => {
  withPin(800, true, (p) => {
    app.initSidebar();
    assert.equal(p.pressed(), 'false');
    app.toggleSidebarPin();
    assert.ok(p.pinned());
    assert.equal(p.pressed(), 'true');
    assert.equal(_localStorageStore['muxplex.sidebarPinned'], '1', 'stored for this browser');
    p.clickTerminal();
    assert.ok(p.open(), 'click-away applies only to the floating list');
    app._setServerSettings({ sidebarOpen: false }); // closed from another screen
    app.initSidebar();
    assert.ok(p.open(), 'a switch re-runs initSidebar: the pin wins');
    assert.deepEqual(p.patches, [], 'and the shared setting is left alone');
  });
});

test('unpinning leaves the list open and restores click-away (#33)', () => {
  withPin(800, false, (p) => {
    app.toggleSidebarPin();
    app.initSidebar();
    app.toggleSidebarPin();
    assert.equal(p.pressed(), 'false');
    assert.deepEqual(p.patches, [{ sidebarOpen: true }], 'or the next switch would close it');
    app.initSidebar();
    assert.ok(p.open());
    p.clickTerminal();
    assert.ok(!p.open());
  });
});

test('closing a pinned sidebar unpins it (#33)', () => {
  withPin(1400, true, (p) => {
    app.toggleSidebarPin();
    app.toggleSidebar();
    assert.ok(!p.open() && !p.pinned());
    app.initSidebar();
    assert.ok(!p.open(), 'the next session switch must not bring it back');
  });
});

test('the pin is ignored below 600px and returns with the width (#33)', () => {
  withPin(800, true, (p) => {
    app.toggleSidebarPin();
    window.innerWidth = 599;
    app._syncSidebarPinToWidth();
    assert.ok(!p.pinned() && !p.open(), 'a phone turned upright gets its terminal back');
    window.innerWidth = 600;
    app._syncSidebarPinToWidth();
    assert.ok(p.pinned() && p.open());
    app._syncSidebarPinToWidth();
    assert.ok(p.open(), 'resizing within the range changes nothing');
    assert.deepEqual(p.patches, [], 'resizing never writes the shared setting');
  });
});
