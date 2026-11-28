// Live sources: an external tool (ffmpeg or GStreamer) receives the source and sends H.264 RTP
// to mediasoup, which redistributes it to the pages over WebRTC.
//
//   TouchDesigner (RTSP / SRT) → ffmpeg, no re-encoding
//   test pattern               → ffmpeg, x264 encoding
//   NDI                        → GStreamer (ndi plugin), encoded on the server
//
// Optional module: if mediasoup is not installed, createLive() returns null
// and the server runs with video files only.
import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';

const IS_MAC = process.platform === 'darwin';
const IS_WIN = process.platform === 'win32';

// Encoders, overridable with environment variables. In both cases: no B-frames
// and one keyframe per second (30 frames), because plain RTP does not carry keyframe
// requests back to the encoder; a screen that joins therefore waits 1 s at most.
const FFMPEG_ENCODER = process.env.FFMPEG_ENCODER ||
  '-c:v libx264 -preset veryfast -tune zerolatency -profile:v baseline -pix_fmt yuv420p -g 30 -bf 0 -b:v 2M';
const GST_ENCODER = process.env.GST_ENCODER || (IS_MAC
  ? 'vtenc_h264 realtime=true allow-frame-reordering=false max-keyframe-interval=30 bitrate=4000'
  : 'x264enc tune=zerolatency speed-preset=veryfast bitrate=4000 key-int-max=30 bframes=0 ! video/x-h264,profile=constrained-baseline');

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

