// Code shared by the screen and admin pages: common clock, state stream (SSE),
// synchronised playback of files and playlists, WebRTC reception of live sources.
// Deliberately old syntax (no ?. or ??): old tablets must be able to run it.
(function () {
  var offset = 0;                       // server clock - local clock (ms)
  var players = [];
  var Frag = { cid: null, lastMessageAt: 0 };

  var SILENCE_MS = 40000;               // the server says something at least every 15 s
  var FETCH_MS = 8000;
  var liveDelay = 120;                  // same small buffer everywhere: neighbouring screens stay aligned

  // fetch with a time limit: a request started during a Wi-Fi drop does not hang forever.
  function request(url, options) {
    var ctl = typeof AbortController === 'function' ? new AbortController() : null;
    var timer = setTimeout(function () { if (ctl) ctl.abort(); }, FETCH_MS);
    if (ctl) options.signal = ctl.signal;
    return fetch(url, options).then(
      function (r) { clearTimeout(timer); return r; },
      function (e) { clearTimeout(timer); throw new Error('server unreachable'); });
  }

  Frag.post = function (url, data, method) {
    method = method || 'POST';
    var options = { method: method, headers: { 'content-type': 'application/json' } };
    if (method !== 'DELETE') options.body = JSON.stringify(data || {});
    return request(url, options).then(function (r) {
      if (r.ok) return r.json();
      return r.text().then(function (t) { var e = new Error(t || 'error ' + r.status); e.status = r.status; throw e; });
    });
  };

  // Clock offset: keep the measurement taken with the shortest round trip.
  Frag.syncClock = async function () {
    var best = Infinity, found = null;
    for (var i = 0; i < 5; i++) {
      try {
        var t0 = Date.now();
        var r = await request('/api/time', { cache: 'no-store' });
        var now = (await r.json()).now;
        var t1 = Date.now();
        if (typeof now === 'number' && t1 - t0 < best) { best = t1 - t0; found = now - (t0 + t1) / 2; }
      } catch (e) { /* will retry */ }
    }
    if (found !== null) offset = found;
  };
  Frag.now = function () { return Date.now() + offset; };

  // State stream. onState: new state. onOpen: on every (re)connection to the server.
  // If the server stays silent too long (dead link the browser has not noticed), reopen it.
  var es = null, query = '', onState = null, onOpen = null;
  function open() {
    if (es) es.close();
    Frag.lastMessageAt = Date.now();
    es = new EventSource('/events?' + query);
    es.onmessage = function (e) {
      Frag.lastMessageAt = Date.now();
      var msg;
      try { msg = JSON.parse(e.data); } catch (err) { return; }
      if (msg.cid) {                    // (re)connection: the server closed our previous transports
        var again = Frag.cid !== null;
        Frag.cid = msg.cid;
        if (again) { Frag.syncClock(); players.forEach(function (p) { p.reconnect(); }); }
        if (onOpen) onOpen();
      }
      if (msg.state) onState(msg.state);
    };
  }
  Frag.connect = function (q, stateFn, openFn) {
    query = q; onState = stateFn; onOpen = openFn;
    open();
    setInterval(function () { if (Date.now() - Frag.lastMessageAt > SILENCE_MS) open(); }, 5000);
  };
  Frag.reopen = function () { if (query && Date.now() - Frag.lastMessageAt > 3000) open(); };

  // How long a live picture is held before it is shown (ms), chosen in the admin for all screens.
  // It changes on the fly: no reconnection.
  function applyDelay(consumer) {
    try {                                // older browsers know this setting under another name, in seconds
      if ('jitterBufferTarget' in consumer.rtpReceiver) consumer.rtpReceiver.jitterBufferTarget = liveDelay;
      else consumer.rtpReceiver.playoutDelayHint = liveDelay / 1000;
    } catch (e) { /* browser without this setting */ }
  }
  Frag.setLiveDelay = function (ms) {
    if (!(ms > 0) || ms === liveDelay) return;
    liveDelay = ms;
    players.forEach(function (p) { if (p.consumer) applyDelay(p.consumer); });
  };

  Frag.sameSource = function (a, b) {
    if (!a || !b) return !a && !b;
    return a.type === b.type && a.id === b.id && a.gen === b.gen && a.v === b.v;
  };
  function noop() {}

  var msLoading = null, device = null;
  async function getDevice() {
    if (!window.mediasoupClient) {
      if (!msLoading) {
        msLoading = new Promise(function (ok, ko) {
          var s = document.createElement('script');
          s.src = '/public/vendor/mediasoup-client.js'; s.onload = ok;
          s.onerror = function () { s.remove(); ko(new Error('mediasoup-client missing on the server (npm run build)')); };
          document.head.appendChild(s);
        });
      }
      try { await msLoading; } catch (e) { msLoading = null; throw e; }
    }
    if (!device) {
      var D = window.mediasoupClient.Device;
      var d = typeof D.factory === 'function' ? await D.factory() : new D();
      await d.load({ routerRtpCapabilities: await Frag.post('/api/rtc/caps') });
      device = d;
    }
    return device;
  }

  // Player with two stacked <video> elements. Only one is visible; the other preloads the
  // next video of a playlist, so the transition shows no black frame.
  //   player.video    : the element visible right now
  //   player.onChange : called when the visible element changes (the page redoes its layout)
  function Player(videos, onError) {
    var self = this;
    this.els = videos; this.cur = 0; this.video = videos[0];
    this.onError = onError || noop; this.onChange = noop;
    this.source = null; this.startedAt = 0; this.loop = true; this.seq = 0;
    this.seekAt = 0; this.seekCost = 0; this.lastSeek = -1e9; this.localIdx = 0; this.waitSince = 0;
    this.transport = null; this.consumer = null; this.iceFails = 0;
    videos.forEach(function (el) {
      el.muted = true; el.playsInline = true; el.preload = 'auto';
      el._item = -1; el._file = null; el._retryAt = 0;
      el.addEventListener('seeked', function () {
        if (el !== self.video || !self.seekAt) return;   // measure how long a seek takes, to compensate for it next time
        var cost = (performance.now() - self.seekAt) / 1000;
        self.seekCost = Math.min(6, 0.5 * self.seekCost + 0.5 * cost);
        self.seekAt = 0;
      });
      el.addEventListener('loadedmetadata', function () {
        // The first page to know a video's duration shares it with all the others.
        var unknown = self.items().some(function (it) { return it.id === el._file && !(it.dur > 0.2); });
        if (unknown && isFinite(el.duration) && el.duration > 0.2) Frag.post('/api/media-info', { name: el._file, duration: el.duration }).catch(noop);
      });
      // As soon as a video is ready, start it or switch to it without waiting for the next tick.
      el.addEventListener('loadeddata', function () { self.tick(); });
      el.addEventListener('playing', function () {
        if (el === self.video && self.source && self.source.type !== 'live') self.onError('');
      });
      el.addEventListener('ended', function () {
        if (el === self.video) self.localIdx++;          // playlist whose durations are not known yet
      });
      el.addEventListener('error', function () {
        if (!el.error || !self.source || self.source.type === 'live' || el._item < 0) return;
        // Network error (server restarted, Wi-Fi down) or unplayable format: when in doubt, retry later.
        var unsupported = el.error.code === 4;
        el._item = -1;
        el._retryAt = performance.now() + (unsupported ? 15000 : 3000);
        if (el === self.video || self.items().length > 1) {
          self.onError(unsupported ? 'Video cannot be played on this device, or server unreachable' : 'Playback interrupted, retrying…');
        }
      });
    });
    players.push(this);
    setInterval(function () { self.tick(); }, 250);
  }

  // The videos to play, in order: one for a file, several for a playlist.
  Player.prototype.items = function () {
    var s = this.source;
    if (!s) return [];
    if (s.type === 'file') return [s];
    return s.type === 'playlist' ? s.items : [];
  };

  Player.prototype.set = function (source, startedAt, loop) {
    this.startedAt = startedAt;
    this.loop = loop !== false;
    if (Frag.sameSource(source, this.source)) {
      if (source && this.source) {       // shared durations may arrive later
        this.source.dur = source.dur;
        if (source.items && this.source.items) this.source.items.forEach(function (it, i) { if (source.items[i]) it.dur = source.items[i].dur; });
      }
      return;
    }
    this.source = source;
    this.start();
  };

  Player.prototype.reconnect = function () {
    var s = this.source;
    this.forget();                       // the server has already closed this transport
    this.els.forEach(function (el) { el._retryAt = 0; });   // the server is back: retry at once
    if (s && s.type === 'live') this.start();
  };

  // Forgets the transport on the page side only.
  Player.prototype.forget = function () {
    clearTimeout(this.iceTimer);
    var t = this.transport;
    this.transport = this.consumer = null;
    if (t) { try { t.close(); } catch (e) { /* already closed */ } }
    return t;
  };
  // Closes the transport on both sides: otherwise the server would keep sending the live stream.
  Player.prototype.dropTransport = function () {
    var t = this.forget();
    if (t) Frag.post('/api/rtc/close', { transportId: t.id }).catch(noop);
  };

  // Makes element idx the visible one.
  Player.prototype.show = function (idx) {
    var changed = this.cur !== idx;
    this.cur = idx; this.video = this.els[idx];
    this.els.forEach(function (el, i) { el.style.opacity = i === idx ? '1' : '0'; el.style.zIndex = i === idx ? '1' : '0'; });
    if (changed) this.onChange();
  };
  function unload(el) {
    el._item = -1; el._file = null; el._retryAt = 0;
    el.playbackRate = 1;
    if (el.srcObject) el.srcObject = null;
    if (el.getAttribute('src')) { el.removeAttribute('src'); el.load(); }
  }
  // Loads video number i of the list into an element (unless an attempt has just failed).
  Player.prototype.load = function (el, i, it) {
    if (performance.now() < el._retryAt) return;
    el._item = i; el._file = it.id; el._retryAt = 0;
    el.playbackRate = 1;
    el.src = '/media/' + encodeURIComponent(it.id) + '?v=' + (it.v || 0);
    el.load();
  };

  Player.prototype.start = async function () {
    var self = this, seq = ++this.seq, src = this.source, v = this.els[0];
    var stale = function () { return seq !== self.seq; };
    clearTimeout(this.retry); clearTimeout(this.edgeTimer); this.edgeTimer = null;
    this.seekAt = 0; this.lastSeek = -1e9; this.localIdx = 0; this.waitSince = 0;
    if (!src || src.type !== 'live') {
      this.dropTransport();
      this.els.forEach(unload);
      this.show(0);
      this.onError('');
      this.tick();                       // file or playlist: tick() loads and aligns playback
      return;
    }
    var created = null;                  // transport requested from the server during this call
    try {
      if (this.consumer) { try { this.consumer.close(); } catch (e) { /* already closed */ } this.consumer = null; }
      unload(this.els[1]);
      if (v.getAttribute('src')) unload(v);
      this.show(0);
      var dev = await getDevice();
      if (stale()) return;
      if (!this.transport) {
        var params = await Frag.post('/api/rtc/transport', { cid: Frag.cid });
        created = params.id;
        if (stale()) { Frag.post('/api/rtc/close', { transportId: created }).catch(noop); return; }
        var nt = dev.createRecvTransport(params);
        nt.on('connect', function (data, ok, ko) { Frag.post('/api/rtc/connect', { transportId: nt.id, dtlsParameters: data.dtlsParameters }).then(ok, ko); });
        nt.on('connectionstatechange', function (state) {
          if (self.transport !== nt) return;
          clearTimeout(self.iceTimer);
          var again = function (failed) {
            if (self.transport !== nt) return;
            if (failed && ++self.iceFails >= 2) self.onError('No video link to the server (firewall?)');
            self.dropTransport(); self.start();
          };
          if (state === 'connected') { self.iceFails = 0; self.onError(''); }
          else if (state === 'failed') again(true);
          else if (state === 'closed') again(false);
          else if (state === 'disconnected') self.iceTimer = setTimeout(function () { again(false); }, 4000);   // a brief Wi-Fi drop?
        });
        this.transport = nt;
      }
      var t = this.transport;
      var caps = dev.recvRtpCapabilities || dev.rtpCapabilities;
      var c = await Frag.post('/api/rtc/consume', { transportId: t.id, liveId: src.id, rtpCapabilities: caps });
      if (stale() || this.transport !== t) return;
      var consumer = await t.consume(c);
      if (stale() || this.transport !== t) { try { consumer.close(); } catch (e) { /* nothing */ } return; }
      this.consumer = consumer;
      applyDelay(consumer);
      v.srcObject = new MediaStream([consumer.track]);
      await Frag.post('/api/rtc/resume', { consumerId: c.id });
      if (stale()) return;
      if (!this.iceFails) this.onError('');
      v.play().catch(noop);
    } catch (e) {
      if (created && !this.transport) Frag.post('/api/rtc/close', { transportId: created }).catch(noop);
      if (stale()) return;
      this.onError(e.message);
      this.dropTransport();
      if (e.status === 409) Frag.reopen();                  // the server no longer knows our session
      // Incompatible device: no point insisting every 3 seconds.
      this.retry = setTimeout(function () { if (!stale()) self.start(); }, e.status === 415 ? 60000 : 3000);
    }
  };

  // Brings playback towards the wanted position: seek if far off, speed adjustment if close.
  // wrap: loop length when the video loops on itself, otherwise 0.
  Player.prototype.chase = function (v, target, wrap) {
    var diff = target - v.currentTime;
    if (wrap) { if (diff > wrap / 2) diff -= wrap; else if (diff < -wrap / 2) diff += wrap; }
    var now = performance.now();
    // Far off: seek, aiming a little ahead to absorb the time the seek itself takes.
    // Never two seeks in a row: if the first one lands late, catch up by speeding up.
    if (Math.abs(diff) > 1 && (now - this.lastSeek > 6000 || Math.abs(diff) > 8)) {
      this.seekAt = this.lastSeek = now;
      v.playbackRate = 1;
      var to = target + this.seekCost;
      if (wrap) to = to % wrap;
      v.currentTime = Math.max(0, Math.min(to, v.duration - 0.05));
      return;
    }
    // Close: speed up or slow down slightly, with no visible jump.
    var limit = Math.abs(diff) > 1 ? 0.25 : 0.1;
    v.playbackRate = Math.abs(diff) > 0.03 ? 1 + Math.max(-limit, Math.min(limit, diff * 0.5)) : 1;
  };
  // Playback finished and loop off: hold the last frame.
  function holdEnd(v) {
    if (!v.paused) v.pause();
    v.playbackRate = 1;
    var end = Math.max(0, v.duration - 0.04);
    if (!v.seeking && Math.abs(v.currentTime - end) > 0.25) v.currentTime = end;
  }
  var playable = function (v) { return !v.error && v.duration && isFinite(v.duration) && !v.seeking && v.readyState >= 2; };

  // Files and playlists: every page aligns its position on the server clock.
  Player.prototype.tick = function () {
    var self = this, s = this.source;
    if (!s) return;
    if (s.type === 'live') {             // a phone pauses the video by itself (call, lock screen, low power): start it again
      if (this.video.srcObject && this.video.paused) this.video.play().catch(noop);
      return;
    }
    var items = this.items(), n = items.length;
    if (!n) return;
    var elapsed = Math.max(0, (Frag.now() - this.startedAt) / 1000);
    var act = this.els[this.cur], sb = this.els[1 - this.cur];

    // --- a single video: it loops on itself
    if (n === 1) {
      if (act._item !== 0) { this.load(act, 0, items[0]); if (sb._item !== -1) unload(sb); return; }
      act.loop = this.loop;
      if (!playable(act)) return;
      var d = items[0].dur > 0.2 ? items[0].dur : act.duration;    // duration shared by all pages if the server knows it
      if (!this.loop && elapsed >= d) return holdEnd(act);
      if (act.paused && !act.ended) act.play().catch(noop);
      if (this.loop) this.chase(act, elapsed % d, d); else this.chase(act, elapsed, 0);
      return;
    }

    // --- playlist: which video, and where in that video?
    var known = items.every(function (it) { return it.dur > 0.2; });
    var want, off = null, ended = false;
    if (known) {
      var total = 0, i;
      for (i = 0; i < n; i++) total += items[i].dur;
      ended = !this.loop && elapsed >= total;
      var pos = ended ? total : elapsed % total;
      for (want = 0; want < n - 1 && pos >= items[want].dur; want++) pos -= items[want].dur;
      off = pos;
    } else {
      // Durations not all known yet: move on at the end of each video, without synchronisation.
      // Each video played reports its duration; synchronisation then settles by itself.
      if (!this.loop && this.localIdx >= n) { want = n - 1; ended = true; } else want = this.localIdx % n;
    }

    if (act._item !== want) {
      // Is the wanted video ready in the hidden element? If not, load it and keep the current picture.
      if (sb._item !== want) this.load(sb, want, items[want]);
      if (sb._item !== want) return;
      if (sb.readyState < 2 || sb.error) {
        if (sb.paused && !sb.seeking) sb.play().catch(noop);
        // Device that decodes one video at a time: if the next one does not come, release
        // the old one to make room for it (the screen stays black while it loads).
        var t = performance.now();
        if (!this.waitSince) this.waitSince = t;
        else if (t - this.waitSince > 1500 && act._item >= 0) unload(act);
        return;
      }
      this.waitSince = 0;
      act.pause();
      this.show(1 - this.cur);
      act = this.els[this.cur]; sb = this.els[1 - this.cur];
      this.seekAt = 0; this.lastSeek = -1e9;
      act.loop = false;
    }
    act.loop = false;

    if (playable(act)) {
      if (ended) holdEnd(act);
      else {
        // Video reached its end slightly early: wait for the next one on the last frame.
        if (act.paused && !act.ended) act.play().catch(noop);
        if (off !== null && !act.ended) this.chase(act, off, 0);
      }
    }

    // --- the next one gets ready in the hidden element
    var next = want + 1 < n ? want + 1 : (this.loop ? 0 : -1);
    if (next >= 0 && !ended) {
      if (sb._item !== next) this.load(sb, next, items[next]);
      else if (sb.readyState < 2) { if (sb.paused && !sb.seeking && !sb.error) sb.play().catch(noop); }   // iOS preloads nothing unless told to play
      else { if (!sb.paused) sb.pause(); if (!sb.seeking && sb.currentTime > 0.05) sb.currentTime = 0; }
    }
    // Switch to the next one at the right moment, without waiting for the next 250 ms tick.
    if (off !== null && !ended && !this.edgeTimer) {
      var left = items[want].dur - off;
      if (left < 0.3) this.edgeTimer = setTimeout(function () { self.edgeTimer = null; self.tick(); }, left * 1000 + 3);
    }
  };

  Frag.Player = Player;
  window.Frag = Frag;
})();
