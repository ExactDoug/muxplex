// Tests for terminal.js — WebSocket + xterm.js integration

import { createRequire } from 'node:module';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import fs from 'node:fs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const require = createRequire(import.meta.url);

// ─── Helpers ───────────────────────────────────────────────────────────────────

/**
 * Load a fresh copy of terminal.js with isolated module-level state.
 * Returns { window } after the script has executed.
 */
// A #terminal-container stub complete enough for terminal.js's module-level
// attach-once IIFEs (contract #3: initRightClickCopyPaste, initDeliberateSelection,
// initMobileTerminalScroll all addEventListener on it at require time) and for the
// geometry owner, which sets .style.height. Before this existed the bare
// { appendChild } stub threw "container.addEventListener is not a function" during
// module require, failing 27 tests for harness reasons rather than product ones.
function makeContainerStub() {
  return {
    appendChild: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    style: {},
    classList: { add: () => {}, remove: () => {}, contains: () => false, toggle: () => {} },
    getBoundingClientRect: () => ({ height: 0, width: 0, top: 0, bottom: 0, left: 0, right: 0 }),
    offsetHeight: 0,
    offsetWidth: 0,
  };
}

// opts.unicode11: undefined → no Unicode11Addon global (the historical harness);
//   'real' → the actual vendored addon file; 'broken' → an addon that registers nothing.
function loadTerminal(opts = {}) {
  // Delete from require cache so each test gets fresh module-level state
  const modulePath = join(__dirname, '..', 'terminal.js');
  delete require.cache[require.resolve(modulePath)];

  // terminal.js reads: location.protocol, location.host, document.getElementById,
  // window.Terminal, window.FitAddon, window.innerWidth
  let capturedCloseHandler = null;
  let capturedReconnectFn = null;
  let capturedWsProtocols = null;
  let capturedOnDataFn = null;
  let capturedOnResizeFn = null;
  let capturedOsc52Handler = null;
  let termWriteMessages = [];
  const pasted = [];
  let lastWsInstance = null;
  let wsCreateCount = 0;

  let capturedWsUrl = null;
  let onDataCallCount = 0;
  let onResizeCallCount = 0;
  let focusCallCount = 0;
  const loadedAddons = [];
  // Mirrors xterm's UnicodeService: v6 is built in, addons register more, and
  // setting an unregistered activeVersion throws.
  const unicodeProviders = { '6': { version: '6' } };
  let unicodeActiveVersion = '6';
  let writesBeforeUnicodeActivation = null;

  const mockTerm = {
    cols: 80,
    rows: 24,
    open: () => {},
    onData: (fn) => { onDataCallCount++; capturedOnDataFn = fn; },
    onResize: (fn) => { onResizeCallCount++; capturedOnResizeFn = fn; },
    // Like xterm: loadAddon() calls the addon's activate(terminal).
    loadAddon: (addon) => {
      loadedAddons.push(addon);
      if (addon && typeof addon.activate === 'function') addon.activate(mockTerm);
    },
    unicode: {
      register: (provider) => { unicodeProviders[provider.version] = provider; },
      get versions() { return Object.keys(unicodeProviders); },
      get activeVersion() { return unicodeActiveVersion; },
      set activeVersion(v) {
        if (!unicodeProviders[v]) throw new Error(`unknown Unicode version "${v}"`);
        unicodeActiveVersion = v;
        writesBeforeUnicodeActivation = termWriteMessages.length;
      },
    },
    dispose: () => {},
    write: (data) => { termWriteMessages.push(data); },
    paste: (text) => { pasted.push(text); },
    focus: () => { focusCallCount++; },
    attachCustomKeyEventHandler: () => {},
    getSelection: () => '',
    onSelectionChange: () => {},
    parser: { registerOscHandler: (code, fn) => {
      if (code === 52) capturedOsc52Handler = fn;
    } },
  };

  // Capture all messages sent via WebSocket.send()
  const sentMessages = [];

  // WebSocket mock — captures 'close' and 'open' handlers so we can fire them manually
  class MockWebSocket {
    constructor(_url, _protocols) {
      wsCreateCount++;
      this.readyState = 1; // OPEN
      this.binaryType = '';
      this._handlers = {};
      lastWsInstance = this;
    }
    addEventListener(event, handler) {
      this._handlers[event] = handler;
      if (event === 'close') capturedCloseHandler = handler;
    }
    close() {}
    send(data) { sentMessages.push(data); }
  }
  MockWebSocket.OPEN = 1;

  // setTimeout mock: capture reconnect callback so we can fire it synchronously
  const origSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, _ms) => {
    capturedReconnectFn = fn;
    return 0;
  };

  globalThis.WebSocket = MockWebSocket;
  globalThis.location = { protocol: 'http:', host: 'localhost' };
  globalThis.document = {
    getElementById: (id) => {
      if (opts.clipboardElements?.[id]) return opts.clipboardElements[id];
      if (id === 'terminal-container') return makeContainerStub();
      if (id === 'reconnect-overlay') return { classList: { add: () => {}, remove: () => {} } };
      return null;
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {},
    createElement: () => ({ style: {}, classList: { add: () => {}, remove: () => {} } }),
  };
  globalThis.window = {
    addEventListener: () => {},
    location: { href: '' },
    innerWidth: 1024,
    Terminal: function Terminal() { return mockTerm; },
    FitAddon: {
      FitAddon: function FitAddon() { return { fit: () => {} }; },
    },
    _openTerminal: undefined,
    _closeTerminal: undefined,
  };
  if (opts.unicode11 === 'real') {
    globalThis.window.Unicode11Addon = require(join(__dirname, '..', 'vendor', 'xterm-addon-unicode11.js'));
  } else if (opts.unicode11 === 'broken') {
    globalThis.window.Unicode11Addon = { Unicode11Addon: function Unicode11Addon() { return { activate() {} }; } };
  }

  require(modulePath);

  // Restore setTimeout
  globalThis.setTimeout = origSetTimeout;

  // Find the most recently created MockWebSocket instance's open handler
  // by pulling it from the instance created during openTerminal() call.
  // We expose a fireOpen() helper so tests can simulate WebSocket connection.
  let lastOpenHandler = null;
  const OrigMockWS = globalThis.WebSocket;
  globalThis.WebSocket = function MockWSTracker(url, protocols) {
    capturedWsUrl = url;
    capturedWsProtocols = protocols;
    const inst = new OrigMockWS(url);
    const origAddListener = inst.addEventListener.bind(inst);
    inst.addEventListener = function(event, handler) {
      if (event === 'open') lastOpenHandler = handler;
      origAddListener(event, handler);
    };
    lastWsInstance = inst;
    return inst;
  };
  globalThis.WebSocket.OPEN = 1;

  return {
    pasteFromClipboard: globalThis.window._pasteFromClipboard,
    pasted,
    openTerminal: globalThis.window._openTerminal,
    closeTerminal: globalThis.window._closeTerminal,
    get onDataCallCount() { return onDataCallCount; },
    get onResizeCallCount() { return onResizeCallCount; },
    get sentMessages() { return sentMessages; },
    get capturedWsUrl() { return capturedWsUrl; },
    get capturedWsProtocols() { return capturedWsProtocols; },
    get wsCreateCount() { return wsCreateCount; },
    get capturedOnDataFn() { return capturedOnDataFn; },
    get capturedOnResizeFn() { return capturedOnResizeFn; },
    get osc52Handler() { return capturedOsc52Handler; },
    get termWriteMessages() { return termWriteMessages; },
    get focusCallCount() { return focusCallCount; },
    get loadedAddons() { return loadedAddons; },
    get unicodeActiveVersion() { return unicodeActiveVersion; },
    get writesBeforeUnicodeActivation() { return writesBeforeUnicodeActivation; },
    unicodeProvider(v) { return unicodeProviders[v]; },
    fireClose(code) { if (capturedCloseHandler) capturedCloseHandler(code == null ? {} : { code }); },
    fireOpen() { if (lastOpenHandler) lastOpenHandler(); },
    fireMessage(data) {
      if (lastWsInstance && lastWsInstance._handlers['message']) {
        lastWsInstance._handlers['message']({ data });
      }
    },
    fireReconnect() { if (capturedReconnectFn) { capturedReconnectFn(); capturedReconnectFn = null; } },
    // Expose so we can re-patch setTimeout for the actual calls
    patchTimeout(fn) {
      const orig = globalThis.setTimeout;
      globalThis.setTimeout = (cb, _ms) => { capturedReconnectFn = cb; return 0; };
      fn();
      globalThis.setTimeout = orig;
    },
  };
}

// ─── Tests ───────────────────────────────────────────────────────────────────────

test('onData is registered exactly once after initial connect (no reconnect)', () => {
  const t = loadTerminal();

  // Patch setTimeout so reconnect callbacks are captured but not auto-run
  const orig = globalThis.setTimeout;
  globalThis.setTimeout = (fn, _ms) => 0;

  t.openTerminal('my-session');

  globalThis.setTimeout = orig;

  assert.strictEqual(t.onDataCallCount, 1, 'onData should be registered exactly once');
});

test('onResize is registered exactly once after initial connect (no reconnect)', () => {
  const t = loadTerminal();

  const orig = globalThis.setTimeout;
  globalThis.setTimeout = (fn, _ms) => 0;

  t.openTerminal('my-session');

  globalThis.setTimeout = orig;

  assert.strictEqual(t.onResizeCallCount, 1, 'onResize should be registered exactly once');
});

test('onData is NOT re-registered after reconnect — count stays at 1', () => {
  let reconnectFn = null;
  const orig = globalThis.setTimeout;

  const t = loadTerminal();

  // Patch setTimeout to capture reconnect callback
  globalThis.setTimeout = (fn, _ms) => { reconnectFn = fn; return 0; };

  t.openTerminal('my-session');

  // Simulate WebSocket dropping — triggers close handler which schedules reconnect
  t.fireClose();

  // Fire the reconnect (calls connect() again)
  if (reconnectFn) reconnectFn();

  globalThis.setTimeout = orig;

  assert.strictEqual(
    t.onDataCallCount,
    1,
    'onData should still be registered exactly once after a reconnect',
  );
});

test('onResize is NOT re-registered after reconnect — count stays at 1', () => {
  let reconnectFn = null;
  const orig = globalThis.setTimeout;

  const t = loadTerminal();

  globalThis.setTimeout = (fn, _ms) => { reconnectFn = fn; return 0; };

  t.openTerminal('my-session');

  t.fireClose();
  if (reconnectFn) reconnectFn();

  globalThis.setTimeout = orig;

  assert.strictEqual(
    t.onResizeCallCount,
    1,
    'onResize should still be registered exactly once after a reconnect',
  );
});

test('onData count stays at 1 after multiple reconnects', () => {
  let reconnectFn = null;
  const orig = globalThis.setTimeout;

  const t = loadTerminal();

  globalThis.setTimeout = (fn, _ms) => { reconnectFn = fn; return 0; };

  t.openTerminal('my-session');

  // Reconnect 3 times
  for (let i = 0; i < 3; i++) {
    t.fireClose();
    if (reconnectFn) { reconnectFn(); reconnectFn = null; }
  }

  globalThis.setTimeout = orig;

  assert.strictEqual(
    t.onDataCallCount,
    1,
    'onData should be registered exactly once even after 3 reconnects',
  );
});

test('_fitAddon is nulled out when closeTerminal is called', () => {
  // This is a whitebox test: verify no crash on dispose + null
  const t = loadTerminal();

  const orig = globalThis.setTimeout;
  globalThis.setTimeout = (fn, _ms) => 0;

  t.openTerminal('my-session');
  // Should not throw
  assert.doesNotThrow(() => t.closeTerminal(), 'closeTerminal should not throw');

  globalThis.setTimeout = orig;
});

test('initVisualViewport returns early without error when window.visualViewport is undefined', () => {
  // Guard test: non-mobile environments have no visualViewport — must not throw
  const t = loadTerminal();

  // globalThis.window has no visualViewport (see loadTerminal setup)
  assert.strictEqual(globalThis.window.visualViewport, undefined,
    'test pre-condition: window.visualViewport must be undefined');

  const orig = globalThis.setTimeout;
  globalThis.setTimeout = (fn, _ms) => 0;

  // openTerminal internally calls initVisualViewport — must not throw
  assert.doesNotThrow(() => t.openTerminal('test-session'),
    'openTerminal (and initVisualViewport) should not throw when window.visualViewport is undefined');

  globalThis.setTimeout = orig;
});

// ─── Multi-session helpers ────────────────────────────────────────────────────

/**
 * Load a fresh terminal.js with a multi-WS-instance-aware environment.
 * Unlike loadTerminal(), this tracks ALL WebSocket instances in order so tests
 * can inspect individual connections after multiple openTerminal() calls.
 */
function createMultiSessionEnv() {
  const modulePath = join(__dirname, '..', 'terminal.js');
  delete require.cache[require.resolve(modulePath)];

  const wsInstances = [];   // all WS objects created, in order
  const termInstances = []; // all Terminal objects created, in order

  class MockWS {
    constructor(url, protocols) {
      this.url = url;
      this.protocols = protocols;
      this.readyState = 1; // OPEN
      this.binaryType = '';
      this._handlers = {};
      this.closeCalled = false;
      this.sentMessages = [];
      wsInstances.push(this);
    }
    addEventListener(event, fn) { this._handlers[event] = fn; }
    fire(event, arg) { if (this._handlers[event]) this._handlers[event](arg); }
    close() { this.closeCalled = true; }
    send(data) { this.sentMessages.push(data); }
  }
  MockWS.OPEN = 1;
  MockWS.CONNECTING = 0;

  function makeMockTerm() {
    const t = {
      cols: 80, rows: 24,
      open: () => {},
      onData: () => {},
      onResize: () => {},
      loadAddon: () => {},
      dispose: () => {},
      focus: () => {},
      attachCustomKeyEventHandler: () => {},
      getSelection: () => '',
      onSelectionChange: () => {},
      parser: { registerOscHandler: () => {} },
      writeMessages: [],
    };
    t.write = (data) => t.writeMessages.push(data);
    termInstances.push(t);
    return t;
  }

  let capturedReconnectFn = null;
  const origSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, _ms) => { capturedReconnectFn = fn; return 0; };
  globalThis.WebSocket = MockWS;
  globalThis.location = { protocol: 'http:', host: 'localhost' };
  globalThis.document = {
    getElementById: (id) => {
      if (id === 'terminal-container') return makeContainerStub();
      if (id === 'reconnect-overlay') return { classList: { add: () => {}, remove: () => {} } };
      return null;
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {},
    createElement: () => ({ style: {}, classList: { add: () => {}, remove: () => {} } }),
  };
  globalThis.window = {
    addEventListener: () => {},
    location: { href: '' },
    innerWidth: 1024,
    Terminal: function() { return makeMockTerm(); },
    FitAddon: { FitAddon: function() { return { fit: () => {} }; } },
    _openTerminal: undefined,
    _closeTerminal: undefined,
  };

  require(modulePath);
  globalThis.setTimeout = origSetTimeout;

  const env = {
    get wsInstances() { return wsInstances; },
    get termInstances() { return termInstances; },
    get capturedReconnectFn() { return capturedReconnectFn; },

    /** Call fn() with setTimeout mocked so reconnect timers are captured but not auto-run. */
    withTimeout(fn) {
      const orig = globalThis.setTimeout;
      globalThis.setTimeout = (cb, _ms) => { capturedReconnectFn = cb; return 0; };
      fn();
      globalThis.setTimeout = orig;
    },

    openTerminal(name) { env.withTimeout(() => globalThis.window._openTerminal(name)); },
    closeTerminal() { globalThis.window._closeTerminal(); },

    /** Fire the pending reconnect callback (if any), capturing any new reconnect it schedules. */
    fireReconnect() {
      if (!capturedReconnectFn) return;
      const fn = capturedReconnectFn;
      capturedReconnectFn = null;
      env.withTimeout(() => fn());
    },
  };

  return env;
}

