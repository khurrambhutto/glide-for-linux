// Linux bridge with the same shape as native-win32.js.
//
// Glide runs on X11 here (XWayland under a Wayland session; see platform.js): Electron can't
// place, stack or click-through windows on Wayland itself. Every Wayland compositor bridges its
// clipboard to XWayland, so the X11 CLIPBOARD selection sees copies from every app, and XFixes
// tells us the moment its owner changes. What X11/Wayland deliberately don't offer to clients
// (other apps' windows, synthetic input, global cursor state) is stubbed out and the callers
// cope (main.js uses pointer events from Glide's own windows instead).
const fs = require('fs');
const path = require('path');

// ───────────────────────────── X11 (koffi) ─────────────────────────────
let X = null; // { dpy, eventBase, fn } once XFixes selection events are on
function x11() {
  if (X !== null) return X;
  X = false;
  if (!process.env.DISPLAY) return X;
  try {
    const koffi = require('koffi');
    const xlib = koffi.load('libX11.so.6');
    const xfixes = koffi.load('libXfixes.so.3');
    const fn = {
      XOpenDisplay: xlib.func('void *XOpenDisplay(const char *name)'),
      XDefaultRootWindow: xlib.func('unsigned long XDefaultRootWindow(void *dpy)'),
      XInternAtom: xlib.func('unsigned long XInternAtom(void *dpy, const char *name, int onlyIfExists)'),
      XPending: xlib.func('int XPending(void *dpy)'),
      XNextEvent: xlib.func('int XNextEvent(void *dpy, _Out_ uint8_t *ev)'),
      XFlush: xlib.func('int XFlush(void *dpy)'),
      XCloseDisplay: xlib.func('int XCloseDisplay(void *dpy)'),
      XFixesQueryExtension: xfixes.func('int XFixesQueryExtension(void *dpy, _Out_ int *eventBase, _Out_ int *errorBase)'),
      XFixesSelectSelectionInput: xfixes.func('void XFixesSelectSelectionInput(void *dpy, unsigned long win, unsigned long selection, unsigned long mask)'),
    };
    const dpy = fn.XOpenDisplay(null);
    if (!dpy) return X;
    const eb = [0]; const erb = [0];
    if (!fn.XFixesQueryExtension(dpy, eb, erb)) { fn.XCloseDisplay(dpy); return X; }
    X = { dpy, eventBase: eb[0], fn, ev: Buffer.alloc(192), selecting: false };
  } catch (e) {
    console.error('[native-linux] X11 unavailable:', e.message);
    X = false;
  }
  return X;
}

// ───────────────────────────── clipboard ─────────────────────────────
let clipSeq = 0;
let listening = false;
const { clipboard } = (() => { try { return require('electron'); } catch { return {}; } })();
const RAW_PREFIX = 'electron application/osclipboard;format="';
const RAW = (f) => `${RAW_PREFIX}${f}"`;

/** Starts XFixes selection-owner notifications. Returns false when only polling will do. */
function listenClipboard() {
  const x = x11();
  if (!x) return false;
  if (!x.selecting) {
    x.fn.XFixesSelectSelectionInput(x.dpy, x.fn.XDefaultRootWindow(x.dpy), x.fn.XInternAtom(x.dpy, 'CLIPBOARD', 0), 1 /* SetSelectionOwnerNotifyMask */);
    x.fn.XFlush(x.dpy);
    x.selecting = true;
  }
  listening = true;
  return true;
}
function unlistenClipboard() { listening = false; }

/**
 * A counter that moves whenever the clipboard changes. With XFixes it drains pending
 * selection-owner events (non-blocking, no round trip to the clipboard owner); without it, the
 * caller's poll falls back to reading the text (see clipboard.js).
 */
function clipboardSequence() {
  const x = listening && x11();
  if (!x) return clipSeq;
  try {
    while (x.fn.XPending(x.dpy) > 0) {
      x.fn.XNextEvent(x.dpy, x.ev);
      if (x.ev.readInt32LE(0) === x.eventBase) clipSeq++;
    }
  } catch { /* display gone */ }
  return clipSeq;
}
const clipboardEvents = () => !!(listening && x11());

/** The raw X11 targets on offer: ['text/plain', 'image/png', 'x-kde-passwordManagerHint', …]. */
async function clipboardTargets(items) {
  const out = new Set();
  for (const it of items || (await clipboard.read())) {
    for (const t of it.types) out.add(t.startsWith(RAW_PREFIX) ? t.slice(RAW_PREFIX.length, -1) : t);
  }
  return out;
}

async function readRaw(items, target) {
  for (const it of items) {
    for (const t of [target, RAW(target)]) {
      if (!it.types.includes(t)) continue;
      try {
        const b = await it.getType(t);
        return b && typeof b.text === 'function' ? await b.text() : String(b || '');
      } catch { /* next */ }
    }
  }
  return null;
}

/**
 * Password managers mark what they copy (KeePassXC, KDE: x-kde-passwordManagerHint = "secret").
 * Async here: Electron 44's clipboard is promise-based.
 */
async function clipboardIsSensitive(items) {
  try {
    items = items || (await clipboard.read());
    const targets = await clipboardTargets(items);
    if (!targets.has('x-kde-passwordManagerHint')) return false;
    const v = await readRaw(items, 'x-kde-passwordManagerHint');
    return v == null || v.trim() === '' || /secret/i.test(v);
  } catch { return false; }
}

async function hasFileDrop(items) {
  try {
    const targets = await clipboardTargets(items);
    return targets.has('text/uri-list') || targets.has('x-special/gnome-copied-files');
  } catch { return false; }
}

