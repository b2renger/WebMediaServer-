// Live sources: ffmpeg receives the source and sends H.264 RTP to mediasoup, which redistributes it
// to the pages over WebRTC.
//
//   TouchDesigner (RTSP / SRT) → ffmpeg, no re-encoding
//   test pattern               → ffmpeg, x264 encoding
//   NDI (ArtLux, TouchDesigner…) → ndi.js (NDI runtime, loaded at run time) → ffmpeg, encoded on the server
//
// The desktop app carries ffmpeg (bin/); NDI needs the free NDI runtime, which its Windows installer sets up
// and which its Mac version carries. Optional module: if mediasoup is not installed, createLive() returns null
// and the server runs with video files only.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const IS_MAC = process.platform === 'darwin';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const NDI_HELPER = path.join(HERE, 'ndi.js');
const BUNDLED_FFMPEG = path.join(HERE, 'bin', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');

// Encoders, overridable with environment variables. In both cases: no B-frames
// and one keyframe per second (30 frames), because plain RTP does not carry keyframe
// requests back to the encoder; a screen that joins therefore waits 1 s at most.
const FFMPEG_ENCODER = process.env.FFMPEG_ENCODER ||
  '-c:v libx264 -preset veryfast -tune zerolatency -profile:v baseline -pix_fmt yuv420p -g 30 -bf 0 -b:v 2M';
// NDI: on a Mac, Apple's encoder (VideoToolbox; allow_sw lets it fall back to software where there is no
// hardware encoder, as on virtual machines). No -g here: ndi.js sets one keyframe per second at the source's
// own rate. x264: no extra keyframes on scene changes (a busy picture got three a second, each one a burst
// of packets for every screen at once), and a ceiling on the bitrate so that no picture can be a huge burst.
const NDI_ENCODER = process.env.NDI_ENCODER || (IS_MAC
  ? '-c:v h264_videotoolbox -realtime 1 -allow_sw 1 -profile:v baseline -pix_fmt yuv420p -bf 0 -b:v 4M'
  : '-c:v libx264 -preset veryfast -tune zerolatency -profile:v baseline -pix_fmt yuv420p -bf 0 -sc_threshold 0 -b:v 4M -maxrate 4M -bufsize 2M');

// What the server announces to browsers. The real profile of the stream may differ (TouchDesigner
// in Main or High, VideoToolbox): decoders play what actually arrives.
const H264 = {
  mimeType: 'video/H264', clockRate: 90000,
  parameters: { 'packetization-mode': 1, 'profile-level-id': '42e01f', 'level-asymmetry-allowed': 1 },
};
const PAYLOAD_TYPE = 102;

const RETRY_MS = 3000;        // delay before relaunching a tool that stopped
const NO_DATA_MS = 20000;     // tool running but no picture received: relaunch it
const STALL_MS = 8000;        // the stream was flowing, then froze: relaunch
const POLL_MS = 2000;
const ICE_NEW_MS = 30000;     // WebRTC transport created but never connected: close it
// Room for the packets ffmpeg sends in one go (a keyframe is dozens of them). With the system's default
// (64 KB on Windows) packets were lost before mediasoup while it was busy serving ten screens, and a packet
// lost there is a picture frozen on every screen until the next keyframe.
const INGEST_BUFFER = 2 * 1024 * 1024;

// Accepted NDI source names, as NDI lists them: "MACHINE (Name)". The name goes to the NDI library as a plain
// string, never through a command line that is parsed again: anything printable is fine ("ArtLux — Surface 1").
export const NDI_NAME = /^[^\p{Cc}]{1,200}$/u;

const err = (status, msg) => Object.assign(new Error(msg), { status });

// Runs a program to completion: { code, out } with its standard output, or null if it could not start or
// took longer than timeout ms. Never blocks the server (screens keep playing while tools are checked).
function run(bin, args, timeout) {
  return new Promise((resolve) => {
    let out = '', done = false, p;
    const finish = (v) => { if (!done) { done = true; clearTimeout(timer); resolve(v); } };
    const timer = setTimeout(() => { p?.kill(); finish(null); }, timeout);
    try { p = spawn(bin, args, { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }); } catch { return finish(null); }
    p.stdout.on('data', (d) => { out += d; });
    p.on('error', () => finish(null));
    p.on('close', (code) => finish({ code, out }));
  });
}

// ffmpeg: the FFMPEG variable, then the copy the desktop app carries (bin/), then the PATH and the usual places.
// The usual places are named because a server already running does not see a PATH changed by an installer
// (winget, Homebrew): "Check again" then finds ffmpeg without a restart.
async function findFfmpeg() {
  const usual = IS_MAC ? ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg']
    : process.platform === 'win32' && process.env.LOCALAPPDATA ? [path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links', 'ffmpeg.exe')] : [];
  const candidates = [process.env.FFMPEG, BUNDLED_FFMPEG, 'ffmpeg', ...usual];
  for (const c of candidates.filter(Boolean)) {
    if (path.isAbsolute(c) && !fs.existsSync(c)) continue;
    const r = await run(c, ['-hide_banner', '-version'], 15000);
    if (r && r.code === 0) {
      const from = c === BUNDLED_FFMPEG ? 'bundled' : c === process.env.FFMPEG ? 'FFMPEG variable' : 'installed';
      const full = (/ffmpeg version (\S+)/.exec(r.out) || [])[1] || '';     // "9.0.2-essentials_build-www.gyan.dev"
      return { bin: c, from, version: (/^n?(\d+(?:\.\d+)+)/.exec(full) || [])[1] || full };
    }
  }
  return null;
}

// NDI: asked of ndi.js in its own process, which loads the runtime the way an NDI source would be received.
async function probeNdi() {
  const r = await run(process.execPath, [NDI_HELPER, 'probe'], 20000);
  try { return JSON.parse(r.out.trim().split('\n').pop()); }
  catch { return { ok: false, why: r ? 'the NDI check failed' : 'the NDI check did not answer' }; }
}

// { ffmpeg: { bin, from, version } | null, ndi: { ok, lib, version } | { ok: false, why } }
export async function detectTools() {
  const [ffmpeg, ndi] = await Promise.all([findFfmpeg(), probeNdi()]);
  return { ffmpeg, ndi };
}

// NDI sources visible from this machine, for the admin's picker.
export async function listNdiSources() {
  const r = await run(process.execPath, [NDI_HELPER, 'list', '2000'], 15000);
  try { return JSON.parse(r.out.trim().split('\n').pop()); }
  catch { return { sources: [], error: 'the NDI search did not answer' }; }
}

// The tool's command line for a source. Exported for the tests.
export function ingestCommand(src, tools, { ssrc, rtpPort, rtcpPort }) {
  const ffmpeg = tools.ffmpeg?.bin || 'ffmpeg';
  const out = ['-f', 'rtp', '-ssrc', String(ssrc), '-payload_type', String(PAYLOAD_TYPE),
    `rtp://127.0.0.1:${rtpPort}?rtcpport=${rtcpPort}&pkt_size=1200`];
  if (src.kind === 'ndi') {
    // stdin: ndi.js stops by itself when the server goes away, even after a crash.
    return {
      tool: 'NDI', bin: process.execPath, stdin: true,
      args: [NDI_HELPER, 'ingest', JSON.stringify({ name: src.ndiName, ffmpeg, encoder: NDI_ENCODER.split(/\s+/), out })],
    };
  }
  const base = ['-hide_banner', '-loglevel', 'warning', '-nostdin'];
  if (src.kind === 'test') {
    return {
      tool: 'ffmpeg', bin: ffmpeg,
      args: [...base, '-re', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30', '-an', ...FFMPEG_ENCODER.split(/\s+/), ...out],
    };
  }
  // Stream already encoded in H.264 (Video Stream Out TOP): relayed as is, no decoding or re-encoding.
  // dump_extra repeats the SPS/PPS headers before every keyframe, for screens that join midway.
  // analyzeduration: ffmpeg does not wait 5 s before it starts relaying.
  const input = src.url.startsWith('rtsp://') ? ['-rtsp_transport', 'tcp'] : [];
  return {
    tool: 'ffmpeg', bin: ffmpeg,
    args: [...base, '-fflags', 'nobuffer', '-flags', 'low_delay', '-analyzeduration', '1500000', ...input, '-i', src.url,
      '-map', '0:v:0', '-an', '-c:v', 'copy', '-bsf:v', 'dump_extra=freq=keyframe', ...out],
  };
}

// A readable message when the tool stops.
function exitReason(cmd, src, code, lastErr) {
  const detail = lastErr.replace(/^\[[^\]]*\]\s*/, '');
  if (src.kind === 'stream') {
    if (code === 0) return 'the source stopped';
    return 'source unreachable or stopped' + (detail ? ` (${detail})` : '');
  }
  return detail || `${cmd.tool} stopped (code ${code})`;
}

// fallbackIp(): server address to announce when we do not know which way the page came in.
export async function createLive({ fallbackIp, isClient, onChange }) {
  let ms;
  try { const m = await import('mediasoup'); ms = m.createWorker ? m : m.default; }
  catch { return null; }

  let tools = await detectTools(), checking = null;
  // "Check again" in the admin: after installing something, without restarting the server.
  // A source waiting to retry picks up the new tools at its next attempt.
  function recheck() {
    checking ||= detectTools().then((t) => { tools = t; }).finally(() => { checking = null; onChange(); });
    onChange();
    return checking;
  }
  const worker = await ms.createWorker({
    rtcMinPort: +(process.env.RTC_MIN_PORT || 40000),
    rtcMaxPort: +(process.env.RTC_MAX_PORT || 40999),
  });
  worker.on('died', () => { console.error('The mediasoup process died: stopping the server.'); process.exit(1); });
  const router = await worker.createRouter({ mediaCodecs: [{ kind: 'video', ...H264 }] });

  const sources = new Map();     // liveId -> state of the source (see start)
  const transports = new Map();  // transportId -> { transport, cid, consumers:Set }
  const consumers = new Map();   // consumerId -> consumer
  let ssrcSeq = 1000;

  function setStatus(s, status) {
    if (s.status === status) return;
    s.status = status;
    onChange();
  }

  // A fresh RTP transport and producer. Rebuilt each time a tool that had already sent data is
  // relaunched: in comedia mode mediasoup only keeps the first sender address, and a new
  // instance of the tool sends from another port with its numbering restarted from zero.
  // gen changes: pages know they have to reconnect.
  async function renew(s) {
    if (s.transport) s.transport.close();   // also closes the producer and the pages' consumers
    s.transport = s.producer = null;
    s.gotData = false; s.statsWork = false; s.lastBytes = -1;
    const plain = (extra) => router.createPlainTransport({
      listenInfo: { protocol: 'udp', ip: '127.0.0.1', ...extra }, rtcpMux: false, comedia: true,
    });
    // A system that refuses this buffer size still gets its live source, with the default size.
    const transport = await plain({ recvBufferSize: INGEST_BUFFER }).catch(() => plain());
    let producer;
    const ssrc = ssrcSeq++;
    try {
      producer = await transport.produce({
        kind: 'video',
        rtpParameters: { codecs: [{ ...H264, payloadType: PAYLOAD_TYPE }], encodings: [{ ssrc }] },
      });
    } catch (e) { transport.close(); throw e; }
    if (s.stopped) { transport.close(); return false; }
    transport.on('tuple', () => {       // first picture received
      if (s.transport !== transport) return;
      s.gotData = true; s.lastProgress = Date.now();
      setStatus(s, 'live');
    });
    s.transport = transport; s.producer = producer; s.ssrc = ssrc;
    s.gen++;
    return true;
  }

  function later(s) {
    clearTimeout(s.timer);
    s.timer = setTimeout(() => launch(s), RETRY_MS);
  }

  // Never rejects: any error becomes an "error" status and another attempt.
  async function launch(s) {
    if (s.stopped || s.proc || s.launching) return;
    s.launching = true;
    let cmd, proc;
    try {
      if (!s.transport || s.gotData) { if (!(await renew(s))) return; onChange(); }
      cmd = ingestCommand(s.src, tools, {
        ssrc: s.ssrc, rtpPort: s.transport.tuple.localPort, rtcpPort: s.transport.rtcpTuple.localPort,
      });
      proc = spawn(cmd.bin, cmd.args, { stdio: [cmd.stdin ? 'pipe' : 'ignore', 'ignore', 'pipe'], windowsHide: true });
      proc.stdin?.on('error', () => {});
    } catch (e) {
      setStatus(s, 'error: ' + e.message);
      later(s);
      return;
    } finally { s.launching = false; }
    s.proc = proc; s.launchedAt = Date.now(); s.killReason = '';
    let lastErr = '';
    const ended = (why) => {
      if (s.proc !== proc) return;      // already handled (error and exit can both fire)
      s.proc = null;
      if (s.stopped) return;
      setStatus(s, 'error: ' + why);
      later(s);
    };
    // "error" first: if the launch fails (tool missing, no file descriptors left), stderr does not exist.
    proc.on('error', (e) => ended(e.code === 'ENOENT' ? `${cmd.tool} not found on the server` : e.message));
    proc.on('exit', (code) => ended(s.killReason || exitReason(cmd, s.src, code, lastErr)));
    proc.on('spawn', () => { if (s.proc === proc && !s.gotData) setStatus(s, 'waiting for the stream'); });
    if (proc.stderr) {
      proc.stderr.on('error', () => {});
      proc.stderr.on('data', (d) => {
        const line = String(d).trim().split('\n').pop().trim();
        if (line) lastErr = line.slice(0, 160);
      });
    }
  }

  function restart(s, reason) {
    if (!s.proc) return;
    s.killReason = reason;
    s.proc.kill();
  }

  // Watchdog: a running tool that sends nothing, or a stream that freezes. It also takes the measurements
  // the admin shows (health): they tell a problem at the source from one on the way to a given screen.
  //   sources: { id, kbps, lost }           lost: packets that never reached mediasoup, since the source started
  //   pages:   { cid, lost, stalls, rtt }   lost: % of packets the page reported missing since it connected;
  //            stalls: times the page asked for a keyframe (its picture was stuck until the next one); rtt in ms
  let health = { sources: [], pages: [] }, healthText = '';
  const watchdog = setInterval(async () => {
    const now = Date.now(), found = { sources: [], pages: [] };
    for (const s of [...sources.values()]) {
      if (!s.proc || s.stopped) continue;
      if (!s.gotData) {
        if (now - s.launchedAt > NO_DATA_MS) restart(s, 'no picture received');
        continue;
      }
      const producer = s.producer;
      let bytes = null, st = null;
      try { st = (await producer.getStats())[0]; if (st && typeof st.byteCount === 'number') bytes = st.byteCount; } catch {}
      if (s.producer !== producer || bytes === null) continue;
      found.sources.push({ id: s.src.id, kbps: Math.round((st.bitrate || 0) / 1000), lost: st.packetsLost || 0 });
      if (bytes !== s.lastBytes) {
        if (s.lastBytes >= 0) s.statsWork = true;     // the counter was seen moving: the measurement can be trusted
        s.lastBytes = bytes; s.lastProgress = now;
      } else if (s.statsWork && now - s.lastProgress > STALL_MS) {
        restart(s, 'stream interrupted');
      }
    }
    for (const t of [...transports.values()]) {
      for (const c of [...t.consumers]) {
        let o = null;
        try { o = (await c.getStats()).find((x) => x.type === 'outbound-rtp'); } catch {}
        if (!o || !o.packetCount) continue;
        found.pages.push({
          cid: t.cid, lost: Math.round(Math.max(0, o.packetsLost || 0) / o.packetCount * 1000) / 10,
          stalls: o.pliCount || 0, rtt: Math.round(o.roundTripTime || 0),
        });
      }
    }
    const text = JSON.stringify(found);
    health = found;
    if (text !== healthText) { healthText = text; onChange(); }
  }, POLL_MS);
  watchdog.unref();

  async function start(src) {
    if (sources.has(src.id)) return;
    const s = { src, status: 'starting', stopped: false, launching: false, gen: 0, proc: null, transport: null, producer: null, gotData: false, killReason: '', timer: null };
    sources.set(src.id, s);
    await launch(s);
  }

  function stop(id) {
    const s = sources.get(id);
    if (!s) return;
    s.stopped = true;
    clearTimeout(s.timer);
    if (s.proc) s.proc.kill();
    if (s.transport) s.transport.close();
    sources.delete(id);
  }

  const need = (map, id, what) => { const v = map.get(id); if (!v) throw err(404, what + ' not found'); return v; };
  const closeOf = (cid) => { for (const t of [...transports.values()]) if (t.cid === cid) t.transport.close(); };

  const rpc = {
    async caps() { return router.rtpCapabilities; },

    // clientIp: the server address this page used to reach us, if it really is one of
    // our network interfaces. We listen on that one: no wrong-interface problem on a multi-homed machine.
    async transport({ cid }, clientIp) {
      if (!isClient(cid)) throw err(409, 'unknown session');
      closeOf(cid);                     // one transport per page: a leftover one is closed
      const infos = (ip, announced) => ['udp', 'tcp'].map((protocol) => (announced ? { protocol, ip, announcedAddress: announced } : { protocol, ip }));
      let t;
      try {
        t = await router.createWebRtcTransport({ listenInfos: clientIp ? infos(clientIp) : infos('0.0.0.0', fallbackIp()) });
      } catch (e) {
        if (!clientIp) throw e;
        t = await router.createWebRtcTransport({ listenInfos: infos('0.0.0.0', clientIp) });
      }
      const entry = { transport: t, cid, consumers: new Set() };
      transports.set(t.id, entry); onChange();
      const timer = setTimeout(() => { if (t.iceState === 'new') t.close(); }, ICE_NEW_MS);
      t.observer.on('close', () => {
        clearTimeout(timer);
        transports.delete(t.id); onChange();
        for (const c of [...entry.consumers]) { consumers.delete(c.id); try { c.close(); } catch {} }
        entry.consumers.clear();
      });
      t.on('icestatechange', (st) => { if (st === 'disconnected' || st === 'closed') t.close(); });
      t.on('dtlsstatechange', (st) => { if (st === 'failed' || st === 'closed') t.close(); });
      if (!isClient(cid)) { t.close(); throw err(409, 'unknown session'); }
      return { id: t.id, iceParameters: t.iceParameters, iceCandidates: t.iceCandidates, dtlsParameters: t.dtlsParameters };
    },

    async connect({ transportId, dtlsParameters }) {
      await need(transports, transportId, 'transport').transport.connect({ dtlsParameters });
      return {};
    },

    async consume({ transportId, liveId, rtpCapabilities }) {
      const t = need(transports, transportId, 'transport');
      const s = need(sources, liveId, 'live source');
      if (!s.producer) throw err(503, 'live source is starting');
      if (!router.canConsume({ producerId: s.producer.id, rtpCapabilities })) throw err(415, 'this device cannot play H.264 over WebRTC');
      for (const c of [...t.consumers]) c.close();   // one source at a time per page
      const c = await t.transport.consume({ producerId: s.producer.id, rtpCapabilities, paused: true });
      t.consumers.add(c);
      consumers.set(c.id, c);
      c.observer.on('close', () => { consumers.delete(c.id); t.consumers.delete(c); });
      return { id: c.id, producerId: c.producerId, kind: c.kind, rtpParameters: c.rtpParameters };
    },

    async resume({ consumerId }) { await need(consumers, consumerId, 'stream').resume(); return {}; },

    // The page no longer needs the live source (it switched to a file, or gave up an attempt).
    async close({ transportId }) {
      const t = transports.get(transportId);
      if (t) t.transport.close();
      return {};
    },
  };

  function shutdown() {
    clearInterval(watchdog);
    for (const id of [...sources.keys()]) stop(id);
    try { worker.close(); } catch {}
  }
  // Never leave an orphan ffmpeg or NDI receiver behind.
  process.on('exit', () => { for (const s of sources.values()) if (s.proc) s.proc.kill(); });

  return {
    get tools() { return tools; },
    get checking() { return !!checking; },
    recheck, start, stop, shutdown,
    info: (id) => { const s = sources.get(id); return s ? { status: s.status, gen: s.gen } : { status: 'stopped', gen: 0 }; },
    counts: () => ({ transports: transports.size, consumers: consumers.size }),
    health: () => health,
    rpc: (action, body, clientIp) => {
      if (!Object.hasOwn(rpc, action)) throw err(404, 'unknown action');
      return rpc[action](body || {}, clientIp);
    },
    closeClient: closeOf,
  };
}
