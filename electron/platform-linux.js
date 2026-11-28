// Linux desktop integration: running on X11, a control pipe for shortcuts, desktop keybindings,
// autostart, the default tools and thumbnails.
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const { spawn, execFile, execFileSync } = require('child_process');

const HOME = os.homedir();
const isWayland = () => !!process.env.WAYLAND_DISPLAY || process.env.XDG_SESSION_TYPE === 'wayland';
const desktop = () => String(process.env.XDG_CURRENT_DESKTOP || process.env.XDG_SESSION_DESKTOP || '').toLowerCase();
const isGnome = () => /gnome|unity|ubuntu|pantheon|budgie|cinnamon/.test(desktop());
const which = (bin) => (process.env.PATH || '/usr/bin:/bin').split(':').some((d) => { try { fs.accessSync(path.join(d, bin), fs.constants.X_OK); return true; } catch { return false; } });

// ─────────────────────────── X11 ───────────────────────────
// Glide needs a window manager that lets it put windows at the screen edge, keep them on top and
// make them click-through: X11 does, Wayland's protocols don't (for an Electron app). Chromium
// picks the platform before main.js runs, so the switch has to be on the command line: launchers
// pass it, and a plain `electron .` gets relaunched with it.
function ensureX11(app) {
  if (!isWayland() || !process.env.DISPLAY) return true; // X11 session, or no XWayland to use
  if (process.argv.some((a) => a === '--ozone-platform=x11') || app.commandLine.getSwitchValue('ozone-platform') === 'x11') return true;
  if (process.env.GLIDE_RELAUNCHED === '1') return true; // don't loop if Chromium ignored it
  app.relaunch({ args: [...process.argv.slice(1), '--ozone-platform=x11'], execPath: process.execPath });
  process.env.GLIDE_RELAUNCHED = '1';
  app.exit(0);
  return false;
}

/** How to start this Glide again from a script or a keybinding (dev runs included). */
function launchCommand(app) {
  const args = app.isPackaged ? [] : [app.getAppPath()];
  args.push('--ozone-platform=x11');
  if (app.commandLine.hasSwitch('no-sandbox') || process.argv.includes('--no-sandbox')) args.push('--no-sandbox');
  return [process.env.APPIMAGE || process.execPath, ...args];
}
const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

// ─────────────────────────── control pipe ───────────────────────────
// A FIFO in the runtime dir: `glide-ctl toggle` writes one line and returns at once (a second
// Electron start would cost ~0.5 s per press). When Glide isn't running the script starts it.
const fifoPath = () => path.join(process.env.XDG_RUNTIME_DIR || os.tmpdir(), `glide-${process.getuid()}.ctl`);

function startControl(app, userDir, onCommand) {
  const fifo = fifoPath();
  try {
    let st = null;
    try { st = fs.lstatSync(fifo); } catch { /* none yet */ }
    if (st && !st.isFIFO()) fs.unlinkSync(fifo);
    if (!st || !st.isFIFO()) execFileSync('mkfifo', ['-m', '600', fifo]);
    // read+write keeps the pipe open between writers (no EOF), non-blocking for libuv
    const fd = fs.openSync(fifo, fs.constants.O_RDWR | fs.constants.O_NONBLOCK);
    const sock = new net.Socket({ fd, readable: true, writable: false });
    let buf = '';
    sock.setEncoding('utf8');
    sock.on('data', (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const cmd = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (cmd) onCommand(cmd);
      }
    });
    sock.on('error', (e) => console.error('[control]', e.message));
  } catch (e) {
    console.error('[control] fifo unavailable', e.message);
  }
  const script = path.join(userDir, 'glide-ctl');
  const launch = launchCommand(app).map(shq).join(' ');
  const body = `#!/bin/sh
# Sends a command to the running Glide (toggle | clipboard | open | quit), or starts it.
cmd="\${1:-toggle}"
f=${shq(fifo)}
if [ -p "$f" ] && timeout 1 sh -c 'printf "%s\\n" "$1" > "$2"' _ "$cmd" "$f" 2>/dev/null; then exit 0; fi
exec ${launch} "--$cmd" >/dev/null 2>&1
`;
  try {
    if (!fs.existsSync(script) || fs.readFileSync(script, 'utf8') !== body) fs.writeFileSync(script, body, { mode: 0o755 });
  } catch (e) { console.error('[control] script', e.message); }
  return script;
}