// ─── Bug-fix regression tests ─────────────────────────────────────────────────
// Bug 1 — double keystrokes on switch-away-and-back
// Bug 2 — "Still in CONNECTING state" crash loop

test('openTerminal closes previous WebSocket before opening new connection (bug: stale WS double output)', () => {
  const env = createMultiSessionEnv();

  env.openTerminal('session-a');
  assert.strictEqual(env.wsInstances.length, 1, 'First openTerminal should create exactly 1 WS');
  const ws1 = env.wsInstances[0];

  env.openTerminal('session-b');

  // Bug 1: without the fix, ws1.close() is never called — the old socket stays alive and
  // both WS1 and WS2 write to the same xterm terminal, producing doubled keystrokes.
  assert.ok(ws1.closeCalled,
    'Bug 1: openTerminal must call close() on the previous WebSocket to prevent stale writes');
  assert.strictEqual(env.wsInstances.length, 2, 'Second openTerminal should have created a second WS');
});

test('stale open handler is a no-op after session switch (bug: crash loop)', () => {
  const env = createMultiSessionEnv();

  env.openTerminal('session-a');
  const ws1 = env.wsInstances[0];
  // Capture WS1's open handler before the switch displaces it
  const openHandler1 = ws1._handlers['open'];
  assert.ok(openHandler1, 'WS1 must have had an open handler registered');

  env.openTerminal('session-b');
  const ws2 = env.wsInstances[1];

  // Simulate WS1's open event arriving late (browser timing — arrives after WS2 is live).
  // Bug 2: without the stale guard, the handler does _ws.send() where _ws is now WS2
  // (which is CONNECTING) → WebSocket error → WS2 close → reconnect → infinite loop.
  if (openHandler1) openHandler1();

  assert.strictEqual(ws2.sentMessages.length, 0,
    'Bug 2: stale open handler for WS1 must not send auth/resize on the new WS2');
});

test('stale close handler does not trigger reconnect after session switch (bug: crash loop)', () => {
  const env = createMultiSessionEnv();

  env.openTerminal('session-a');
  const ws1 = env.wsInstances[0];
  const closeHandler1 = ws1._handlers['close'];
  assert.ok(closeHandler1, 'WS1 must have had a close handler registered');

  env.openTerminal('session-b');

  // After the switch: _ws = WS2, _currentSession = 'session-b'
  // Simulate WS1's close event arriving late (server finishes closing the old socket).
  let reconnectScheduled = false;
  const origSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (_fn, _ms) => { reconnectScheduled = true; return 0; };

  if (closeHandler1) closeHandler1();

  globalThis.setTimeout = origSetTimeout;

  // Bug 2: without stale guard, !_currentSession is false ('session-b' is set), so the
  // handler schedules connect() — a fresh WS replaces _ws while WS2 is CONNECTING → loop.
  // With stale guard: ws1 !== _ws (WS2) → return early → no reconnect.
  assert.ok(!reconnectScheduled,
    'Bug 2: stale close handler for WS1 must not schedule a reconnect after switching sessions');
});

// ─── ttyd protocol tests ──────────────────────────────────────────────────────
// ttyd 1.7.7 requires:
//   1. WebSocket subprotocol 'tty' — without it ttyd never starts the PTY
//   2. First message on open: TEXT frame '{"AuthToken":""}'
//   3. Second message on open: BINARY frame [0x31] + UTF-8({"columns":N,"rows":M})
//   4. Input keystrokes: BINARY [0x30] + UTF-8(keystroke)
//   5. Resize: BINARY [0x31] + UTF-8({"columns":N,"rows":M})
//   6. Received frames: 1-byte type prefix — 0x30=output (write to xterm), 0x31/0x32=ignore

test('connectWebSocket uses tty subprotocol', () => {
  const t = loadTerminal();

  const orig = globalThis.setTimeout;
  globalThis.setTimeout = (_fn, _ms) => 0;

  t.openTerminal('test-session');

  globalThis.setTimeout = orig;

  assert.deepStrictEqual(
    t.capturedWsProtocols,
    ['tty'],
    "WebSocket must be constructed with ['tty'] subprotocol — without it ttyd never starts the PTY",
  );
});

test('connectWebSocket sends text auth init as first message on open', () => {
  const t = loadTerminal();

  const orig = globalThis.setTimeout;
  globalThis.setTimeout = (_fn, _ms) => 0;

  t.openTerminal('test-session');
  t.fireOpen();

  globalThis.setTimeout = orig;

  assert.ok(t.sentMessages.length >= 1, 'should have sent at least one message on open');

  const firstMsg = t.sentMessages[0];
  assert.strictEqual(typeof firstMsg, 'string',
    `first message must be a text string (auth frame), got ${Object.prototype.toString.call(firstMsg)}`);

  const parsed = JSON.parse(firstMsg);
  assert.strictEqual(parsed.AuthToken, '', 'AuthToken must be empty string');
  assert.ok(!('columns' in parsed), 'auth-only TEXT frame should NOT contain columns');
  assert.ok(!('rows' in parsed), 'auth-only TEXT frame should NOT contain rows');
});

test('connectWebSocket sends binary resize with 0x31 prefix as second message on open', () => {
  const t = loadTerminal();

  const orig = globalThis.setTimeout;
  globalThis.setTimeout = (_fn, _ms) => 0;

  t.openTerminal('test-session');
  t.fireOpen();

  globalThis.setTimeout = orig;

  assert.ok(t.sentMessages.length >= 2, 'should have sent at least two messages on open (auth + resize)');

  const resizeMsg = t.sentMessages[1];
  assert.ok(resizeMsg instanceof Uint8Array,
    `resize message must be binary Uint8Array, got ${Object.prototype.toString.call(resizeMsg)}`);
  assert.strictEqual(resizeMsg[0], 0x31, 'first byte of resize message must be 0x31 (resize type)');

  const payload = JSON.parse(Buffer.from(resizeMsg.slice(1)).toString('utf-8'));
  assert.ok('columns' in payload, 'resize payload must contain columns');
  assert.ok('rows' in payload, 'resize payload must contain rows');
  assert.ok(typeof payload.columns === 'number' && payload.columns > 0,
    `columns must be a positive number, got ${payload.columns}`);
  assert.ok(typeof payload.rows === 'number' && payload.rows > 0,
    `rows must be a positive number, got ${payload.rows}`);
});

test('onData sends input with 0x30 type prefix as binary frame', () => {
  const t = loadTerminal();

  const orig = globalThis.setTimeout;
  globalThis.setTimeout = (_fn, _ms) => 0;

  t.openTerminal('test-session');
  t.fireOpen();

  const initCount = t.sentMessages.length;

  assert.ok(t.capturedOnDataFn, 'onData callback must have been registered');
  t.capturedOnDataFn('a');

  globalThis.setTimeout = orig;

  assert.strictEqual(t.sentMessages.length, initCount + 1, 'onData should send exactly one message');

  const msg = t.sentMessages[initCount];
  assert.ok(msg instanceof Uint8Array, 'keystroke message must be binary Uint8Array');
  assert.strictEqual(msg[0], 0x30, 'first byte of input message must be 0x30 (input type)');

  const text = Buffer.from(msg.slice(1)).toString('utf-8');
  assert.strictEqual(text, 'a', 'payload after type byte must be the keystroke string');
});

test('onResize sends resize with 0x31 type prefix as binary frame', () => {
  const t = loadTerminal();

  const orig = globalThis.setTimeout;
  globalThis.setTimeout = (_fn, _ms) => 0;

  t.openTerminal('test-session');
  t.fireOpen();

  const initCount = t.sentMessages.length;

  assert.ok(t.capturedOnResizeFn, 'onResize callback must have been registered');
  t.capturedOnResizeFn({ cols: 100, rows: 30 });

  globalThis.setTimeout = orig;

  assert.strictEqual(t.sentMessages.length, initCount + 1, 'onResize should send exactly one message');

  const msg = t.sentMessages[initCount];
  assert.ok(msg instanceof Uint8Array, 'resize message must be binary Uint8Array');
  assert.strictEqual(msg[0], 0x31, 'first byte of resize message must be 0x31 (resize type)');

  const payload = JSON.parse(Buffer.from(msg.slice(1)).toString('utf-8'));
  assert.strictEqual(payload.columns, 100, 'columns must match the resize event cols');
  assert.strictEqual(payload.rows, 30, 'rows must match the resize event rows');
});

test('message handler strips type byte and writes output for type 0x30', () => {
  const t = loadTerminal();

  const orig = globalThis.setTimeout;
  globalThis.setTimeout = (_fn, _ms) => 0;

  t.openTerminal('test-session');

  globalThis.setTimeout = orig;

  // Simulate receiving a terminal output frame: [0x30] + UTF-8('hello')
  const encoder = new TextEncoder();
  const hello = encoder.encode('hello');
  const msg = new Uint8Array(1 + hello.length);
  msg[0] = 0x30;
  msg.set(hello, 1);

  t.fireMessage(msg.buffer); // Pass as ArrayBuffer

  assert.strictEqual(t.termWriteMessages.length, 1, 'term.write should be called exactly once');

  const written = t.termWriteMessages[0];
  // After the UTF-8 fix: payload is decoded via TextDecoder before write(),
  // so xterm.js receives a string (not raw Uint8Array).
  // xterm.js write(Uint8Array) treated each byte as Latin-1 — TextDecoder fixes this.
  assert.strictEqual(typeof written, 'string',
    'data written to xterm must be a decoded string (TextDecoder fix for Latin-1 garbling)');
  assert.strictEqual(written, 'hello',
    'decoded output must match the original ASCII payload');
});

test('message handler ignores title type (0x31) — does not call term.write', () => {
  const t = loadTerminal();

  const orig = globalThis.setTimeout;
  globalThis.setTimeout = (_fn, _ms) => 0;

  t.openTerminal('test-session');

  globalThis.setTimeout = orig;

  const encoder = new TextEncoder();
  const title = encoder.encode('my session title');
  const msg = new Uint8Array(1 + title.length);
  msg[0] = 0x31;
  msg.set(title, 1);

  t.fireMessage(msg.buffer);

  assert.strictEqual(t.termWriteMessages.length, 0,
    'term.write must NOT be called for type 0x31 (window title)');
});

test('message handler ignores prefs type (0x32) — does not call term.write', () => {
  const t = loadTerminal();

  const orig = globalThis.setTimeout;
  globalThis.setTimeout = (_fn, _ms) => 0;

  t.openTerminal('test-session');

  globalThis.setTimeout = orig;

  const encoder = new TextEncoder();
  const prefs = encoder.encode('{}');
  const msg = new Uint8Array(1 + prefs.length);
  msg[0] = 0x32;
  msg.set(prefs, 1);

  t.fireMessage(msg.buffer);

  assert.strictEqual(t.termWriteMessages.length, 0,
    'term.write must NOT be called for type 0x32 (preferences)');
});

test('connectWebSocket URL uses /terminal/ws path', () => {
  const t = loadTerminal();

  const orig = globalThis.setTimeout;
  globalThis.setTimeout = (_fn, _ms) => 0;

  t.openTerminal('my-session', '', 14, 'lease-for-my-session');

  globalThis.setTimeout = orig;

  assert.ok(t.capturedWsUrl, 'WebSocket URL should have been captured');
  assert.ok(
    t.capturedWsUrl.startsWith('ws://localhost/terminal/ws?'),
    `WebSocket must use /terminal/ws, got: ${t.capturedWsUrl}`,
  );
  assert.match(t.capturedWsUrl, /expected_session=my-session/);
  assert.match(t.capturedWsUrl, /connection_id=lease-for-my-session/);
});

test('initVisualViewport registers resize handler on window.visualViewport when present', () => {
  // RED test: stub does nothing; real impl must call addEventListener('resize', fn)
  const t = loadTerminal();

  // Collect every registration: the handler is bound to BOTH resize and scroll
  // (contract #7), so latching only the last event name would assert the wrong
  // thing. The scroll binding is pinned separately below.
  const addedEvents = [];
  globalThis.window.visualViewport = {
    addEventListener: (event, _fn) => { addedEvents.push(event); },
    removeEventListener: (_event, _fn) => {},
  };

  const orig = globalThis.setTimeout;
  globalThis.setTimeout = (fn, _ms) => 0;

  t.openTerminal('test-session');

  globalThis.setTimeout = orig;
  delete globalThis.window.visualViewport;

  assert.ok(addedEvents.includes('resize'),
    '_vpHandler should be registered as a resize listener on window.visualViewport');
});

test('terminal is auto-focused when WebSocket opens', () => {
  const t = loadTerminal();

  const orig = globalThis.setTimeout;
  globalThis.setTimeout = (_fn, _ms) => 0;

  t.openTerminal('test-session');
  t.fireOpen();

  globalThis.setTimeout = orig;

  assert.strictEqual(t.focusCallCount, 1,
    '_term.focus() should be called exactly once when the WebSocket open event fires');
});

// --- remoteId / federation proxy WebSocket tests ----------------------------

test('connectWebSocket uses federation proxy path when remoteId is provided', () => {
  const t = loadTerminal();

  const orig = globalThis.setTimeout;
  globalThis.setTimeout = (_fn, _ms) => 0;

  t.openTerminal('remote-session', 'fed-abc123', 14, 'remote-token');

  globalThis.setTimeout = orig;

  assert.equal(
    t.capturedWsUrl,
    'ws://localhost/federation/fed-abc123/terminal/ws?expected_session=remote-session&connection_id=remote-token',
    'Remote WS must carry the same lease as the remote /connect response',
  );
});

