// Fragmented Screen — server. No required dependency: mediasoup (live sources)
// and qrcode (QR codes) are loaded if they are installed.
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { createLive, listNdiSources, NDI_NAME } from './live.js';
import { startOsc } from './osc.js';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const PUB = path.join(DIR, 'public');
const DATA = path.resolve(process.env.DATA_DIR || path.join(DIR, 'data'));
const MEDIA = path.join(DATA, 'media');
const STATE_FILE = path.join(DATA, 'state.json');
const CONFIGS = path.join(DATA, 'configs');
const PORT = +(process.env.PORT || 8080);
const MAX_UPLOAD = +(process.env.MAX_UPLOAD_MB || 4096) * 1024 * 1024;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const OSC_PORT = process.env.OSC_PORT === undefined ? 9000 : +process.env.OSC_PORT || 0;
const OSC_FROM = (process.env.OSC_FROM || '').split(',').map((x) => x.trim()).filter(Boolean);

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

// IPv4 addresses of this machine on the network (re-read regularly: Wi-Fi, DHCP…).
let addrCache = { at: 0, list: [] };
function addresses() {
  if (Date.now() - addrCache.at > 5000) {
    const list = [];
    for (const ifs of Object.values(os.networkInterfaces()))
      for (const i of ifs || []) if (i.family === 'IPv4' && !i.internal && !i.address.startsWith('169.254.')) list.push(i.address);
    addrCache = { at: Date.now(), list };
  }
  return addrCache.list;
}

await fsp.mkdir(MEDIA, { recursive: true });
await fsp.mkdir(CONFIGS, { recursive: true });
for (const f of await fsp.readdir(MEDIA)) if (f.startsWith('.upload-')) await fsp.rm(path.join(MEDIA, f), { force: true });

// ---------- state ----------
// How a screen shows its content, per screen:
//   fit    — in "one content per screen" mode: fill (crop to cover), fit (whole picture, black bars) or stretch
//   rotate — the picture turned clockwise by 0, 90, 180 or 270 degrees, in both modes (device mounted sideways)
const FITS = { fill: 'fill', cover: 'fill', fit: 'fit', contain: 'fit', stretch: 'stretch' };
const fitOr = (v, d) => (typeof v === 'string' && FITS[v.trim().toLowerCase()]) || d;
const rotateOr = (v, d) => {
  const n = typeof v === 'string' && v.trim() ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isFinite(n)) return d;
  const r = ((Math.round(n) % 360) + 360) % 360;
  return r % 90 ? d : r;
};
// liveDelay: how long (ms) every screen holds a live picture before showing it. Longer rides over Wi-Fi
// trouble, shorter reacts faster; one value for all, so neighbouring screens stay aligned.
const LIVE_DELAYS = [40, 80, 120, 250];
const EMPTY = { mode: 'mosaic', loop: true, liveDelay: 120, mosaicSource: null, startedAt: Date.now(), identify: false, host: '', configName: '', screens: [], live: [], playlists: [], durations: {}, nextScreen: 1, nextLive: 1, nextPlaylist: 1 };
async function readState(file) {
  const saved = JSON.parse(await fsp.readFile(file, 'utf8'));
  if (!saved || !Array.isArray(saved.screens) || !Array.isArray(saved.live)) throw new Error('unexpected content');
  for (const sc of saved.screens) if (sc && typeof sc === 'object') { sc.fit = fitOr(sc.fit, 'fill'); sc.rotate = rotateOr(sc.rotate, 0); }   // a state saved by an older version
  return { ...EMPTY, ...saved, playlists: Array.isArray(saved.playlists) ? saved.playlists : [], durations: { ...(saved.durations || {}) } };
}
let state = { ...EMPTY };
try {
  state = await readState(STATE_FILE);
  await fsp.copyFile(STATE_FILE, STATE_FILE + '.bak');      // a backup of the last readable state
} catch (e) {
  if (e.code !== 'ENOENT') {
    // Damaged file: set it aside (nothing is deleted) and fall back to the backup if there is one.
    const aside = `${STATE_FILE}.unreadable-${Date.now()}`;
    await fsp.rename(STATE_FILE, aside).catch(() => {});
    try {
      state = await readState(STATE_FILE + '.bak');
      console.warn(`Unreadable state (${e.message}), set aside as ${aside}: using the backup instead.`);
    } catch {
      console.warn(`Unreadable state (${e.message}), set aside as ${aside}: starting from an empty state.`);
    }
  }
}

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime', '.png': 'image/png', '.jpg': 'image/jpeg' };
const isVideo = (name) => (TYPES[path.extname(name).toLowerCase()] || '').startsWith('video/');

// Videos on disk: name → version (file date), so a replaced file is never played from a cache.
let media = [];
const mediaVersion = new Map();
async function refreshMedia() {
  const names = (await fsp.readdir(MEDIA)).filter((f) => !f.startsWith('.') && isVideo(f)).sort((a, b) => a.localeCompare(b));
  mediaVersion.clear();
  for (const n of names) {
    try { mediaVersion.set(n, Math.round((await fsp.stat(path.join(MEDIA, n))).mtimeMs)); } catch {}
  }
  media = names.filter((n) => mediaVersion.has(n));
}
await refreshMedia();
for (const n of Object.keys(state.durations)) if (!media.includes(n)) delete state.durations[n];

const clients = new Map();     // cid -> { res, screenId, last }
const screenErr = new Map();   // screenId -> error message shown by that screen (not persisted)

let QR = null;
try { QR = (await import('qrcode')).default; } catch {}

// Address written in the QR codes: BASE_URL, else the address chosen in the admin, else the first one found.
function hostIp() {
  if (process.env.HOST_IP) return process.env.HOST_IP;
  const list = addresses();
  return list.includes(state.host) ? state.host : list[0] || '127.0.0.1';
}
const baseUrl = () => process.env.BASE_URL || `http://${hostIp()}:${PORT}`;

let sendPending = false, saveTimer = null, saving = Promise.resolve();   // used by changed(), below
const osc = { active: false, why: '', log: [] };                          // OSC receiver, see below
const live = await createLive({ fallbackIp: hostIp, isClient: (cid) => clients.has(cid), onChange: () => changed(false) });

