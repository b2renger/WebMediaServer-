// NDI (network video) with nothing to compile and no plugin to install: the NDI runtime library itself is
// loaded at run time through koffi (FFI), and found where ArtLux finds it. This file always runs as a
// separate process, started by live.js: a crash inside the NDI library cannot take the server down.
//
//   node ndi.js probe             one JSON line: { ok: true, lib, version } or { ok: false, why }
//   node ndi.js list [ms]         one JSON line: { sources: ["MACHINE (Name)", ...] }
//   node ndi.js ingest <json>     receives one source and pipes its pictures into ffmpeg, which sends H.264 RTP
//   node ndi.js send <name> [s]   publishes a moving test picture as an NDI source (tests, network checks)
//
// NDI® is a registered trademark of Vizrt NDI AB. The NDI runtime is free, from https://ndi.video.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const IS_WIN = process.platform === 'win32', IS_MAC = process.platform === 'darwin';

// Where the NDI library may be, in order. NDI_LIB gives an exact path. The NDI runtime installer
// (Windows) sets NDI_RUNTIME_DIR_V6; the desktop app for macOS carries libndi.dylib in bin/.
export function libCandidates(env = process.env) {
  const dirs = (...list) => list.filter(Boolean);
  if (IS_WIN) {
    const file = process.arch === 'arm64' ? 'Processing.NDI.Lib.arm64.dll' : 'Processing.NDI.Lib.x64.dll';
    return dirs(env.NDI_LIB, ...dirs(env.NDI_RUNTIME_DIR_V6, env.NDI_RUNTIME_DIR_V5, 'C:\\Program Files\\NDI\\NDI 6 Runtime\\v6',
      env.NDI_SDK_DIR && path.join(env.NDI_SDK_DIR, 'Bin', 'x64'), path.join(HERE, 'bin')).map((d) => path.join(d, file)));
  }
  if (IS_MAC) {
    return dirs(env.NDI_LIB, path.join(HERE, 'bin', 'libndi.dylib'), env.NDI_RUNTIME_DIR_V6 && path.join(env.NDI_RUNTIME_DIR_V6, 'libndi.dylib'),
      '/usr/local/lib/libndi.dylib', '/Library/NDI SDK for Apple/lib/macOS/libndi.dylib');
  }
  return dirs(env.NDI_LIB, env.NDI_RUNTIME_DIR_V6 && path.join(env.NDI_RUNTIME_DIR_V6, 'libndi.so.6'), 'libndi.so.6', 'libndi.so.5');
}