test('connectWebSocket uses same-origin for remote sessions (no cross-origin WS)', () => {
  const t = loadTerminal();

  const orig = globalThis.setTimeout;
  globalThis.setTimeout = (_fn, _ms) => 0;

  t.openTerminal('remote-session', 'remote-device-1');

  globalThis.setTimeout = orig;

  assert.ok(t.capturedWsUrl, 'WebSocket URL should have been captured');
  assert.ok(
    t.capturedWsUrl.startsWith('ws://localhost/'),
    `WebSocket URL for remote session must stay on same origin (ws://localhost/), got: ${t.capturedWsUrl}`,
  );
  assert.ok(
    t.capturedWsUrl.includes('/federation/remote-device-1/terminal/ws'),
    `WebSocket URL must include federation path, got: ${t.capturedWsUrl}`,
  );
});

test('connectWebSocket uses local origin when remoteId is empty string', () => {
  const t = loadTerminal();

  const orig = globalThis.setTimeout;
  globalThis.setTimeout = (_fn, _ms) => 0;

  t.openTerminal('local-session', '');

  globalThis.setTimeout = orig;

  assert.ok(t.capturedWsUrl, 'WebSocket URL should have been captured');
  assert.ok(
    t.capturedWsUrl.includes('localhost'),
    `WebSocket URL should include localhost for empty remoteId, got: ${t.capturedWsUrl}`,
  );
  assert.ok(
    !t.capturedWsUrl.includes('/federation/'),
    `WebSocket URL must NOT include /federation/ for empty remoteId, got: ${t.capturedWsUrl}`,
  );
});

test('connectWebSocket uses local origin when remoteId is undefined', () => {
  const t = loadTerminal();

  const orig = globalThis.setTimeout;
  globalThis.setTimeout = (_fn, _ms) => 0;

  t.openTerminal('local-session');

  globalThis.setTimeout = orig;

  assert.ok(t.capturedWsUrl, 'WebSocket URL should have been captured');
  assert.ok(
    t.capturedWsUrl.includes('localhost'),
    `WebSocket URL should include localhost when remoteId is undefined, got: ${t.capturedWsUrl}`,
  );
  assert.ok(
    !t.capturedWsUrl.includes('/federation/'),
    `WebSocket URL must NOT include /federation/ when remoteId is undefined, got: ${t.capturedWsUrl}`,
  );
});

// --- Android touch scroll ---------------------------------------------------

test('terminal.js Android touch scroll is UA-gated', () => {
  const source = fs.readFileSync(
    new URL('../terminal.js', import.meta.url), 'utf8'
  );
  assert.ok(source.includes('Android'), 'must UA-detect Android before adding handlers');
  assert.ok(source.includes('requestAnimationFrame'), 'must use rAF to batch scroll dispatch');
  assert.ok(source.includes('e.preventDefault'), 'touchmove must preventDefault to block outer scroll');
  assert.ok(source.includes('WheelEvent'), 'must dispatch WheelEvent to xterm viewport');
  assert.ok(source.includes('passive: false'), 'touchmove must be non-passive');
  assert.ok(!source.includes('scrollLines'), 'must NOT use scrollLines (scrolls local buffer not PTY)');
});

// --- WebSocket reconnect + ttyd respawn ---

test('terminal.js WebSocket reconnect calls /connect after 2 failed attempts', () => {
  const source = fs.readFileSync(new URL('../terminal.js', import.meta.url), 'utf8');
  assert.ok(source.includes('_reconnectAttempts'), 'must track reconnect attempts');
  assert.ok(source.includes('/api/sessions/'), 'must call connect API to respawn ttyd');
  assert.ok(source.includes('Math.pow'), 'must use exponential backoff');
});

test('terminal.js WebSocket reconnect awaits /connect before creating WS', () => {
  const source = fs.readFileSync(new URL('../terminal.js', import.meta.url), 'utf8');
  assert.ok(source.includes('_reconnectAttempts'), 'must track reconnect attempts');
  // WS creation must be extracted into a separate helper — not inlined in connect()
  assert.ok(source.includes('_connectWebSocket'), 'must extract WS creation into _connectWebSocket helper');
  // The /connect fetch must use .then() to chain WS creation — not fire-and-forget
  assert.ok(source.includes('.then('), '/connect fetch must chain via .then() before WS creation');
  // connect() must return after scheduling the fetch chain, to prevent falling through to immediate WS creation
  const connectFn = source.substring(
    source.indexOf('function connect()'),
    source.indexOf('function _connectWebSocket'),
  );
  assert.ok(connectFn.includes('return;'), 'connect() must return after fetch to prevent falling through to immediate WS creation');
});

// Reconnect regressions (#31): callbacks retained across a session switch
// must never mutate server state or resurrect an obsolete WebSocket.
test('a stale retry timer cannot reopen its previous session after a switch', () => {
  const t = loadTerminal();
  const oldTimeout = globalThis.setTimeout;
  let staleRetry = null;
  try {
    globalThis.setTimeout = (fn, ms) => {
      if (ms >= 1000 && !staleRetry) staleRetry = fn;
      return 1;
    };
    t.openTerminal('old-chat', 'dev-old');
    t.fireClose();
    assert.equal(typeof staleRetry, 'function', 'old close must schedule a retry');
    t.openTerminal('new-chat', 'dev-new');
    const count = t.wsCreateCount;
    staleRetry(); // simulate an already-queued browser timer despite clearTimeout
    assert.equal(t.wsCreateCount, count, 'stale closure must not open another socket');
    assert.match(t.capturedWsUrl, /dev-new/);
  } finally {
    globalThis.setTimeout = oldTimeout;
    t.closeTerminal();
  }
});

test('in-flight old reconnect response cannot schedule a socket for the next chat', async () => {
  const t = loadTerminal();
  const oldTimeout = globalThis.setTimeout;
  const oldFetch = globalThis.fetch;
  let completeReconnect = null;
  const calls = [];
  globalThis.fetch = (url) => {
    calls.push(url);
    return new Promise(resolve => { completeReconnect = resolve; });
  };
  try {
    globalThis.setTimeout = () => 1;
    t.openTerminal('old-chat', 'device-a');
    // Two rapid failures trigger an HTTP /connect recovery (as opposed to
    // merely reopening the WebSocket).
    let retry = null;
    globalThis.setTimeout = (fn, ms) => {
      if (ms >= 1000) retry = fn;
      return 1;
    };
    t.fireClose();
    assert.equal(typeof retry, 'function');
    retry();
    t.fireClose();
    retry();
    assert.equal(calls.length, 1);
    assert.match(calls[0], /device-a\/connect\/old-chat\?reconnect=true/);

    t.openTerminal('new-chat', 'device-b');
    const count = t.wsCreateCount;
    completeReconnect({ ok: true, status: 200 });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(t.wsCreateCount, count, 'old fetch must not create a new socket');
    assert.match(t.capturedWsUrl, /device-b/);
  } finally {
    globalThis.fetch = oldFetch;
    globalThis.setTimeout = oldTimeout;
    t.closeTerminal();
  }
});

for (const { kind, remoteId, expectedPath } of [
  {
    kind: 'local',
    remoteId: '',
    expectedPath: '/api/sessions/alpha/connect?reconnect=true&connection_id=L1%2Bstale'
  },
  {
    kind: 'federated',
    remoteId: 'device-b',
    expectedPath: '/api/federation/device-b/connect/alpha?reconnect=true&connection_id=L1%2Bstale'
  },
]) {
  test(`${kind} reconnect POST sends its original lease and stops on 409`, async () => {
    const t = loadTerminal();
    const oldTimeout = globalThis.setTimeout;
    const oldFetch = globalThis.fetch;
    const calls = [];
    let retry = null;
    try {
      globalThis.fetch = async (url) => {
        calls.push(url);
        return { ok: false, status: 409 };
      };
      globalThis.setTimeout = (fn, ms) => {
        if (ms >= 1000) retry = fn;
        return 1;
      };
      t.openTerminal('alpha', remoteId, 14, 'L1+stale');
      t.fireClose();
      assert.equal(typeof retry, 'function');
      retry(); // first reconnect is direct WebSocket recovery
      t.fireClose();
      retry(); // second reconnect is guarded POST
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      assert.deepEqual(calls, [expectedPath],
        'only the originating L1 lease may be sent, never a fresh server lease');
      assert.equal(t.wsCreateCount, 2,
        'HTTP 409 must stop further WebSocket retries');
    } finally {
      globalThis.fetch = oldFetch;
      globalThis.setTimeout = oldTimeout;
      t.closeTerminal();
    }
  });
}

test('a 409 reconnect rejection does not trigger repeated ttyd takeover', async () => {
  const t = loadTerminal();
  const oldTimeout = globalThis.setTimeout;
  const oldFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(url);
    return { ok: false, status: 409 };
  };
  try {
    let retry = null;
    globalThis.setTimeout = (fn, ms) => {
      if (ms >= 1000) retry = fn;
      return 1;
    };
    t.openTerminal('old-chat');
    t.fireClose();
    retry();
    t.fireClose();
    retry();
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(calls.length, 1);
    assert.equal(t.wsCreateCount, 2, 'CAS rejection must not create another socket');
  } finally {
    globalThis.fetch = oldFetch;
    globalThis.setTimeout = oldTimeout;
    t.closeTerminal();
  }
});

test('the terminal encodes Unicode expected session and lease in every initial handshake', () => {
  const t = loadTerminal();
  const old = globalThis.setTimeout;
  try {
    globalThis.setTimeout = () => 0;
    t.openTerminal('prøve mü', 'fed-xyz', 14, 'token+equals=');
    assert.match(t.capturedWsUrl, /expected_session=pr%C3%B8ve%20m%C3%BC/);
    assert.match(t.capturedWsUrl, /connection_id=token%2Bequals%3D/);
    assert.match(t.capturedWsUrl, /\/federation\/fed-xyz\/terminal\/ws\?/);
  } finally {
    globalThis.setTimeout = old;
    t.closeTerminal();
  }
});

test('4409 from an initial WebSocket attach stops retries instead of hijacking ttyd', () => {
  const t = loadTerminal();
  const old = globalThis.setTimeout;
  try {
    globalThis.setTimeout = () => 0;
    t.openTerminal('alpha', '', 14, 'stale-lease');
    const opened = t.wsCreateCount;
    t.fireClose(4409);
    t.fireReconnect();
    assert.equal(t.wsCreateCount, opened, 'stale socket may not retry');
  } finally {
    globalThis.setTimeout = old;
    t.closeTerminal();
  }
});

// --- Reconnect counter: must reset on message, not on open ---

test('terminal.js resets _reconnectAttempts on first message, not on open', () => {
  const source = fs.readFileSync(new URL('../terminal.js', import.meta.url), 'utf8');

  // Find the open handler body (between "addEventListener('open'" and its closing "})")
  const openStart = source.indexOf("addEventListener('open'");
  assert.ok(openStart !== -1, "must have an open handler");
  // Find the matching closing "})" for the open handler — walk from openStart
  let depth = 0;
  let openBodyEnd = -1;
  for (let i = openStart; i < source.length - 1; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}') {
      depth--;
      if (depth === 0) { openBodyEnd = i; break; }
    }
  }
  assert.ok(openBodyEnd !== -1, "must find the end of the open handler");
  const openBody = source.substring(openStart, openBodyEnd + 1);

  // _reconnectAttempts = 0 must NOT appear in the open handler
  // (the proxy accepts before ttyd is alive, so open doesn't prove ttyd is up)
  assert.ok(
    !openBody.includes('_reconnectAttempts = 0'),
    '_reconnectAttempts must NOT be reset in the open handler — ' +
    'the proxy accepts the WS before confirming ttyd is alive; ' +
    'reset must happen on first message (proves ttyd is sending data)',
  );

  // _reconnectAttempts reset must appear in the message handler instead
  const msgStart = source.indexOf("addEventListener('message'");
  assert.ok(msgStart !== -1, "must have a message handler");
  let msgDepth = 0;
  let msgBodyEnd = -1;
  for (let i = msgStart; i < source.length - 1; i++) {
    if (source[i] === '{') msgDepth++;
    else if (source[i] === '}') {
      msgDepth--;
      if (msgDepth === 0) { msgBodyEnd = i; break; }
    }
  }
  assert.ok(msgBodyEnd !== -1, "must find the end of the message handler");
  const msgBody = source.substring(msgStart, msgBodyEnd + 1);
  assert.ok(
    msgBody.includes('_reconnectAttempts'),
    '_reconnectAttempts must be reset inside the message handler ' +
    '(first data message proves ttyd is alive and relaying)',
  );
});

// --- Clipboard integration ---

test('terminal.js has clipboard integration with Ctrl+Shift+C (copy) and native paste support', () => {
  const source = fs.readFileSync(new URL('../terminal.js', import.meta.url), 'utf8');
  assert.ok(source.includes('attachCustomKeyEventHandler'), 'must register custom key handler');
  assert.ok(source.includes('getSelection'), 'must use getSelection() for copy');
  assert.ok(source.includes('clipboard'), 'must interact with clipboard API');
  assert.ok(source.includes('Shift'), 'must use Shift modifier to avoid conflict with terminal Ctrl+C/V');
  assert.ok(source.includes('_copyToClipboard') || source.includes('writeText'), 'must have copy mechanism');
});

// --- Issue 4: setTerminalFontSize ---

test('terminal.js exposes window._setTerminalFontSize function', () => {
  const source = fs.readFileSync(new URL('../terminal.js', import.meta.url), 'utf8');
  assert.ok(
    source.includes('window._setTerminalFontSize'),
    'terminal.js must expose window._setTerminalFontSize for live font size updates'
  );
});

test('_setTerminalFontSize sets _term.options.fontSize and calls _fitAddon.fit()', () => {
  const source = fs.readFileSync(new URL('../terminal.js', import.meta.url), 'utf8');
  // The function body must update _term.options.fontSize
  assert.ok(
    source.includes('_term.options.fontSize = size'),
    '_setTerminalFontSize must assign _term.options.fontSize = size'
  );
  // And call _fitAddon.fit()
  assert.ok(
    source.includes('_fitAddon.fit()'),
    '_setTerminalFontSize must call _fitAddon.fit() to reflow the terminal'
  );
});

// --- Clipboard Issue 1: auto-copy mouse selection via onSelectionChange ---

test('terminal.js auto-copies mouse selection to clipboard via onSelectionChange', () => {
  const source = fs.readFileSync(new URL('../terminal.js', import.meta.url), 'utf8');
  assert.ok(
    source.includes('onSelectionChange'),
    'must register onSelectionChange handler to auto-copy mouse selection to clipboard',
  );
});

// --- Clipboard Issue 2: OSC 52 handler bridges tmux clipboard to browser ---

test('terminal.js registers OSC 52 handler for tmux clipboard bridge', () => {
  const source = fs.readFileSync(new URL('../terminal.js', import.meta.url), 'utf8');
  assert.ok(
    source.includes('registerOscHandler'),
    'must call parser.registerOscHandler to intercept tmux OSC 52 clipboard sequences',
  );
  assert.ok(
    source.includes('atob'),
    'must decode base64 OSC 52 clipboard payload with atob()',
  );
});