function uriToPath(u) {
  if (!/^file:\/\//i.test(u)) return null;
  try { return decodeURIComponent(new URL(u).pathname); } catch { return null; }
}

/** Files copied in a file manager (Nautilus, Dolphin, Thunar…), as absolute paths. */
async function readClipboardFiles(items) {
  try {
    items = items || (await clipboard.read());
    const gnome = await readRaw(items, 'x-special/gnome-copied-files');
    const list = gnome != null ? gnome.split(/\r?\n/).slice(1) : String((await readRaw(items, 'text/uri-list')) || '').split(/\r?\n/);
    return list.map((l) => l.trim()).filter((l) => l && !l.startsWith('#')).map(uriToPath).filter(Boolean);
  } catch { return []; }
}

/** Puts real files on the clipboard (paste into a file manager, chat or browser upload). */
async function writeClipboardFiles(files) {
  files = (files || []).filter(Boolean);
  if (!files.length || !clipboard) return false;
  const { ClipboardItem } = require('electron');
  const uris = files.map((f) => 'file://' + f.split('/').map(encodeURIComponent).join('/'));
  const blob = (s) => new Blob([s], { type: 'application/octet-stream' });
  try {
    await clipboard.write([new ClipboardItem({
      'text/plain': files.join('\n'),
      [RAW('text/uri-list')]: blob(uris.join('\r\n') + '\r\n'),
      [RAW('x-special/gnome-copied-files')]: blob('copy\n' + uris.join('\n')),
    })]);
    return true;
  } catch (e) {
    console.error('[native-linux] write files', e.message);
    return false;
  }
}

// ───────────────────────────── system ─────────────────────────────
function hasBattery() {
  try {
    return fs.readdirSync('/sys/class/power_supply').some((n) => {
      try { return fs.readFileSync(path.join('/sys/class/power_supply', n, 'type'), 'utf8').trim() === 'Battery'; } catch { return false; }
    });
  } catch { return false; }
}

function processPath(pid) {
  try { return fs.readlinkSync(`/proc/${pid}/exe`); } catch { return null; }
}

function fileDescription(file) {
  if (!file) return null;
  const base = path.basename(file);
  return base.charAt(0).toUpperCase() + base.slice(1);
}

/** The X11 window id behind a BrowserWindow (for logs and diagnostics). */
function hwndOf(win) {
  const b = win.getNativeWindowHandle();
  return b.length >= 8 ? b.readBigUInt64LE(0) : BigInt(b.readUInt32LE(0));
}

/**
 * Keeps a window out of the dock, taskbar and window switcher (_NET_WM_STATE_SKIP_TASKBAR and
 * _SKIP_PAGER), asked of the window manager the EWMH way. Electron's setSkipTaskbar is lost once
 * the window is mapped (GNOME's dock then shows a generic icon), and it won't resend it.
 */
let skipMsg = null;
function skipTaskbar(win) {
  const x = x11();
  if (!x) return false;
  try {
    const koffi = require('koffi');
    if (!skipMsg) {
      const xlib = koffi.load('libX11.so.6');
      koffi.struct('GlideClientMessage', {
        type: 'int', serial: 'unsigned long', send_event: 'int', display: 'void *', window: 'unsigned long',
        message_type: 'unsigned long', format: 'int', l: koffi.array('long', 5),
      });
      skipMsg = {
        send: xlib.func('int XSendEvent(void *dpy, unsigned long w, int propagate, long mask, GlideClientMessage *ev)'),
        state: x.fn.XInternAtom(x.dpy, '_NET_WM_STATE', 0),
        taskbar: x.fn.XInternAtom(x.dpy, '_NET_WM_STATE_SKIP_TASKBAR', 0),
        pager: x.fn.XInternAtom(x.dpy, '_NET_WM_STATE_SKIP_PAGER', 0),
      };
    }
    const ev = {
      type: 33 /* ClientMessage */, serial: 0, send_event: 1, display: x.dpy, window: hwndOf(win),
      message_type: skipMsg.state, format: 32, l: [1 /* add */, skipMsg.taskbar, skipMsg.pager, 1, 0],
    };
    // SubstructureRedirect | SubstructureNotify, to the root: how EWMH asks the window manager
    skipMsg.send(x.dpy, x.fn.XDefaultRootWindow(x.dpy), 0, (1 << 20) | (1 << 19), ev);
    x.fn.XFlush(x.dpy);
    return true;
  } catch (e) {
    console.error('[native-linux] skip taskbar', e.message);
    return false;
  }
}

// What Linux desktops don't let one client do to another (or that Glide doesn't need here).
const nothing = () => null;
const no = () => false;
const noop = () => {};

module.exports = {
  // clipboard
  listenClipboard, unlistenClipboard, clipboardSequence, clipboardEvents, clipboardIsSensitive, hasFileDrop,
  readClipboardFiles, writeClipboardFiles, clipboardTargets,
  // system
  hasBattery, processPath, fileDescription, hwndOf, skipTaskbar,
  // input: no synthetic keys or global button state on Wayland (and Glide doesn't paste for you)
  sendCombo: () => 0, releaseModifiers: noop, isMouseDown: no, isLeftDown: no,
  // windows of other apps: not visible to a Wayland client
  foregroundWindow: () => 0, focusWindow: noop, forceForeground: noop, windowPid: () => 0,
  processPathOfWindow: nothing, windowClass: () => '', isFullscreenBusy: no,
  // Windows-only window tweaks and companions
  excludeFromCapture: noop, makeToolWindow: noop, exStyle: () => ({}),
  findQuickTodo: nothing, flushQuickTodo: noop, quitQuickTodo: noop,
  // no silent screen grabs on Wayland: the glass uses its tint (see App.jsx)
  captureRegion: nothing, captureRegionAsync: async () => null,
  raw: {},
};