// ---------- the NDI library ----------
async function openNdi() {
  let koffi;
  try { koffi = (await import('koffi')).default; }
  catch { throw new Error('the koffi module is missing: run "npm install"'); }
  let lib = null, file = '', tried = [];
  for (const c of libCandidates()) {
    if (path.isAbsolute(c) && !fs.existsSync(c)) continue;
    try { lib = koffi.load(c); file = c; break; } catch (e) { tried.push(e.message); }
  }
  if (!lib) throw new Error('NDI runtime not found' + (tried.length ? ` (${tried[0]})` : ''));

  const Source = koffi.struct('NDIlib_source_t', { p_ndi_name: 'const char *', p_url_address: 'const char *' });
  const FindCreate = koffi.struct('NDIlib_find_create_t', { show_local_sources: 'bool', p_groups: 'const char *', p_extra_ips: 'const char *' });
  const RecvCreate = koffi.struct('NDIlib_recv_create_v3_t', {
    source_to_connect_to: Source, color_format: 'int', bandwidth: 'int', allow_video_fields: 'bool', p_ndi_recv_name: 'const char *',
  });
  const VideoFrame = koffi.struct('NDIlib_video_frame_v2_t', {
    xres: 'int', yres: 'int', FourCC: 'uint32_t', frame_rate_N: 'int', frame_rate_D: 'int', picture_aspect_ratio: 'float',
    frame_format_type: 'int', timecode: 'int64_t', p_data: 'void *', line_stride_in_bytes: 'int', p_metadata: 'const char *', timestamp: 'int64_t',
  });
  const SendCreate = koffi.struct('NDIlib_send_create_t', { p_ndi_name: 'const char *', p_groups: 'const char *', clock_video: 'bool', clock_audio: 'bool' });
  const f = (decl) => lib.func(decl);
  const ndi = {
    koffi, file, Source, VideoFrame,
    initialize: f('bool NDIlib_initialize()'),
    version: f('const char *NDIlib_version()'),
    findCreate: f('void *NDIlib_find_create_v2(const NDIlib_find_create_t *settings)'),
    findWait: f('bool NDIlib_find_wait_for_sources(void *finder, uint32_t timeout_ms)'),
    findSources: f('void *NDIlib_find_get_current_sources(void *finder, _Out_ uint32_t *count)'),
    findDestroy: f('void NDIlib_find_destroy(void *finder)'),
    recvCreate: f('void *NDIlib_recv_create_v3(const NDIlib_recv_create_v3_t *settings)'),
    recvCapture: f('int NDIlib_recv_capture_v2(void *recv, void *video, void *audio, void *metadata, uint32_t timeout_ms)'),
    recvFreeVideo: f('void NDIlib_recv_free_video_v2(void *recv, void *video)'),
    recvConnections: f('int NDIlib_recv_get_no_connections(void *recv)'),
    recvDestroy: f('void NDIlib_recv_destroy(void *recv)'),
    sendCreate: f('void *NDIlib_send_create(const NDIlib_send_create_t *settings)'),
    sendVideo: f('void NDIlib_send_send_video_v2(void *send, const NDIlib_video_frame_v2_t *frame)'),
    sendDestroy: f('void NDIlib_send_destroy(void *send)'),
    FindCreate, RecvCreate, SendCreate,
  };
  if (!ndi.initialize()) throw new Error('the NDI runtime does not support this processor');
  return ndi;
}

const fourcc = (s) => (s.charCodeAt(0) | (s.charCodeAt(1) << 8) | (s.charCodeAt(2) << 16) | (s.charCodeAt(3) << 24)) >>> 0;
// NDI picture formats ffmpeg can read as raw video. UYVA is UYVY followed by an alpha plane: the alpha is dropped.
const FORMATS = new Map([
  [fourcc('UYVY'), { pix: 'uyvy422', bpp: 2 }], [fourcc('UYVA'), { pix: 'uyvy422', bpp: 2 }],
  [fourcc('BGRA'), { pix: 'bgra', bpp: 4 }], [fourcc('BGRX'), { pix: 'bgr0', bpp: 4 }],
  [fourcc('RGBA'), { pix: 'rgba', bpp: 4 }], [fourcc('RGBX'), { pix: 'rgb0', bpp: 4 }],
]);
const FRAME_VIDEO = 1, FRAME_ERROR = 4;
const COLOR_UYVY_BGRA = 1, BANDWIDTH_HIGHEST = 100;
const MAX_W = 1920, MAX_H = 1080;      // larger sources are scaled down: what phones and tablets can decode

// ---------- probe, list ----------
async function probe() {
  try {
    const ndi = await openNdi(), full = ndi.version() || '';      // "NDI SDK WIN64 16:38:09 Apr 14 2026 6.3.2.0"
    return { ok: true, lib: ndi.file, version: 'NDI ' + ((/(\d+(?:\.\d+)+)\s*$/.exec(full) || [])[1] || full) };
  }
  catch (e) { return { ok: false, why: e.message }; }
}

export async function listSources(ndi, ms) {
  const finder = ndi.findCreate({ show_local_sources: true, p_groups: null, p_extra_ips: null });
  if (!finder) throw new Error('NDI could not start looking for sources');
  try {
    const end = Date.now() + ms;
    while (Date.now() < end) ndi.findWait(finder, Math.max(1, end - Date.now()));
    const count = [0];
    const p = ndi.findSources(finder, count);
    return count[0] && p ? ndi.koffi.decode(p, ndi.Source, count[0]).map((s) => s.p_ndi_name).sort() : [];
  } finally { ndi.findDestroy(finder); }
}