// Actual OSC 52 integration: execute the registered parser callback, not just
// inspect source for atob/registerOscHandler tokens (regression #30).
test('OSC 52 copies UTF-8 text exactly, including box drawings, CJK and emoji', () => {
  const t = loadTerminal();
  const copied = [];
  const oldClipboard = globalThis.navigator && globalThis.navigator.clipboard;
  const oldTimeout = globalThis.setTimeout;
  globalThis.navigator.clipboard = { writeText: (value) => {
    copied.push(value);
    return Promise.resolve();
  } };
  try {
    globalThis.setTimeout = () => 1; // suppress unrelated initial-fit timers
    t.openTerminal('unicode-copy');
    assert.equal(typeof t.osc52Handler, 'function');
    const unicode = '┌─┬─┐ │✓│…│ └─┴─┘ é “quotes” 日本語 😀';
    assert.equal(t.osc52Handler('c;' + Buffer.from(unicode, 'utf8').toString('base64')), true);
    assert.deepEqual(copied, [unicode], 'copy must contain Unicode code points, not UTF-8 byte-valued characters');
    assert.doesNotMatch(copied[0], /[\u0080-\u009f]/, 'UTF-8 mojibake must not introduce C1 controls');
    assert.equal(t.osc52Handler('c;' + Buffer.from('ASCII only', 'utf8').toString('base64')), true);
    assert.equal(copied[1], 'ASCII only');
  } finally {
    globalThis.setTimeout = oldTimeout;
    if (oldClipboard === undefined) delete globalThis.navigator.clipboard;
    else globalThis.navigator.clipboard = oldClipboard;
    t.closeTerminal();
  }
});

test('OSC 52 ignores clipboard queries, empty and malformed payloads without overwriting', () => {
  const t = loadTerminal();
  const copied = [];
  const oldClipboard = globalThis.navigator && globalThis.navigator.clipboard;
  const oldTimeout = globalThis.setTimeout;
  globalThis.navigator.clipboard = { writeText: (value) => {
    copied.push(value);
    return Promise.resolve();
  } };
  try {
    globalThis.setTimeout = () => 1;
    t.openTerminal('unicode-copy');
    for (const payload of ['c;?', 'c;', 'c;not@base64!', 'c;//8=']) {
      assert.equal(t.osc52Handler(payload), true);
    }
    assert.deepEqual(copied, [], 'no clipboard write for a query, empty or malformed UTF-8');
  } finally {
    globalThis.setTimeout = oldTimeout;
    if (oldClipboard === undefined) delete globalThis.navigator.clipboard;
    else globalThis.navigator.clipboard = oldClipboard;
    t.closeTerminal();
  }
});

// --- Emoji cell widths (Unicode 11 width table) ---
// xterm.js 5.3's built-in Unicode 6 table gives emoji ONE cell; tmux (glibc wcwidth)
// and Claude Code (string-width) give them TWO, so every emoji in a table row pulled
// the rest of the row one column left. These run the REAL vendored addon.

test('openTerminal activates the Unicode 11 width table before any output is written', () => {
  const t = loadTerminal({ unicode11: 'real' });
  const oldTimeout = globalThis.setTimeout;
  try {
    globalThis.setTimeout = () => 1;
    t.openTerminal('emoji-widths');
    assert.equal(t.unicodeActiveVersion, '11', 'emoji must be measured with the Unicode 11 table');
    assert.equal(t.writesBeforeUnicodeActivation, 0, 'widths must be set before the first write');
    const Unicode11Addon = globalThis.window.Unicode11Addon.Unicode11Addon;
    assert.ok(t.loadedAddons.some((a) => a instanceof Unicode11Addon), 'the vendored addon must be loaded');
  } finally {
    globalThis.setTimeout = oldTimeout;
    t.closeTerminal();
  }
});

test('Unicode 11 table counts table emoji as two cells and box drawing as one', () => {
  const t = loadTerminal({ unicode11: 'real' });
  const oldTimeout = globalThis.setTimeout;
  try {
    globalThis.setTimeout = () => 1;
    t.openTerminal('emoji-widths');
    const p = t.unicodeProvider('11');
    const width = (s) => [...s].reduce((n, ch) => n + p.wcwidth(ch.codePointAt(0)), 0);
    for (const ch of [...'✅❌💡⬜📌🔍📊📝💾🧹📡😀日']) {
      assert.equal(p.wcwidth(ch.codePointAt(0)), 2, `${ch} must be two cells`);
    }
    for (const ch of [...'─│┌┬┐├┼┤└┴┘●❯⏺é']) {
      assert.equal(p.wcwidth(ch.codePointAt(0)), 1, `${ch} must be one cell`);
    }
    // A Claude Code table row and its separator, padded for two-cell emoji, must
    // measure the same; under the v6 table the row came out two columns short.
    const sep = '├────────────┼────────────────────────┼─────────────────┤';
    const row = '│ 8:56       │ 📡 Disk monitoring     │ ✅ Done         │';
    assert.equal(width(row), width(sep));
  } finally {
    globalThis.setTimeout = oldTimeout;
    t.closeTerminal();
  }
});

test('openTerminal still opens with the default widths when the Unicode 11 addon is absent or fails', () => {
  for (const mode of [undefined, 'broken']) {
    const t = loadTerminal({ unicode11: mode });
    const oldTimeout = globalThis.setTimeout;
    const oldWarn = console.warn;
    console.warn = () => {};
    try {
      globalThis.setTimeout = () => 1;
      assert.doesNotThrow(() => t.openTerminal('emoji-widths'), `mode=${mode}`);
      assert.equal(t.unicodeActiveVersion, '6', `mode=${mode}: falls back to the built-in table`);
    } finally {
      console.warn = oldWarn;
      globalThis.setTimeout = oldTimeout;
      t.closeTerminal();
    }
  }
});

// --- Clickable URLs via xterm-addon-web-links ---

test('terminal.js loads xterm-addon-web-links for clickable URLs', () => {
  const source = fs.readFileSync(new URL('../terminal.js', import.meta.url), 'utf8');
  assert.ok(source.includes('WebLinksAddon'), 'must reference WebLinksAddon');
  assert.ok(
    source.includes('ctrlKey') || source.includes('metaKey'),
    'must check modifier key for link clicks',
  );
  assert.ok(source.includes('window.open'), 'must open URLs in new tab');
});

// --- Search addon (xterm-addon-search) ---

test('terminal.js loads xterm-addon-search', () => {
  const source = fs.readFileSync(new URL('../terminal.js', import.meta.url), 'utf8');
  assert.ok(source.includes('SearchAddon'), 'must reference SearchAddon');
  assert.ok(source.includes('findNext') || source.includes('findPrevious'), 'must have search functions');
});

test('terminal.js has Ctrl+F search shortcut', () => {
  const source = fs.readFileSync(new URL('../terminal.js', import.meta.url), 'utf8');
  assert.ok(source.includes('_openSearch'), 'must have search open function');
  assert.ok(source.includes('_closeSearch'), 'must have search close function');
});

// --- Image addon (xterm-addon-image) ---

test('terminal.js loads xterm-addon-image for inline graphics', () => {
  const source = fs.readFileSync(new URL('../terminal.js', import.meta.url), 'utf8');
  assert.ok(source.includes('ImageAddon'), 'must reference ImageAddon');
});

// --- Paste: Ctrl+V defers to native browser paste; no clipboard read in keydown ---

test('terminal.js Ctrl+V branch returns false WITHOUT reading the clipboard (native paste, no double-paste)', () => {
  // COE review: every custom paste handler that READ the clipboard caused either
  // double-paste or encoding issues. The fix: the Ctrl+V branch only returns false
  // (skips xterm's 0x16 translation + event cancel) and must NOT call the clipboard
  // API or preventDefault — the browser's native paste event then fires on xterm's
  // hidden textarea and xterm pastes it via its normal bracketed-paste path.
  // Ctrl+Shift+V (Linux) and Cmd+V (macOS) already work natively and stay untouched.
  const source = fs.readFileSync(new URL('../terminal.js', import.meta.url), 'utf8');
  const handlerStart = source.indexOf('attachCustomKeyEventHandler');
  const handlerEnd = source.indexOf('onSelectionChange', handlerStart);
  const handlerBlock = source.substring(handlerStart, handlerEnd);

  // Ctrl+V must be intercepted (so xterm doesn't swallow it as raw 0x16/SYN)...
  const vBranch = handlerBlock.match(/if \(e\.ctrlKey && !e\.shiftKey[^)]*\(e\.key === 'v'[^{]*\{([^}]*)\}/);
  assert.ok(vBranch, 'must have a Ctrl+V (no shift) branch in the custom key handler');
  // ...but the branch must ONLY return false — no clipboard read, no preventDefault
  assert.ok(!vBranch[1].includes('clipboard') && !vBranch[1].includes('_pasteFromClipboard'),
    'Ctrl+V branch must NOT read the clipboard — native paste event handles it (double-paste otherwise)');
  assert.ok(!vBranch[1].includes('preventDefault'),
    'Ctrl+V branch must NOT preventDefault — that would suppress the native paste event');
  assert.ok(vBranch[1].includes('return false'),
    'Ctrl+V branch must return false so xterm skips its 0x16 keydown translation');

  // Ctrl+Shift+V must NOT be intercepted — every V-key check excludes shift
  assert.ok(!/e\.ctrlKey && e\.shiftKey[^)]*Key[Vv]/.test(handlerBlock) &&
            !/e\.ctrlKey && e\.shiftKey[^)]*'[Vv]'/.test(handlerBlock),
    'must NOT intercept Ctrl+Shift+V — xterm.js handles paste natively via browser events');
});

// --- Right-click: copy when selection is active, paste otherwise ---

test('terminal.js right-click pastes from the browser clipboard when nothing is selected', () => {
  const source = fs.readFileSync(new URL('../terminal.js', import.meta.url), 'utf8');
  assert.ok(source.includes('_pasteFromClipboard'),
    'must define _pasteFromClipboard for the right-click path');
  assert.ok(source.includes('navigator.clipboard.readText'),
    '_pasteFromClipboard must use navigator.clipboard.readText (no native paste event on right-click)');
  assert.ok(source.includes('attempt.term.paste('),
    'must paste via the captured terminal\'s paste() so multi-line pastes use bracketed paste');
  const blockStart = source.indexOf('initRightClickCopyPaste');
  assert.ok(blockStart !== -1, 'must define initRightClickCopyPaste');
  const block = source.substring(blockStart, source.indexOf('})();', blockStart));
  assert.ok(block.includes('_pasteFromClipboard(e)'),
    'plain right-click with no selection must paste the clipboard');
  assert.ok(block.includes('e.shiftKey || e.ctrlKey'),
    'modified right-clicks must still open the browser context menu');
});

test('terminal.js right-click with an active selection copies and does NOT paste on the same click', () => {
  // Bug: select-then-right-click is a COPY gesture, but the event order is
  // mousedown → (xterm clears the selection) → contextmenu. Checking
  // hasSelection() inside contextmenu sees false and pastes — so the same
  // right-click both copied (auto-copy on select) and pasted. The selection
  // state must be sampled in a CAPTURE-phase mousedown handler (before xterm's
  // mouse handling), and contextmenu must consume that flag and return
  // without pasting.
  const source = fs.readFileSync(new URL('../terminal.js', import.meta.url), 'utf8');
  const blockStart = source.indexOf('initRightClickCopyPaste');
  assert.ok(blockStart !== -1, 'must define initRightClickCopyPaste');
  const block = source.substring(blockStart, source.indexOf('})();', blockStart));

  // mousedown sampling, right button only, capture phase
  const mdStart = block.indexOf("addEventListener('mousedown'");
  assert.ok(mdStart !== -1, 'must register a mousedown listener to sample selection state');
  const mdBlock = block.substring(mdStart, block.indexOf("addEventListener('contextmenu'", mdStart));
  assert.ok(mdBlock.includes('e.button !== 2'), 'mousedown sampling must apply to the right button only');
  assert.ok(mdBlock.includes('hasSelection()'), 'must sample _term.hasSelection() at mousedown time');
  assert.ok(mdBlock.includes('_copyToClipboard'), 'must copy the selection at mousedown while it still exists');
  assert.ok(/\},\s*true\);/.test(mdBlock), 'mousedown listener must use capture phase (ahead of xterm)');

  // contextmenu consumes the flag and returns before pasting
  const ctxStart = block.indexOf("addEventListener('contextmenu'");
  const ctxBlock = block.substring(ctxStart);
  const flagIdx = ctxBlock.indexOf('hadSelectionOnRightDown');
  assert.ok(flagIdx !== -1, 'contextmenu must check the mousedown-sampled flag');
  const guardBlock = ctxBlock.substring(flagIdx, ctxBlock.indexOf('_pasteFromClipboard(e)'));
  assert.ok(guardBlock.includes('return'),
    'selection branch must return before the paste call — copy and paste must never both fire');
});

test('terminal.js right-click handlers are attached once at module level (no stacking on reopen)', () => {
  // The terminal container is static and openTerminal() re-runs on every
  // session switch. Handlers registered inside openTerminal stacked — one
  // right-click pasted once per session ever opened. The copy-or-paste
  // listeners must live in the module-level attach-once IIFE (same pattern
  // as initMobileTerminalScroll), NOT inside openTerminal.
  const source = fs.readFileSync(new URL('../terminal.js', import.meta.url), 'utf8');
  assert.ok(source.includes('(function initRightClickCopyPaste()'),
    'right-click handlers must be wrapped in a module-level IIFE');
  const openStart = source.indexOf('function openTerminal');
  const openEnd = source.indexOf('function closeTerminal', openStart);
  const openBlock = source.substring(openStart, openEnd);
  assert.ok(!openBlock.includes("addEventListener('contextmenu'"),
    'openTerminal must NOT register contextmenu handlers (they would stack across reopens)');
});

test('terminal.js right-click treats a selection live at EITHER mousedown OR contextmenu as copy-only', () => {
  // Hardening for the residual copy-AND-paste race: the capture-phase mousedown
  // sample can read false (stale flag when contextmenu fires without a button-2
  // mousedown, or cross-client selection desync) while a selection is in fact
  // live. contextmenu must therefore OR the sampled flag with a fresh
  // hasSelection() check and copy-only in that case — never fall through to paste.
  const source = fs.readFileSync(new URL('../terminal.js', import.meta.url), 'utf8');
  const blockStart = source.indexOf('initRightClickCopyPaste');
  const block = source.substring(blockStart, source.indexOf('})();', blockStart));
  const ctxStart = block.indexOf("addEventListener('contextmenu'");
  const ctxBlock = block.substring(ctxStart);
  // The copy-vs-paste decision must combine the sampled flag with a live re-check.
  assert.ok(/hadSelectionOnRightDown\s*\|\|\s*_term\.hasSelection\(\)/.test(ctxBlock),
    'contextmenu must gate on hadSelectionOnRightDown || _term.hasSelection() (close the desync race)');
  // The selection branch must still return before the paste call.
  const decisionIdx = ctxBlock.indexOf('hadSelectionOnRightDown');
  const guardBlock = ctxBlock.substring(decisionIdx, ctxBlock.indexOf('_pasteFromClipboard(e)'));
  assert.ok(guardBlock.includes('return'),
    'copy branch must return before _pasteFromClipboard() — copy and paste must never both fire');
});

