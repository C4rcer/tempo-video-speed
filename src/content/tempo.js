// Tempo content script: runs in every frame, finds <video>/<audio>, applies
// the chosen speed, draws the on-video control and handles shortcuts.
(() => {
  "use strict";
  if (window.__tempoLoaded) return;
  window.__tempoLoaded = true;

  const api = globalThis.browser;
  const MIN = 0.07;
  const MAX = 16;
  const HOST_ATTR = "data-tempo-overlay";
  const IS_TOP = window.top === window;
  // Identifies this frame's instance so it can ignore the echo of its own
  // speed changes (an old echo arriving mid key-repeat would roll the speed back).
  const INSTANCE = Math.random().toString(36).slice(2);

  let settings = null;
  let site = "";
  let desired = 1;
  let lastNonOne = null; // for the reset toggle
  let active = false;
  let overlaysHidden = false;
  // The hold key: while it is down everything plays at holdRate, and nothing
  // about it is remembered. holdKey is the key that is physically down in
  // this frame, and holdTaken says whether its presses are kept from the page.
  let holdRate = null;
  let holdKey = null;
  let holdTaken = false;
  let observer = null;
  // Shadow roots the current observer already watches. Kept per start: a flag
  // left on the root itself outlived a stop, and a player inside a shadow
  // root was then not found again when Tempo was switched back on for a site.
  let watchedRoots = new WeakSet();
  let statsTimer = null;
  let reportTimer = null;
  // Where the on-video control sits on this site: [x, y], each from 0 (the
  // top left corner, where it starts) to 1 (the far edge). Dragging sets it.
  let pos = [0, 0];
  // Skip silence: one AudioContext for every listening tap of this frame.
  let sil = null;
  let noteTimer = null;
  const media = new Set();
  const state = new WeakMap();
  const pending = { watched: 0, saved: 0 };

  const clamp = (r) => Math.min(MAX, Math.max(MIN, Math.round(Number(r) * 100) / 100));
  const fmt = (r) => r.toFixed(2).replace(/0$/, "").replace(/\.0$/, "") + "×";
  const send = (msg) => api.runtime.sendMessage(msg).catch(() => {});
  const isBlocked = () => !settings.enabled || settings.blockedSites.includes(site);

  // ------------------------------------------------------------ discovery

  function shadowOf(el) {
    // openOrClosedShadowRoot is a Firefox extension-only API that also sees closed roots.
    return el.openOrClosedShadowRoot || el.shadowRoot || null;
  }

  function scan(root) {
    if (!root || !root.querySelectorAll) return;
    if (root instanceof HTMLMediaElement) attach(root);
    for (const el of root.querySelectorAll("video, audio")) attach(el);
    const all = root.querySelectorAll("*");
    for (const el of all) {
      const sr = shadowOf(el);
      if (!sr) continue;
      if (!watchedRoots.has(sr)) {
        watchedRoots.add(sr);
        if (observer) observer.observe(sr, { childList: true, subtree: true });
      }
      scan(sr);
    }
  }

  let queued = [];
  let flushTimer = null;
  function onMutations(records) {
    for (const r of records) for (const n of r.addedNodes) if (n.nodeType === 1) queued.push(n);
    if (!flushTimer) flushTimer = setTimeout(flushQueued, 60);
  }
  function flushQueued() {
    flushTimer = null;
    const nodes = queued;
    queued = [];
    for (const n of nodes) if (n.isConnected) scan(n);
    for (const el of media) {
      if (!el.isConnected) detach(el);
      else reconnectOverlay(el);
    }
  }

  // ------------------------------------------------------------ media

  function attach(el) {
    if (!active || state.has(el)) return;
    if (el instanceof HTMLAudioElement && !settings.controlAudio) return;
    const ctl = new AbortController();
    const st = {
      ctl, ui: null, loadAt: performance.now(), played: false, fights: [], yieldUntil: 0, lastT: null, lastW: 0,
      live: false, liveChosen: false,
      tap: null, silence: "", // skip silence: the listening tap, and why there is none ("blocked", "protected", ...)
      // Has this element ever played? Unlike `played` it is not reset by a new source.
      used: !el.paused || (el.played ? el.played.length > 0 : false),
    };
    state.set(el, st);
    media.add(el);
    const on = (type, fn) => el.addEventListener(type, fn, { signal: ctl.signal });
    on("ratechange", onRateChange);
    for (const t of ["loadstart", "emptied"]) {
      on(t, () => {
        st.loadAt = performance.now();
        st.played = false;
        st.live = false;
        st.liveChosen = false;
        // A new source has a new sound track: the old tap hears nothing more.
        dropTap(el, st);
        st.silence = "";
      });
    }
    for (const t of ["loadedmetadata", "canplay", "play"]) on(t, () => { apply(el); considerTap(el); });
    on("playing", () => { st.played = true; st.used = true; apply(el); considerTap(el); });
    for (const t of ["volumechange", "loadeddata", "durationchange", "seeked"]) on(t, () => considerTap(el));
    on("timeupdate", () => {
      track(el, st);
      // The readings stop while nothing plays. Whatever started this player again
      // (Firefox sends no "playing" for a seek and a play in one go), listen again.
      if (st.tap && sil && !sil.timer && !el.paused) wakeSilence();
    });
    apply(el);
    if (el instanceof HTMLVideoElement) buildOverlay(el, st);
    if (!statsTimer) statsTimer = setInterval(flushStats, 30000);
    considerTap(el);
    reportSoon();
  }

  function detach(el) {
    const st = state.get(el);
    if (!st) return;
    st.ctl.abort();
    dropTap(el, st);
    if (st.ui) {
      st.ui.ro.disconnect();
      st.ui.host.remove();
    }
    state.delete(el);
    media.delete(el);
    reportSoon();
  }

  // Live streams stay at normal speed unless the user picks one for them:
  // a remembered 1.5x would race to the live edge and then stall.
  function isLive(el) {
    const d = el.duration;
    // MediaStream, HLS/MSE live (Twitch reports ~9.2e12 s).
    if (d === Infinity || d > 1e7) return true;
    // YouTube live streams report an ordinary finite duration; its player knows.
    try {
      const p = el.closest && el.closest("#movie_player");
      const w = p && p.wrappedJSObject;
      const data = w && typeof w.getVideoData === "function" ? w.getVideoData() : null;
      return !!(data && data.isLive);
    } catch {
      return false;
    }
  }

  const held = (el) => {
    const st = state.get(el);
    return !!(st && st.live && !st.liveChosen);
  };

  // user = an explicit speed choice (key, popup, on-video control); otherwise
  // this is Tempo re-applying the remembered speed on a media event.
  function apply(el, user = false) {
    if (!active) return;
    if (holdRate !== null && !user) return holdOn(el);
    const st = state.get(el);
    // A silence being skipped ends when the user picks a speed; otherwise it carries on.
    if (st && st.tap && st.tap.skipping) {
      if (!user) return skipOn(el, st);
      st.tap.skipping = false;
      st.tap.since = null;
    }
    if (st && (st.live || isLive(el))) {
      if (user) st.liveChosen = true;
      if (!st.live) {
        st.live = true;
        if (!st.liveChosen) {
          // Undo a speed applied before the stream was recognised as live.
          try {
            if (Math.abs(el.defaultPlaybackRate - desired) < 0.001) el.defaultPlaybackRate = 1;
            if (Math.abs(el.playbackRate - desired) < 0.001) el.playbackRate = 1;
          } catch { /* ignore */ }
        }
        reportSoon();
      }
      if (!st.liveChosen) return updateOverlay(el);
    }
    // While a player is listened to it never plays at exactly 1x (see NEAR_ONE).
    const target = st && st.tap && Math.abs(desired - 1) < 0.0005 ? NEAR_ONE : desired;
    try {
      if (el.preservesPitch !== settings.preservePitch) el.preservesPitch = settings.preservePitch;
      if (Math.abs(el.defaultPlaybackRate - desired) > 0.001) el.defaultPlaybackRate = desired;
      if (Math.abs(el.playbackRate - target) > (target === desired ? 0.001 : 0.00001)) el.playbackRate = target;
    } catch {
      // Some players throw for out-of-range rates (e.g. MSE limits); keep going.
    }
    updateOverlay(el);
  }

  function onRateChange(e) {
    const el = e.target;
    const st = state.get(el);
    if (!st || !active) return;
    // During a hold the speed is temporary: neither it nor anything the page
    // does to it meanwhile becomes the remembered speed.
    if (holdRate !== null) return updateOverlay(el);
    // The same goes for the speed a silence is skipped at.
    if (st.tap && st.tap.skipping) return updateOverlay(el);
    // A live stream's speed is the site's business until the user picks one,
    // and a change there must not become the remembered speed for the site.
    if (held(el)) return updateOverlay(el);
    const r = el.playbackRate;
    if (Math.abs(r - desired) < 0.001) return updateOverlay(el);
    const now = performance.now();
    const siteReset = now - st.loadAt < 2500 || !st.played;
    if (settings.lockSpeed || siteReset) {
      // The page changed the speed by itself (typically back to 1x when a new
      // video loads). Put ours back, but stop if the page keeps fighting.
      if (now < st.yieldUntil) return updateOverlay(el);
      st.fights = st.fights.filter((t) => now - t < 2000);
      st.fights.push(now);
      if (st.fights.length > 8) {
        st.yieldUntil = now + 10000;
        return updateOverlay(el);
      }
      apply(el);
    } else {
      // The user picked a speed in the site's own player menu: adopt it.
      setDesired(r, { persist: true, flash: true });
    }
  }

  function setDesired(rate, { persist = true, flash = true } = {}) {
    // A speed that is chosen replaces a temporary one.
    if (holdRate !== null) {
      holdRate = null;
      for (const el of media) state.get(el).holdFrom = undefined;
    }
    const r = clamp(rate);
    if (Math.abs(r - 1) > 0.001) lastNonOne = r;
    desired = r;
    for (const el of media) apply(el, true);
    if (flash) flashOverlays();
    if (persist) send({ type: "tempo:setRate", rate: r, from: INSTANCE });
    reportSoon();
  }

  // A video large enough to carry the on-video control.
  const bigEnough = (el) => el.offsetWidth >= 160 && el.offsetHeight >= 90;

  // Is this element worth taking a key press away from the page for? Tempo's
  // keys are plain letters, and mail, chat and feed sites use the same letters
  // as their own shortcuts while keeping a silent <audio> around for
  // notification sounds. So a key is only taken for:
  //   - a video big enough to be a player,
  //   - anything playing with sound right now,
  //   - paused media that has played and runs 30 s or longer (a lecture or a
  //     podcast, not a ping).
  // The speed itself is still applied to every element; this only decides keys.
  const EFFECT_SECONDS = 30;
  function controllable(el) {
    const st = state.get(el);
    if (!st) return false;
    if (el instanceof HTMLVideoElement && bigEnough(el)) return true;
    if (!el.paused) return !el.muted && el.volume > 0;
    return st.used && !(el.duration < EFFECT_SECONDS); // unknown or endless counts as long
  }

  function hasControllable() {
    for (const el of media) if (controllable(el)) return true;
    return false;
  }

  function primary() {
    let best = null;
    let bestScore = -1;
    for (const el of media) {
      const rect = el.getBoundingClientRect();
      const area = rect.width * rect.height;
      const score = (el.paused ? 0 : 1e9) + area + (el instanceof HTMLVideoElement ? 1 : 0);
      if (score > bestScore) { best = el; bestScore = score; }
    }
    return best;
  }

  // ------------------------------------------------------------ hold key

  function holdOn(el) {
    try {
      if (el.preservesPitch !== settings.preservePitch) el.preservesPitch = settings.preservePitch;
      if (Math.abs(el.playbackRate - holdRate) > 0.001) el.playbackRate = holdRate;
    } catch {
      // Out of range for this player: it keeps its speed.
    }
    updateOverlay(el);
  }

  function startHold() {
    if (holdRate !== null) return;
    holdRate = clamp(settings.holdSpeed);
    for (const el of media) {
      state.get(el).holdFrom = el.playbackRate;
      holdOn(el);
    }
    flashOverlays(true);
  }

  function endHold() {
    if (holdRate === null) return;
    holdRate = null;
    for (const el of media) {
      const st = state.get(el);
      const from = st.holdFrom || 1;
      st.holdFrom = undefined;
      apply(el); // back to the remembered speed
      if (held(el)) {
        // A live stream nobody picked a speed for: back to what it played at.
        try {
          if (Math.abs(el.playbackRate - from) > 0.001) el.playbackRate = from;
        } catch { /* ignore */ }
        updateOverlay(el);
      }
    }
    flashOverlays();
  }

  // The hold key went down. Like the other keys it is only taken from the page
  // when this frame has a player; either way every frame of the tab is told,
  // so an embedded player follows a key pressed in the page around it.
  function onHoldKey(e, k) {
    const take = holdKey !== null ? holdTaken : hasControllable();
    if (take) {
      e.preventDefault();
      e.stopPropagation();
    }
    if (e.repeat || holdKey !== null) return;
    holdKey = k;
    holdTaken = take;
    if (take) startHold();
    send({ type: "tempo:relayHold", on: true, from: INSTANCE });
  }

  // The hold ends here. The other frames are told when the key came up, or
  // when this is the frame the key went down in and it can no longer see it
  // come up; a frame that only followed another one just stops by itself.
  function releaseHold(keyCameUp) {
    if (holdKey === null && holdRate === null) return;
    const tell = keyCameUp === true || holdKey !== null;
    holdKey = null;
    holdTaken = false;
    endHold();
    if (tell) send({ type: "tempo:relayHold", on: false, from: INSTANCE });
  }

  function onKeyUp(e) {
    if (holdKey === null && holdRate === null) return;
    const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    if (k !== (holdKey !== null ? holdKey : settings.keys.hold)) return;
    if (holdTaken) {
      e.preventDefault();
      e.stopPropagation();
    }
    releaseHold(true);
  }

  // The window lost the keyboard, was hidden or is going away.
  function dropHold() {
    releaseHold(false);
  }

  function onHidden() {
    if (document.hidden) releaseHold(false);
  }

  // ------------------------------------------------------------ skip silence
  //
  // On sites where the user switched it on, a playing player is listened to
  // and played faster through its silences. Measured in Firefox 147:
  //   - mozCaptureStream() gives a copy of the sound without taking it away
  //     from the player, and without setting mozAudioCaptured, so a volume
  //     add-on can still route the same player afterwards. Through a
  //     MediaStreamAudioSourceNode the copy is exact silence for media from
  //     another site that does not share it (CORS): such players are left alone.
  //   - The copy is in step with currentTime to within a reading.
  //   - A speed change reaches the ears about 30 ms later, so the first tenth
  //     of a second of sound after a silence is still played fast.
  //   - Each time a player goes from exactly 1x to another speed, Firefox
  //     replays a fragment of the sound it last stretched: a loud blip in
  //     every pause. It does not when the speed never is exactly 1x, so a
  //     listened-to player plays at NEAR_ONE instead of 1x (1 s in 3 hours).
  const NEAR_ONE = 1.0001;
  const SIL_TICK_MS = 15; // how often the level is read
  const SIL_FFT = 512; // about 11 ms of sound per reading
  const SIL_NOTHING = 1e-5; // below this a reading holds no sound at all
  const SIL_BLOCKED_MS = 6000; // plays audibly, yet only zeros: Firefox does not let us listen
  const SIL_STALL_MS = 120; // readings further apart than this are too old to act on
  const SIL_TAPS = 2; // players listened to at once
  // Silence is anything this far below the loud parts of what is playing.
  const SIL_RATIO = { low: 0.015, normal: 0.04, high: 0.1 };
  const SIL_LOUD_HALF_S = 20; // the "loud parts" level halves in this many seconds

  const silenceOn = () => active && settings.silenceSites.includes(site);

  function setSilence(st, why) {
    if (st.silence === why) return;
    st.silence = why;
    reportSoon();
  }

  function selfOrigin() {
    try {
      return self.origin;
    } catch {
      return location.origin;
    }
  }

  // Would Firefox hand us this player's samples? Media from another site
  // without CORS is exact silence to a tap.
  function tainted(el) {
    if (el.srcObject) return false;
    const url = el.currentSrc || el.src;
    if (!url) return false;
    let u;
    try {
      u = new URL(url, document.baseURI);
    } catch {
      return false;
    }
    if (u.protocol === "data:") return false;
    if (u.origin !== "null" && u.origin === selfOrigin()) return false; // blob: URLs carry their origin
    return el.crossOrigin == null;
  }

  const audible = (el) => !el.paused && !el.ended && !el.muted && el.volume > 0 && el.readyState >= 2;

  // Start listening to a player if skip silence is on and it is worth it.
  // Cheap and safe to call often: on media events and setting changes.
  function considerTap(el) {
    const st = state.get(el);
    if (!st) return;
    if (st.tap) {
      // Already listening: the readings stop while nothing plays, so start them again.
      if (!el.paused && !el.ended) wakeSilence();
      return;
    }
    if (!silenceOn()) return setSilence(st, "");
    if (st.live || isLive(el)) return setSilence(st, "live");
    // A short sound (a ping, a clip of a few seconds) has no silences worth skipping.
    if (el.duration < EFFECT_SECONDS) return setSilence(st, "short");
    if (tainted(el)) return setSilence(st, "blocked");
    if (st.silence === "blocked" || st.silence === "protected") return; // tried with this source already
    if (!audible(el)) return setSilence(st, "waiting");
    let taps = 0;
    for (const other of media) if (state.get(other).tap) taps++;
    if (taps >= SIL_TAPS) return setSilence(st, "waiting");
    startTap(el, st);
  }

  function startTap(el, st) {
    let stream = null;
    try {
      if (!sil) {
        const ctx = new AudioContext();
        const sink = ctx.createGain(); // a silent way out, so the readings keep coming
        sink.gain.value = 0;
        sink.connect(ctx.destination);
        sil = { ctx, sink, timer: null, last: 0 };
      }
      stream = el.mozCaptureStream ? el.mozCaptureStream() : el.captureStream();
      if (!stream.getAudioTracks().length) throw new Error("no sound track yet");
      const node = sil.ctx.createMediaStreamSource(stream);
      const an = sil.ctx.createAnalyser();
      an.fftSize = SIL_FFT;
      an.smoothingTimeConstant = 0;
      node.connect(an);
      an.connect(sil.sink);
      st.tap = { stream, node, an, buf: new Float32Array(SIL_FFT), heard: false, zeroMs: 0, loud: 0, since: null, floor: 0, skipping: false };
    } catch (e) {
      if (stream) for (const t of stream.getTracks()) t.stop();
      // A protected (DRM) player can not be captured at all.
      setSilence(st, el.mediaKeys || (e && e.name === "NotSupportedError") ? "protected" : "waiting");
      closeSilenceIfIdle();
      return;
    }
    setSilence(st, "starting");
    apply(el); // 1x becomes NEAR_ONE
    wakeSilence();
  }

  function dropTap(el, st) {
    const tap = st.tap;
    if (!tap) return;
    st.tap = null;
    try { tap.node.disconnect(); tap.an.disconnect(); } catch { /* ignore */ }
    for (const t of tap.stream.getTracks()) t.stop();
    if (active) {
      // Back to the chosen speed, and to exactly 1x if that is what it is.
      try {
        if (Math.abs(el.playbackRate - desired) > 0.00001 && (tap.skipping || Math.abs(el.playbackRate - NEAR_ONE) < 0.00001)) {
          el.playbackRate = desired;
        }
      } catch { /* ignore */ }
      apply(el);
    }
    closeSilenceIfIdle();
  }

  function closeSilenceIfIdle() {
    if (!sil) return;
    for (const el of media) if (state.get(el).tap) return;
    clearInterval(sil.timer);
    sil.ctx.close().catch(() => {});
    sil = null;
  }

  function wakeSilence() {
    if (!sil) return;
    if (sil.ctx.state !== "running") sil.ctx.resume().catch(() => {});
    if (!sil.timer) {
      sil.last = 0;
      sil.timer = setInterval(silenceTick, SIL_TICK_MS);
    }
  }

  // Switch skip silence on or off for every player of this frame.
  function syncSilence() {
    for (const el of Array.from(media)) {
      const st = state.get(el);
      if (silenceOn()) {
        if (st.silence === "blocked" || st.silence === "protected") st.silence = ""; // a fresh try
        considerTap(el);
      } else {
        dropTap(el, st);
        setSilence(st, "");
      }
      updateOverlay(el);
    }
  }

  // The speed a silence is played at, or 0 when it would gain nothing.
  function silenceRate() {
    const fast = clamp(settings.silenceSpeed);
    return fast >= desired * 1.2 ? fast : 0;
  }

  function skipOn(el, st) {
    const fast = silenceRate();
    if (!fast) {
      st.tap.skipping = false;
      return apply(el);
    }
    try {
      if (el.preservesPitch !== settings.preservePitch) el.preservesPitch = settings.preservePitch;
      if (Math.abs(el.playbackRate - fast) > 0.001) el.playbackRate = fast;
    } catch { /* out of range for this player */ }
    updateOverlay(el);
  }

  function leaveSilence(el, st) {
    const tap = st.tap;
    tap.since = null;
    if (!tap.skipping) return;
    tap.skipping = false;
    apply(el);
  }

  function silenceTick() {
    const now = performance.now();
    const gap = sil.last ? now - sil.last : SIL_TICK_MS;
    sil.last = now;
    // A timer that was held back (a throttled tab, a busy page) tells us about
    // the past: never stay fast, or go fast, on old news.
    const stale = gap > SIL_STALL_MS;
    const ratio = SIL_RATIO[settings.silenceLevel] || SIL_RATIO.normal;
    let playing = false;
    for (const el of media) {
      const st = state.get(el);
      const tap = st.tap;
      if (!tap) continue;
      if (!el.paused && !el.ended) playing = true;
      if (!audible(el) || el.seeking || el.readyState < 3 || stale || holdRate !== null || !silenceRate()) {
        leaveSilence(el, st);
        continue;
      }
      tap.an.getFloatTimeDomainData(tap.buf);
      let peak = 0;
      for (let i = 0; i < tap.buf.length; i++) {
        const a = tap.buf[i] < 0 ? -tap.buf[i] : tap.buf[i];
        if (a > peak) peak = a;
      }
      if (!tap.heard) {
        // Nothing is skipped before real sound has been heard: only zeros can
        // also mean that Firefox is not letting us listen (a redirect to
        // another site, for one).
        if (peak >= SIL_NOTHING) {
          tap.heard = true;
          setSilence(st, "listening");
        } else {
          tap.zeroMs += gap;
          if (tap.zeroMs >= SIL_BLOCKED_MS) {
            dropTap(el, st);
            setSilence(st, "blocked");
          }
          continue;
        }
      }
      tap.loud = Math.max(peak, tap.loud * Math.pow(0.5, gap / 1000 / SIL_LOUD_HALF_S));
      const enter = Math.min(0.06, Math.max(0.002, tap.loud * ratio));
      const t = el.currentTime;
      if (tap.skipping) {
        // Sound is back as soon as the level rises clearly above what this
        // silence sounded like, which is sooner than waiting for "loud".
        if (peak >= Math.min(enter, Math.max(tap.floor * 3, 0.0015))) leaveSilence(el, st);
        else skipOn(el, st);
      } else if (peak < enter) {
        if (tap.since === null || t < tap.since) {
          tap.since = t;
          tap.floor = peak;
        } else if (peak > tap.floor) {
          tap.floor = peak;
        }
        if (t - tap.since >= settings.silenceMin) {
          tap.skipping = true;
          skipOn(el, st);
        }
      } else {
        tap.since = null;
      }
    }
    if (!playing) {
      // Nothing to listen to: stop reading until something plays again.
      clearInterval(sil.timer);
      sil.timer = null;
      sil.ctx.suspend().catch(() => {});
    }
  }

  // A short line in the on-video control ("Skip silence on"), then the speed again.
  function note(text) {
    clearTimeout(noteTimer);
    for (const el of media) {
      const st = state.get(el);
      if (!st.ui) continue;
      st.ui.note = text;
      updateOverlay(el);
    }
    flashOverlays();
    noteTimer = setTimeout(() => {
      for (const el of media) {
        const st = state.get(el);
        if (!st.ui) continue;
        st.ui.note = "";
        updateOverlay(el);
      }
    }, 1400);
  }

  // ------------------------------------------------------------ actions

  function run(action) {
    const step = Number(settings.step) || 0.1;
    // Step from what is playing: a held live stream shows 1x, not the remembered speed.
    const cur = shownRate();
    switch (action) {
      case "slower": return setDesired(cur - step);
      case "faster": return setDesired(cur + step);
      case "reset":
        return setDesired(Math.abs(cur - 1) < 0.001 ? (lastNonOne || settings.favoriteSpeed) : 1);
      case "favorite": {
        const fav = clamp(settings.favoriteSpeed);
        return setDesired(Math.abs(cur - fav) < 0.001 ? 1 : fav);
      }
      case "rewind":
      case "advance": {
        const el = primary();
        if (!el) return undefined;
        const d = (Number(settings.seekSeconds) || 10) * (action === "rewind" ? -1 : 1);
        const end = Number.isFinite(el.duration) ? el.duration : Infinity;
        el.currentTime = Math.min(end, Math.max(0, el.currentTime + d));
        return flashOverlays();
      }
      case "toggleOverlay":
        overlaysHidden = !overlaysHidden;
        for (const el of media) updateOverlay(el);
        return undefined;
      case "skipSilence":
        // Kept per site by the background; every frame follows the stored change.
        send({ type: "tempo:toggleSilence" });
        return undefined;
      default:
        return undefined;
    }
  }

  function isTyping(e) {
    const t = (e.composedPath && e.composedPath()[0]) || e.target;
    if (!t || t.nodeType !== 1) return false;
    if (t.isContentEditable) return true;
    const tag = t.tagName;
    return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
  }

  function onKey(e) {
    if (!active || e.ctrlKey || e.altKey || e.metaKey || e.isComposing) return;
    if (isTyping(e)) return;
    const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    const action = Object.keys(settings.keys).find((a) => settings.keys[a] === k);
    if (!action) return;
    if (action === "hold") return onHoldKey(e, k);
    if (!hasControllable()) {
      // Nothing in this frame is worth the key (see controllable), so the page
      // keeps it. A player may live in another frame (e.g. an embed): let the
      // background hand the key to whichever frame has one.
      send({ type: "tempo:relayKey", action });
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    run(action);
  }

  // ------------------------------------------------------------ overlay

  const CSS = `
    .pill { display: inline-flex; align-items: center; gap: 3px; margin: 10px; padding: 3px 5px;
      font: 600 13px/1 system-ui, -apple-system, "Segoe UI", sans-serif; color: #fff;
      background: rgba(20, 16, 36, 0.72); border-radius: 7px; user-select: none; -moz-user-select: none;
      opacity: var(--o); transition: opacity .18s ease; cursor: default; pointer-events: auto; touch-action: none; }
    .pill:hover, .pill.open, .pill.flash, .pill.drag { opacity: 1; }
    .pill.hold { background: rgba(91, 33, 182, 0.88); }
    .pill.skip { background: rgba(13, 110, 102, 0.9); }
    .pill.drag { cursor: grabbing; }
    .pill.gone { display: none; }
    .rate { min-width: 40px; text-align: center; padding: 3px 2px; cursor: pointer; font-variant-numeric: tabular-nums; white-space: nowrap; }
    .pill.drag .rate { cursor: grabbing; }
    button { all: unset; display: none; box-sizing: border-box; width: 22px; height: 22px; border-radius: 5px;
      text-align: center; line-height: 22px; font-size: 14px; color: #fff; background: rgba(255,255,255,.14); cursor: pointer; }
    .pill.open button { display: inline-block; }
    /* A touch screen hovers whatever is tapped, which would show the buttons
       under the finger in the middle of the tap. */
    @media (hover: hover) { .pill:hover button { display: inline-block; } }
    .pill.drag button { display: none; }
    button:hover { background: rgba(167, 139, 250, .55); }
  `;
  const PILL_MARGIN = 10; // the pill's CSS margin
  const DRAG_START_PX = 5; // a press that moves less than this is a click

  function buildOverlay(el, st) {
    const parent = el.parentNode;
    if (!parent) return;
    const host = document.createElement("div");
    host.setAttribute(HOST_ATTR, "");
    host.style.cssText =
      "all: initial !important; position: absolute !important; z-index: 2147483646 !important; " +
      "top: 0; left: 0; width: 0 !important; height: 0 !important; overflow: visible !important; display: block !important;";
    const root = host.attachShadow({ mode: "closed" });
    const style = document.createElement("style");
    style.textContent = CSS;
    const pill = document.createElement("div");
    pill.className = "pill";
    const mk = (action, label, title) => {
      const b = document.createElement("button");
      b.type = "button";
      b.dataset.a = action;
      b.textContent = label;
      b.title = title;
      return b;
    };
    const rate = document.createElement("span");
    rate.className = "rate";
    rate.title = "Tempo: tap for controls, drag to move";
    pill.append(
      mk("rewind", "«", "Rewind"),
      mk("slower", "−", "Slower"),
      rate,
      mk("faster", "+", "Faster"),
      mk("advance", "»", "Skip ahead"),
      mk("toggleOverlay", "×", "Hide (press the shortcut again to show)")
    );
    root.append(style, pill);

    // Dragging: press anywhere on the control, move, let go (a press that does
    // not move is a click, as before). While it is dragged the control shows
    // only the speed, and its middle follows the pointer. The place is kept as
    // a share of the free room in the video, so it holds in fullscreen and on
    // a video of another size, and it is remembered for the site.
    let drag = null;
    let dragged = false; // the click that ends a drag must not press a button or open the control
    // A touch or pen press on a closed control only opens it, even if a button
    // showed up under it meanwhile (a touch screen on which the page counts as
    // hovered by a mouse, for example).
    let pressedClosed = false;
    pill.addEventListener("pointerdown", (ev) => {
      dragged = false; // a new press: whatever the last one did is over
      pressedClosed = ev.pointerType !== "mouse" && !pill.classList.contains("open");
      if (ev.button !== 0) return;
      drag = { id: ev.pointerId, x: ev.clientX, y: ev.clientY, moving: false };
    });
    pill.addEventListener("pointermove", (ev) => {
      if (!drag || ev.pointerId !== drag.id) return;
      if (!drag.moving) {
        if (Math.abs(ev.clientX - drag.x) < DRAG_START_PX && Math.abs(ev.clientY - drag.y) < DRAG_START_PX) return;
        drag.moving = true;
        pill.classList.remove("open");
        pill.classList.add("drag");
        try { pill.setPointerCapture(drag.id); } catch { /* the pointer is gone */ }
      }
      const box = el.getBoundingClientRect();
      const room = pillRoom(el, st.ui);
      const share = (px, max) => (max > 0 ? Math.min(1, Math.max(0, px / max)) : 0);
      pos = [
        share(ev.clientX - box.left - PILL_MARGIN - st.ui.closedW / 2, room.x),
        share(ev.clientY - box.top - PILL_MARGIN - st.ui.closedH / 2, room.y),
      ];
      for (const other of media) placePill(other);
    });
    const endDrag = (ev) => {
      if (!drag || ev.pointerId !== drag.id) return;
      const moved = drag.moving;
      drag = null;
      pill.classList.remove("drag");
      if (!moved) return;
      dragged = true;
      pos = [Math.round(pos[0] * 1000) / 1000, Math.round(pos[1] * 1000) / 1000];
      for (const other of media) placePill(other);
      send({ type: "tempo:setPos", pos });
    };
    pill.addEventListener("pointerup", endDrag);
    pill.addEventListener("pointercancel", endDrag);

    // Keep clicks on the control from reaching the player (which would pause it).
    for (const t of ["click", "dblclick", "mousedown", "mouseup", "pointerdown", "pointerup", "touchstart", "touchend"]) {
      pill.addEventListener(t, (ev) => {
        ev.stopPropagation();
        if (t === "click") {
          ev.preventDefault();
          if (dragged) {
            dragged = false;
            return;
          }
          const b = ev.target.closest && ev.target.closest("button");
          if (b && !pressedClosed) run(b.dataset.a);
          else pill.classList.toggle("open");
          pressedClosed = false;
        }
      });
    }

    parent.insertBefore(host, el);
    // The control changes size when it opens: keep it inside the video.
    const ro = new ResizeObserver(() => position(el, host, pill));
    ro.observe(el);
    ro.observe(pill);
    // closedW/H: the size of the control when it shows only the speed. Its
    // place is worked out from that size, so it does not shift when the
    // buttons appear under the pointer.
    st.ui = { host, pill, rate, ro, flashTimer: null, note: "", closedW: 54, closedH: 28, lifts: 0 };
    position(el, host, pill);
    updateOverlay(el);
  }

  // How far the control can move inside its video, in CSS pixels.
  function pillRoom(el, ui) {
    return {
      x: Math.max(0, el.offsetWidth - ui.closedW - 2 * PILL_MARGIN),
      y: Math.max(0, el.offsetHeight - ui.closedH - 2 * PILL_MARGIN),
    };
  }

  function placePill(el) {
    const st = state.get(el);
    if (!st || !st.ui) return;
    const { pill } = st.ui;
    const w = pill.offsetWidth;
    const h = pill.offsetHeight;
    if (w && !st.ui.note && !pill.classList.contains("open") && !pill.matches(":hover")) {
      st.ui.closedW = w;
      st.ui.closedH = h;
    }
    const room = pillRoom(el, st.ui);
    // Near the right or bottom edge the opened control is pulled back in.
    const x = Math.min(pos[0] * room.x, Math.max(0, el.offsetWidth - w - 2 * PILL_MARGIN));
    const y = Math.min(pos[1] * room.y, Math.max(0, el.offsetHeight - h - 2 * PILL_MARGIN));
    pill.style.transform = x > 0.5 || y > 0.5 ? `translate(${Math.round(x)}px, ${Math.round(y)}px)` : "";
  }

  function position(el, host, pill) {
    // In fullscreen only what is inside the fullscreen element shows: a host
    // lifted out of it (see liftIfCovered) goes back next to its video first.
    const fs = document.fullscreenElement;
    if (fs && host.parentNode !== el.parentNode && fs.contains(el) && !fs.contains(host)) {
      el.parentNode.insertBefore(host, el);
      state.get(el).ui.lifts = 0;
    }
    const [left, top] = hostOffset(el, host);
    host.style.setProperty("top", top + "px", "important");
    host.style.setProperty("left", left + "px", "important");
    pill.classList.toggle("gone", !bigEnough(el) || overlaysHidden || settings.overlay === "hidden");
    placePill(el);
    liftIfCovered(el);
  }

  // Where the host goes to sit on its video's top left corner. Next to the
  // video the two share a containing block; a lifted host is placed from the
  // boxes on screen.
  function hostOffset(el, host) {
    if (host.parentNode === el.parentNode) return [el.offsetLeft, el.offsetTop];
    const v = el.getBoundingClientRect();
    const cb = host.offsetParent;
    if (!cb || (cb === document.body && getComputedStyle(cb).position === "static")) {
      return [v.left + window.scrollX, v.top + window.scrollY];
    }
    const c = cb.getBoundingClientRect();
    return [v.left - c.left - cb.clientLeft + cb.scrollLeft, v.top - c.top - cb.clientTop + cb.scrollTop];
  }

  // The host starts next to its video, so it stacks with the video. Some
  // players lay a layer of their own over the video that takes every tap
  // (YouTube's mobile site does, even while its controls are hidden): the
  // control shows there but cannot be pressed. Then the host moves to the end
  // of the nearest element that holds both the video and that layer, where
  // it stacks above the layer. Only inside the player: a page-wide layer (a
  // cookie banner, a menu, a header the video scrolled under) stays on top.
  function liftIfCovered(el) {
    const st = state.get(el);
    if (!st || !st.ui || st.ui.lifts >= 3) return;
    const { host, pill } = st.ui;
    if (!host.isConnected || pill.classList.contains("gone")) return;
    const b = pill.getBoundingClientRect();
    const x = b.left + b.width / 2;
    const y = b.top + b.height / 2;
    // Hit testing only sees what is on screen.
    if (!b.width || x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight) return;
    const root = host.getRootNode();
    const hit = (root.elementFromPoint ? root : document).elementFromPoint(x, y);
    if (!hit || hit.contains(host) || hit.getRootNode() !== root) return;
    let box = host.parentNode;
    while (box && box !== root && !box.contains(hit)) box = box.parentNode;
    const fs = document.fullscreenElement;
    if (fs && box && box !== fs && box.contains(fs) && fs.contains(el)) box = fs;
    if (!box || box === root || box === document.body || box === document.documentElement || shadowOf(box)) return;
    const v = el.getBoundingClientRect();
    if (box.getBoundingClientRect().height > v.height * 1.5 + 100) return;
    st.ui.lifts += 1;
    box.append(host);
    st.ui.ro.observe(box);
    position(el, host, pill);
  }

  // A page that redraws part of its player can take the host away with it
  // (more likely once it was lifted): put it back next to its video.
  function reconnectOverlay(el) {
    const st = state.get(el);
    if (!st || !st.ui || st.ui.host.isConnected || !el.parentNode) return;
    st.ui.lifts = 0;
    el.parentNode.insertBefore(st.ui.host, el);
    position(el, st.ui.host, st.ui.pill);
  }

  // A press meant for the control that went to something laid over it: lift
  // the control now, so that the next press reaches it.
  function onPressAnywhere(e) {
    for (const el of media) {
      const st = state.get(el);
      if (!st || !st.ui || e.target === st.ui.host) continue;
      const b = st.ui.pill.getBoundingClientRect();
      if (e.clientX >= b.left && e.clientX <= b.right && e.clientY >= b.top && e.clientY <= b.bottom) liftIfCovered(el);
    }
  }

  function updateOverlay(el) {
    const st = state.get(el);
    if (!st || !st.ui) return;
    const { host, pill, rate } = st.ui;
    const skipping = !!(st.tap && st.tap.skipping);
    // The hair's breadth that keeps a listened-to player off exactly 1x is not shown.
    rate.textContent = st.ui.note || fmt(Math.round((el.playbackRate || desired) * 100) / 100);
    pill.classList.toggle("hold", holdRate !== null);
    pill.classList.toggle("skip", skipping && holdRate === null);
    const op = settings.overlay === "flash" ? 0 : Number(settings.overlayOpacity) || 0.45;
    pill.style.setProperty("--o", String(op));
    position(el, host, pill);
  }

  // stay: keep the control lit until the next call (while the hold key is down).
  function flashOverlays(stay = false) {
    for (const el of media) {
      const st = state.get(el);
      if (!st || !st.ui) continue;
      updateOverlay(el);
      const p = st.ui.pill;
      p.classList.add("flash");
      clearTimeout(st.ui.flashTimer);
      st.ui.flashTimer = stay ? null : setTimeout(() => p.classList.remove("flash"), 1400);
    }
  }

  // ------------------------------------------------------------ stats + reporting

  function track(el, st) {
    const t = el.currentTime;
    const w = performance.now();
    if (st.lastT != null && !el.paused && !el.muted && el.volume > 0) {
      const dm = t - st.lastT;
      const dw = (w - st.lastW) / 1000;
      if (dm > 0 && dm < 4 && dw < 4) {
        pending.watched += dm;
        pending.saved += dm * (1 - 1 / (el.playbackRate || 1));
      }
    }
    st.lastT = t;
    st.lastW = w;
  }

  function flushStats() {
    if (pending.watched < 0.5) return;
    send({ type: "tempo:stats", watched: pending.watched, saved: pending.saved });
    pending.watched = 0;
    pending.saved = 0;
  }

  // Skip silence, for the popup: is it on here, and how is it going for the
  // player that matters ("listening", "starting", "waiting", "blocked",
  // "protected", "live", "short", or "" with no player).
  function silenceState() {
    const on = silenceOn();
    let best = "";
    const rank = ["", "short", "waiting", "live", "protected", "blocked", "starting", "listening"];
    for (const el of media) {
      const why = state.get(el).silence || "";
      if (rank.indexOf(why) > rank.indexOf(best)) best = why;
    }
    let skipping = false;
    for (const el of media) if (state.get(el).tap && state.get(el).tap.skipping) skipping = true;
    return { on, status: on ? best : "", skipping };
  }

  // The speed the main media really plays at (1x for a held live stream).
  function shownRate() {
    const p = primary();
    return p && held(p) ? 1 : desired;
  }

  function reportSoon() {
    clearTimeout(reportTimer);
    reportTimer = setTimeout(() => send({ type: "tempo:report", rate: shownRate(), hasMedia: media.size > 0 }), 150);
  }

  // ------------------------------------------------------------ lifecycle

  function start() {
    if (active) return;
    active = true;
    // Remove controls left behind by a previous (reloaded/updated) Tempo instance.
    for (const old of document.querySelectorAll(`[${HOST_ATTR}]`)) old.remove();
    watchedRoots = new WeakSet();
    observer = new MutationObserver(onMutations);
    observer.observe(document, { childList: true, subtree: true });
    const kick = () => scan(document);
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", kick, { once: true });
    kick();
    // Media events don't bubble but do pass the capture phase: catch players
    // the observer missed (e.g. elements created before we started).
    for (const t of ["play", "loadedmetadata"]) {
      document.addEventListener(t, (e) => {
        if (e.target instanceof HTMLMediaElement) attach(e.target);
      }, true);
    }
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("pointerdown", onPressAnywhere, true);
    // A key that is held must be seen coming up. When this window cannot see
    // that any more (it lost the keyboard, was hidden or is going away), the
    // hold ends.
    window.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("blur", dropHold);
    window.addEventListener("pagehide", dropHold);
    document.addEventListener("visibilitychange", onHidden);
    window.addEventListener("pagehide", flushStats);
    document.addEventListener("visibilitychange", () => { if (document.hidden) flushStats(); });
    document.addEventListener("fullscreenchange", () => { for (const el of media) updateOverlay(el); });
  }

  function stop() {
    if (!active) return;
    releaseHold(false);
    active = false; // first, so that dropping a tap does not re-apply the speed
    for (const el of Array.from(media)) {
      try { el.playbackRate = 1; el.defaultPlaybackRate = 1; } catch { /* ignore */ }
      detach(el);
    }
    if (observer) observer.disconnect();
    window.removeEventListener("keydown", onKey, true);
    window.removeEventListener("pointerdown", onPressAnywhere, true);
    window.removeEventListener("keyup", onKeyUp, true);
    window.removeEventListener("blur", dropHold);
    window.removeEventListener("pagehide", dropHold);
    document.removeEventListener("visibilitychange", onHidden);
    flushStats();
    reportSoon();
  }

  api.runtime.onMessage.addListener((msg) => {
    if (!msg || !settings) return undefined;
    switch (msg.type) {
      case "tempo:apply":
        if (msg.from === INSTANCE) return undefined;
        // Even an unchanged rate is applied: it is an explicit choice, which
        // releases a held live stream (the popup shows it at 1x).
        if (active) setDesired(msg.rate, { persist: false });
        else desired = clamp(msg.rate);
        return undefined;
      case "tempo:key":
        if (active && hasControllable()) run(msg.action);
        return undefined;
      case "tempo:hold":
        // The hold key went down or up in another frame of this tab.
        if (msg.from === INSTANCE || !active) return undefined;
        if (!msg.on) endHold();
        else if (hasControllable()) startHold();
        return undefined;
      case "tempo:query": {
        const p = primary();
        const res = {
          rate: shownRate(), live: !!(p && held(p)), hasMedia: media.size > 0, count: media.size,
          blocked: isBlocked(), site, frame: IS_TOP ? "top" : "sub",
          silence: silenceState(),
        };
        if (media.size) return Promise.resolve(res);
        // The top frame always answers, but late, so a frame that has the video wins.
        if (IS_TOP) return new Promise((r) => setTimeout(() => r(res), 200));
        return undefined;
      }
      default:
        return undefined;
    }
  });

  api.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || !settings) return;
    if (changes.positions) {
      // The control was dragged in another frame or tab of this site, or put back in the corner.
      const p = (changes.positions.newValue || {})[site];
      pos = Array.isArray(p) && p.length === 2 ? [Number(p[0]) || 0, Number(p[1]) || 0] : [0, 0];
      for (const el of media) placePill(el);
    }
    if (!changes.settings) return;
    const wasSkipping = silenceOn();
    settings = { ...settings, ...changes.settings.newValue };
    if (isBlocked()) return stop();
    if (!active) return start();
    for (const el of Array.from(media)) {
      if (el instanceof HTMLAudioElement && !settings.controlAudio) detach(el);
      else apply(el);
    }
    if (settings.controlAudio) scan(document);
    syncSilence();
    if (silenceOn() !== wasSkipping) note(silenceOn() ? "Skip silence on" : "Skip silence off");
  });

  api.runtime.sendMessage({ type: "tempo:hello" }).then((res) => {
    if (!res) return;
    settings = res.settings;
    site = res.site;
    if (Array.isArray(res.pos) && res.pos.length === 2) pos = [Number(res.pos[0]) || 0, Number(res.pos[1]) || 0];
    desired = clamp(res.rate);
    if (Math.abs(desired - 1) > 0.001) lastNonOne = desired;
    if (!isBlocked()) start();
  }).catch(() => {});
})();
