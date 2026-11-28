// "Now playing" on Linux: MPRIS over the session D-Bus (Spotify, Firefox, Chromium-based
// browsers, VLC, mpv with mpris, Rhythmbox, Elisa…). Same state shape as media.js on Windows.
const fs = require('fs');

const PREFIX = 'org.mpris.MediaPlayer2.';
const PATH = '/org/mpris/MediaPlayer2';
const PLAYER = 'org.mpris.MediaPlayer2.Player';
const MAX_ART = 6 * 1024 * 1024;

const val = (v) => (v && typeof v === 'object' && 'value' in v && 'signature' in v ? v.value : v);
const num = (v) => { const n = Number(val(v)); return Number.isFinite(n) ? n : 0; };

class Media {
  constructor({ onChange }) {
    this.onChange = onChange;
    this.state = null;
    this.art = null;
    this.mediaOn = true;
    this.players = new Map(); // bus name → { name, identity, status, meta, position, positionAt, canNext, canPrev, touched, player }
    this.artUrl = null;
    this.emitT = null;
  }

  boost() { /* Windows-only presentation boost */ }

  setMedia(on) {
    this.mediaOn = on;
    if (!on) { this.state = null; this.art = null; this.onChange(); } else this.emit();
  }

  async start() {
    if (this.bus) return;
    let dbus;
    try { dbus = require('dbus-next'); } catch (e) { console.error('[media] dbus-next missing', e.message); return; }
    try {
      this.bus = dbus.sessionBus();
      this.bus.on('error', (e) => console.error('[media] bus', e.message));
      const obj = await this.bus.getProxyObject('org.freedesktop.DBus', '/org/freedesktop/DBus');
      this.dbusIface = obj.getInterface('org.freedesktop.DBus');
      this.dbusIface.on('NameOwnerChanged', (name, oldOwner, newOwner) => {
        if (!name.startsWith(PREFIX)) return;
        if (newOwner) this.add(name); else this.drop(name);
      });
      for (const name of await this.dbusIface.ListNames()) if (name.startsWith(PREFIX)) this.add(name);
    } catch (e) {
      console.error('[media] no session bus', e.message);
      this.bus = null;
    }
  }

  async add(name) {
    if (this.players.has(name)) return;
    const p = { name, identity: '', status: 'Stopped', meta: {}, position: 0, positionAt: Date.now(), canNext: false, canPrev: false, touched: 0 };
    this.players.set(name, p);
    try {
      const obj = await this.bus.getProxyObject(name, PATH);
      p.props = obj.getInterface('org.freedesktop.DBus.Properties');
      p.player = obj.getInterface(PLAYER);
      try { p.identity = String(val(await p.props.Get('org.mpris.MediaPlayer2', 'Identity')) || ''); } catch { /* optional */ }
      this.apply(p, await p.props.GetAll(PLAYER));
      p.props.on('PropertiesChanged', (iface, changed) => {
        if (iface !== PLAYER) return;
        const statusBefore = p.status;
        this.apply(p, changed);
        // Position isn't signalled: read it again whenever the track or the playback state moves.
        if ('Metadata' in changed || 'PlaybackStatus' in changed) this.refreshPosition(p);
        if (p.status === 'Playing' && statusBefore !== 'Playing') p.touched = Date.now();
        this.emitSoon();
      });
      p.player.on('Seeked', (pos) => { p.position = num(pos) / 1e6; p.positionAt = Date.now(); this.emitSoon(); });
      if (p.status === 'Playing') p.touched = Date.now();
      this.emitSoon();
    } catch (e) {
      this.players.delete(name);
    }
  }

  drop(name) {
    const p = this.players.get(name);
    if (!p) return;
    try { p.props && p.props.removeAllListeners(); p.player && p.player.removeAllListeners(); } catch { /* */ }
    this.players.delete(name);
    this.emitSoon();
  }