// ---------- ingest: one source -> ffmpeg -> H.264 RTP ----------
// opts: { name, ffmpeg, encoder: [...], out: [...] }. Ends (with the reason on stderr) when the source cannot be
// found, sends nothing, changes picture size, or when ffmpeg stops: live.js starts it again.
async function ingest(opts) {
  const ndi = await openNdi();
  const { koffi } = ndi;
  const recv = ndi.recvCreate({
    source_to_connect_to: { p_ndi_name: opts.name, p_url_address: null },
    color_format: COLOR_UYVY_BGRA, bandwidth: BANDWIDTH_HIGHEST, allow_video_fields: false, p_ndi_recv_name: 'Fragmented Screen',
  });
  if (!recv) throw new Error('NDI could not create a receiver');
  const frame = koffi.alloc(ndi.VideoFrame, 1);
  let ff = null, shape = '', busy = false, buf = null, frames = 0, stopping = false;
  const started = Date.now();

  const stop = (code, why) => {
    if (stopping) return;
    stopping = true;
    if (why) process.stderr.write(why + '\n');
    if (ff) { ff.stdin.destroy(); ff.kill(); }
    try { ndi.recvDestroy(recv); } catch {}
    process.exit(code);
  };
  // The server holds our standard input: when it goes away, so do we (no orphan receiving forever).
  process.stdin.on('end', () => stop(0));
  process.stdin.on('error', () => stop(0));
  process.stdin.resume();
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => stop(0));

  function startFfmpeg(f, fmt) {
    let w = f.xres, h = f.yres;
    if (w > MAX_W || h > MAX_H) { const k = Math.min(MAX_W / w, MAX_H / h); w = Math.round(w * k); h = Math.round(h * k); }
    w -= w % 2; h -= h % 2;                       // H.264 in 4:2:0 wants even sizes
    const known = f.frame_rate_N > 0 && f.frame_rate_D > 0;
    const rate = known ? `${f.frame_rate_N}/${f.frame_rate_D}` : '30';
    const scale = w !== f.xres || h !== f.yres ? ['-vf', `scale=${w}:${h}`] : [];
    // One keyframe per second at the source's own rate (60 pictures at 60 per second), unless the encoder
    // options say otherwise: twice as many keyframes at 60 pictures per second would be twice the bursts.
    const gop = opts.encoder.includes('-g') ? [] : ['-g', String(Math.min(120, Math.max(1, Math.round(known ? f.frame_rate_N / f.frame_rate_D : 30))))];
    // Pictures are timed by their arrival. vfr: a sender that delivers fewer pictures than it announces
    // (TouchDesigner under load: 60 announced, 50 sent) is encoded as it comes; ffmpeg's default would fill
    // the gaps with repeated pictures, which shows as a stutter and costs encoding time and bitrate.
    ff = spawn(opts.ffmpeg, ['-hide_banner', '-loglevel', 'warning',
      '-f', 'rawvideo', '-pix_fmt', fmt.pix, '-s', `${f.xres}x${f.yres}`, '-framerate', rate, '-use_wallclock_as_timestamps', '1', '-i', 'pipe:0',
      '-an', ...scale, '-fps_mode', 'vfr', ...opts.encoder, ...gop, ...opts.out], { stdio: ['pipe', 'ignore', 'inherit'], windowsHide: true });
    ff.on('error', (e) => stop(1, e.code === 'ENOENT' ? 'ffmpeg not found on the server' : e.message));
    ff.on('exit', () => stop(1));             // ffmpeg's own last line, on the shared stderr, says why
    ff.stdin.on('error', () => {});
  }

  // One picture: copied out of NDI's buffer (row by row when NDI pads its lines), then handed to ffmpeg.
  // While ffmpeg is still busy with the previous one, pictures are dropped rather than queued: no growing delay.
  // So one buffer is enough, reused for every picture: a new one each time (4 MB, 60 times a second in 1080p)
  // would keep the garbage collector busy, and its pauses show as late pictures.
  function deliver(f) {
    const fmt = FORMATS.get(f.FourCC >>> 0);
    if (!fmt) return stop(3, `unsupported NDI picture format (FourCC 0x${(f.FourCC >>> 0).toString(16)})`);
    const now = `${f.xres}x${f.yres} ${fmt.pix}`;
    if (!ff) { shape = now; startFfmpeg(f, fmt); }
    else if (now !== shape) return stop(3, `the NDI picture changed (${shape} -> ${now})`);
    if (busy) return;
    const row = f.xres * fmt.bpp, stride = f.line_stride_in_bytes || row;
    const src = new Uint8Array(koffi.view(f.p_data, stride * f.yres));
    buf ||= Buffer.allocUnsafe(row * f.yres);     // the picture size never changes while this process runs
    if (stride === row) buf.set(src);
    else for (let y = 0; y < f.yres; y++) buf.set(src.subarray(y * stride, y * stride + row), y * row);
    busy = true;
    ff.stdin.write(buf, () => { busy = false; });   // called once ffmpeg has taken the whole picture
  }

  // Each capture runs on koffi's worker thread: the event loop stays free to feed ffmpeg.
  const capture = () => ndi.recvCapture.async(recv, frame, null, null, 500, (err, type) => {
    if (stopping) return;
    if (err) return stop(1, 'NDI: ' + err.message);
    if (type === FRAME_VIDEO) {
      const f = koffi.decode(frame, ndi.VideoFrame);
      try { frames++; deliver(f); } finally { ndi.recvFreeVideo(recv, frame); }
    } else if (type === FRAME_ERROR) return stop(2, 'the NDI connection was lost');
    if (!frames && Date.now() - started > 12000) {
      return stop(2, ndi.recvConnections(recv) > 0
        ? 'connected to the NDI source, but no picture arrives (VPN on? firewall?)'
        : `NDI source "${opts.name}" not found on the network`);
    }
    if (!stopping) capture();
  });
  capture();
}