// --- Deliberate selection: a plain focus-click must not start a selection ---

test('terminal.js gates text selection behind a drag threshold (focus-click never selects)', () => {
  // A click made only to regain OS/browser focus must NOT enter selection mode.
  // initDeliberateSelection suppresses xterm's selection-extending mousemove (in
  // capture phase) until the pointer drags past a small threshold, so a click
  // without a drag stays a pure focus click.
  const source = fs.readFileSync(new URL('../terminal.js', import.meta.url), 'utf8');
  assert.ok(source.includes('(function initDeliberateSelection()'),
    'must define a module-level initDeliberateSelection IIFE');
  const start = source.indexOf('initDeliberateSelection');
  const block = source.substring(start, source.indexOf('})();', start));
  assert.ok(block.includes('e.button !== 0'), 'must apply to the left button only');
  assert.ok(block.includes('e.detail !== 1'), 'must leave double/triple-click word/line selection alone');
  assert.ok(block.includes('mouseTrackingMode'), 'must not interfere when a TUI has mouse tracking on');
  assert.ok(block.includes('stopImmediatePropagation'),
    'must suppress xterm selection-extending mousemove below the threshold');
  assert.ok(/addEventListener\('mousemove'[^)]*,\s*true\)/.test(block),
    'the move suppressor must be registered in capture phase (ahead of xterm)');
  assert.ok(block.includes('clearSelection') && block.includes('_term.focus()'),
    'a focus-only click must clear any stray selection and refocus the terminal');
});

test('terminal.js kills a zombie xterm selection drag on a buttonless mousemove (focus-independent)', () => {
  // Root cause: xterm 5.3.0 extends a selection from its anchor on every mousemove
  // with NO button-state check, and only tears the drag down on mouseup. If that
  // mouseup is lost (released outside the window / blurred mid-drag), returning the
  // pointer extends a huge selection from the stale anchor before any click. Fix:
  // an always-on capture-phase document mousemove that, when e.buttons === 0 and a
  // drag may be open, kills it (clearSelection = full teardown of anchor+listeners)
  // BEFORE xterm's bubble-phase move can extend it. A real mouseup clears the latch.
  const source = fs.readFileSync(new URL('../terminal.js', import.meta.url), 'utf8');
  const start = source.indexOf('initDeliberateSelection');
  const block = source.substring(start, source.indexOf('})();', start));
  // A latch tracks whether a drag may be open.
  assert.ok(block.includes('dragMaybeActive'), 'must track whether an xterm drag may be open');
  // The latch is set on a left mousedown and cleared by any real mouseup.
  assert.ok(/dragMaybeActive = true/.test(block), 'a qualifying left mousedown must arm the drag latch');
  assert.ok(/addEventListener\('mouseup', function \(\) \{ dragMaybeActive = false; \}, true\)/.test(block),
    'any real mouseup must clear the drag latch (capture phase)');
  // The guard keys off the PHYSICAL button state (e.buttons === 0), not focus.
  assert.ok(/e\.buttons !== 0 \|\| !dragMaybeActive \|\| inMouseTracking\(\)/.test(block),
    'the zombie-drag guard must fire only on a buttonless move with the latch set, outside mouse tracking');
  assert.ok(/addEventListener\('mousemove', function \(e\) \{[\s\S]*killDrag\(e\)[\s\S]*\}, true\)/.test(block),
    'the buttonless-move guard must run in capture phase and call killDrag');
  // killDrag suppresses the move and fully tears down the drag.
  const kdStart = block.indexOf('function killDrag');
  const kdBlock = block.substring(kdStart, block.indexOf('function onMouseMove', kdStart));
  assert.ok(kdBlock.includes('stopImmediatePropagation'),
    'killDrag must stop the buttonless move from reaching xterm');
  assert.ok(kdBlock.includes('_term.clearSelection()'),
    'killDrag must clearSelection() — a full teardown that nulls the anchor and removes xterm listeners');
  // The fix must NOT depend on focus tracking (the prior unreliable approach).
  assert.ok(!block.includes('hasFocus'), 'must not rely on focus tracking (unreliable: focusin can precede mousedown)');
});

test('terminal.js zombie-drag killer never fires in a TUI mouse-tracking stream or while a button is held', () => {
  // A buttonless move is legitimate app input under mouse tracking, and a held
  // button (e.buttons !== 0) is a real drag — neither must trigger the killer.
  const source = fs.readFileSync(new URL('../terminal.js', import.meta.url), 'utf8');
  const start = source.indexOf('initDeliberateSelection');
  const block = source.substring(start, source.indexOf('})();', start));
  assert.ok(/e\.buttons !== 0[^\n]*return/.test(block),
    'must bail when any button is physically held (real drag)');
  assert.ok(/inMouseTracking\(\)[^\n]*return/.test(block),
    'must bail in mouse-tracking mode (buttonless moves are real app input)');
});

test('terminal.js deliberate-selection handlers are attached once at module level (no stacking)', () => {
  const source = fs.readFileSync(new URL('../terminal.js', import.meta.url), 'utf8');
  const openStart = source.indexOf('function openTerminal');
  const openEnd = source.indexOf('function closeTerminal', openStart);
  const openBlock = source.substring(openStart, openEnd);
  assert.ok(!openBlock.includes('initDeliberateSelection'),
    'openTerminal must NOT register the deliberate-selection handlers (they would stack across reopens)');
});

// --- Shift+Enter inserts a newline (LF) instead of submitting (CR) ---

test('terminal.js Shift+Enter sends LF (0x0a) so TUI apps insert a newline', () => {
  // TUI apps like Claude Code treat LF (Ctrl+J) as "insert newline" vs CR "submit".
  // xterm.js sends CR for Enter regardless of shift, so Shift+Enter must be
  // intercepted and sent as '\n' over the WebSocket (ttyd input frame 0x30).
  const source = fs.readFileSync(new URL('../terminal.js', import.meta.url), 'utf8');
  const handlerStart = source.indexOf('attachCustomKeyEventHandler');
  const handlerEnd = source.indexOf('onSelectionChange', handlerStart);
  const handlerBlock = source.substring(handlerStart, handlerEnd);
  const enterBranch = handlerBlock.match(/if \(e\.shiftKey[^)]*e\.key === 'Enter'\) \{([\s\S]*?)return false;/);
  assert.ok(enterBranch, 'must have a Shift+Enter branch in the custom key handler');
  assert.ok(enterBranch[1].includes("_encodePayload(0x30, '\\n')"),
    'Shift+Enter must send LF as a ttyd input frame (0x30)');
});

// --- UTF-8 output decoding via TextDecoder ---

test('terminal.js uses TextDecoder to decode UTF-8 WebSocket output before writing to xterm', () => {
  const source = fs.readFileSync(new URL('../terminal.js', import.meta.url), 'utf8');
  assert.ok(source.includes('TextDecoder'), 'must create a TextDecoder for UTF-8 output decoding');
  // Find the message handler block for type 0x30 and verify decode() is used
  const msgIdx = source.indexOf('msgType === 0x30');
  assert.ok(msgIdx !== -1, 'must have a type 0x30 output handler');
  const writeBlock = source.substring(msgIdx, msgIdx + 200);
  assert.ok(
    writeBlock.includes('decode') || writeBlock.includes('Decoder'),
    'output handler must decode Uint8Array to string before _term.write() — ' +
    'xterm.js write(Uint8Array) treats bytes as Latin-1 not UTF-8, ' +
    'causing box-drawing chars like ─ (E2 94 80) to render as â',
  );
});

test('message handler writes decoded UTF-8 string (not raw Uint8Array) to xterm', () => {
  const t = loadTerminal();

  const orig = globalThis.setTimeout;
  globalThis.setTimeout = (_fn, _ms) => 0;

  t.openTerminal('test-session');

  globalThis.setTimeout = orig;

  // Simulate receiving a terminal output frame with a box-drawing character: ─ (U+2500)
  // UTF-8 bytes for ─: E2 94 80
  const encoder = new TextEncoder();
  const boxChar = encoder.encode('─');  // [0xE2, 0x94, 0x80]
  const msg = new Uint8Array(1 + boxChar.length);
  msg[0] = 0x30;
  msg.set(boxChar, 1);

  t.fireMessage(msg.buffer);

  assert.strictEqual(t.termWriteMessages.length, 1, 'term.write should be called exactly once');

  const written = t.termWriteMessages[0];
  assert.strictEqual(typeof written, 'string',
    'data written to xterm must be a decoded string, not a Uint8Array — ' +
    'xterm.js write(Uint8Array) interprets bytes as Latin-1 causing garbled box-drawing chars');
  assert.strictEqual(written, '─',
    'decoded output must be the original Unicode character ─, not garbled â bytes');
});

// --- Characters split across WebSocket messages (#41) ---
// ttyd frames output at arbitrary byte boundaries. Decoding each message on its own
// turned a split character into 2–3 U+FFFD (each a full column), shifting the rest of
// the line right of where tmux thinks it is and leaving stray border fragments behind.

function outputFrame(bytes) {
  const msg = new Uint8Array(1 + bytes.length);
  msg[0] = 0x30;
  msg.set(bytes, 1);
  return msg.buffer;
}

function openForOutput(t, name) {
  const orig = globalThis.setTimeout;
  globalThis.setTimeout = () => 0;
  try { t.openTerminal(name); } finally { globalThis.setTimeout = orig; }
}

test('a character split across output messages is written intact, never as U+FFFD (#41)', () => {
  const cases = [
    ['─', [1]],          // E2 | 94 80  → was ���
    ['─', [2]],          // E2 94 | 80  → was ��
    ['😀', [1, 2]],      // F0 | 9F | 98 80, a 4-byte emoji in three messages
    ['├──┼✅┤ é 日', [2, 5, 9, 13]],  // a table fragment cut in several places
    ['\x1b[31m─\x1b[0m│\x1b[1;5H', [3, 6, 13]],  // cut inside an escape AND inside ─
  ];
  for (const [text, cuts] of cases) {
    const t = loadTerminal();
    openForOutput(t, 'split-utf8');
    const bytes = new TextEncoder().encode(text);
    let start = 0;
    for (const cut of [...cuts, bytes.length]) {
      t.fireMessage(outputFrame(bytes.subarray(start, cut)));
      start = cut;
    }
    const written = t.termWriteMessages.join('');
    assert.equal(written, text, `${JSON.stringify(text)} cut at ${cuts}`);
    assert.doesNotMatch(written, /�/, 'no replacement characters');
    assert.ok(t.termWriteMessages.every((m) => m.length > 0), 'no empty writes for a partial-only message');
  }
});

test('title and preference frames between the halves do not disturb a split character (#41)', () => {
  const t = loadTerminal();
  openForOutput(t, 'split-utf8');
  const bytes = new TextEncoder().encode('a─b');  // 61 E2 94 80 62
  t.fireMessage(outputFrame(bytes.subarray(0, 2)));
  t.fireMessage(new Uint8Array([0x31, 0x78]).buffer);              // title
  t.fireMessage(new Uint8Array([0x32, 0x7b, 0x7d]).buffer);        // preferences: {}
  t.fireMessage(outputFrame(bytes.subarray(2)));
  assert.equal(t.termWriteMessages.join(''), 'a─b');
});

test('an automatic reconnect on the same terminal starts with a fresh decoder (#41)', () => {
  const t = loadTerminal();
  openForOutput(t, 'split-utf8');
  // The first socket drops while holding the first two bytes of ─.
  t.fireMessage(outputFrame(new Uint8Array([0xE2, 0x94])));
  const socketsBefore = t.wsCreateCount;
  t.patchTimeout(() => t.fireClose(1006));  // abnormal close: the retry timer is captured
  t.fireReconnect();                         // same terminal, replacement socket
  assert.ok(t.wsCreateCount > socketsBefore, 'the retry opened a replacement socket');
  t.termWriteMessages.length = 0;
  t.fireMessage(outputFrame(new TextEncoder().encode('ok')));
  assert.deepEqual(t.termWriteMessages, ['ok'], 'stale bytes must not leak into the replacement socket');
});

test('a partial character from one connection never prefixes the next connection (#41)', () => {
  const t = loadTerminal();
  openForOutput(t, 'split-utf8');
  // The first socket dies holding the first two bytes of ─.
  t.fireMessage(outputFrame(new Uint8Array([0xE2, 0x94])));
  const origTimeout = globalThis.setTimeout;
  globalThis.setTimeout = () => 0;
  try {
    t.closeTerminal();
    t.openTerminal('split-utf8-next');  // a fresh socket, as on a session switch
  } finally {
    globalThis.setTimeout = origTimeout;
  }
  t.termWriteMessages.length = 0;
  t.fireMessage(outputFrame(new TextEncoder().encode('ok')));
  assert.deepEqual(t.termWriteMessages, ['ok'], 'stale bytes must not leak into the new connection');
});

// --- Federation reconnect routing ---

test('terminal.js reconnect uses federation connect path for remote sessions', () => {
  // Regression: connect() inside connectWebSocket() always called local
  // /api/sessions/{name}/connect even when remoteId was set, causing 404 for remote sessions.
  const source = fs.readFileSync(new URL('../terminal.js', import.meta.url), 'utf8');

  // Find the connect() function inside connectWebSocket
  const connectFnIdx = source.indexOf('function connect()');
  assert.ok(connectFnIdx !== -1, 'must have a connect() function inside connectWebSocket');
  // Extract enough chars to cover the full reconnect block (incl. long comment preamble)
  const connectFn = source.substring(connectFnIdx, connectFnIdx + 1000);

  assert.ok(
    connectFn.includes('remoteId'),
    'reconnect connect() must check remoteId to choose federation vs local routing',
  );
  assert.ok(
    connectFn.includes('/api/federation/'),
    'reconnect connect() must use /api/federation/{remoteId}/connect/{name} for remote sessions',
  );
});

// --- fontSize: must come from server settings, NOT localStorage ---