  apply(p, props) {
    if ('PlaybackStatus' in props) p.status = String(val(props.PlaybackStatus));
    if ('Metadata' in props) {
      const m = val(props.Metadata) || {};
      p.meta = Object.fromEntries(Object.entries(m).map(([k, v]) => [k, val(v)]));
    }
    if ('Position' in props) { p.position = num(props.Position) / 1e6; p.positionAt = Date.now(); }
    if ('CanGoNext' in props) p.canNext = !!val(props.CanGoNext);
    if ('CanGoPrevious' in props) p.canPrev = !!val(props.CanGoPrevious);
  }

  async refreshPosition(p) {
    try { p.position = num(await p.props.Get(PLAYER, 'Position')) / 1e6; p.positionAt = Date.now(); this.emitSoon(); } catch { /* not supported */ }
  }

  /** The player worth showing: whatever plays (most recently started first), else the last paused one. */
  active() {
    const list = [...this.players.values()].filter((p) => p.meta['xesam:title']);
    const playing = list.filter((p) => p.status === 'Playing').sort((a, b) => b.touched - a.touched);
    if (playing.length) return playing[0];
    return list.filter((p) => p.status === 'Paused').sort((a, b) => b.touched - a.touched)[0] || null;
  }

  emitSoon() { clearTimeout(this.emitT); this.emitT = setTimeout(() => this.emit(), 60); }

  async emit() {
    if (this.mediaOn === false) return;
    const p = this.active();
    if (!p) {
      if (this.state) { this.state = null; this.art = null; this.artUrl = null; this.onChange(); }
      return;
    }
    const m = p.meta;
    const artist = Array.isArray(m['xesam:artist']) ? m['xesam:artist'].join(', ') : String(m['xesam:artist'] || '');
    const artUrl = String(m['mpris:artUrl'] || '');
    if (artUrl !== this.artUrl) {
      this.artUrl = artUrl;
      this.art = artUrl ? await loadArt(artUrl) : null;
      if (this.artUrl !== artUrl) return; // a newer track arrived while loading
    }
    const playing = p.status === 'Playing';
    const elapsed = playing ? (Date.now() - p.positionAt) / 1000 : 0;
    this.state = {
      app: prettyApp(p.identity, p.name), appId: p.name,
      title: String(m['xesam:title'] || ''), artist, album: String(m['xesam:album'] || ''),
      playing, canPrev: p.canPrev, canNext: p.canNext,
      position: Math.max(0, p.position + elapsed), duration: num(m['mpris:length']) / 1e6, updated: Date.now(),
      hasArt: !!this.art, artKey: this.art ? `${artUrl.length}:${this.art.length}` : null,
    };
    this.onChange();
  }

  /** toggle | next | prev, sent to the player that's on show. */
  async command(cmd) {
    const p = this.active();
    if (!p || !p.player) return;
    try {
      if (cmd === 'toggle') await p.player.PlayPause();
      else if (cmd === 'next') await p.player.Next();
      else if (cmd === 'prev') await p.player.Previous();
    } catch (e) { console.error('[media] command', cmd, e.message); }
  }

  stop() {
    clearTimeout(this.emitT);
    try { this.bus && this.bus.disconnect(); } catch { /* */ }
    this.bus = null;
  }
}

async function loadArt(url) {
  try {
    if (url.startsWith('file://')) {
      const file = decodeURIComponent(new URL(url).pathname);
      const st = await fs.promises.stat(file);
      return st.size <= MAX_ART ? await fs.promises.readFile(file) : null;
    }
    if (/^https?:\/\//i.test(url)) {
      const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
      if (!res.ok) return null;
      const buf = Buffer.from(await res.arrayBuffer());
      return buf.length <= MAX_ART ? buf : null;
    }
    const m = /^data:image\/[\w+.-]+;base64,(.*)$/i.exec(url);
    if (m) return Buffer.from(m[1], 'base64');
  } catch { /* no art */ }
  return null;
}

function prettyApp(identity, name) {
  if (identity) { const s = identity.replace(/^Mozilla /, ''); return s.charAt(0).toUpperCase() + s.slice(1); }
  const base = name.slice(PREFIX.length).split('.')[0];
  return base ? base.charAt(0).toUpperCase() + base.slice(1) : 'Media';
}

module.exports = { Media };