// ---------- send: a moving test picture ----------
async function sendTest(name, seconds) {
  const ndi = await openNdi();
  const sender = ndi.sendCreate({ p_ndi_name: name, p_groups: null, clock_video: true, clock_audio: false });
  if (!sender) throw new Error('NDI could not create a sender');
  const w = 640, h = 360, buf = Buffer.alloc(w * h * 4);
  const end = seconds > 0 ? Date.now() + seconds * 1000 : Infinity;
  for (let n = 0; Date.now() < end; n++) {
    const x0 = (n * 8) % w;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4, bar = x >= x0 && x < x0 + 40;
        buf[i] = bar ? 255 : (x * 255 / w) | 0; buf[i + 1] = bar ? 255 : (y * 255 / h) | 0; buf[i + 2] = bar ? 255 : 128; buf[i + 3] = 255;
      }
    }
    ndi.sendVideo(sender, {                    // clock_video: this call waits for the next frame time (30 per second)
      xres: w, yres: h, FourCC: fourcc('BGRX'), frame_rate_N: 30, frame_rate_D: 1, picture_aspect_ratio: 0,
      frame_format_type: 1, timecode: 0x7fffffffffffffffn, p_data: buf, line_stride_in_bytes: w * 4, p_metadata: null, timestamp: 0n,
    });
  }
  ndi.sendDestroy(sender);
}

// ---------- command line ----------
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [cmd, arg, arg2] = process.argv.slice(2);
  const out = (v) => process.stdout.write(JSON.stringify(v) + '\n');
  try {
    if (cmd === 'probe') out(await probe());
    else if (cmd === 'list') out({ sources: await listSources(await openNdi(), Math.min(Math.max(+arg || 1500, 200), 10000)) });
    else if (cmd === 'ingest') await ingest(JSON.parse(arg));
    else if (cmd === 'send') await sendTest(arg || 'Fragmented Screen test', +arg2 || 0);
    else { console.error('usage: node ndi.js probe | list [ms] | ingest <json> | send <name> [seconds]'); process.exit(64); }
  } catch (e) {
    if (cmd === 'list') out({ sources: [], error: e.message });
    else console.error(e.message);
    process.exit(cmd === 'list' ? 0 : 1);
  }
  if (cmd !== 'ingest') process.exit(0);
}