test('terminal.js createTerminal does not read fontSize from localStorage', () => {
  // Verify createTerminal accepts fontSize as a parameter (no localStorage dependency).
  const source = fs.readFileSync(new URL('../terminal.js', import.meta.url), 'utf8');
  const createTermIdx = source.indexOf('function createTerminal(');
  assert.ok(createTermIdx !== -1, 'createTerminal function must exist');
  // Extract createTerminal body (up to next top-level function)
  const afterStart = source.indexOf('{', createTermIdx);
  let depth = 0;
  let bodyEnd = -1;
  for (let i = afterStart; i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}') {
      depth--;
      if (depth === 0) { bodyEnd = i; break; }
    }
  }
  const createTermBody = source.substring(createTermIdx, bodyEnd + 1);
  assert.ok(
    !createTermBody.includes('localStorage'),
    'createTerminal must NOT read from localStorage — fontSize must come from the server settings parameter',
  );
});

test('openTerminal uses passed fontSize to configure xterm.js Terminal constructor', () => {
  // Verify openTerminal forwards fontSize parameter to createTerminal.
  const modulePath = join(__dirname, '..', 'terminal.js');
  delete require.cache[require.resolve(modulePath)];

  let capturedTerminalOptions = null;
  const mockTerm = {
    cols: 80, rows: 24,
    open: () => {},
    onData: () => {},
    onResize: () => {},
    loadAddon: () => {},
    dispose: () => {},
    write: () => {},
    focus: () => {},
    attachCustomKeyEventHandler: () => {},
    getSelection: () => '',
    onSelectionChange: () => {},
    parser: { registerOscHandler: () => {} },
    options: { fontSize: 14 },
  };

  globalThis.WebSocket = class MockWS {
    constructor() { this.readyState = 1; this.binaryType = ''; }
    addEventListener() {}
    close() {}
    send() {}
  };
  globalThis.WebSocket.OPEN = 1;
  globalThis.location = { protocol: 'http:', host: 'localhost' };
  globalThis.document = {
    getElementById: (id) => {
      if (id === 'terminal-container') return makeContainerStub();
      if (id === 'reconnect-overlay') return { classList: { add: () => {}, remove: () => {} } };
      return null;
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {},
    createElement: () => ({ style: {}, classList: { add: () => {}, remove: () => {} } }),
  };
  globalThis.window = {
    addEventListener: () => {},
    location: { href: '' },
    innerWidth: 1024,
    Terminal: function Terminal(options) {
      capturedTerminalOptions = options;
      return mockTerm;
    },
    FitAddon: { FitAddon: function FitAddon() { return { fit: () => {} }; } },
  };

  const origSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (_fn, _ms) => 0;

  require(modulePath);

  globalThis.setTimeout = origSetTimeout;

  const openTerminal = globalThis.window._openTerminal;

  const origST2 = globalThis.setTimeout;
  globalThis.setTimeout = (_fn, _ms) => 0;

  openTerminal('session', '', 20);

  globalThis.setTimeout = origST2;

  assert.ok(capturedTerminalOptions !== null, 'Terminal constructor must have been called');
  assert.strictEqual(
    capturedTerminalOptions.fontSize, 20,
    'openTerminal must pass the fontSize argument to the xterm.js Terminal constructor',
  );
});



// ─── "Reconnecting…" infinite-loop regression (2026-08-09) ───────────────────
//
// Killing the process a tmux session was invoked to run destroys the tmux
// session (`exit-empty on`). ttyd's `tmux attach -t <name>` then fails forever,
// so the browser's WebSocket can never reopen. The reconnect path had no notion
// of session liveness AND no attempt cap, so it retried every ~15s indefinitely
// and the user stared at "Reconnecting…" for good.
//
// Two independent stops are asserted here:
//   1. POST /connect answering 404 ("Session 'x' not found") ends the terminal.
//   2. A hard attempt cap ends it even when nothing ever answers 404.

/**
 * Environment for the reconnect-loop tests: adds a controllable fetch mock and
 * stub DOM nodes for the "session ended" overlay on top of the usual stubs.
 */
function createReconnectEnv(fetchImpl) {
  const modulePath = join(__dirname, '..', 'terminal.js');
  delete require.cache[require.resolve(modulePath)];

  const wsInstances = [];
  class MockWS {
    constructor(url) {
      this.url = url;
      this.readyState = 1;
      this.binaryType = '';
      this._handlers = {};
      this.closeCalled = false;
      this.sentMessages = [];
      wsInstances.push(this);
    }
    addEventListener(ev, fn) { this._handlers[ev] = fn; }
    close() { this.closeCalled = true; }
    send(d) { this.sentMessages.push(d); }
  }
  MockWS.OPEN = 1;

  const mockTerm = {
    cols: 80, rows: 24,
    open: () => {}, onData: () => {}, onResize: () => {}, loadAddon: () => {},
    dispose: () => {}, focus: () => {}, write: () => {},
    attachCustomKeyEventHandler: () => {}, getSelection: () => '',
    onSelectionChange: () => {}, parser: { registerOscHandler: () => {} },
  };

  // Track overlay visibility through the classList calls terminal.js makes.
  const overlays = {
    'reconnect-overlay': { hidden: true },
    'session-ended-overlay': { hidden: true },
  };
  function overlayEl(id) {
    return {
      classList: {
        add: (c) => { if (c === 'hidden') overlays[id].hidden = true; },
        remove: (c) => { if (c === 'hidden') overlays[id].hidden = false; },
      },
    };
  }
  const endedMsg = { textContent: '' };
  let backClicks = 0;

  // NOTE: unlike the older harnesses in this file, this container stub carries
  // addEventListener. terminal.js's module-level attach-once IIFEs
  // (initRightClickCopyPaste et al., contract #3) subscribe to it at require
  // time; a bare {appendChild} throws there — which is the single root cause of
  // this file's 27 pre-existing harness failures.
  const container = {
    appendChild: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    style: {},
    classList: { add: () => {}, remove: () => {}, contains: () => false },
    getBoundingClientRect: () => ({ top: 0, left: 0, width: 800, height: 600 }),
  };

  let pendingTimer = null;
  const origSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, _ms) => { pendingTimer = fn; return 0; };

  globalThis.WebSocket = MockWS;
  globalThis.location = { protocol: 'http:', host: 'localhost' };
  const fetchCalls = [];
  globalThis.fetch = (url, opts) => {
    fetchCalls.push({ url, opts });
    return Promise.resolve(fetchImpl(url, opts));
  };
  globalThis.document = {
    getElementById: (id) => {
      if (id === 'terminal-container') return container;
      if (id === 'reconnect-overlay' || id === 'session-ended-overlay') return overlayEl(id);
      if (id === 'session-ended-msg') return endedMsg;
      if (id === 'back-btn') return { click: () => { backClicks++; } };
      return null;
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {},
    createElement: () => ({ style: {}, classList: { add: () => {}, remove: () => {} } }),
  };
  globalThis.window = {
    addEventListener: () => {},
    location: { href: '' },
    innerWidth: 1024,
    Terminal: function() { return mockTerm; },
    FitAddon: { FitAddon: function() { return { fit: () => {} }; } },
  };

  require(modulePath);
  globalThis.setTimeout = origSetTimeout;

  const env = {
    get wsInstances() { return wsInstances; },
    get fetchCalls() { return fetchCalls; },
    get endedVisible() { return !overlays['session-ended-overlay'].hidden; },
    get endedMessage() { return endedMsg.textContent; },
    get backClicks() { return backClicks; },
    get hasPendingTimer() { return pendingTimer !== null; },

    withTimeout(fn) {
      const orig = globalThis.setTimeout;
      globalThis.setTimeout = (cb, _ms) => { pendingTimer = cb; return 0; };
      try { fn(); } finally { globalThis.setTimeout = orig; }
    },
    open(name, remoteId, lease = 'lease-for-recovery') {
      env.withTimeout(() => globalThis.window._openTerminal(name, remoteId, 14, lease));
    },
    /** Fire the close handler of the most recent WebSocket. */
    fireClose(code) {
      const ws = wsInstances[wsInstances.length - 1];
      pendingTimer = null;
      env.withTimeout(() => {
        if (ws && ws._handlers['close']) ws._handlers['close'](code ? { code } : {});
      });
    },
    /** Run the pending timer callback (reconnect, or the 800ms post-/connect settle). */
    runTimer() {
      const fn = pendingTimer;
      pendingTimer = null;
      if (fn) env.withTimeout(fn);
    },
    /** Fire the open handler of the most recent WebSocket. */
    fireOpen() {
      const ws = wsInstances[wsInstances.length - 1];
      env.withTimeout(() => { if (ws && ws._handlers['open']) ws._handlers['open'](); });
    },
    /**
     * Deliver a real ttyd OUTPUT frame to the most recent WebSocket.
     *
     * THIS IS THE HELPER WHOSE ABSENCE HID THE BUG. The first version of these
     * tests had no way to simulate inbound data at all, so it modelled a socket
     * that opens and closes silently — the one variant in which the original
     * fix worked, and not the production scenario. Real ttyd relays tmux's
     * "can't find session" error as an ordinary 0x30 frame before closing.
     *
     * Must be a genuine ArrayBuffer: terminal.js checks `instanceof ArrayBuffer`
     * and decodes the payload, so a plain string exercises a different branch.
     */
    fireOutput(text) {
      const ws = wsInstances[wsInstances.length - 1];
      if (!ws || !ws._handlers['message']) return;
      const body = Buffer.from(text, 'utf8');
      const buf = new Uint8Array(1 + body.length);
      buf[0] = 0x30; // '0' = OUTPUT
      buf.set(body, 1);
      env.withTimeout(() => ws._handlers['message']({ data: buf.buffer }));
    },
    /**
     * Let the /connect fetch promise chain settle.
     *
     * Keeps setTimeout mocked THROUGHOUT the await. Promise continuations run
     * outside any synchronous withTimeout() window, so a timer scheduled by the
     * fetch continuation would otherwise land on the real setTimeout and become
     * invisible to the test — which silently made assertions about "did it
     * reschedule?" unfalsifiable.
     */
    async flush() {
      const orig = globalThis.setTimeout;
      globalThis.setTimeout = (cb, _ms) => { pendingTimer = cb; return 0; };
      try {
        for (let i = 0; i < 10; i++) await Promise.resolve();
      } finally {
        globalThis.setTimeout = orig;
      }
    },
    /**
     * One close→reconnect round trip that REPRODUCES REALITY: the new socket
     * opens, receives tmux's error text, then dies. `withOutput: false` models
     * a socket that closes silently (server unreachable) — the rarer case.
     */
    async cycle(opts) {
      const withOutput = !(opts && opts.withOutput === false);
      env.fireClose();
      env.runTimer();      // the backoff timer → connect()
      await env.flush();   // resolve /connect if this attempt took that branch
      if (env.hasPendingTimer) env.runTimer(); // the 800ms settle → new WS
      if (withOutput && wsInstances.length) {
        env.fireOpen();
        env.fireOutput("can't find session: dead\r\n");
      }
    },
  };
  return env;
}

for (const { closeCode, expectedMessage } of [
  { closeCode: 4404, expectedMessage: 'Session ended.' },
  { closeCode: 4409, expectedMessage: 'Session switched in another tab.' },
]) {
  test(`WebSocket ${closeCode} is terminal and explains the actual cause`, async () => {
    const env = createReconnectEnv(() => {
      throw new Error('a definitive WS close must not start a recovery POST');
    });
    env.open('alpha', '', 'lease-alpha');
    env.fireClose(closeCode);
    assert.ok(env.endedVisible, 'fatal close must show the terminal-ended overlay');
    assert.strictEqual(env.endedMessage, expectedMessage);
    assert.ok(!env.hasPendingTimer, 'fatal close must not schedule another socket');
    assert.strictEqual(env.fetchCalls.length, 0);
    const sockets = env.wsInstances.length;
    env.runTimer();
    assert.strictEqual(env.wsInstances.length, sockets,
      'terminal may not resurrect after a definitive close');
  });
}

test('POST /connect returning 404 ends the terminal instead of reconnecting forever', async () => {
  // The tmux session was destroyed, so main.py connect_session raises
  // 404 "Session 'x' not found". Before the fix this response was never even
  // inspected (the fetch chain put .catch() BEFORE .then(), so the success path
  // ran unconditionally) and the loop continued indefinitely.
  const env = createReconnectEnv(() => ({
    ok: false, status: 404, json: () => Promise.resolve({ detail: "Session 'dead' not found" }),
  }));
  env.open('dead');

  // Attempt 1 reconnects directly; attempt 2 is the one that POSTs /connect.
  await env.cycle();
  await env.cycle();

  assert.strictEqual(env.fetchCalls.length, 1, '/connect must have been POSTed once');
  assert.match(env.fetchCalls[0].url, /\/api\/sessions\/dead\/connect\?reconnect=true&connection_id=lease-for-recovery$/);
  assert.ok(env.endedVisible, 'a 404 from /connect must show the session-ended overlay');
  assert.strictEqual(env.endedMessage, 'Session ended.');

  // The decisive assertion: nothing further is scheduled, and further closes
  // (e.g. the WS teardown we just triggered) cannot restart the loop.
  const wsCountAfterEnd = env.wsInstances.length;
  assert.ok(!env.hasPendingTimer, 'no reconnect may remain scheduled after the session ended');
  await env.cycle();
  assert.strictEqual(env.wsInstances.length, wsCountAfterEnd,
    'no further WebSocket may be opened once the session has ended');
  assert.strictEqual(env.fetchCalls.length, 1, 'no further /connect may be POSTed');
});

test('reconnect attempts are capped — an unanswerable session stops retrying', async () => {
  // Safety net independent of the 404: /connect keeps succeeding but the socket
  // never delivers data, so the terminal must still give up rather than spin.
  const env = createReconnectEnv(() => ({
    ok: true, status: 200, json: () => Promise.resolve({}),
  }));
  env.open('wedged');

  for (let i = 0; i < 30; i++) {
    await env.cycle();
    if (env.endedVisible) break;
  }

  assert.ok(env.endedVisible, 'reconnects must be bounded — the terminal has to stop eventually');
  assert.strictEqual(env.endedMessage, 'Lost connection to this session.');
  assert.ok(env.wsInstances.length <= 10,
    `retry cap must bound socket creation (created ${env.wsInstances.length})`);
});

test('federated /connect: a peer-side 404 (proxied as 502) ends the terminal', async () => {
  // federation_connect translates any non-2xx from the peer into 502
  // "Remote returned <code>", so a dead remote session arrives as 502/404-in-detail.
  const env = createReconnectEnv(() => ({
    ok: false, status: 502, json: () => Promise.resolve({ detail: 'Remote returned 404' }),
  }));
  env.open('gone', 'peer-1');

  await env.cycle();
  await env.cycle();

  assert.match(env.fetchCalls[0].url, /\/api\/federation\/peer-1\/connect\/gone\?reconnect=true&connection_id=lease-for-recovery$/);
  assert.ok(env.endedVisible, 'a proxied peer 404 must end the terminal');
});

test('federated /connect: an unreachable peer (503) keeps retrying — not "session ended"', async () => {
  // A sick peer is transient; only the attempt cap should stop us, and the
  // message must not falsely claim the session ended.
  const env = createReconnectEnv(() => ({
    ok: false, status: 503, json: () => Promise.resolve({ detail: 'Remote unreachable' }),
  }));
  env.open('alive', 'peer-1');

  await env.cycle();
  await env.cycle();

  assert.ok(!env.endedVisible, 'a 503 from an unreachable peer must not be read as "session ended"');
});

test('opening a new session clears a previous "session ended" overlay', async () => {
  const env = createReconnectEnv(() => ({
    ok: false, status: 404, json: () => Promise.resolve({ detail: 'not found' }),
  }));
  env.open('dead');
  await env.cycle();
  await env.cycle();
  assert.ok(env.endedVisible, 'precondition: overlay is showing');

  env.open('fresh');
  assert.ok(!env.endedVisible, 'openTerminal must hide the session-ended overlay');
});

// ─── Data-bearing reconnect loop (2026-08-10 follow-up) ──────────────────────
//
// The first round of these tests modelled a socket that opened and closed
// SILENTLY, so they never exercised the counter reset that lived in the message
// handler — and passed while the shipped fix did nothing in production. ttyd is
// a server: without --once it re-forks `tmux attach` per client, and a dead
// session makes each fork emit "can't find session: <name>" as a real 0x30
// frame before exiting ~11ms later. These tests deliver that frame.

test('a doomed session still terminates when every attempt delivers error output', async () => {
  // The regression the original fix missed entirely. Each cycle now opens,
  // receives tmux's error text, and closes — exactly what the user saw.
  const env = createReconnectEnv(() => ({
    ok: false, status: 404, json: () => Promise.resolve({ detail: 'not found' }),
  }));
  env.open('dead');
  env.fireOpen();
  env.fireOutput("can't find session: dead\r\n");

  for (let i = 0; i < 40 && !env.endedVisible; i++) await env.cycle();

  assert.ok(env.endedVisible,
    'inbound error output must not keep the reconnect loop alive forever');
  // Bounded WORK, not a particular mechanism: whichever stop fires, the loop
  // must not have spun many times first. Pre-fix this took ~5 cycles; the
  // counter now climbs monotonically so /connect is reached on attempt 2.
  assert.ok(env.wsInstances.length <= 4,
    `must escalate promptly despite data frames (opened ${env.wsInstances.length} sockets)`);
});

test('error output does NOT reset the reconnect counter', async () => {
  // Direct assertion on the defect: a frame that arrives on a connection which
  // dies immediately must not be read as a health signal.
  const env = createReconnectEnv(() => ({
    ok: true, status: 200, json: () => Promise.resolve({}),
  }));
  env.open('wedged');
  env.fireOpen();
  env.fireOutput('some output\r\n');

  for (let i = 0; i < 40 && !env.endedVisible; i++) await env.cycle();

  assert.ok(env.endedVisible,
    'the retry cap must still be reachable when every attempt delivers data');
  assert.strictEqual(env.endedMessage, 'Lost connection to this session.');
});

test('a connection that LIVED resets the counter — real blips stay forgiving', async () => {
  // Negative control. Without this, "never reset the counter" would pass every
  // test above while quietly breaking recovery from ordinary disconnects.
  const env = createReconnectEnv(() => ({
    ok: true, status: 200, json: () => Promise.resolve({}),
  }));
  env.open('healthy');

  const realNow = Date.now;
  let clock = realNow.call(Date);
  Date.now = () => clock;
  try {
    for (let i = 0; i < 20; i++) {
      env.fireOpen();
      clock += 60_000; // the session ran for a minute before dropping
      await env.cycle({ withOutput: false });
    }
  } finally {
    Date.now = realNow;
  }

  assert.ok(!env.endedVisible,
    'a session that keeps working between drops must never be declared ended');
});

test('an ended terminal is not resurrected by an in-flight /connect continuation', async () => {
  // endTerminalSession nulls _currentSession, but the fetch continuation has to
  // actually READ that latch. It did not: the settle timer fired regardless and
  // reopened a socket after the terminal had been declared ended.
  let resolveFetch;
  const env = createReconnectEnv(() => new Promise((r) => { resolveFetch = r; }));
  env.open('dead');

  // Climb to the /connect branch, leaving the fetch unresolved in flight.
  await env.cycle({ withOutput: false });
  await env.cycle({ withOutput: false });
  assert.strictEqual(env.fetchCalls.length, 1, 'precondition: /connect is in flight');

  // The retry cap (or any other stop) ends the terminal while the fetch hangs.
  for (let i = 0; i < 40 && !env.endedVisible; i++) await env.cycle({ withOutput: false });
  assert.ok(env.endedVisible, 'precondition: terminal ended');
  const socketsAtEnd = env.wsInstances.length;

  // Now the server finally answers 200. Nothing may come back to life.
  resolveFetch({ ok: true, status: 200, json: () => Promise.resolve({}) });
  await env.flush();
  if (env.hasPendingTimer) env.runTimer();

  assert.strictEqual(env.wsInstances.length, socketsAtEnd,
    'a late /connect response must not reopen a WebSocket after the session ended');
});

// ---------------------------------------------------------------------------
// Terminal geometry: SINGLE OWNER (issue #15)
//
// terminal.js alone sizes #terminal-container. It must subtract the mobile
// keybar's height, or the bottom rows — including the prompt — are drawn
// underneath the keybar. mobile-keyboard.js used to size the container too; the
// two handlers raced and tmux resized twice per keyboard event.
// ---------------------------------------------------------------------------

test('terminal.js exposes a single refit entry point for the keybar to call', () => {
  loadTerminal();
  assert.strictEqual(typeof globalThis.window._fitTerminalToViewport, 'function',
    'mobile-keyboard.js delegates to this instead of sizing the container itself');
});

test('initVisualViewport listens for visual-viewport scroll as well as resize', () => {
  // Contract #7: iOS signals keyboard show/hide via an offsetTop change (a
  // scroll) as often as a resize. Listening only for resize makes the terminal
  // lag the keyboard, and on a scroll-only signal it never refits at all.
  const t = loadTerminal();

  const added = [];
  globalThis.window.visualViewport = {
    height: 508,
    offsetTop: 0,
    addEventListener: (event) => { added.push(event); },
    removeEventListener: () => {},
  };

  const orig = globalThis.setTimeout;
  globalThis.setTimeout = () => 0;
  try {
    t.openTerminal('test-session');
  } finally {
    globalThis.setTimeout = orig;
    delete globalThis.window.visualViewport;
  }

  assert.ok(added.includes('resize'), 'must listen for visualViewport resize');
  assert.ok(added.includes('scroll'), 'must listen for visualViewport scroll (contract #7)');
});

test('the fit caps the container with max-height, not just height', () => {
  // #terminal-container is `flex: 1` in a column flex wrapper, so `flex-basis: 0%`
  // overrides the height property for its main size — setting height alone is
  // INERT and the container grows to fill the layout viewport, which iOS does not
  // shrink for the keyboard. A max-height constraint is honoured by the flex
  // algorithm and is what actually bounds the terminal.
  const t = loadTerminal();

  const container = makeContainerStub();
  const realGet = globalThis.document.getElementById;
  globalThis.document.getElementById = (id) =>
    (id === 'terminal-container' ? container : realGet(id));

  globalThis.window.visualViewport = {
    height: 500,
    offsetTop: 0,
    addEventListener: () => {},
    removeEventListener: () => {},
  };

  const orig = globalThis.setTimeout;
  globalThis.setTimeout = () => 0;
  try {
    t.openTerminal('test-session');
    // The fit is deferred (one fit per burst of viewport events), so drive the
    // scheduler synchronously to observe its result.
    globalThis.setTimeout = (fn) => { fn(); return 0; };
    globalThis.window._fitTerminalToViewport();
  } finally {
    globalThis.setTimeout = orig;
    delete globalThis.window.visualViewport;
    globalThis.document.getElementById = realGet;
  }

  assert.ok(container.style.maxHeight,
    'max-height must be set — height alone is overridden by flex-basis');
  assert.match(container.style.maxHeight, /^\d+px$/);
});

test('the keybar height is subtracted from the terminal', () => {
  const t = loadTerminal();

  const container = makeContainerStub();
  const realGet = globalThis.document.getElementById;
  globalThis.document.getElementById = (id) =>
    (id === 'terminal-container' ? container : realGet(id));

  globalThis.window.visualViewport = {
    height: 500,
    offsetTop: 0,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  // Header falls back to 44 (querySelector returns null in this stub).
  globalThis.window.MuxplexMobileKeyboard = { syncDock: () => 0, toolbarHeight: () => 54 };

  const orig = globalThis.setTimeout;
  globalThis.setTimeout = () => 0;
  try {
    t.openTerminal('test-session');
    // The fit is deferred (one fit per burst of viewport events), so drive the
    // scheduler synchronously to observe its result.
    globalThis.setTimeout = (fn) => { fn(); return 0; };
    globalThis.window._fitTerminalToViewport();
  } finally {
    globalThis.setTimeout = orig;
    delete globalThis.window.visualViewport;
    delete globalThis.window.MuxplexMobileKeyboard;
    globalThis.document.getElementById = realGet;
  }

  assert.strictEqual(container.style.maxHeight, `${500 - 44 - 54}px`,
    'visual viewport minus header minus keybar');
});

// ─── Renaming the open session (#32) ─────────────────────────────────────────
// ttyd's attach survives a tmux rename, so the socket stays; only what the NEXT
// reconnect asks for changes. With the old name the server answers "not found"
// and the user sees "Session ended." over a session that is running.

const lastName = (env) => new URL(env.wsInstances[env.wsInstances.length - 1].url).searchParams.get('expected_session');

test('a rename keeps the live socket and every reconnect uses the new name', async () => {
  const env = createReconnectEnv(() => ({ ok: true, status: 200, json: () => Promise.resolve({}) }));
  env.open('old', '', 'lease-1');
  assert.strictEqual(window._renameTerminalSession('old', 'new'), true);
  assert.strictEqual(env.wsInstances.length, 1, 'the healthy socket must be left alone');

  await env.cycle();  // attempt 1: straight to a new socket
  assert.strictEqual(lastName(env), 'new');
  await env.cycle();  // attempt 2: recovers through /connect first
  assert.match(env.fetchCalls[0].url, /^\/api\/sessions\/new\/connect\?reconnect=true&connection_id=lease-1$/);
  assert.strictEqual(lastName(env), 'new');
  assert.ok(!env.endedVisible);
});

test('a retry already scheduled at rename time uses the new name', () => {
  const env = createReconnectEnv(() => { throw new Error('no POST on the first retry'); });
  env.open('old');
  env.fireClose();
  window._renameTerminalSession('old', 'new');
  env.runTimer();
  assert.strictEqual(lastName(env), 'new');
});

test('a "not found" for the old name does not end a session renamed meanwhile', async () => {
  // ...as the WebSocket close code
  let env = createReconnectEnv(() => { throw new Error('unexpected POST'); });
  env.open('old');
  window._renameTerminalSession('old', 'new');
  env.fireClose(4404);
  assert.ok(!env.endedVisible);
  env.runTimer();
  assert.strictEqual(lastName(env), 'new');
  env.fireClose(4404);
  assert.ok(env.endedVisible, 'the same answer about the NEW name is final');

  // ...as the /connect status
  let answer;
  env = createReconnectEnv(() => new Promise((r) => { answer = r; }));
  env.open('old');
  await env.cycle();
  env.fireClose();
  env.runTimer();  // POST /connect for "old" is now in flight
  window._renameTerminalSession('old', 'new');
  answer({ ok: false, status: 404, json: () => Promise.resolve({}) });
  await env.flush();
  assert.ok(!env.endedVisible);
  env.runTimer();  // settle
  assert.strictEqual(lastName(env), 'new');
});

test('only the open local session follows a rename', () => {
  const env = createReconnectEnv(() => ({ ok: true, status: 200 }));
  assert.strictEqual(window._renameTerminalSession('a', 'b'), false, 'nothing open');
  env.open('beta');
  assert.strictEqual(window._renameTerminalSession('alpha', 'x'), false, 'late response for a session left behind');
  env.open('alpha', 'dev2');
  assert.strictEqual(window._renameTerminalSession('alpha', 'x'), false, 'remote session sharing the local name');
  env.fireClose();
  env.runTimer();
  assert.strictEqual(lastName(env), 'alpha');
});


function clipboardHarness(clipboard, secureContext = true) {
  const previousClipboard = globalThis.navigator.clipboard;
  const previousShowToast = globalThis.showToast;
  const messages = [];
  const elements = {};
  for (const id of ['dialog', 'input', 'confirm', 'cancel', 'message', 'diagnostics']) {
    const handlers = {};
    elements['clipboard-paste-' + id] = {
      value: '', textContent: '', open: false,
      addEventListener(type, fn) { handlers[type] = fn; },
      fire(type, event = {}) { handlers[type]?.(event); },
      showModal() { this.open = true; },
      close() { this.open = false; this.fire('close'); },
    };
  }
  if (clipboard === undefined) delete globalThis.navigator.clipboard;
  else globalThis.navigator.clipboard = clipboard;
  const t = loadTerminal({ clipboardElements: elements });
  globalThis.window.isSecureContext = secureContext;
  t.patchTimeout(() => t.openTerminal('clipboard-test'));
  globalThis.showToast = message => messages.push(message);
  return {
    t, messages,
    dialog: elements['clipboard-paste-dialog'],
    input: elements['clipboard-paste-input'],
    confirm: elements['clipboard-paste-confirm'],
    cancel: elements['clipboard-paste-cancel'],
    diagnostics: elements['clipboard-paste-diagnostics'],
    message: elements['clipboard-paste-message'],
    restore() {
      t.closeTerminal();
      if (previousClipboard === undefined) delete globalThis.navigator.clipboard;
      else globalThis.navigator.clipboard = previousClipboard;
      if (previousShowToast === undefined) delete globalThis.showToast;
      else globalThis.showToast = previousShowToast;
    },
  };
}

function clipboardDeferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test('clipboard starts synchronously, deduplicates pending reads and pastes once into captured xterm', async () => {
  const d = clipboardDeferred();
  let reads = 0;
  const h = clipboardHarness({ readText() { reads++; return d.promise; } });
  try {
    const focusBefore = h.t.focusCallCount;
    assert.equal(h.t.pasteFromClipboard({ type: 'click' }), true);
    assert.equal(reads, 1);
    assert.equal(h.t.pasteFromClipboard(), false);
    assert.equal(reads, 1);
    assert.equal(h.t.focusCallCount, focusBefore);
    d.resolve('first\nsecond');
    await d.promise;
    assert.deepEqual(h.t.pasted, ['first\nsecond']);
    assert.equal(h.dialog.open, false);
    assert.equal(h.t.sentMessages.length, 0, 'no synthetic raw PTY input');
  } finally { h.restore(); }
});

test('clipboard results cannot cross a session switch even when terminal identity is reused by a mock', async () => {
  const d = clipboardDeferred();
  const h = clipboardHarness({ readText: () => d.promise });
  try {
    h.t.pasteFromClipboard();
    h.t.patchTimeout(() => h.t.openTerminal('different-session'));
    d.resolve('must not paste');
    await d.promise;
    assert.deepEqual(h.t.pasted, []);
    assert.equal(h.dialog.open, false);
  } finally { h.restore(); }
});

test('switching session while a read is pending does not cancel or redirect a newer read', async () => {
  const first = clipboardDeferred(), second = clipboardDeferred();
  let calls = 0;
  const h = clipboardHarness({ readText: () => (++calls === 1 ? first : second).promise });
  try {
    h.t.pasteFromClipboard();
    h.t.patchTimeout(() => h.t.openTerminal('different-session'));
    h.t.pasteFromClipboard();
    first.reject(new Error('old read'));
    await first.promise.catch(() => {});
    assert.equal(h.dialog.open, false);
    second.resolve('new session only');
    await second.promise;
    assert.deepEqual(h.t.pasted, ['new session only']);
  } finally { h.restore(); }
});

test('clipboard read rejection displays safe diagnostic and manual paste requires confirmation', async () => {
  const d = clipboardDeferred();
  const h = clipboardHarness({ readText: () => d.promise });
  try {
    h.t.pasteFromClipboard({ type: 'click', pointerType: 'touch', isTrusted: true });
    const error = new Error('sensitive message must not appear');
    error.name = 'NotAllowedError';
    d.reject(error);
    await d.promise.catch(() => {});
    assert.equal(h.dialog.open, true);
    const diag = JSON.parse(h.diagnostics.textContent);
    assert.equal(diag.outcome, 'NotAllowedError');
    assert.equal(diag.pointerType, 'touch');
    assert.ok(!h.diagnostics.textContent.includes(error.message));
    h.input.value = 'manual\ntext';
    assert.deepEqual(h.t.pasted, []);
    h.confirm.fire('click');
    assert.deepEqual(h.t.pasted, ['manual\ntext']);
    assert.equal(h.input.value, '');
    assert.equal(h.dialog.open, false);
    h.confirm.fire('click');
    assert.equal(h.t.pasted.length, 1);
  } finally { h.restore(); }
});

test('clipboard fallback distinguishes insecure context and missing API; never reads on insecure origin', () => {
  let calls = 0;
  let h = clipboardHarness({ readText() { calls++; } }, false);
  try {
    assert.equal(h.t.pasteFromClipboard(), false);
    assert.equal(calls, 0);
    assert.equal(JSON.parse(h.diagnostics.textContent).outcome, 'insecure-context');
    h.input.value = 'cancel this';
    h.cancel.fire('click');
    assert.equal(h.input.value, '');
    assert.equal(h.dialog.open, false);
  } finally { h.restore(); }
  h = clipboardHarness(undefined);
  try {
    h.t.pasteFromClipboard();
    assert.equal(h.dialog.open, true);
    assert.equal(JSON.parse(h.diagnostics.textContent).outcome, 'api-unavailable');
    h.input.value = 'manual fallback works';
    h.confirm.fire('click');
    assert.deepEqual(h.t.pasted, ['manual fallback works']);
  } finally { h.restore(); }
});

test('empty clipboard and synchronous read failure are distinct outcomes', async () => {
  let h = clipboardHarness({ readText: () => Promise.resolve('') });
  try {
    h.t.pasteFromClipboard();
    await Promise.resolve();
    assert.equal(JSON.parse(h.diagnostics.textContent).outcome, 'empty');
    assert.deepEqual(h.t.pasted, []);
  } finally { h.restore(); }
  h = clipboardHarness({ readText() { throw Error('read failure'); } });
  try {
    assert.equal(h.t.pasteFromClipboard(), false);
    assert.equal(JSON.parse(h.diagnostics.textContent).outcome, 'read-failed');
  } finally { h.restore(); }
});

test('manual buffer is cleared on terminal close, modal Escape, and session switch', () => {
  const h = clipboardHarness(undefined);
  try {
    h.t.pasteFromClipboard();
    h.input.value = 'private buffer';
    let stopped = false, prevented = false;
    h.dialog.fire('keydown', { stopPropagation() { stopped = true; } });
    h.dialog.fire('cancel', { preventDefault() { prevented = true; } });
    assert.ok(stopped && prevented);
    assert.equal(h.input.value, '');
    assert.equal(h.dialog.open, false);
    h.t.pasteFromClipboard();
    h.input.value = 'another private buffer';
    h.t.patchTimeout(() => h.t.openTerminal('different-session'));
    h.confirm.fire('click');
    assert.deepEqual(h.t.pasted, []);
    assert.equal(h.input.value, '');
    h.t.pasteFromClipboard();
    h.input.value = 'close this';
    h.t.closeTerminal();
    assert.equal(h.input.value, '');
    assert.equal(h.dialog.open, false);
  } finally { h.restore(); }
});

test('connection close clears manual contents and invalidates pending clipboard approval', async () => {
  let h = clipboardHarness(undefined);
  try {
    h.t.pasteFromClipboard();
    h.input.value = 'private field';
    h.t.patchTimeout(() => h.t.fireClose());
    assert.equal(h.dialog.open, false);
    assert.equal(h.input.value, '');
    h.confirm.fire('click');
    assert.deepEqual(h.t.pasted, []);
  } finally { h.restore(); }
  const d = clipboardDeferred();
  h = clipboardHarness({ readText: () => d.promise });
  try {
    h.t.pasteFromClipboard();
    h.t.patchTimeout(() => h.t.fireClose());
    h.t.patchTimeout(() => h.t.fireReconnect());
    d.resolve('old connection');
    await d.promise;
    assert.deepEqual(h.t.pasted, []);
  } finally { h.restore(); }
});

test('diagnostic PTY sends do not log pasted text or typed credentials', () => {
  const h = clipboardHarness(undefined);
  const log = console.log;
  const logs = [];
  try {
    globalThis.location.search = '?seldebug=1';
    console.log = (...args) => logs.push(args);
    h.t.capturedOnDataFn('\x1b[200~private paste\x1b[201~');
    h.t.capturedOnDataFn('private credential');
    const serialized = JSON.stringify(logs);
    assert.ok(serialized.includes('bracketedPaste'));
    assert.ok(!serialized.includes('private paste'));
    assert.ok(!serialized.includes('private credential'));
  } finally {
    console.log = log;
    delete globalThis.location.search;
    h.restore();
  }
});

// Simulate the application timer, leaving unrelated reconnect timers to the
// existing harness. This avoids sleeping 12 seconds and asserts cleanup.
function clipboardTimerHarness() {
  const originalSet = globalThis.setTimeout, originalClear = globalThis.clearTimeout;
  const pending = new Map();
  const callbacks = [];
  globalThis.setTimeout = (fn, ms, ...args) => {
    if (ms !== 12000) return originalSet(fn, ms, ...args);
    const handle = {};
    pending.set(handle, fn);
    callbacks.push(fn);
    return handle;
  };
  globalThis.clearTimeout = handle => {
    if (!pending.delete(handle)) originalClear(handle);
  };
  return {
    pending, callbacks,
    expire() {
      assert.equal(pending.size, 1, 'exactly one read deadline');
      const [handle, fn] = pending.entries().next().value;
      pending.delete(handle);
      fn();
    },
    restore() {
      globalThis.setTimeout = originalSet;
      globalThis.clearTimeout = originalClear;
    },
  };
}

test('never-settling keybar clipboard read times out, allows manual paste and a later fresh read', async () => {
  let reads = 0;
  const h = clipboardHarness({ readText: () => ++reads === 1 ? new Promise(() => {}) : Promise.resolve('retry') });
  const timer = clipboardTimerHarness();
  try {
    assert.equal(h.t.pasteFromClipboard({ type: 'click' }), true);
    assert.equal(timer.pending.size, 1);
    assert.equal(h.t.pasteFromClipboard({ type: 'click' }), false);
    assert.equal(reads, 1);
    assert.match(h.messages.at(-1), /pending/i);
    timer.expire();
    assert.equal(h.dialog.open, true);
    assert.equal(JSON.parse(h.diagnostics.textContent).outcome, 'timeout');
    assert.deepEqual(h.t.pasted, []);
    h.input.value = 'manual after timeout';
    h.confirm.fire('click');
    assert.deepEqual(h.t.pasted, ['manual after timeout']);
    assert.equal(h.t.pasteFromClipboard({ type: 'click' }), true);
    await Promise.resolve();
    assert.equal(reads, 2);
    assert.deepEqual(h.t.pasted, ['manual after timeout', 'retry']);
    assert.equal(timer.pending.size, 0);
  } finally { h.restore(); timer.restore(); }
});

test('late clipboard success after timeout cannot paste or clear the manual fallback buffer', async () => {
  const d = clipboardDeferred();
  const h = clipboardHarness({ readText: () => d.promise });
  const timer = clipboardTimerHarness();
  try {
    h.t.pasteFromClipboard({ type: 'click' });
    timer.expire();
    h.input.value = 'typed in fallback';
    d.resolve('late automatic data');
    await d.promise;
    assert.equal(h.dialog.open, true);
    assert.equal(h.input.value, 'typed in fallback');
    assert.deepEqual(h.t.pasted, []);
    h.confirm.fire('click');
    assert.deepEqual(h.t.pasted, ['typed in fallback']);
  } finally { h.restore(); timer.restore(); }
});

test('late rejection and queued stale timeout cannot reset a manual fallback or a newer read', async () => {
  const first = clipboardDeferred(), second = clipboardDeferred();
  let reads = 0;
  const h = clipboardHarness({ readText: () => (++reads === 1 ? first : second).promise });
  const timer = clipboardTimerHarness();
  try {
    h.t.pasteFromClipboard({ type: 'click' });
    timer.expire();
    h.input.value = 'keep this buffer';
    first.reject(new Error('late failure'));
    await first.promise.catch(() => {});
    assert.equal(h.input.value, 'keep this buffer');
    assert.equal(JSON.parse(h.diagnostics.textContent).outcome, 'timeout');
    h.cancel.fire('click');
    assert.equal(h.t.pasteFromClipboard({ type: 'click' }), true);
    timer.callbacks[0](); // emulate an old callback already queued for dispatch
    assert.equal(h.dialog.open, false);
    assert.equal(timer.pending.size, 1);
    second.resolve('new read');
    await second.promise;
    assert.deepEqual(h.t.pasted, ['new read']);
    assert.equal(timer.pending.size, 0);
  } finally { h.restore(); timer.restore(); }
});

test('successful or rejected read and session/connection lifecycle clear deadline timers', async () => {
  const success = clipboardDeferred(), rejected = clipboardDeferred(), never = clipboardDeferred();
  let reads = 0;
  const h = clipboardHarness({ readText: () => [success, rejected, never, never][reads++].promise });
  const timer = clipboardTimerHarness();
  try {
    h.t.pasteFromClipboard({ type: 'click' });
    success.resolve('ok');
    await success.promise;
    assert.equal(timer.pending.size, 0);
    h.t.pasteFromClipboard({ type: 'click' });
    rejected.reject(new Error('reject'));
    await rejected.promise.catch(() => {});
    assert.equal(timer.pending.size, 0);
    h.cancel.fire('click');
    h.t.pasteFromClipboard({ type: 'click' });
    h.t.patchTimeout(() => h.t.openTerminal('new-terminal'));
    assert.equal(timer.pending.size, 0);
    timer.callbacks[2]();
    assert.equal(h.dialog.open, false);
    h.t.pasteFromClipboard({ type: 'click' });
    h.t.patchTimeout(() => h.t.fireClose());
    assert.equal(timer.pending.size, 0);
    assert.equal(h.dialog.open, false);
  } finally { h.restore(); timer.restore(); }
});

test('right-click rejection, empty result and timeout show feedback without a modal and allow retries', async () => {
  const waits = new Promise(() => {});
  const results = [() => Promise.reject(new Error('denied')), () => Promise.resolve(''), () => waits, () => Promise.resolve('right-click success')];
  let reads = 0;
  const h = clipboardHarness({ readText: () => results[reads++]() });
  const timer = clipboardTimerHarness();
  try {
    const e = { type: 'contextmenu', pointerType: 'mouse' };
    h.t.pasteFromClipboard(e);
    await Promise.resolve();
    assert.equal(h.dialog.open, false);
    assert.match(h.messages.at(-1), /did not complete/i);
    assert.equal(timer.pending.size, 0);
    h.t.pasteFromClipboard(e);
    await Promise.resolve();
    assert.equal(h.dialog.open, false);
    assert.match(h.messages.at(-1), /no readable text/i);
    h.t.pasteFromClipboard(e);
    timer.expire();
    assert.equal(h.dialog.open, false);
    assert.match(h.messages.at(-1), /timed out/i);
    assert.equal(h.t.pasteFromClipboard(e), true);
    await Promise.resolve();
    assert.deepEqual(h.t.pasted, ['right-click success']);
    assert.equal(timer.pending.size, 0);
  } finally { h.restore(); timer.restore(); }
});

test('elapsed clipboard deadline prevents a stale paste if browser timer dispatch is delayed', async () => {
  const d = clipboardDeferred();
  const h = clipboardHarness({ readText: () => d.promise });
  const timer = clipboardTimerHarness();
  const originalNow = Date.now;
  let clock = originalNow();
  Date.now = () => clock;
  try {
    h.t.pasteFromClipboard({ type: 'click' });
    clock += 12001;
    d.resolve('late clipboard while page suspended');
    await d.promise;
    assert.deepEqual(h.t.pasted, []);
    assert.equal(h.dialog.open, true);
    assert.equal(JSON.parse(h.diagnostics.textContent).outcome, 'timeout');
    assert.equal(timer.pending.size, 0);
  } finally { Date.now = originalNow; h.restore(); timer.restore(); }
});

test('a repeat Paste gesture after the elapsed deadline recovers even before timer dispatch', () => {
  let reads = 0;
  const h = clipboardHarness({ readText() { reads++; return new Promise(() => {}); } });
  const timer = clipboardTimerHarness();
  const originalNow = Date.now;
  let clock = originalNow();
  Date.now = () => clock;
  try {
    h.t.pasteFromClipboard({ type: 'click' });
    clock += 12000;
    assert.equal(h.t.pasteFromClipboard({ type: 'click' }), false);
    assert.equal(reads, 1);
    assert.equal(h.dialog.open, true);
    assert.equal(timer.pending.size, 0);
    h.cancel.fire('click');
    assert.equal(h.t.pasteFromClipboard({ type: 'click' }), true);
    assert.equal(reads, 2);
  } finally { Date.now = originalNow; h.restore(); timer.restore(); }
});