// Accepted NDI source names. gst-launch rebuilds a pipeline line from its arguments:
// a quote or a backslash in the name would let someone slip extra elements into it.
export const NDI_NAME = /^[\p{L}\p{N} ._()\-#&+,:@]{1,200}$/u;

const err = (status, msg) => Object.assign(new Error(msg), { status });

// Looks for an executable: environment variable, PATH, then the usual install locations.
// Generous timeouts: on its first run GStreamer scans all its plugins.
function findTool(envName, name, versionArg, extra) {
  const candidates = [process.env[envName], name, ...extra].filter(Boolean);
  for (const c of candidates) {
    const r = spawnSync(c, [versionArg], { stdio: 'ignore', timeout: 30000, windowsHide: true });
    if (!r.error && r.status === 0) return c;
  }
  return null;
}

export function detectTools() {
  const ffmpeg = findTool('FFMPEG', 'ffmpeg', '-version',
    IS_MAC ? ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg'] : []);
  const exe = IS_WIN ? 'gst-launch-1.0.exe' : 'gst-launch-1.0';
  const winRoots = ['GSTREAMER_1_0_ROOT_MSVC_X86_64', 'GSTREAMER_1_0_ROOT_MINGW_X86_64', 'GSTREAMER_1_0_ROOT_X86_64']
    .map((k) => process.env[k]).filter(Boolean).concat(['C:\\gstreamer\\1.0\\msvc_x86_64', 'C:\\gstreamer\\1.0\\mingw_x86_64']);
  const gst = findTool('GST_LAUNCH', 'gst-launch-1.0', '--version',
    IS_MAC ? ['/Library/Frameworks/GStreamer.framework/Commands/gst-launch-1.0', '/opt/homebrew/bin/gst-launch-1.0', '/usr/local/bin/gst-launch-1.0']
      : IS_WIN ? winRoots.map((r) => path.win32.join(r, 'bin', exe)) : []);
  let ndi = false;
  if (gst) {
    const inspect = gst.replace(/gst-launch-1\.0(\.exe)?$/i, 'gst-inspect-1.0$1');
    const r = spawnSync(inspect, ['ndisrc'], { stdio: 'ignore', timeout: 60000, windowsHide: true });
    ndi = !r.error && r.status === 0;
  }
  return { ffmpeg, gst, ndi };
}

// The tool's command line for a source. Exported for the tests.
export function ingestCommand(src, tools, { ssrc, rtpPort, rtcpPort }) {
  if (src.kind === 'ndi') {
    return {
      tool: 'GStreamer', bin: tools.gst || 'gst-launch-1.0',
      args: ['-q', 'ndisrc', `ndi-name=${src.ndiName}`, '!', 'ndisrcdemux', 'name=d',
        'd.video', '!', 'queue', 'leaky=downstream', 'max-size-buffers=2', '!', 'videoconvert', '!',
        ...GST_ENCODER.split(/\s+/), '!', 'h264parse', '!',
        'rtph264pay', `pt=${PAYLOAD_TYPE}`, `ssrc=${ssrc}`, 'config-interval=-1', 'mtu=1200', '!',
        'udpsink', 'host=127.0.0.1', `port=${rtpPort}`, 'sync=false', 'async=false',
        // Any audio from the source is swallowed, so an unlinked output cannot stall anything.
        'd.audio', '!', 'queue', '!', 'fakesink', 'sync=false', 'async=false'],
    };
  }
  const out = ['-f', 'rtp', '-ssrc', String(ssrc), '-payload_type', String(PAYLOAD_TYPE),
    `rtp://127.0.0.1:${rtpPort}?rtcpport=${rtcpPort}&pkt_size=1200`];
  const base = ['-hide_banner', '-loglevel', 'warning', '-nostdin'];
  if (src.kind === 'test') {
    return {
      tool: 'ffmpeg', bin: tools.ffmpeg || 'ffmpeg',
      args: [...base, '-re', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30', '-an', ...FFMPEG_ENCODER.split(/\s+/), ...out],
    };
  }
  // Stream already encoded in H.264 (Video Stream Out TOP): relayed as is, no decoding or re-encoding.
  // dump_extra repeats the SPS/PPS headers before every keyframe, for screens that join midway.
  // analyzeduration: ffmpeg does not wait 5 s before it starts relaying.
  const input = src.url.startsWith('rtsp://') ? ['-rtsp_transport', 'tcp'] : [];
  return {
    tool: 'ffmpeg', bin: tools.ffmpeg || 'ffmpeg',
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

  const tools = detectTools();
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
    const transport = await router.createPlainTransport({
      listenInfo: { protocol: 'udp', ip: '127.0.0.1' }, rtcpMux: false, comedia: true,
    });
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
      proc = spawn(cmd.bin, cmd.args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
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

  // Watchdog: a running tool that sends nothing, or a stream that freezes.
  const watchdog = setInterval(async () => {
    const now = Date.now();
    for (const s of [...sources.values()]) {
      if (!s.proc || s.stopped) continue;
      if (!s.gotData) {
        if (now - s.launchedAt > NO_DATA_MS) restart(s, 'no picture received');
        continue;
      }
      const producer = s.producer;
      let bytes = null;
      try { const st = await producer.getStats(); if (st && st[0] && typeof st[0].byteCount === 'number') bytes = st[0].byteCount; } catch {}
      if (s.producer !== producer || bytes === null) continue;
      if (bytes !== s.lastBytes) {
        if (s.lastBytes >= 0) s.statsWork = true;     // the counter was seen moving: the measurement can be trusted
        s.lastBytes = bytes; s.lastProgress = now;
      } else if (s.statsWork && now - s.lastProgress > STALL_MS) {
        restart(s, 'stream interrupted');
      }
    }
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
  // Never leave an orphan ffmpeg or GStreamer behind.
  process.on('exit', () => { for (const s of sources.values()) if (s.proc) s.proc.kill(); });

  return {
    tools, start, stop, shutdown,
    info: (id) => { const s = sources.get(id); return s ? { status: s.status, gen: s.gen } : { status: 'stopped', gen: 0 }; },
    counts: () => ({ transports: transports.size, consumers: consumers.size }),
    rpc: (action, body, clientIp) => {
      if (!Object.hasOwn(rpc, action)) throw err(404, 'unknown action');
      return rpc[action](body || {}, clientIp);
    },
    closeClient: closeOf,
  };
}