// ─────────────────────────── shortcuts ───────────────────────────
// X11 sessions: Electron's globalShortcut (XGrabKey) works, main.js uses it as on Windows.
// Wayland: an X11 client only hears keys while one of its own windows is focused, so the desktop
// has to own the shortcut. GNOME (and its relatives) get custom keybindings that run glide-ctl;
// elsewhere Settings shows the command to bind.
const MEDIA_KEYS = 'org.gnome.settings-daemon.plugins.media-keys';
const KB_BASE = '/org/gnome/settings-daemon/plugins/media-keys/custom-keybindings/';
const kbPath = (k) => `${KB_BASE}glide-${k}/`;
const NAMES = { toggle: 'Glide: show or hide', clipboard: 'Glide: search clipboard' };

const KEY_NAMES = {
  space: 'space', enter: 'Return', return: 'Return', tab: 'Tab', up: 'Up', down: 'Down', left: 'Left', right: 'Right',
  home: 'Home', end: 'End', pageup: 'Page_Up', pagedown: 'Page_Down', insert: 'Insert', delete: 'Delete',
  printscreen: 'Print', '`': 'grave', '-': 'minus', '=': 'equal', '[': 'bracketleft', ']': 'bracketright',
  '\\': 'backslash', ';': 'semicolon', "'": 'apostrophe', ',': 'comma', '.': 'period', '/': 'slash',
};
/** 'Super+Shift+X' → '<Super><Shift>x' */
function toGtkAccel(acc) {
  const parts = String(acc || '').split('+').filter(Boolean);
  if (!parts.length) return '';
  const key = parts.pop();
  const mods = parts.map((m) => ({ super: '<Super>', meta: '<Super>', win: '<Super>', cmd: '<Super>', command: '<Super>', ctrl: '<Control>', control: '<Control>', commandorcontrol: '<Control>', alt: '<Alt>', option: '<Alt>', shift: '<Shift>' }[m.toLowerCase()] || '')).join('');
  const k = key.toLowerCase();
  const name = KEY_NAMES[k] || (/^f\d{1,2}$/.test(k) ? key.toUpperCase() : /^num\d$/.test(k) ? 'KP_' + k.slice(3) : k.length === 1 ? k : key);
  return mods + name;
}