// Saved configurations (one JSON file each, in data/configs).
let configs = [];
async function refreshConfigs() {
  const list = [];
  for (const f of await fsp.readdir(CONFIGS)) {
    if (!f.endsWith('.json') || f.startsWith('.')) continue;
    try { list.push({ name: f.slice(0, -5), savedAt: Math.round((await fsp.stat(path.join(CONFIGS, f))).mtimeMs) }); } catch {}
  }
  configs = list.sort((a, b) => a.name.localeCompare(b.name));
}
await refreshConfigs();

// A source as sent to the pages. File: v changes when the file is replaced, dur is the loop
// length shared by everyone. Live: gen changes when pages must reconnect.
function resolve(src) {
  if (!src) return null;
  if (src.type === 'file') return media.includes(src.id) ? { type: 'file', id: src.id, v: mediaVersion.get(src.id), dur: state.durations[src.id] || 0 } : null;
  if (src.type === 'playlist') {
    // Playlist: its videos, in order. v changes as soon as the list or one of the files changes.
    const pl = state.playlists.find((x) => x.id === src.id);
    const items = pl ? pl.items.filter((f) => media.includes(f)).map((f) => ({ id: f, v: mediaVersion.get(f), dur: state.durations[f] || 0 })) : [];
    return items.length ? { type: 'playlist', id: pl.id, v: items.map((i) => i.id + '@' + i.v).join('|'), items } : null;
  }
  const l = state.live.find((x) => x.id === src.id);
  return l ? { type: 'live', id: l.id, gen: live ? live.info(l.id).gen : 0 } : null;
}

const maskUrl = (u) => u.replace(/\/\/([^/@:]*):[^/@]*@/, '//$1:***@');   // no RTSP password shown in the admin

function adminView() {
  const online = {};
  for (const c of clients.values()) if (c.screenId) online[c.screenId] = (online[c.screenId] || 0) + 1;
  return {
    mode: state.mode, loop: state.loop, liveDelay: state.liveDelay, mosaicSource: resolve(state.mosaicSource), startedAt: state.startedAt, identify: state.identify,
    playlists: state.playlists, durations: state.durations, configs, configName: state.configName,
    osc: { port: OSC_PORT, active: osc.active, why: osc.why, from: OSC_FROM, log: osc.log },
    baseUrl: baseUrl(), host: hostIp(), addresses: addresses(), hostLocked: !!(process.env.BASE_URL || process.env.HOST_IP),
    liveAvailable: !!live, qrAvailable: !!QR, media,
    admins: [...clients.values()].filter((c) => !c.screenId).length,      // admin pages currently open
    // What live sources can use on this machine, for the admin's Setup section.
    tools: live ? { checking: live.checking, ffmpeg: live.tools.ffmpeg && { from: live.tools.ffmpeg.from, version: live.tools.ffmpeg.version }, ndi: live.tools.ndi } : null,
    platform: process.platform, desktop: !!process.env.FS_DESKTOP,
    rtc: live ? live.counts().transports : 0,
    // How live video is getting through: per source, and per page receiving one (screen 0: an admin page's preview).
    health: live ? { sources: live.health().sources, pages: live.health().pages.map(({ cid, ...p }) => ({ screen: clients.get(cid)?.screenId || 0, ...p })) } : null,
    screens: state.screens.map((s) => ({ ...s, source: resolve(s.source), online: online[s.id] || 0, err: online[s.id] ? screenErr.get(s.id) || '' : '' })),
    live: state.live.map((l) => ({ ...l, url: maskUrl(l.url || ''), ...(live ? live.info(l.id) : { status: 'unavailable', gen: 0 }) })),
  };
}

// A screen page only gets what concerns it: moving frame 3 only wakes screen 3.
function screenView(id) {
  const s = state.screens.find((x) => x.id === id);
  if (!s) return { unknown: true, identify: state.identify };
  return {
    // t0: this screen was given its own start time (playback cued over OSC for it alone).
    mode: state.mode, loop: state.loop, liveDelay: state.liveDelay, identify: state.identify, startedAt: Math.max(state.startedAt, s.t0 || 0), rect: s.rect, fit: s.fit || 'fill', rotate: s.rotate || 0,
    source: resolve(state.mode === 'mosaic' ? state.mosaicSource : s.source),
  };
}

function push(c, view) {
  const text = JSON.stringify(view);
  if (text === c.last) return;
  if (c.res.writableLength > 1_000_000) return c.res.destroy();   // a page that stopped reading: cut it, it will reconnect
  c.last = text;
  c.res.write(`data: {"state":${text}}\n\n`);
}

function save() {
  const text = JSON.stringify(state, null, 1);
  // Write fully to disk, then rename: no half-written file if the machine goes down.
  saving = saving.then(async () => {
    const fh = await fsp.open(STATE_FILE + '.tmp', 'w');
    try { await fh.writeFile(text); await fh.sync(); } finally { await fh.close(); }
    await fsp.rename(STATE_FILE + '.tmp', STATE_FILE);
  }).catch((e) => console.error('Could not save the state:', e.message));
  return saving;
}
// Screens are told at once. Admin pages, which get the whole state, are told at most
// 20 times a second: a flood of OSC messages must not drown them.
let adminTimer = null, lastAdminPush = 0;
function pushAdmins() {
  adminTimer = null; lastAdminPush = Date.now();
  let view = null;
  for (const c of clients.values()) if (!c.screenId) push(c, (view ||= adminView()));
}
function changed(persist = true) {
  if (persist && !saveTimer) saveTimer = setTimeout(() => { saveTimer = null; save(); }, 400);
  if (sendPending) return;
  sendPending = true;
  setImmediate(() => {
    sendPending = false;
    for (const c of clients.values()) if (c.screenId) push(c, screenView(c.screenId));
    if (!adminTimer) adminTimer = setTimeout(pushAdmins, Math.max(0, 50 - (Date.now() - lastAdminPush)));
  });
}

// ---------- HTTP helpers ----------
const json = (res, obj, code = 200) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); };
const fail = (res, code, msg, extra = {}) => { res.writeHead(code, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', ...extra }); res.end(msg); };

async function body(req) {
  if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) throw new HttpError(415, 'content-type application/json expected');
  const chunks = []; let size = 0;
  for await (const chunk of req) { size += chunk.length; if (size > 1e6) throw new HttpError(413, 'request too large'); chunks.push(chunk); }
  if (!size) return {};
  let v;
  try { v = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new HttpError(400, 'invalid JSON'); }
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new HttpError(400, 'JSON object expected');
  return v;
}

// Optional admin password: HTTP Basic authentication, handled by the browser.
function isAdmin(req) {
  if (!ADMIN_PASSWORD) return true;
  const h = req.headers.authorization || '';
  if (!h.startsWith('Basic ')) return false;
  const given = Buffer.from(Buffer.from(h.slice(6), 'base64').toString('utf8').split(':').slice(1).join(':'));
  const wanted = Buffer.from(ADMIN_PASSWORD);
  return given.length === wanted.length && crypto.timingSafeEqual(given, wanted);
}
function admin(req) {
  if (!isAdmin(req)) throw Object.assign(new HttpError(401, 'password required'), { headers: { 'www-authenticate': 'Basic realm="Fragmented Screen", charset="UTF-8"' } });
}

// A page from another site, open on a device of the network, must not be able to drive the server.
function sameOrigin(req) {
  const o = req.headers.origin;
  if (!o) return true;
  try { return new URL(o).host === req.headers.host; } catch { return false; }
}

// Static files with Range support (required by <video>, especially on iOS).
async function sendFile(req, res, root, rel) {
  const file = path.join(root, rel);
  if (rel.includes('\0') || !file.startsWith(root + path.sep)) return fail(res, 403, 'interdit');
  let st;
  try { st = await fsp.stat(file); } catch { return fail(res, 404, 'not found'); }
  if (!st.isFile()) return fail(res, 404, 'not found');
  const head = {
    'content-type': TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream', 'accept-ranges': 'bytes',
    'last-modified': st.mtime.toUTCString(),
    'cache-control': root === MEDIA ? 'public, max-age=3600' : 'no-cache',
  };
  const stream = (opts) => {
    if (req.method === 'HEAD') return res.end();
    const rs = fs.createReadStream(file, opts);
    rs.on('error', () => res.destroy());
    res.on('close', () => rs.destroy());      // the page went away: release the file
    rs.pipe(res);
  };
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  if (m && (m[1] || m[2]) && !(m[1] && m[2] && +m[2] < +m[1])) {      // "5-2" is invalid: ignore it
    const start = m[1] ? +m[1] : Math.max(0, st.size - +m[2]);
    const end = m[1] && m[2] ? Math.min(+m[2], st.size - 1) : st.size - 1;
    if (start >= st.size || start > end) { res.writeHead(416, { 'content-range': `bytes */${st.size}` }); return res.end(); }
    res.writeHead(206, { ...head, 'content-range': `bytes ${start}-${end}/${st.size}`, 'content-length': end - start + 1 });
    return stream({ start, end });
  }
  res.writeHead(200, { ...head, 'content-length': st.size });
  stream({});
}

function cleanName(n) {
  let name = path.basename(String(n).replaceAll('\\', '/')).normalize('NFC').replace(/[^\p{L}\p{N}.\- ()_]/gu, '_').replace(/^[.\s]+/, '').trim();
  const ext = path.extname(name);
  return name.slice(0, name.length - ext.length).slice(0, 100).trim() + ext;      // shorten the name, never the extension
}
// "film.mp4" already exists → "film (2).mp4". Case-insensitive: Windows and macOS treat Film.mp4 and film.mp4 as one file.
function freeName(name) {
  const taken = new Set(media.map((m) => m.toLowerCase()));
  if (!taken.has(name.toLowerCase())) return name;
  const ext = path.extname(name), stem = name.slice(0, name.length - ext.length);
  for (let i = 2; ; i++) { const n = `${stem} (${i})${ext}`; if (!taken.has(n.toLowerCase())) return n; }
}
const num = (v, a, b, def) => { v = Number(v); return Number.isFinite(v) ? Math.min(b, Math.max(a, v)) : def; };
function parseSource(s) {
  if (s === null) return null;
  if (s && s.type === 'file' && media.includes(s.id)) return { type: 'file', id: s.id };
  if (s && s.type === 'live' && state.live.some((l) => l.id === s.id)) return { type: 'live', id: s.id };
  if (s && s.type === 'playlist' && state.playlists.some((l) => l.id === s.id)) return { type: 'playlist', id: s.id };
  throw new HttpError(400, 'invalid source');
}

// A validated live source definition. Used when adding one from the admin and when loading a configuration.
function liveDef(b) {
  const kind = ['ndi', 'test', 'stream'].includes(b.kind) ? b.kind : 'stream';
  const l = { name: String(b.name || '').trim().slice(0, 40) || 'Live', kind, ndiName: '', url: '' };
  if (kind === 'ndi') {
    l.ndiName = String(b.ndiName || '').trim();
    if (!l.ndiName) throw new HttpError(400, 'NDI source name missing');
    if (!NDI_NAME.test(l.ndiName)) throw new HttpError(400, 'NDI name rejected: 200 printable characters at most');
  }
  if (kind === 'stream') {
    l.url = String(b.url || '').trim().slice(0, 300);
    if (!/^(rtsp|srt):\/\/[^\s"'\\]+$/.test(l.url)) throw new HttpError(400, 'expected an address like rtsp://… or srt://…');
  }
  return l;
}

// ---------- configurations ----------
const CFG_NAME = /^[\p{L}\p{N} _\-()]{1,60}$/u;
function cfgName(n) {
  const name = String(n || '').normalize('NFC').trim();
  if (!CFG_NAME.test(name)) throw new HttpError(400, 'configuration name: letters, digits, spaces and _ - ( ), 60 characters at most');
  return name;
}
const cfgFile = (name) => path.join(CONFIGS, name + '.json');

// What a configuration holds: screens and frames, sources, live sources, playlists, mode. Not the videos themselves.
function exportConfig() {
  return {
    format: 'fragmented-screen', version: 1, savedAt: new Date().toISOString(),
    mode: state.mode, loop: state.loop, mosaicSource: state.mosaicSource,
    screens: state.screens.map(({ id, name, rect, source, vw, vh, fit, rotate }) => ({ id, name, rect, source, vw, vh, fit: fit || 'fill', rotate: rotate || 0 })),
    live: state.live.map(({ id, name, kind, url, ndiName }) => ({ id, name, kind, url, ndiName })),
    playlists: state.playlists.map(({ id, name, items }) => ({ id, name, items: [...items] })),
  };
}

// Validates a whole configuration and returns its clean form, changing nothing:
// a hand-edited file with a mistake is rejected as a whole.
function checkConfig(raw) {
  const bad = (msg) => { throw new HttpError(400, 'invalid configuration: ' + msg); };
  if (!raw || raw.format !== 'fragmented-screen') bad('this is not a Fragmented Screen configuration');
  const ids = (list, what, max) => {
    if (!Array.isArray(list)) bad(`list "${what}" is missing`);
    if (list.length > max) bad(`too many entries in "${what}"`);
    const seen = new Set();
    for (const x of list) {
      if (!x || !Number.isInteger(x.id) || x.id < 1 || x.id > 1e9 || seen.has(x.id)) bad(`missing or duplicate id in "${what}"`);
      seen.add(x.id);
    }
    return seen;
  };
  const liveIds = ids(raw.live, 'live', 32), plIds = ids(raw.playlists, 'playlists', 200);
  ids(raw.screens, 'screens', 500);
  const warnings = [];
  let liveList;
  try { liveList = raw.live.map((l) => ({ id: l.id, ...liveDef(l) })); } catch (e) { bad(e.message); }
  let missing = 0;
  const playlists = raw.playlists.map((pl) => ({
    id: pl.id, name: String(pl.name || '').trim().slice(0, 40) || 'Playlist',
    items: (Array.isArray(pl.items) ? pl.items : []).slice(0, 500).filter((f) => media.includes(f) || !++missing),
  }));
  if (missing) warnings.push(`${missing} playlist video(s) missing on the server`);
  let lost = 0;
  const src = (v) => {
    if (!v) return null;
    if (v.type === 'file' && media.includes(v.id)) return { type: 'file', id: v.id };
    if (v.type === 'live' && liveIds.has(v.id)) return { type: 'live', id: v.id };
    if (v.type === 'playlist' && plIds.has(v.id)) return { type: 'playlist', id: v.id };
    lost++; return null;
  };
  const screens = raw.screens.map((sc) => {
    const r = sc.rect && typeof sc.rect === 'object' ? sc.rect : {};
    return {
      id: sc.id, name: String(sc.name || '').slice(0, 40), source: src(sc.source),
      vw: Math.round(num(sc.vw, 0, 20000, 0)), vh: Math.round(num(sc.vh, 0, 20000, 0)),
      rect: { x: num(r.x, 0, 1, 0), y: num(r.y, 0, 1, 0), w: num(r.w, 0.02, 4, 0.2) },
      fit: fitOr(sc.fit, 'fill'), rotate: rotateOr(sc.rotate, 0),
    };
  });
  const mosaicSource = src(raw.mosaicSource);
  if (lost) warnings.push(`${lost} source(s) not found, left empty`);
  return { cfg: { mode: raw.mode === 'solo' ? 'solo' : 'mosaic', loop: raw.loop !== false, mosaicSource, screens, live: liveList, playlists }, warnings };
}

// Applies a configuration live: pages stay connected and receive their new state.
// A live source whose definition did not change is not interrupted.
async function applyConfig(raw, name) {
  const { cfg, warnings } = checkConfig(raw);
  const same = (a, b) => a.id === b.id && a.kind === b.kind && a.url === b.url && a.ndiName === b.ndiName;
  const fresh = cfg.live.filter((l) => !state.live.some((old) => same(l, old)));
  if (live) for (const old of state.live) if (!cfg.live.some((l) => same(l, old))) live.stop(old.id);
  const next = (list) => list.reduce((mx, x) => Math.max(mx, x.id), 0) + 1;
  Object.assign(state, cfg, {
    startedAt: Date.now(), configName: name,
    nextScreen: next(cfg.screens), nextLive: next(cfg.live), nextPlaylist: next(cfg.playlists),
  });
  screenErr.clear();
  if (live) for (const l of fresh) await live.start(l);
  changed();
  return warnings;
}
async function readConfig(name) {
  let text;
  try { text = await fsp.readFile(cfgFile(name), 'utf8'); } catch { throw new HttpError(404, 'configuration not found'); }
  try { return JSON.parse(text); } catch (e) { throw new HttpError(400, 'invalid configuration: ' + e.message); }
}
async function writeConfig(name, obj) {
  const tmp = path.join(CONFIGS, '.tmp-' + crypto.randomUUID());
  await fsp.writeFile(tmp, JSON.stringify(obj, null, 1));
  await fsp.rename(tmp, cfgFile(name));
  await refreshConfigs();
}
// The server address the page used to reach us, if it really is one of our network interfaces
// (behind a proxy it would be 127.0.0.1: then we rely on the configured address).
function clientFacingIp(req) {
  if (process.env.HOST_IP) return process.env.HOST_IP;
  const ip = (req.socket.localAddress || '').replace(/^::ffff:/, '');
  return addresses().includes(ip) ? ip : null;
}

// ---------- routes ----------
async function route(req, res) {
  let url, p;
  try { url = new URL(req.url, 'http://x'); p = decodeURIComponent(url.pathname); } catch { throw new HttpError(400, 'invalid URL'); }
  const M = req.method;
  let m;

  if (M === 'GET' || M === 'HEAD') {
    if (p === '/') { res.writeHead(302, { location: '/admin' }); return res.end(); }
    if (p === '/admin') { admin(req); return sendFile(req, res, PUB, 'admin.html'); }
    if (p === '/qr') { admin(req); return sendFile(req, res, PUB, 'qr.html'); }
    if (/^\/s\/\d+$/.test(p)) return sendFile(req, res, PUB, 'screen.html');
    if ((m = /^\/s\/(\d+)\/manifest\.webmanifest$/.exec(p))) {
      // Web app manifest, one per screen: a page added to the home screen opens without browser bars.
      const s = state.screens.find((x) => x.id === +m[1]);
      const name = 'Screen ' + m[1] + (s && s.name ? ' · ' + s.name : '');
      res.writeHead(200, { 'content-type': 'application/manifest+json', 'cache-control': 'no-store' });
      return res.end(JSON.stringify({
        name, short_name: 'Screen ' + m[1], start_url: '/s/' + m[1], scope: '/', display: 'fullscreen',
        background_color: '#000000', theme_color: '#000000',
        icons: [192, 512].map((n) => ({ src: `/public/icon-${n}.png`, sizes: `${n}x${n}`, type: 'image/png' })),
      }));
    }
    if (p.startsWith('/public/')) return sendFile(req, res, PUB, p.slice(8));
    if (p.startsWith('/media/')) return sendFile(req, res, MEDIA, p.slice(7));
    if (p === '/api/time') return json(res, { now: Date.now() });
    if (p === '/api/state') { admin(req); return json(res, adminView()); }
    if (p === '/api/ndi/sources') {          // NDI sources seen on the network, for the admin's picker
      admin(req);
      if (!live) throw new HttpError(400, 'live sources unavailable: mediasoup is not installed');
      return json(res, await listNdiSources());
    }
    if ((m = /^\/api\/qr\/(\d+)\.svg$/.exec(p))) {
      admin(req);
      if (!QR) return fail(res, 404, 'qrcode module not installed');
      const svg = await QR.toString(`${baseUrl()}/s/${m[1]}`, { type: 'svg', margin: 1 });
      res.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'no-store' });
      return res.end(svg);
    }
    if ((m = /^\/api\/configs\/(.+)\.json$/.exec(p))) {
      admin(req);
      const name = cfgName(m[1]);
      let text;
      try { text = await fsp.readFile(cfgFile(name)); } catch { return fail(res, 404, 'configuration not found'); }
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store', 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}.json` });
      return res.end(M === 'HEAD' ? undefined : text);
    }
    if (p === '/events') {
      const screenId = +url.searchParams.get('screen') || null;
      if (!screenId) admin(req);
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no' });
      if (M === 'HEAD') return res.end();
      const cid = crypto.randomUUID();
      res.write(`retry: 2000\ndata: ${JSON.stringify({ cid })}\n\n`);
      const c = { res, screenId, last: '' };
      clients.set(cid, c);
      push(c, screenId ? screenView(screenId) : adminView());
      // A heartbeat the page can see: after 40 s of silence it knows the link is dead.
      const ping = setInterval(() => res.write('data: {"ping":1}\n\n'), 15000);
      res.on('close', () => { clearInterval(ping); clients.delete(cid); live?.closeClient(cid); if (screenId) changed(false); });
      if (screenId) changed(false);
      return;
    }
    return fail(res, 404, 'not found');
  }

  if (!['POST', 'PUT', 'DELETE'].includes(M)) return fail(res, 405, 'method not allowed', { allow: 'GET, HEAD, POST, PUT, DELETE' });
  if (!sameOrigin(req)) throw new HttpError(403, 'origin rejected');

  // --- calls made by screen pages (no password)
  if (M === 'POST') {
    if ((m = /^\/api\/screens\/(\d+)\/(hello|status)$/.exec(p))) {
      const b = await body(req);
      const s = state.screens.find((x) => x.id === +m[1]);
      if (!s) throw new HttpError(404, 'unknown screen');
      if (m[2] === 'hello') {                // the page reports its screen size
        const vw = Math.round(num(b.vw, 1, 20000, 0)), vh = Math.round(num(b.vh, 1, 20000, 0));
        if (vw && vh && (vw !== s.vw || vh !== s.vh)) { s.vw = vw; s.vh = vh; changed(); }
      } else {                               // the page reports (or clears) a problem, shown in the admin
        const e = String(b.err || '').slice(0, 120);
        if ((screenErr.get(s.id) || '') !== e) { if (e) screenErr.set(s.id, e); else screenErr.delete(s.id); changed(false); }
      }
      return json(res, {});
    }
    if (p === '/api/media-info') {           // the first page to play a video reports its duration, shared by all
      const b = await body(req);
      const d = num(b.duration, 0, 86400, 0);
      if (media.includes(b.name) && d > 0.2 && !state.durations[b.name]) { state.durations[b.name] = Math.round(d * 1000) / 1000; changed(); }
      return json(res, {});
    }
    if ((m = /^\/api\/rtc\/(\w+)$/.exec(p))) {
      const b = await body(req);
      if (!live) throw new HttpError(400, 'live sources unavailable');
      return json(res, await live.rpc(m[1], b, clientFacingIp(req)));
    }
  }

  // --- everything else is admin only
  admin(req);

  // Video upload: raw body, streamed to disk.
  if (M === 'PUT' && (m = /^\/api\/media\/(.+)$/.exec(p))) {
    const wanted = cleanName(m[1]);
    if (!wanted || !isVideo(wanted) || wanted.length <= path.extname(wanted).length) throw new HttpError(400, 'format not accepted (mp4, m4v, webm, mov)');
    if (+req.headers['content-length'] > MAX_UPLOAD) throw new HttpError(413, 'file too large');
    const tmp = path.join(MEDIA, '.upload-' + crypto.randomUUID());
    let size = 0;
    req.on('data', (d) => { size += d.length; if (size > MAX_UPLOAD) req.destroy(new HttpError(413, 'file too large')); });
    let name = null;
    try {
      await pipeline(req, fs.createWriteStream(tmp));
      if (!size) throw new HttpError(400, 'empty file');
      name = freeName(wanted);
      media.push(name);                      // reserve the name at once: two simultaneous uploads cannot collide
      await fsp.rename(tmp, path.join(MEDIA, name));
    } catch (e) {
      await fsp.rm(tmp, { force: true });
      if (name) media = media.filter((x) => x !== name);
      throw e;
    }
    delete state.durations[name];
    await refreshMedia(); changed();
    return json(res, { name });
  }

  // Import of a configuration (JSON file): validated, saved, not applied yet.
  if (M === 'PUT' && (m = /^\/api\/configs\/(.+)$/.exec(p))) {
    const name = cfgName(m[1]);
    const raw = await body(req);
    checkConfig(raw);
    await writeConfig(name, raw);
    changed(false);
    return json(res, { name });
  }

  if (M === 'DELETE') {
    if ((m = /^\/api\/configs\/(.+)$/.exec(p))) {
      const name = cfgName(m[1]);
      await fsp.rm(cfgFile(name), { force: true });
      await refreshConfigs();
      changed(false); return json(res, {});
    }
    if ((m = /^\/api\/playlists\/(\d+)$/.exec(p))) {
      state.playlists = state.playlists.filter((x) => x.id !== +m[1]);
      dropSource('playlist', +m[1]);
      changed(); return json(res, {});
    }
    if ((m = /^\/api\/media\/(.+)$/.exec(p))) {
      const name = m[1];                     // the exact name as listed: the list is the whitelist
      if (!media.includes(name)) throw new HttpError(404, 'video not found');
      media = media.filter((x) => x !== name); mediaVersion.delete(name);   // dropped at once, even if the OS is slow to delete it
      delete state.durations[name];
      dropSource('file', name);
      for (const pl of state.playlists) pl.items = pl.items.filter((f) => f !== name);
      changed();
      await fsp.rm(path.join(MEDIA, name), { force: true });
      return json(res, {});
    }
    if ((m = /^\/api\/screens\/(\d+)$/.exec(p))) {
      state.screens = state.screens.filter((s) => s.id !== +m[1]);
      screenErr.delete(+m[1]);
      changed(); return json(res, {});
    }
    if ((m = /^\/api\/live\/(\d+)$/.exec(p))) {
      live?.stop(+m[1]);
      state.live = state.live.filter((l) => l.id !== +m[1]);
      dropSource('live', +m[1]);
      changed(); return json(res, {});
    }
    return fail(res, 404, 'not found');
  }

  if (M !== 'POST') return fail(res, 404, 'not found');
  const b = await body(req);

  if (p === '/api/tools/check') {        // "Check again": look for ffmpeg and the NDI runtime anew
    if (!live) throw new HttpError(400, 'live sources unavailable: mediasoup is not installed');
    await live.recheck();
    return json(res, {});
  }

  if (p === '/api/screens') {            // add n screens
    const n = Math.round(num(b.count, 1, 100, 1));
    if (state.screens.length + n > 500) throw new HttpError(400, 'too many screens');
    for (let i = 0; i < n; i++) {
      const k = state.screens.length;
      state.screens.push({ id: state.nextScreen++, name: '', source: null, vw: 0, vh: 0, fit: 'fill', rotate: 0, rect: { x: (k % 5) * 0.2, y: (Math.floor(k / 5) % 4) * 0.25, w: 0.2 } });
    }
    changed(); return json(res, {});
  }
  if ((m = /^\/api\/screens\/(\d+)$/.exec(p))) {
    const s = state.screens.find((x) => x.id === +m[1]);
    if (!s) throw new HttpError(404, 'unknown screen');
    const source = 'source' in b ? parseSource(b.source) : undefined;     // validate everything before changing anything
    const fit = 'fit' in b ? parseFit(b.fit) : undefined, rotate = 'rotate' in b ? parseRotate(b.rotate) : undefined;
    if (typeof b.name === 'string') s.name = b.name.slice(0, 40);
    if (fit !== undefined) s.fit = fit;
    if (rotate !== undefined) s.rotate = rotate;
    if (b.rect && typeof b.rect === 'object') s.rect = { x: num(b.rect.x, 0, 1, s.rect.x), y: num(b.rect.y, 0, 1, s.rect.y), w: num(b.rect.w, 0.02, 4, s.rect.w) };
    if (source !== undefined) s.source = source;
    changed(); return json(res, {});
  }
  if (p === '/api/settings') {
    const source = 'mosaicSource' in b ? parseSource(b.mosaicSource) : undefined;
    if (source !== undefined) state.mosaicSource = source;
    if (b.mode === 'mosaic' || b.mode === 'solo') state.mode = b.mode;
    if ('identify' in b) state.identify = !!b.identify;
    if ('loop' in b) state.loop = !!b.loop;
    if (LIVE_DELAYS.includes(b.liveDelay)) state.liveDelay = b.liveDelay;
    if (typeof b.host === 'string' && addresses().includes(b.host)) state.host = b.host;
    if (b.restart) state.startedAt = Date.now();   // restart every video in sync
    changed(); return json(res, {});
  }
  if (p === '/api/live') {
    if (!live) throw new HttpError(400, 'live sources unavailable: mediasoup is not installed');
    if (state.live.length >= 32) throw new HttpError(400, 'too many live sources');
    const l = { id: 0, ...liveDef(b) };
    l.id = state.nextLive++;
    state.live.push(l);
    await live.start(l);
    changed(); return json(res, { id: l.id });
  }
  if (p === '/api/playlists') {
    if (state.playlists.length >= 200) throw new HttpError(400, 'too many playlists');
    const pl = { id: state.nextPlaylist++, name: String(b.name || '').trim().slice(0, 40) || 'Playlist', items: [] };
    state.playlists.push(pl);
    changed(); return json(res, { id: pl.id });
  }
  if ((m = /^\/api\/playlists\/(\d+)$/.exec(p))) {
    const pl = state.playlists.find((x) => x.id === +m[1]);
    if (!pl) throw new HttpError(404, 'unknown playlist');
    if ('items' in b) {
      if (!Array.isArray(b.items) || b.items.length > 500 || b.items.some((f) => !media.includes(f))) throw new HttpError(400, 'invalid video list');
      pl.items = [...b.items];
    }
    if (typeof b.name === 'string') pl.name = b.name.trim().slice(0, 40) || pl.name;
    changed(); return json(res, {});
  }
  if (p === '/api/configs') {            // save the current configuration under a name
    const name = cfgName(b.name);
    await writeConfig(name, exportConfig());
    state.configName = name;
    changed(); return json(res, { name });
  }
  if (p === '/api/configs/load') {       // load a configuration, live
    const name = cfgName(b.name);
    const warnings = await applyConfig(await readConfig(name), name);
    return json(res, { name, warnings });
  }
  fail(res, 404, 'not found');
}

function dropSource(type, id) {
  const same = (s) => s && s.type === type && s.id === id;
  if (same(state.mosaicSource)) state.mosaicSource = null;
  for (const s of state.screens) if (same(s.source)) s.source = null;
}

// ---------- OSC: drive the server from TouchDesigner or a show controller ----------
// Finds a media item by name: video (with or without extension), playlist or live source.
// "file:…", "playlist:…" or "live:…" settle it when two items share a name.
function findSource(name) {
  const m = /^(file|playlist|live):(.*)$/i.exec(name);
  const kind = m ? m[1].toLowerCase() : '', want = (m ? m[2] : name).trim().toLowerCase();
  if (!want) throw new HttpError(400, 'empty media name');
  if (!kind || kind === 'file') {
    const f = media.find((x) => x.toLowerCase() === want) || media.find((x) => x.slice(0, x.length - path.extname(x).length).toLowerCase() === want);
    if (f) return { type: 'file', id: f };
  }
  if (!kind || kind === 'playlist') {
    const pl = state.playlists.find((x) => x.name.toLowerCase() === want);
    if (pl) return { type: 'playlist', id: pl.id };
  }
  if (!kind || kind === 'live') {
    const l = state.live.find((x) => x.name.toLowerCase() === want);
    if (l) return { type: 'live', id: l.id };
  }
  throw new HttpError(404, `media "${name}" not found`);
}

function parseFit(v) {
  const f = fitOr(v, null);
  if (!f) throw new HttpError(400, 'expected fit: fill, fit or stretch');
  return f;
}
function parseRotate(v) {
  const r = rotateOr(v, null);
  if (r === null) throw new HttpError(400, 'expected rotation: 0, 90, 180 or 270');
  return r;
}

let rectSave = null;
async function oscCommand(address, args) {
  const text = () => { if (typeof args[0] !== 'string' || !args[0].trim()) throw new HttpError(400, 'a name (string) is expected'); return args[0].trim(); };
  const value = (i = 0) => { const v = typeof args[i] === 'boolean' ? +args[i] : args[i]; if (typeof v !== 'number' || !Number.isFinite(v)) throw new HttpError(400, 'a number is expected'); return v; };
  const flag = () => (args.length === 0 ? true : typeof args[0] === 'string' ? !/^(0|false|off|no)$/i.test(args[0].trim()) : !!args[0]);
  // Commands that fire (play, stop, restart, scene) only do so with no value or a true one. A sender that sends 1
  // when a button goes down and 0 when it comes back up (ArtLux bool tracks, TouchDesigner buttons) fires once.
  const IGNORED = 'ignored: 0 / false (send 1, true or no value to fire)';
  const a = address.replace(/\/+$/, '').toLowerCase();
  let m;
  // The name can also end the address, for senders that only send numbers (ArtLux OSC tracks):
  // "/fs/play/Aurora 1" is "/fs/play Aurora".
  if ((m = /^(\/fs\/(?:scene|config|play|screen\/\d+\/play))\/(.+)$/i.exec(address.replace(/\/+$/, '')))) {
    return flag() ? oscCommand(m[1], [m[2]]) : IGNORED;
  }
  if ((a === '/fs/stop' || a === '/fs/restart' || /^\/fs\/screen\/\d+\/stop$/.test(a)) && !flag()) return IGNORED;
  if (a === '/fs/scene' || a === '/fs/config') {
    const name = cfgName(text());
    const warnings = await applyConfig(await readConfig(name), name);
    return `configuration "${name}" loaded` + (warnings.length ? ' — ' + warnings.join('; ') : '');
  }
  if (a === '/fs/play' || a === '/fs/stop') {      // every screen, playback restarted from the beginning
    const src = a === '/fs/stop' ? null : findSource(text());
    if (state.mode === 'mosaic') state.mosaicSource = src; else for (const s of state.screens) s.source = src;
    for (const s of state.screens) delete s.t0;
    state.startedAt = Date.now();
    changed(); return src ? 'playing on every screen' : 'every screen cleared';
  }
  if ((m = /^\/fs\/screen\/(\d+)\/(play|stop|rect|x|y|w|fit|rotate)$/.exec(a))) {
    const s = state.screens.find((x) => x.id === +m[1]);
    if (!s) throw new HttpError(404, `unknown screen ${m[1]}`);
    if (m[2] === 'play' || m[2] === 'stop') {
      s.source = m[2] === 'stop' ? null : findSource(text());
      s.t0 = Date.now();                           // this screen's own start time
      changed();
      return state.mode === 'mosaic' ? 'stored; visible in "one content per screen" mode' : '';
    }
    if (m[2] === 'fit') {
      s.fit = parseFit(args[0]); changed();
      return state.mode === 'mosaic' ? 'stored; applies in "one content per screen" mode' : '';
    }
    if (m[2] === 'rotate') { s.rotate = parseRotate(args[0]); changed(); return ''; }
    const r = s.rect;
    if (m[2] === 'rect') { r.x = num(value(0), 0, 1, r.x); r.y = num(value(1), 0, 1, r.y); if (args.length > 2) r.w = num(value(2), 0.02, 4, r.w); }
    else if (m[2] === 'w') r.w = num(value(), 0.02, 4, r.w);
    else r[m[2]] = num(value(), 0, 1, r[m[2]]);
    // A frame animated over OSC never stops moving: the state is only written to disk once things settle.
    clearTimeout(rectSave); rectSave = setTimeout(() => changed(), 3000);
    changed(false); return '';
  }
  if (a === '/fs/mode') {
    const v = typeof args[0] === 'string' ? args[0].trim().toLowerCase() : value() ? 'solo' : 'mosaic';
    if (v !== 'mosaic' && v !== 'solo') throw new HttpError(400, 'expected mode: mosaic or solo');
    state.mode = v; changed(); return '';
  }
  if (a === '/fs/loop') { state.loop = flag(); changed(); return ''; }
  if (a === '/fs/identify') { state.identify = flag(); changed(); return ''; }
  if (a === '/fs/restart') { for (const s of state.screens) delete s.t0; state.startedAt = Date.now(); changed(); return ''; }
  throw new HttpError(404, 'unknown OSC address');
}

// Log of the latest messages, shown in the admin. A message repeated with the same outcome (animated frame)
// takes a single line; a failure always gets its own line.
function oscLog(from, textLine, ok, note) {
  const key = textLine.split(' ')[0], last = osc.log[0];
  if (last && last.key === key && last.from === from && last.ok === ok && last.note === note) Object.assign(last, { at: Date.now(), text: textLine, ok, note, n: last.n + 1 });
  else { osc.log.unshift({ key, at: Date.now(), from, text: textLine, ok, note, n: 1 }); osc.log.length = Math.min(osc.log.length, 8); }
  changed(false);
}
const oscText = (msg) => [msg.address, ...msg.args.map((v) => (typeof v === 'number' ? Math.round(v * 1000) / 1000 : Buffer.isBuffer(v) ? '(data)' : typeof v === 'string' ? `"${v.slice(0, 60)}"` : String(v)))].join(' ').slice(0, 160);
let oscQueue = Promise.resolve();
if (!OSC_PORT) osc.why = 'disabled (OSC_PORT=0)';
else if (ADMIN_PASSWORD && !OSC_FROM.length) osc.why = 'disabled: with an admin password, list in OSC_FROM the addresses allowed to send OSC';
else {
  startOsc({
    port: OSC_PORT, allow: OSC_FROM,
    onState: (active, why) => {
      if (osc.active === active && osc.why === why) return;     // retried every 5 s while the port is taken: say it once
      osc.active = active; osc.why = why;
      if (active) console.log(`OSC: listening on UDP port ${OSC_PORT}${OSC_FROM.length ? ' (allowed senders: ' + OSC_FROM.join(', ') + ')' : ''}.`);
      else console.error('OSC: ' + why + '.');
      changed(false);
    },
    onBad: (why, from) => oscLog(from, '(unreadable packet)', false, why),
    // One message after the other, in arrival order.
    onMessages: (msgs, from) => {
      for (const msg of msgs) {
        oscQueue = oscQueue.then(async () => {
          try { oscLog(from, oscText(msg), true, (await oscCommand(msg.address, msg.args)) || ''); }
          catch (e) { if (!e.status) console.error(e); oscLog(from, oscText(msg), false, e.status ? e.message : 'internal error'); }
        });
      }
    },
  });
}

// Saved live sources start again, once everything else is in place.
if (live) for (const l of state.live) live.start(l).catch((e) => console.error(e));

// CONFIG=name: load this configuration at startup (handy for a show).
if (process.env.CONFIG) {
  try {
    const name = cfgName(process.env.CONFIG);
    const warnings = await applyConfig(await readConfig(name), name);
    console.log(`Configuration "${name}" loaded.` + (warnings.length ? ' Warning: ' + warnings.join('; ') + '.' : ''));
  } catch (e) { console.error(`Configuration "${process.env.CONFIG}" not loaded: ${e.message}`); }
}

const QUIET = new Set(['ERR_STREAM_PREMATURE_CLOSE', 'ECONNRESET', 'ECONNABORTED', 'EPIPE']);   // the page went away midway
// requestTimeout 0: otherwise Node cuts any large upload after 5 minutes.
const server = http.createServer({ requestTimeout: 0 }, (req, res) => {
  route(req, res).catch((e) => {
    if (res.headersSent) return res.destroy();
    if (!e.status && !QUIET.has(e.code)) console.error(e);
    fail(res, e.status || 500, e.status ? e.message : 'internal error', e.headers);
  });
});
server.on('error', (e) => {
  console.error(e.code === 'EADDRINUSE' ? `Port ${PORT} is already in use: choose another one with the PORT variable.` : e.message);
  process.exit(1);
});
server.listen(PORT, '0.0.0.0', () => {
  console.log(`Admin: ${baseUrl()}/admin${ADMIN_PASSWORD ? ' (password protected)' : ''}`);
  if (!live) console.log('Live sources: disabled (mediasoup not installed, run "npm install").');
  else {
    const { ffmpeg, ndi } = live.tools;
    console.log('Live sources: enabled.');
    console.log(`  TouchDesigner (RTSP / SRT), test pattern: ${ffmpeg ? `ready (ffmpeg ${ffmpeg.version}, ${ffmpeg.from})` : 'NOT AVAILABLE: ffmpeg not found (see the Setup section of the admin)'}`);
    console.log(`  NDI (ArtLux, TouchDesigner…): ${!ffmpeg ? 'NOT AVAILABLE: needs ffmpeg' : ndi.ok ? `ready (${ndi.version})` : `NOT AVAILABLE: ${ndi.why} (see the Setup section of the admin)`}`);
  }
  console.log(`QR codes: ${QR ? 'enabled' : 'disabled (run "npm install")'}.`);
  if (!osc.active && osc.why) console.log(`OSC: ${osc.why}.`);
  if (process.env.FS_DESKTOP) console.log(`FS_READY ${PORT}`);          // read by the desktop app
});

let stopping = false;
async function shutdown(why) {
  if (stopping) return;
  stopping = true;
  if (process.env.FS_DESKTOP) console.log(`Stopping: ${why}.`);
  clearTimeout(saveTimer); clearTimeout(rectSave);
  await save();
  live?.shutdown();
  process.exit(0);
}
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => shutdown('signal ' + sig));
// Inside the desktop app, the app holds our standard input. "quit" on it, or its end (the app has gone,
// even after a crash), stops the server cleanly: no ffmpeg or mediasoup process is left behind.
if (process.env.FS_DESKTOP) {
  process.stdin.on('data', (d) => { if (/\bquit\b/.test(String(d))) shutdown('asked by the app'); });
  process.stdin.on('end', () => shutdown('the app has gone (standard input ended)'));
  process.stdin.on('error', (e) => shutdown('the app has gone (standard input: ' + e.message + ')'));
}