const gs = (args) => new Promise((resolve) => execFile('gsettings', args, { timeout: 4000 }, (err, out) => resolve(err ? null : String(out).trim())));
const parseList = (s) => (s && s.includes('[') ? (s.match(/'([^']*)'/g) || []).map((x) => x.slice(1, -1)) : []);

async function gnomeBindings(hotkeys, ctl) {
  const status = {};
  if (!which('gsettings')) { for (const k of Object.keys(hotkeys)) status[k] = 'manual'; return status; }
  let list = parseList(await gs(['get', MEDIA_KEYS, 'custom-keybindings']));
  const changed = { list: false };
  for (const [k, acc] of Object.entries(hotkeys)) {
    const p = kbPath(k);
    const schema = `${MEDIA_KEYS}.custom-keybinding:${p}`;
    const binding = toGtkAccel(acc);
    if (!binding) {
      if (list.includes(p)) { list = list.filter((x) => x !== p); changed.list = true; await gs(['reset-recursively', schema]); }
      status[k] = 'off';
      continue;
    }
    // someone else's custom shortcut on the same keys?
    let taken = false;
    for (const other of list) {
      if (other === p || other.startsWith(`${KB_BASE}glide-`)) continue;
      const b = await gs(['get', `${MEDIA_KEYS}.custom-keybinding:${other}`, 'binding']);
      if (b && b.replace(/'/g, '').toLowerCase() === binding.toLowerCase()) { taken = true; break; }
    }
    if (taken) { status[k] = 'taken'; continue; }
    await gs(['set', schema, 'name', NAMES[k] || `Glide: ${k}`]);
    await gs(['set', schema, 'command', `${shq(ctl)} ${k}`]);
    await gs(['set', schema, 'binding', binding]);
    if (!list.includes(p)) { list.push(p); changed.list = true; }
    status[k] = 'ok';
  }
  if (changed.list) await gs(['set', MEDIA_KEYS, 'custom-keybindings', `[${list.map((x) => `'${x}'`).join(', ')}]`]);
  return status;
}

/**
 * Wayland shortcuts. Returns { toggle: 'ok'|'taken'|'off'|'manual', … }, or null on X11 where
 * Electron's globalShortcut does the job.
 */
async function registerShortcuts(hotkeys, ctl) {
  if (!isWayland()) return null;
  if (isGnome()) return gnomeBindings(hotkeys, ctl);
  const status = {};
  for (const [k, acc] of Object.entries(hotkeys)) status[k] = acc ? 'manual' : 'off';
  return status;
}

// ─────────────────────────── autostart ───────────────────────────
function setAutostart(on, app) {
  const dir = path.join(process.env.XDG_CONFIG_HOME || path.join(HOME, '.config'), 'autostart');
  const file = path.join(dir, 'glide.desktop');
  try {
    if (!on) { fs.rmSync(file, { force: true }); return; }
    fs.mkdirSync(dir, { recursive: true });
    const exec = [...launchCommand(app), '--startup'].map((a) => (/[\s"'\\$`]/.test(a) ? `"${a.replace(/(["\\$`])/g, '\\$1')}"` : a)).join(' ');
    fs.writeFileSync(file, `[Desktop Entry]
Type=Application
Name=Glide
Comment=Sidebar: clipboard history, captures, shelf, todo and now playing
Exec=${exec}
Icon=glide
Terminal=false
X-GNOME-Autostart-enabled=true
`);
  } catch (e) { console.error('[autostart]', e.message); }
}

// ─────────────────────────── tools ───────────────────────────
function terminalCommand() {
  for (const t of ['xdg-terminal-exec', 'ptyxis', 'kgx', 'gnome-terminal', 'konsole', 'xfce4-terminal', 'kitty', 'alacritty', 'foot', 'wezterm', 'xterm']) {
    if (which(t)) return t === 'ptyxis' ? 'ptyxis --new-window' : t;
  }
  return null;
}

function defaultTools() {
  const tools = [
    { id: 'shot', name: 'Screenshot', icon: 'camera', action: { type: 'screenshot' } },
    { id: 'files', name: 'Files', icon: 'folder', action: { type: 'open', target: HOME } },
  ];
  const term = terminalCommand();
  if (term) tools.push({ id: 'term', name: 'Terminal', icon: 'terminal', action: { type: 'command', command: term } });
  for (const [bin, name, icon] of [['gnome-calculator', 'Calculator', 'calculator'], ['kcalc', 'Calculator', 'calculator'], ['gnome-text-editor', 'Notes', 'notebook']]) {
    if (tools.length < 4 && which(bin) && !tools.some((t) => t.name === name)) tools.push({ id: bin, name, icon, action: { type: 'command', command: bin } });
  }
  return tools;
}

function runCommand(cmd) {
  const child = spawn('/bin/sh', ['-c', cmd], { detached: true, stdio: 'ignore', cwd: HOME });
  child.on('error', (e) => console.error('[tool]', e.message));
  child.unref();
}

/** Opens a file, folder or app: .desktop entries launch the app instead of opening the file. */
function openTarget(target, shell) {
  const t = target.replace(/^~(?=\/|$)/, HOME);
  if (/\.desktop$/i.test(t) && which('gio')) return runCommand(`gio launch ${shq(t)}`);
  if (!t.includes('/') && which(t.split(/\s+/)[0])) return runCommand(t); // a bare app name
  return shell.openPath(t);
}

/**
 * The desktop's own screenshot UI through the XDG portal (GNOME, KDE, wlroots…). Resolves with
 * the saved file, or null when cancelled.
 */
async function portalScreenshot() {
  const dbus = require('dbus-next');
  const bus = dbus.sessionBus();
  try {
    const obj = await bus.getProxyObject('org.freedesktop.portal.Desktop', '/org/freedesktop/portal/desktop');
    const shot = obj.getInterface('org.freedesktop.portal.Screenshot');
    const token = 'glide' + crypto.randomBytes(4).toString('hex');
    const sender = bus.name.slice(1).replace(/\./g, '_');
    const reqPath = `/org/freedesktop/portal/desktop/request/${sender}/${token}`;
    const done = new Promise((resolve) => {
      bus.on('message', (m) => {
        if (m.path !== reqPath || m.member !== 'Response') return;
        const [code, results] = m.body;
        const uri = code === 0 && results && results.uri ? results.uri.value : null;
        resolve(uri ? decodeURIComponent(new URL(uri).pathname) : null);
      });
    });
    await bus._addMatch(`type='signal',interface='org.freedesktop.portal.Request',member='Response',path='${reqPath}'`);
    await shot.Screenshot('', { handle_token: new dbus.Variant('s', token), interactive: new dbus.Variant('b', true) });
    return await Promise.race([done, new Promise((r) => setTimeout(() => r(null), 5 * 60 * 1000))]);
  } finally {
    setTimeout(() => { try { bus.disconnect(); } catch { /* */ } }, 100);
  }
}

// ─────────────────────────── thumbnails ───────────────────────────
/** A video's frame: the desktop's thumbnail cache first (Files fills it), else ffmpeg. */
async function videoThumb(file, out) {
  const uri = 'file://' + file.split('/').map(encodeURIComponent).join('/');
  const md5 = crypto.createHash('md5').update(uri).digest('hex');
  const cache = path.join(process.env.XDG_CACHE_HOME || path.join(HOME, '.cache'), 'thumbnails');
  for (const size of ['x-large', 'large', 'normal']) {
    const p = path.join(cache, size, md5 + '.png');
    if (fs.existsSync(p)) return p;
  }
  if (!which('ffmpeg')) return null;
  await new Promise((resolve) => {
    execFile('ffmpeg', ['-loglevel', 'error', '-y', '-ss', '0.5', '-i', file, '-frames:v', '1', '-vf', 'scale=480:-2', out], { timeout: 15000 }, () => resolve());
  });
  return fs.existsSync(out) ? out : null;
}

function picturesDir(app) {
  try { return app.getPath('pictures'); } catch { return path.join(HOME, 'Pictures'); }
}

/** Where this desktop's screenshots land (GNOME, KDE and most others: Pictures/Screenshots). */
function screenshotsDir(app) {
  const pics = picturesDir(app);
  for (const d of [path.join(pics, 'Screenshots'), path.join(pics, 'Screenshot'), pics]) if (fs.existsSync(d)) return d;
  return path.join(pics, 'Screenshots');
}

/** GNOME's screen recordings, shown beside the screenshots when they live elsewhere. */
function screencastsDir(app) {
  let videos;
  try { videos = app.getPath('videos'); } catch { videos = path.join(HOME, 'Videos'); }
  const d = path.join(videos, 'Screencasts');
  return fs.existsSync(d) ? d : null;
}

// ─────────────────────────── wallpaper ───────────────────────────
/**
 * The desktop wallpaper and how it's laid out: { file, mode } (mode as GNOME names it: zoom,
 * scaled, stretched, centered, wallpaper, spanned). GNOME and relatives via gsettings, KDE from
 * its config. null when unknown or not an image file.
 */
let wpCache = { at: 0, dark: null, value: null };
async function wallpaper(dark) {
  if (Date.now() - wpCache.at < 4000 && wpCache.dark === dark) return wpCache.value;
  let value = null;
  try {
    if (which('gsettings')) {
      const schema = /cinnamon/.test(desktop()) ? 'org.cinnamon.desktop.background' : /mate/.test(desktop()) ? 'org.mate.background' : 'org.gnome.desktop.background';
      const get = (k) => gs(['get', schema, k]).then((v) => (v ? v.replace(/^'|'$/g, '') : ''));
      let uri = dark ? await get('picture-uri-dark') : '';
      if (!uri) uri = await get('picture-uri');
      if (!uri) uri = await get('picture-filename'); // MATE
      const mode = (await get('picture-options')) || 'zoom';
      const file = uri.startsWith('file://') ? decodeURIComponent(new URL(uri).pathname) : uri;
      if (file && /\.(jpe?g|png|webp|bmp|gif)$/i.test(file) && fs.existsSync(file)) value = { file, mode };
    }
    if (!value) {
      // KDE Plasma: the first Image= of the desktop containment
      const rc = path.join(process.env.XDG_CONFIG_HOME || path.join(HOME, '.config'), 'plasma-org.kde.plasma.desktop-appletsrc');
      const m = fs.existsSync(rc) && /^Image=(.+)$/m.exec(fs.readFileSync(rc, 'utf8'));
      if (m) {
        let f = m[1].trim().replace(/^file:\/\//, '');
        if (fs.existsSync(f) && fs.statSync(f).isDirectory()) {
          // a wallpaper package: pick its largest image
          const dir = path.join(f, 'contents', 'images');
          const imgs = fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => /\.(jpe?g|png|webp)$/i.test(n)) : [];
          imgs.sort((a, b) => (parseInt(b, 10) || 0) - (parseInt(a, 10) || 0));
          f = imgs.length ? path.join(dir, imgs[0]) : '';
        }
        if (f && fs.existsSync(f)) value = { file: f, mode: 'zoom' };
      }
    }
  } catch { /* unknown */ }
  wpCache = { at: Date.now(), dark, value };
  return value;
}

module.exports = {
  wallpaper,
  isWayland, isGnome, ensureX11, launchCommand, startControl, registerShortcuts, toGtkAccel, setAutostart,
  defaultTools, runCommand, openTarget, portalScreenshot, videoThumb, screenshotsDir, screencastsDir, which,
};
