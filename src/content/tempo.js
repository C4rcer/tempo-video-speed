// Tempo content script: runs in every frame, finds <video>/<audio>, applies
// the chosen speed, draws the on-video control and handles shortcuts.
// shared/keys.js (TempoKeys) is loaded before it.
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

  let settings = null; // null until this frame needs them, see wake()
  let keymap = new Map(); // "s" -> { action: "slower" }, "2" -> { action: "speed", speed: 2 }
  let site = "";
  let desired = 1;
  // Has the user chosen a speed for this page: here, earlier for the site,
  // or as the default? Until then a speed the page sets itself is left alone.
  let chosen = false;
  let lastNonOne = null; // for the reset toggle
  let active = false;
  let life = null; // AbortController for everything that listens while Tempo is on here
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
  const found = new Set(); // players seen before the settings are here
  const pending = { watched: 0, saved: 0 };

  const clamp = (r) => Math.min(MAX, Math.max(MIN, Math.round(Number(r) * 100) / 100));
  const near = (a, b) => Math.abs(a - b) < 0.001;
  const send = (msg) => api.runtime.sendMessage(msg).catch(() => {});
  const siteOff = () => (settings.onlyChosenSites ? !settings.chosenSites.includes(site) : settings.blockedSites.includes(site));
  const isBlocked = () => !settings.enabled || siteOff();
  const text = (key) => {
    try { return api.i18n.getMessage(key); } catch { return ""; } // this copy of Tempo was replaced by an update
  };
  // "1.25×", or "1,25×": written as in the popup (shared/i18n.js). Most frames never need it.
  let numbers = null;
  function fmt(r) {
    if (!numbers) {
      const lang = text("lang") || "en";
      let ui = lang;
      try { ui = api.i18n.getUILanguage(); } catch { /* as above */ }
      numbers = new Intl.NumberFormat(ui.split("-")[0] === lang.split("-")[0] ? ui : lang, { maximumFractionDigits: 2, useGrouping: false });
    }
    return numbers.format(r) + "×";
  }

  // ------------------------------------------------------------ waking up
  //
  // Most frames never have a player (ads, buttons, comment boxes), and most
  // pages have none at all. The settings are only asked for once there is a
  // player, or a key that may be one of Tempo's. Until then Tempo just looks
  // on, and Firefox can leave the background script asleep.

  let waking = null;
  let told = null; // a speed chosen in this tab before this frame was awake

  function wake(again = false) {
    if (waking && !again) return waking;
    const asked = api.runtime.sendMessage({ type: "tempo:hello" }).then((res) => {
      if (waking !== asked) return;
      if (!res) { waking = null; return; }
      useSettings(res.settings);
      site = res.site;
      usePosition(res.pos);
      // Where nothing is remembered, a page that comes back keeps the speed it had.
      if (told !== null) useSpeed(told, true);
      else if (!again || settings.remember !== "off") {
        if (active && !res.chosen && !settings.lockSpeed) for (const el of media) letGo(el, state.get(el));
        useSpeed(res.rate, res.chosen);
      }
      told = null;
      if (isBlocked()) stop();
      else if (active) refresh();
      else start();
    }, () => { if (waking === asked) waking = null; }); // the next player or key asks again
    waking = asked;
    return waking;
  }

  function useSettings(s) {
    settings = s;
    keymap = new Map();
    for (const k of s.speedKeys || []) if (k.key) keymap.set(k.key, { action: "speed", speed: k.speed });
    for (const [action, key] of Object.entries(s.keys)) if (key) keymap.set(key, { action });
  }

  function useSpeed(rate, isChosen) {
    desired = clamp(rate);
    chosen = !!isChosen || settings.lockSpeed;
    if (!near(desired, 1)) lastNonOne = desired;
  }

  function usePosition(p) {
    pos = Array.isArray(p) && p.length === 2 ? [Number(p[0]) || 0, Number(p[1]) || 0] : [0, 0];
  }

  // ------------------------------------------------------------ discovery

  function shadowOf(el) {
    // openOrClosedShadowRoot is a Firefox extension-only API that also sees closed roots.
    return el.openOrClosedShadowRoot || el.shadowRoot || null;
  }

  // Players that came with the page's HTML: see "mayAdd".
  const fromHtml = new WeakSet();
  let built = document.readyState === "complete";
  const cameLate = document.readyState !== "loading"; // put into a page that was there already, by an update

  function meet(el) {
    if (!built) fromHtml.add(el);
    if (active) return attach(el);
    if (settings) return undefined; // switched off here
    found.add(el);
    return wake();
  }

  function scan(root) {
    if (!root || !root.querySelectorAll) return;
    if (root instanceof HTMLMediaElement) meet(root);
    if (root.nodeType === 1) {
      lookInside(root);
      if (root.localName.includes("-") && root.matches(":not(:defined)")) expect(root);
    }
    if (!root.firstElementChild) return;
    for (const el of root.querySelectorAll("video, audio")) meet(el);
    for (const el of root.querySelectorAll("*")) lookInside(el);
    // A player may come in an element of its own whose script is not here yet.
    for (const el of root.querySelectorAll(":not(:defined)")) expect(el);
  }

  function lookInside(el) {
    const sr = shadowOf(el);
    if (!sr) return;
    if (!watchedRoots.has(sr)) {
      watchedRoots.add(sr);
      if (observer) observer.observe(sr, { childList: true, subtree: true });
      // A change of speed is not reported beyond the shadow root.
      sr.addEventListener("ratechange", onRateSeen, true);
      dropOldControls(sr);
    }
    scan(sr);
  }

  // Custom elements get their shadow root when they are defined, and nothing
  // in the page changes that an observer would report.
  const expected = new Map(); // name -> the elements waiting for it
  function expect(el) {
    const name = el.localName;
    let list = expected.get(name);
    if (!list) {
      if (expected.size >= 300) return;
      list = [];
      expected.set(name, list);
      try {
        const done = exportFunction(() => {
          expected.delete(name);
          setTimeout(() => {
            if (!observer) return;
            for (const ref of list) {
              const it = ref.deref();
              if (it && it.isConnected) scan(it);
            }
          }, 0);
        }, window);
        const never = exportFunction(() => {}, window);
        window.wrappedJSObject.customElements.whenDefined(name).then(done, never);
      } catch { /* not a name a page can define, or a page that replaced the registry */ }
    }
    if (list.length < 500) list.push(new WeakRef(el));
  }

  // A shadow root attached late to an ordinary element is reported by nothing
  // at all: look again when the user does something that needs a player.
  let lookedAt = -Infinity;
  function lookAgain() {
    const now = performance.now();
    if (!observer || now - lookedAt < 1000) return;
    lookedAt = now;
    scan(document);
  }

  let queued = new Set();
  let flushTimer = null;
  function onMutations(records) {
    for (const r of records) for (const n of r.addedNodes) if (n.nodeType === 1) queued.add(n);
    if (!flushTimer) flushTimer = setTimeout(flushQueued, 60);
  }
  function flushQueued() {
    flushTimer = null;
    const nodes = queued;
    queued = new Set();
    // A node whose parent was added too is looked at with that parent.
    for (const n of nodes) if (n.isConnected && !nodes.has(n.parentNode)) scan(n);
    if (nodes.has(document.documentElement)) { // document.open() removes every listener
      listenAlways();
      if (active) listenActive();
    }
    for (const el of media) {
      if (!el.isConnected) detach(el);
      else keepOverlay(el);
    }
  }

  function watch() {
    if (observer) return;
    watchedRoots = new WeakSet();
    observer = new MutationObserver(onMutations);
    observer.observe(document, { childList: true, subtree: true });
    if (!built) {
      window.addEventListener(document.readyState === "loading" ? "DOMContentLoaded" : "load", () => {
        queued = new Set(); // all of it is looked at here
        if (observer) scan(document);
        built = true;
      }, { once: true });
    }
    dropOldControls(document);
    scan(document);
  }

  // Controls left behind by the Tempo that an update has replaced.
  function dropOldControls(root) {
    for (const old of root.querySelectorAll(`[${HOST_ATTR}]`)) old.remove();
  }

  function unwatch() {
    if (observer) observer.disconnect();
    observer = null;
    found.clear();
  }

  // ------------------------------------------------------------ media

  // A camera, a call or a shared screen: Firefox always plays it at 1x.
  const isStream = (el) => el.srcObject instanceof MediaStream;

  function attach(el) {
    if (!active || state.has(el)) return;
    if (el instanceof HTMLAudioElement && !settings.controlAudio) return;
    const ctl = new AbortController();
    const rate = el.playbackRate;
    const running = !el.paused && el.readyState > 2; // it started before Tempo was here to see it
    // The speed the page itself wants this player to have. A player that
    // already plays at the chosen speed, or as fast as a silence, got it from
    // the Tempo that an update has just replaced.
    const left = (chosen && near(rate, desired)) || (cameLate && !el.paused && silenceOn() && rate > settings.silenceSpeed - 0.01);
    const own = rate > 0 && !left ? rate : 1;
    const st = {
      ctl, ui: null, own, ownDefault: near(el.defaultPlaybackRate, desired) ? 1 : el.defaultPlaybackRate, ownPitch: el.preservesPitch,
      loadAt: running ? -Infinity : performance.now(), movedAt: -Infinity, wrote: 0, wroteAt: -Infinity, toldAt: -Infinity, told: 0, played: running,
      fights: [], yieldUntil: 0, refused: null, habit: null, quiet: false, parkedAt: 0, pickedAt: -Infinity, siteHold: false, bent: left, lastT: null, lastW: 0,
      live: false, liveChosen: false,
      tap: null, silence: "", // skip silence: the listening tap, and why there is none ("blocked", "protected", ...)
      deafUntil: 0, deafFor: 0,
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
        st.deafUntil = st.deafFor = 0;
      });
    }
    for (const t of ["seeking", "play", "pause", "ended"]) on(t, () => { st.movedAt = performance.now(); });
    on("seeking", () => { st.fights = []; }); // some sites go back to 1x each time: not a fight
    for (const t of ["loadedmetadata", "canplay", "play"]) on(t, () => { apply(el); considerTap(el); if (!st.ui) placeLater(); });
    on("playing", () => { st.played = true; st.used = true; apply(el); considerTap(el); reportSoon(); if (!st.ui) placeSoon(el); });
    on("volumechange", () => { if (st.tap) st.tap.turnedAt = performance.now(); });
    for (const t of ["volumechange", "loadeddata", "durationchange", "seeked"]) on(t, () => considerTap(el));
    // Firefox ends the copy of the sound with the player: a replay needs a new one.
    on("ended", () => { dropTap(el, st); setSilence(st, ""); });
    on("pause", () => { if (pending.watched >= 10) flushStats(); });
    on("timeupdate", () => {
      track(el, st);
      if (!el.paused && el.readyState > 2) st.played = st.used = true;
      if (st.live && !isLive(el)) apply(el); // its length is known by now
      placeSoon(el); // nothing tells that a page moved its player
      // The readings stop while nothing plays. Whatever started this player again
      // (Firefox sends no "playing" for a seek and a play in one go), listen again.
      if (st.tap ? sil && !sil.timer && !el.paused : st.deafUntil) considerTap(el);
    });
    apply(el);
    if (el instanceof HTMLVideoElement) showOverlay(el);
    if (!statsTimer) statsTimer = setInterval(flushStats, STATS_MS);
    considerTap(el);
    reportSoon();
  }

  function detach(el) {
    const st = state.get(el);
    if (!st) return;
    st.ctl.abort();
    dropTap(el, st);
    dropOverlay(el, st);
    state.delete(el);
    media.delete(el);
    if (!media.size) {
      clearInterval(statsTimer);
      statsTimer = null;
      flushStats();
    }
    reportSoon();
  }

  // Live streams stay at normal speed unless the user picks one for them:
  // a remembered 1.5x would race to the live edge and then stall.
  function isLive(el) {
    const d = el.duration;
    // MediaStream, HLS/MSE live (Twitch reports ~9.2e12 s).
    if (d === Infinity || d > 1e7) return true;
    // YouTube live streams report an ordinary finite duration; its player knows.
    // Just after a move to another video it still describes the one before.
    const data = askPlayer(el, "getVideoData");
    if (!data || !data.isLive) return false;
    const id = youTubeId();
    return !id || !data.video_id || data.video_id === id;
  }

  // YouTube's player object, around this video (youtube.com, YouTube Music, embedded players).
  function askPlayer(el, method, ...args) {
    try {
      const p = el.closest && el.closest("#movie_player");
      const w = p && p.wrappedJSObject;
      return w && typeof w[method] === "function" ? w[method](...args) : undefined;
    } catch {
      return undefined; // another player, or a changed one
    }
  }

  function youTubeId() {
    const m = /^\/(?:live|shorts|embed)\/([\w-]{11})(?:\/|$)/.exec(location.pathname);
    if (m) return /^(live_stream|videoseries)$/.test(m[1]) ? "" : m[1];
    return location.pathname === "/watch" ? new URLSearchParams(location.search).get("v") || "" : "";
  }

  // Is this player's speed the site's business? Nobody chose one, or it is a
  // live stream and nobody chose one for that.
  const leftAlone = (st) => !chosen || (st.live && !st.liveChosen);
  const held = (el) => {
    const st = state.get(el);
    return !!(st && st.live && !st.liveChosen);
  };
  // The speed this player belongs at, apart from a hold or a silence being skipped.
  const baseRate = (st) => (leftAlone(st) ? st.own : desired);
  // While a player is listened to it never plays at exactly 1x (see NEAR_ONE).
  const targetRate = (st) => {
    const base = baseRate(st);
    return st.tap && Math.abs(base - 1) < 0.0005 ? NEAR_ONE : base;
  };

  function write(el, st, rate, exact = false) {
    const now = el.playbackRate;
    // At 0 the page has parked the player while it waits for data.
    if (!(now > 0) || Math.abs(now - rate) <= (exact ? 0.00001 : 0.001)) return;
    st.wrote = rate;
    st.wroteAt = performance.now();
    try {
      el.playbackRate = rate;
    } catch {
      // Some players throw for out-of-range rates (e.g. MSE limits); keep going.
    }
  }

  function writePitch(el) {
    try {
      if (el.preservesPitch !== settings.preservePitch) el.preservesPitch = settings.preservePitch;
    } catch { /* ignore */ }
  }

  // YouTube's player keeps a speed of its own: its menu shows it, its < and >
  // keys step from it, its captions are timed by it, and the player goes back
  // to it after press-and-hold and for the next video. It takes 0.25 to 2 (more
  // with a paid account, it seems) in steps of 0.05; the video itself gets the
  // exact speed. Above its top speed it is told a little less than that, for it
  // does nothing when the speed it believes in is picked in its menu
  // (all tried 2026-12-24).
  function tellPlayer(el, rate) {
    const own = askPlayer(el, "getPlaybackRate");
    if (typeof own !== "number") return;
    let top = 2;
    try { for (const r of askPlayer(el, "getAvailablePlaybackRates")) if (r > top && r <= MAX) top = r; } catch { /* no such list */ }
    const r = rate > top ? top - 0.05 : Math.max(0.25, Math.floor(rate * 20 + 0.01) / 20);
    if (state.has(el)) state.get(el).told = r;
    if (!near(own, r)) askPlayer(el, "setPlaybackRate", r);
  }

  // user = an explicit speed choice (key, popup, on-video control); otherwise
  // this is Tempo re-applying the remembered speed on a media event.
  function apply(el, user = false) {
    const st = state.get(el);
    if (!active || !st) return undefined;
    if (user) st.siteHold = false;
    else if (st.siteHold) return updateOverlay(el);
    if (holdRate !== null && !user) return holdOn(el);
    // A silence being skipped ends when the user picks a speed; otherwise it carries on.
    if (st.tap && st.tap.skipping) {
      if (!user) return skipOn(el, st);
      st.tap.skipping = false;
      st.tap.since = null;
    }
    const live = isLive(el);
    if (live !== st.live) {
      st.live = live;
      st.liveChosen = false;
      // Undo a speed applied before the stream was recognised as live.
      if (live && !user && chosen && near(el.playbackRate, desired)) {
        tellPlayer(el, st.own);
        write(el, st, st.own);
        try { if (near(el.defaultPlaybackRate, desired)) el.defaultPlaybackRate = st.ownDefault; } catch { /* ignore */ }
      }
      reportSoon();
    }
    if (live && user) st.liveChosen = true;
    if (leftAlone(st)) {
      // Not ours to set, except to undo what a hold or a skipped silence did.
      if (st.tap || st.bent) write(el, st, targetRate(st), true);
      st.bent = !!st.tap;
      return updateOverlay(el);
    }
    writePitch(el);
    if (el.playbackRate > 0) tellPlayer(el, desired);
    try {
      if (!near(el.defaultPlaybackRate, desired)) el.defaultPlaybackRate = desired;
    } catch { /* ignore */ }
    write(el, st, targetRate(st), st.tap || Math.abs(el.playbackRate - NEAR_ONE) < 0.00001);
    return updateOverlay(el);
  }

  // Back to what the page itself wants: Tempo is switched off here.
  function letGo(el, st) {
    if (chosen) {
      tellPlayer(el, st.own);
      try {
        if (near(el.defaultPlaybackRate, desired)) el.defaultPlaybackRate = st.ownDefault;
        el.preservesPitch = st.ownPitch;
      } catch { /* ignore */ }
    }
    write(el, st, st.own, true);
  }

  // ------------------------------------------------------------ whose speed is it?
  //
  // Sites change the speed too, and it matters a lot why:
  //   - The user picks one in the site's own menu, or with its own keys. Tempo
  //     takes that over and remembers it.
  //   - The site does it by itself: back to 1x for the next video, after an ad
  //     or a jump, or because it does not like the speed. Tempo puts its own back.
  //   - The site plays faster while a button or key is held down (YouTube, 2x)
  //     and returns to its own idea of the speed after that. That is left
  //     alone, is never remembered, and Tempo's speed comes back afterwards.
  //   - The player is parked at 0 while it waits for data (Shaka Player, dash.js).
  // A change tells nobody who made it, so Tempo goes by the last real press:
  // how long ago, how long, and on what.

  const PRESS_FRESH_MS = 1000; // a site acts on a press well within this time
  const LONG_PRESS_MS = 250; // longer than a click; YouTube's hold starts after 500 ms
  const KEY_GONE_MS = 1500; // a key that is held down repeats more often than this
  const SETTLE_MS = 2500; // with a new source, a site sets its player up
  const ANSWER_MS = 500; // a change this soon after Tempo's own is an answer to it
  const ECHO_MS = 100; // the page's own listeners answer a change they have just heard of within this time
  const AGAIN_MS = 10000; // asked for twice within this time, it is meant
  // Firefox's right-click menu on a player has speeds as well (not on Android). Nothing tells what was chosen in it.
  const MENU_MS = 60000;
  const MENU_SPEEDS = [0.5, 1, 1.25, 1.5, 2];
  const IS_ANDROID = /Android/i.test(navigator.userAgent);

  let press = null; // { n, at, up, seen, id, own, acted, chose, typed, texts, names }
  let presses = 0;
  let menu = null; // the player Firefox's own menu was opened on

  const CONTROLS = "button, a, select, input, [tabindex], [role=button], [role=slider], [role^=menuitem], [role=option]";

  // What is written on the small control that was pressed, and what the page
  // calls it. The player itself, or a whole panel, says nothing, nor do the
  // words of a bar that holds other controls as well ("Play" beside "1x"). Of a
  // text box only its name counts.
  function wordsOf(e) {
    const texts = [];
    const names = [];
    for (const n of e.composedPath().slice(0, 4)) {
      if (n.nodeType !== 1 || n.offsetHeight > 90 || n === document.body || n instanceof HTMLMediaElement) break;
      const box = isTextField(n);
      names.push(n.id, n.getAttribute("class"));
      (box ? names : texts).push(n.getAttribute("aria-label"), n.getAttribute("title"));
      if (box) {
        names.push(n.getAttribute("name"), ...Array.from(n.labels || [], (l) => l.textContent.trim().slice(0, 60)));
        break;
      }
      if (n instanceof HTMLSelectElement) texts.push(n.value, n.selectedOptions[0] && n.selectedOptions[0].textContent);
      else if (n instanceof HTMLInputElement) texts.push(n.value);
      else if (n.childElementCount < 5 && (n.localName === "label" || !n.querySelector(CONTROLS))) texts.push((n.textContent || "").trim().slice(0, 60));
    }
    const join = (list) => list.filter(Boolean).join("\n").toLowerCase();
    return { texts: join(texts), names: join(names) };
  }

  // "1.5x", "2 ×", "x2", "1.5倍": a button that goes through the speeds shows the one before.
  const SPEED_LIKE = /(?:^|[^\d.,])\d{1,2}(?:[.,]\d+)?\s?(?:[x×](?!\w)|[倍배])|(?:^|\s)[x×]\s?\d{1,2}(?:[.,]\d+)?(?!\S)/;
  const JUST_NUMBER = /^[\s(x×]*(\d{1,2}(?:[.,]\d+)?)[\s)x×]*$/;
  const SPEED_WORDS = new RegExp("speed|playback.?rate|geschwindigkeit|velocidade?|vitesse|velocit[àa]|pr[ęe]dko[śs][ćc]|szybko[śs][ćc]|скорост|倍速|速度|배속" +
    "|snelheid|hastighe[dt]|nopeus|sebess[ée]g|r[ýy]chlos[tť]|hız|vitez|швидк|ταχύτητα|سرعة|מהירות|kecepatan|tốc độ|ความเร็ว|गति|स्पीड");
  const NORMAL_WORDS = /norm[aá]|standard|default|padr[ãa]o|обычн|нормальн|стандартн|звичайн|標準|标准|通常|正常|普通|等倍|보통|κανονικ|عاد|רגיל|chuẩn|bình thường|ปกติ|सामान्य/;
  // Does what was pressed name this very speed?
  function namesSpeed(p, r) {
    if (near(r, 1) && NORMAL_WORDS.test(p.texts)) return true;
    return p.texts.split("\n").some((line) => {
      const m = JUST_NUMBER.exec(line);
      return !!m && near(Number(m[1].replace(",", ".")), r);
    });
  }
  // Is it plain that it is about speed? Class names tell only by the word: "fa-2x" and "btn-default" do not.
  const saysSpeed = (p, r) => SPEED_WORDS.test(p.texts) || SPEED_WORDS.test(p.names) || SPEED_LIKE.test(p.texts) || namesSpeed(p, r);

  const pressId = (e) => (e.type.startsWith("key") ? e.code || e.key : "pointer" + e.pointerId);

  function newPress(e, more) {
    const now = performance.now();
    press = { n: ++presses, at: now, up: null, seen: now, id: "", own: false, acted: false, chose: false, typed: false, ...wordsOf(e), ...more };
  }

  function onPress(e) {
    if (!e.isTrusted) return;
    const id = pressId(e);
    if (e.repeat) {
      if (press && press.id === id) press.seen = performance.now();
      return;
    }
    menu = null;
    if (e.type === "keydown") {
      const n = keyTarget(e);
      newPress(e, { id, typed: !!n && (isTextField(n) || n.ownerDocument.designMode === "on") });
      return;
    }
    newPress(e, { id });
    // A right click ends in a menu, which may keep its end to itself; and nothing is held with it.
    if (e.button !== 0) press.up = press.at;
    // A press meant for Tempo's own control.
    const first = e.composedPath()[0];
    if (first && first.nodeType === 1 && first.hasAttribute(HOST_ATTR)) {
      press.own = true;
      return;
    }
    if (active) onPressAnywhere(e);
    if (observer) lookAtPress(e);
  }

  // A key that comes up out of sight, or together with the Command key of a
  // Mac, is never reported. While it is down it repeats.
  function lastPress() {
    if (!press || press.up !== null || press.id.startsWith("pointer") || performance.now() - press.seen < KEY_GONE_MS) return press;
    return { ...press, up: press.seen };
  }

  // A player in a shadow root that nothing reported (see lookAgain) was just pressed.
  function lookAtPress(e) {
    for (const n of e.composedPath()) {
      const root = n.nodeType === 11 ? n : n.nodeType === 1 ? shadowOf(n) : null;
      if (root && root.host && !root.host.hasAttribute(HOST_ATTR) && !watchedRoots.has(root)) lookInside(root.host);
    }
  }

  function onPressEnd(e) {
    if (press && press.up === null && press.id === pressId(e)) endPress();
  }

  function endPress() {
    if (!press || press.up !== null) return;
    press.up = performance.now();
    // It may open or close what a video sits in, which nothing else tells.
    if (active && media.size && !press.typed) {
      placeAllSoon();
      placeLater();
    }
    // The site puts its own speed back when a hold ends. If it does not, Tempo does.
    for (const el of media) if (state.get(el).siteHold) return void setTimeout(endSiteHolds, 400);
  }

  // Something was chosen in a list, a slider was moved, or a control was used
  // without a pointer (a screen reader, the keyboard).
  function onChoice(e) {
    if (!e.isTrusted || (e.type === "click" && e.detail !== 0)) return;
    if (e.type !== "click" && isTextField(e.composedPath()[0])) return;
    if (press && press.up === null) Object.assign(press, wordsOf(e), { chose: true });
    else {
      newPress(e, { chose: true });
      press.up = press.at;
    }
  }

  function onMenu(e) {
    const first = e.composedPath()[0];
    if (e.isTrusted && !IS_ANDROID && first instanceof HTMLMediaElement) menu = { el: first, at: performance.now(), e };
  }

  /**
   * Who set the speed r that this player has now, by the last press p:
   * "user", "site" (after a press, but not because of what was pressed),
   * "alone" (the site, and nothing was pressed), "hold" (its press-and-hold).
   */
  function authorOf(el, st, r, p = lastPress()) {
    if (settings.lockSpeed) return "site";
    const now = performance.now();
    if (menu && menu.el === el && st.loadAt < menu.at && now - menu.at < MENU_MS && !menu.e.defaultPrevented && MENU_SPEEDS.includes(r)) {
      menu = null;
      return "user";
    }
    if (!p || p.own || (p.up !== null && now - p.up > PRESS_FRESH_MS)) return "alone";
    // The press started another video, and the site set its own speed again.
    if (st.loadAt > p.at - 50) return "site";
    if (saysSpeed(p, r)) return "user";
    // Nothing says so, and there is a better reason: words being typed, or a press in the page around this frame (an ad).
    if (p.typed || p.far || !el.readyState) return "site";
    // The press moved, paused or started this video, and the site sets it up again.
    const moved = st.movedAt > p.at - 50;
    if ((moved || el.seeking) && (near(r, 1) || near(r, st.own))) return "site";
    // It did the same a moment ago, when nothing was pressed.
    if (st.habit && near(st.habit.rate, r) && now - st.habit.at < AGAIN_MS) return "site";
    if (!p.acted) {
      if (p.up === null && !p.chose && now - p.at > LONG_PRESS_MS) return "hold";
      if (st.siteHold) return "site";
    }
    if (moved) return "site";
    if (now - st.loadAt < SETTLE_MS || (!st.played && !el.paused)) return "site";
    if (now - st.wroteAt < ANSWER_MS && st.wroteAt > p.at) return "site";
    // Back to 1x after a press on something that says nothing about speed: far more often a site that starts
    // over than a choice. Asked for again, or right after other choices (its own "-" and "+"), it is one.
    if (near(r, 1) && p.id.startsWith("pointer") && now - st.pickedAt > AGAIN_MS) {
      const before = st.refused;
      st.refused = { n: p.n, at: now };
      if (!before || before.n === p.n || now - before.at > AGAIN_MS) return "site";
    }
    p.acted = true;
    return "user";
  }

  function onRateChange(e) {
    const el = e.target;
    const st = state.get(el);
    if (!st || !active) return undefined;
    const r = el.playbackRate;
    if (!(r > 0)) {
      st.parkedAt = st.parkedAt || performance.now();
      return updateOverlay(el);
    }
    const { parkedAt } = st;
    st.parkedAt = 0;
    // During a hold the speed is temporary: neither it nor anything the page
    // does to it meanwhile becomes the remembered speed. The same goes for the
    // speed a silence is skipped at, unless the user picked another one.
    const skipping = !!(st.tap && st.tap.skipping);
    const bent = holdRate !== null ? holdRate : skipping ? silenceRate(st) : 0;
    let who = "";
    if (bent) {
      if (near(r, bent)) return updateOverlay(el);
      if (holdRate === null) who = authorOf(el, st, r);
      if (who !== "user" && who !== "hold") return insist(el, st);
      // This silence is not skipped any further.
      st.tap.skipping = false;
      st.tap.since = null;
    }
    // A parked player goes on with the speed it had last, from a hold or a skipped silence that may be over by now.
    if (parkedAt && near(r, st.wrote)) {
      st.bent = true;
      return apply(el);
    }
    if (near(r, targetRate(st))) {
      st.siteHold = false;
      return updateOverlay(el);
    }
    // A live stream's speed is the site's business until the user picks one,
    // and a change there must not become the remembered speed for the site.
    if (held(el)) {
      st.own = r;
      reportSoon();
      return updateOverlay(el);
    }
    // What a page sets when it lets a parked player go is its own idea of the
    // speed, unless the user picked that very speed in the meantime.
    if (parkedAt) {
      const p = lastPress();
      return judge(el, st, r, p && !p.own && p.at > parkedAt && !settings.lockSpeed && namesSpeed(p, r) ? "user" : "site");
    }
    return judge(el, st, r, who || authorOf(el, st, r));
  }

  function judge(el, st, r, who) {
    if (who === "user") {
      // The user picked a speed in the site's own player menu: adopt it.
      st.own = r;
      st.pickedAt = performance.now();
      return setDesired(r, { persist: true, flash: true });
    }
    if (who === "hold") {
      st.siteHold = true;
      return updateOverlay(el);
    }
    // A player in a frame of its own may be steered from the page around it.
    const now = performance.now();
    if (who === "alone" && !IS_TOP && now - Math.max(st.loadAt, st.wroteAt, askedAt) > ANSWER_MS) {
      askedAt = now;
      return void askTop(el, st, r);
    }
    return siteSpeed(el, st, r, who === "alone");
  }

  let askedAt = -Infinity;
  async function askTop(el, st, r) {
    const p = await send({ type: "tempo:askPress" });
    if (!active || state.get(el) !== st || !near(el.playbackRate, r) || holdRate !== null) return;
    const now = performance.now();
    const who = p ? authorOf(el, st, r, { ...p, far: true, at: now - p.at, up: p.up === null ? null : now - p.up }) : "alone";
    if (who === "user") {
      st.own = r;
      setDesired(r, { persist: true, flash: true });
    } else siteSpeed(el, st, r, who === "alone");
  }

  // The page changed the speed by itself.
  function siteSpeed(el, st, r, alone = false) {
    const now = performance.now();
    st.siteHold = false;
    // What the site wants by itself: not an answer to Tempo ("at most 2x here"), and not what Tempo told its player.
    if (now - st.toldAt > ECHO_MS && !near(r, st.told)) st.own = r;
    if (alone && now - Math.max(st.loadAt, st.movedAt) > SETTLE_MS && now - st.wroteAt > ANSWER_MS) st.habit = { rate: r, at: now };
    if (leftAlone(st)) {
      reportSoon();
      return updateOverlay(el);
    }
    return insist(el, st);
  }

  // Put ours back, but stop for a while if the page keeps fighting.
  function insist(el, st) {
    const now = performance.now();
    if (now < st.yieldUntil) return updateOverlay(el);
    st.fights = st.fights.filter((t) => now - t < 2000);
    st.fights.push(now);
    if (st.fights.length > 8) {
      st.yieldUntil = now + 10000;
      setTimeout(() => { if (state.get(el) === st) apply(el); }, 10100);
      return updateOverlay(el);
    }
    // Some players answer every change they hear of (Twitch keeps to 2x). The
    // first correction is there for all to see, the next ones are kept quiet.
    st.quiet = st.fights.length > 1;
    return apply(el);
  }

  // Before any listener of the page: see insist(). As long as the speed is
  // ours the page hears nothing of it, for it would only answer once more.
  function onRateSeen(e) {
    const el = e.target;
    const st = state.get(el);
    if (!st || !active) return;
    if (near(el.playbackRate, st.wrote)) st.toldAt = performance.now(); // the page hears of Tempo's change now
    if (!st.quiet) return;
    if (performance.now() - st.wroteAt > ANSWER_MS) {
      st.quiet = false;
      return;
    }
    onRateChange(e);
    if (Math.abs(el.playbackRate - st.wrote) < 0.00001) e.stopImmediatePropagation();
  }

  function endSiteHolds() {
    for (const el of media) {
      const st = state.get(el);
      if (!st.siteHold) continue;
      st.siteHold = false;
      if (leftAlone(st)) updateOverlay(el);
      else apply(el);
    }
  }

  function setDesired(rate, { persist = true, flash = true } = {}) {
    // A speed that is chosen replaces a temporary one.
    holdRate = null;
    const r = clamp(rate);
    if (!near(r, 1)) lastNonOne = r;
    desired = r;
    chosen = true;
    for (const el of media) apply(el, true);
    if (flash) flashOverlays();
    if (persist) send({ type: "tempo:setRate", rate: r, from: INSTANCE, against: hasOwnSpeed() });
    reportSoon();
  }

  // Even the usual speed is worth remembering where the page would play at another one.
  const hasOwnSpeed = () => Array.from(media).some((el) => !near(state.get(el).own, 1));

  // A video large enough to carry the on-video control.
  const bigEnough = (el) => el.offsetWidth >= 160 && el.offsetHeight >= 90;

  // Is this element worth taking a key press away from the page for? Tempo's
  // keys are plain letters, and mail, chat and feed sites use the same letters
  // as their own shortcuts while keeping a silent <audio> around for
  // notification sounds. So a key is only taken for:
  //   - a video big enough to be a player, but not a camera or a call,
  //   - anything playing with sound right now,
  //   - paused media that has played and runs 30 s or longer (a lecture or a
  //     podcast, not a ping).
  // For a key pressed in another frame a silent video does not count: that is
  // an ad beside the text far more often than a player.
  // The speed itself is still applied to every element; this only decides keys.
  const EFFECT_SECONDS = 30;
  // Moving pictures without sound that run for ever: a background, an ad.
  const isFilm = (el) => el.muted && el.loop && !el.controls;
  function controllable(el, elsewhere = false) {
    const st = state.get(el);
    if (!st || isStream(el)) return false;
    const sound = !el.muted && el.volume > 0;
    if (elsewhere && !sound) return false;
    if (el instanceof HTMLVideoElement && bigEnough(el)) return true;
    if (!el.paused) return sound;
    return st.used && !(el.duration < EFFECT_SECONDS); // unknown or endless counts as long
  }

  function hasControllable(elsewhere = false) {
    for (const el of media) if (controllable(el, elsewhere)) return true;
    return false;
  }

  function primary() {
    let best = null;
    let bestScore = -1;
    for (const el of media) {
      const rect = el.getBoundingClientRect();
      const area = rect.width * rect.height;
      const score = isStream(el) ? 0 : (isFilm(el) ? 0 : 2e9) + (el.paused ? 0 : 1e9) + Math.min(area, 9e8) + (el instanceof HTMLVideoElement ? 1 : 0);
      if (score > bestScore) { best = el; bestScore = score; }
    }
    return best;
  }

  // ------------------------------------------------------------ hold key

  function holdOn(el) {
    const st = state.get(el);
    writePitch(el);
    write(el, st, holdRate);
    st.bent = true;
    updateOverlay(el);
  }

  function startHold() {
    if (holdRate !== null) return;
    holdRate = clamp(settings.holdSpeed);
    for (const el of media) holdOn(el);
    flashOverlays(true);
  }

  function endHold() {
    if (holdRate === null) return;
    holdRate = null;
    for (const el of media) apply(el); // back to the remembered speed, or to the page's own
    flashOverlays();
  }

  // The hold key went down. Like the other keys it is only taken from the page
  // when this frame has a player; either way every frame of the tab is told,
  // so an embedded player follows a key pressed in the page around it.
  function onHoldKey(e) {
    const take = holdKey !== null ? holdTaken : hasControllable();
    if (take) {
      e.preventDefault();
      e.stopPropagation();
    }
    if (e.repeat || holdKey !== null) return;
    beginHold(e.code || e.key, take);
  }

  function beginHold(key, take, here = take) {
    holdKey = key;
    holdTaken = take;
    if (here) startHold();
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
    if (holdKey !== null) {
      if ((e.code || e.key) !== holdKey) return; // by its place: Shift may have come up first
    } else if (!TempoKeys.read(e).some((k) => TempoKeys.bare(k) === TempoKeys.bare(settings.keys.hold))) return;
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

  function onVisibility() {
    if (!document.hidden) return;
    releaseHold(false);
    flushStats();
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
  //   - The copy is in step with currentTime to within a reading. It follows
  //     the player's volume, and it ends when the player reaches its end.
  //   - A speed change reaches the ears about 30 ms later, so the first tenth
  //     of a second of sound after a silence is still played fast.
  //   - Each time a player goes from exactly 1x to another speed, Firefox
  //     replays a fragment of the sound it last stretched: a loud blip in
  //     every pause. It does not when the speed never is exactly 1x, so a
  //     listened-to player plays at NEAR_ONE instead of 1x (1 s in 3 hours).
  //   - Above 8x Firefox plays no sound, and the copy is silent as well: a
  //     silence skipped at more than that would never end.
  const NEAR_ONE = 1.0001;
  const SIL_TICK_MS = 15; // how often the level is read
  const SIL_FFT = 512; // about 11 ms of sound per reading
  const SIL_NOTHING = 1e-5; // below this a reading holds no sound at all
  const SIL_BLOCKED_MS = 6000; // plays audibly, yet only zeros: Firefox does not let us listen
  const SIL_RETRY_MS = 10000; // or its start was silent: listen again after this, then after twice that, ...
  const SIL_TURN_MS = 200; // while the volume is turned, the copy is a moment behind it
  const SIL_STALL_MS = 120; // readings further apart than this are too old to act on
  const SIL_TAPS = 2; // players listened to at once
  const SIL_MAX_RATE = 8;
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
    if (!st) return undefined;
    if (st.tap) {
      // Already listening: the readings stop while nothing plays, so start them again.
      if (!el.paused && !el.ended) wakeSilence();
      return undefined;
    }
    if (!silenceOn()) return setSilence(st, "");
    if (isStream(el)) return setSilence(st, "live");
    if (st.live || isLive(el)) return setSilence(st, "live");
    // A short sound (a ping, a clip of a few seconds) has no silences worth skipping.
    if (el.duration < EFFECT_SECONDS) return setSilence(st, "short");
    if (tainted(el)) return setSilence(st, "blocked");
    if (st.silence === "protected") return undefined; // tried with this source already
    if (st.deafUntil > performance.now()) return undefined;
    if (!audible(el)) return setSilence(st, "waiting");
    const taps = Array.from(media).filter((other) => state.get(other).tap);
    if (taps.length >= SIL_TAPS) {
      const idle = taps.find((other) => other.paused || other.ended); // one that does not play makes room
      if (!idle) return setSilence(st, "waiting");
      dropTap(idle, state.get(idle));
      setSilence(state.get(idle), "waiting");
    }
    return startTap(el, st);
  }

  function startTap(el, st) {
    let stream = null;
    try {
      if (!sil) {
        const ctx = new AudioContext();
        const sink = ctx.createGain(); // a silent way out, so the readings keep coming
        sink.gain.value = 0;
        sink.connect(ctx.destination);
        sil = { ctx, sink, timer: null, last: 0, asleep: false };
      }
      stream = el.mozCaptureStream ? el.mozCaptureStream() : el.captureStream();
      if (!stream.getAudioTracks().length) throw new Error("no sound track yet");
      for (const t of stream.getVideoTracks()) t.stop(); // only the sound is needed
      const node = sil.ctx.createMediaStreamSource(stream);
      const an = sil.ctx.createAnalyser();
      an.fftSize = SIL_FFT;
      an.smoothingTimeConstant = 0;
      node.connect(an);
      an.connect(sil.sink);
      st.tap = { stream, node, an, buf: new Float32Array(SIL_FFT), heard: false, zeroMs: 0, loud: 0, since: null, floor: 0, skipping: false, offMs: 0, turnedAt: -Infinity };
      st.deafUntil = 0;
    } catch (e) {
      if (stream) for (const t of stream.getTracks()) t.stop();
      // A protected (DRM) player can not be captured at all.
      setSilence(st, el.mediaKeys || (e && e.name === "NotSupportedError") ? "protected" : "waiting");
      closeSilenceIfIdle();
      return;
    }
    if (st.silence !== "blocked") setSilence(st, "starting");
    apply(el); // 1x becomes NEAR_ONE
    wakeSilence();
  }

  function dropTap(el, st) {
    const tap = st.tap;
    if (!tap) return;
    st.tap = null;
    try { tap.node.disconnect(); tap.an.disconnect(); } catch { /* ignore */ }
    for (const t of tap.stream.getTracks()) t.stop();
    // Back to the chosen speed, and to exactly 1x if that is what it is.
    if (active) {
      st.bent = true;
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
    // The state still says "running" for a while after suspend(), so it is not asked.
    if (sil.asleep || sil.ctx.state !== "running") sil.ctx.resume().catch(() => {});
    sil.asleep = false;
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
        st.deafUntil = st.deafFor = 0;
        considerTap(el);
      } else {
        dropTap(el, st);
        st.deafUntil = 0;
        setSilence(st, "");
      }
      updateOverlay(el);
    }
  }

  // The speed a silence is played at, or 0 when it would gain nothing.
  function silenceRate(st) {
    const fast = Math.min(SIL_MAX_RATE, clamp(settings.silenceSpeed));
    return fast >= baseRate(st) * 1.2 ? fast : 0;
  }

  function skipOn(el, st) {
    const fast = silenceRate(st);
    if (!fast) {
      st.tap.skipping = false;
      return apply(el);
    }
    if (near(el.playbackRate, fast)) return undefined;
    writePitch(el);
    write(el, st, fast);
    return updateOverlay(el);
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
      const fast = silenceRate(st);
      // Somebody has just set another speed: that is for onRateChange, as soon as Firefox has told
      // of it. (A page can keep the news to itself: then the skipping ends here.)
      if (tap.skipping && fast && holdRate === null && !near(el.playbackRate, fast)) {
        tap.offMs += Math.min(gap, SIL_STALL_MS);
        if (tap.offMs < 500) continue;
      } else tap.offMs = 0;
      if (tap.offMs || !audible(el) || el.seeking || el.readyState < 3 || stale || holdRate !== null || st.siteHold || !fast || now - tap.turnedAt < SIL_TURN_MS) {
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
            st.deafFor = Math.min(120000, st.deafFor * 2 || SIL_RETRY_MS);
            st.deafUntil = now + st.deafFor;
            dropTap(el, st);
            setSilence(st, "blocked");
          }
          continue;
        }
      }
      peak /= Math.max(0.01, el.volume); // as loud as it is, not as loud as it is set
      tap.loud = Math.max(peak, tap.loud * Math.pow(0.5, gap / 1000 / SIL_LOUD_HALF_S));
      const enter = Math.min(0.06, Math.max(0.002, tap.loud * ratio));
      const t = el.currentTime;
      if (tap.skipping) {
        // Sound is back as soon as the level rises clearly above what this
        // silence sounded like, which is sooner than waiting for "loud".
        if (peak >= Math.min(enter, Math.max(tap.floor * 3, 0.0015))) leaveSilence(el, st);
      } else if (peak < enter) {
        if (tap.since === null || t < tap.since) {
          tap.since = t;
          tap.floor = peak;
        } else if (peak > tap.floor) {
          tap.floor = peak;
        }
        if (t - tap.since >= settings.silenceMin && near(el.playbackRate, targetRate(st))) {
          tap.skipping = true;
          skipOn(el, st);
        }
      } else {
        tap.since = null;
      }
    }
    if (!sil) return;
    if (!playing) {
      // Nothing to listen to: stop reading until something plays again.
      clearInterval(sil.timer);
      sil.timer = null;
      sil.asleep = true;
      sil.ctx.suspend().catch(() => {});
    }
  }

  // A short line in the on-video control ("Skip silence on"), then the speed again.
  function note(words) {
    clearTimeout(noteTimer);
    const show = (line) => {
      for (const el of media) {
        const st = state.get(el);
        if (!st.ui) continue;
        st.ui.note = line;
        updateOverlay(el);
      }
    };
    show(words);
    flashOverlays();
    noteTimer = setTimeout(() => show(""), 1400);
  }

  // ------------------------------------------------------------ actions

  function run({ action, speed }) {
    const step = Number(settings.step) || 0.1;
    // Step from what is playing: a held live stream shows 1x, not the remembered speed.
    const cur = shownRate();
    switch (action) {
      case "slower": return setDesired(cur - step);
      case "faster": return setDesired(cur + step);
      case "speed": return setDesired(speed);
      case "reset":
        return setDesired(near(cur, 1) ? (lastNonOne || settings.favoriteSpeed) : 1);
      case "favorite": {
        const fav = clamp(settings.favoriteSpeed);
        return setDesired(near(cur, fav) ? 1 : fav);
      }
      case "rewind":
      case "advance": {
        const el = primary();
        if (!el || isStream(el)) return undefined;
        seek(el, (Number(settings.seekSeconds) || 10) * (action === "rewind" ? -1 : 1));
        return flashOverlays();
      }
      case "toggleOverlay":
        overlaysHidden = !overlaysHidden;
        for (const el of media) placeSoon(el);
        return undefined;
      case "skipSilence":
        // Kept per site by the background; every frame follows the stored change.
        send({ type: "tempo:setSilence", on: !silenceOn() });
        return undefined;
      default:
        return undefined;
    }
  }

  function seek(el, by) {
    // Netflix stops with an error (M7375) when anything but its own player moves the video.
    if (/(^|\.)netflix\.com$/.test(location.hostname)) return seekNetflix(by);
    const end = Number.isFinite(el.duration) ? el.duration : Infinity;
    el.currentTime = Math.min(end, Math.max(0, el.currentTime + by));
    return undefined;
  }

  function seekNetflix(by) {
    try {
      const players = window.wrappedJSObject.netflix.appContext.state.playerApp.getAPI().videoPlayer;
      const ids = Array.from(players.getAllPlayerSessionIds());
      const player = players.getVideoPlayerBySessionId(ids.find((id) => String(id).startsWith("watch")) || ids[0]);
      player.seek(Math.max(0, player.getCurrentTime() + by * 1000));
    } catch { /* not there, or changed: better no jump than a video that stops */ }
  }

  // ------------------------------------------------------------ keys

  const TEXT_TYPES = new Set(["text", "search", "url", "tel", "email", "password", "number", "date", "datetime-local", "month", "time", "week", ""]);
  function isTextField(n) {
    if (!n || n.nodeType !== 1) return false;
    if (n.isContentEditable || n.localName === "textarea") return true;
    if (n.localName === "input") return TEXT_TYPES.has(n.type);
    return /^(textbox|searchbox)$/.test(n.getAttribute("role") || "");
  }
  // A drop-down list without a text field may call itself "combobox" too: letters pick from it.
  const isTextBox = (n) => isTextField(n) || (!!n && n.nodeType === 1 && n.getAttribute("role") === "combobox");

  // The keys a control that is not for text needs for itself: arrows move a
  // slider, Space ticks a box, letters pick from a list.
  function needsKey(n, e) {
    if (n.localName === "select") return true;
    if (n.localName !== "input") return false;
    if (e.key === " " || e.key === "Enter") return true;
    return /^(range|radio)$/.test(n.type) && /^(Arrow|Page|Home|End)/.test(e.key);
  }

  // What a key goes to. In a closed shadow root the event only names the host: ask what has the focus inside.
  function keyTarget(e) {
    let n = (e.composedPath && e.composedPath()[0]) || e.target;
    if (!n || n.nodeType !== 1) return null;
    for (let root = shadowOf(n); root && root.activeElement; root = shadowOf(n)) n = root.activeElement;
    return n;
  }

  function isTyping(e) {
    const n = keyTarget(e);
    return !!n && (isTextBox(n) || needsKey(n, e) || n.ownerDocument.designMode === "on");
  }

  function jobFor(names) {
    for (const k of names) if (keymap.has(k)) return keymap.get(k);
    return null;
  }

  const REPEATS = new Set(["slower", "faster", "rewind", "advance"]);

  function onKey(e) {
    onPress(e);
    // Only real keys: a page (an ad, say) can make up key events of its own.
    if (!e.isTrusted || e.isComposing) return;
    if (settings && !active) return;
    const names = TempoKeys.read(e);
    if (!names.length) return;
    if (!settings) {
      // The first key in a frame where no player was seen yet. It is not taken
      // from the page, but it counts: here, or in the frame that has a player.
      if (isTyping(e)) return;
      const key = e.code || e.key;
      const mine = press;
      lookAgain();
      wake().then(() => {
        const job = active && jobFor(names);
        if (!job) return;
        const here = hasControllable();
        if (job.action !== "hold") {
          if (here) run(job);
          else relay(job);
        } else if (mine === press && press.up === null && holdKey === null) beginHold(key, false, here);
      });
      return;
    }
    const job = jobFor(names);
    if (!job || isTyping(e)) return;
    if (press) press.own = true;
    if (!media.size) lookAgain();
    if (job.action === "hold") {
      onHoldKey(e);
      return;
    }
    if (!hasControllable()) {
      // Nothing in this frame is worth the key (see controllable), so the page
      // keeps it. A player may live in another frame (e.g. an embed): let the
      // background hand the key to whichever frame has one.
      if (!e.repeat || REPEATS.has(job.action)) relay(job);
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    if (!e.repeat || REPEATS.has(job.action)) run(job);
  }

  function relay(job) {
    send({ type: "tempo:relayKey", action: job.action, speed: job.speed });
  }

  // ------------------------------------------------------------ the on-video control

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
    .pill.folded { visibility: hidden; }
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
  const OFF_PX = 1.5; // further than this from its place, the control is moved

  // React and the like compare the page their server sent with the one they
  // build, and start over when it holds an element they did not expect (seen
  // with React 18: the video was replaced and typed text was gone). Many do so
  // only after the page has loaded: 10 of 18 sites tried, up to 0.3 s after it
  // with a fast PC and line. So a video that came with the page's HTML gets its
  // control when React has taken it over, when something other than the page's
  // HTML has started it, or when there has been time enough for all of that.
  const TAKE_OVER_MS = 2000;
  const NEXT_MS = 10000; // where React is sure to come, on a slow phone or line too
  let settled = document.readyState === "complete";
  let loadedAt = null;
  let settling = false;
  function settle() {
    if (settled || settling) return;
    settling = true;
    const since = performance.now();
    const look = () => {
      const now = performance.now();
      if (loadedAt === null && document.readyState === "complete") loadedAt = now;
      // (Some pages never finish loading.)
      settled = loadedAt === null ? now - since > NEXT_MS / 2 : now - loadedAt > (document.querySelector('script[src*="/_next/"]') ? NEXT_MS : TAKE_OVER_MS);
      if (!settled) setTimeout(look, 150);
      placeAllSoon();
    };
    look();
  }

  /** May something be put beside this video by now? */
  function mayAdd(el) {
    if (settled || !fromHtml.has(el)) return true;
    if (loadedAt !== null && state.get(el).used && !el.autoplay) return true;
    return byReact(el) && byReact(el.parentNode);
  }
  // React writes its mark on an element when all that is in it is done.
  const byReact = (node) => Object.getOwnPropertyNames(node.wrappedJSObject || node).some((name) => /^__react(Fiber|InternalInstance)\$/.test(name));

  // Everything that can move the control goes through here, once per frame:
  // first look at all players, then write, so the page is laid out once.
  const toPlace = new Set();
  let placing = 0;
  function placeSoon(el) {
    if (!(el instanceof HTMLVideoElement)) return;
    toPlace.add(el);
    if (!placing) placing = requestAnimationFrame(placeAll);
  }
  function placeAllSoon() {
    for (const el of media) placeSoon(el);
  }
  // Players are often faded in, and nothing says when that is over.
  let placeTimer = null;
  function placeLater() {
    clearTimeout(placeTimer);
    placeTimer = setTimeout(placeAllSoon, 600);
  }

  // What a paused video sits in was faded in: a reveal on scroll, a slide, a
  // panel. A page can end hundreds of transitions at once: look now and then.
  let shownTimer = null;
  function onShown() {
    if (shownTimer || settings.overlay === "hidden" || overlaysHidden) return;
    shownTimer = setTimeout(() => {
      shownTimer = null;
      for (const el of media) {
        const { ui } = state.get(el);
        if (!ui || ui.gone) placeSoon(el);
      }
    }, 300);
  }

  const pillOf = new WeakMap(); // a control -> its video
  const boxes = new ResizeObserver((entries) => {
    for (const { target } of entries) {
      const el = pillOf.get(target) || target;
      if (state.has(el)) placeSoon(el);
      else return placeAllSoon(); // a box around some video: what is in it may have moved
    }
    return undefined;
  });
  // An observer keeps what it watches in memory, also after the page has thrown
  // it away: each control lets go of its boxes, and the last one ends the watch.
  const boxUsers = new WeakMap(); // a box -> how many controls need it
  function watchBox(ui, box) {
    if (!box || ui.boxes.has(box)) return;
    ui.boxes.add(box);
    boxUsers.set(box, (boxUsers.get(box) || 0) + 1);
    boxes.observe(box);
  }
  function dropBoxes(ui) {
    for (const box of ui.boxes) {
      const left = boxUsers.get(box) - 1;
      boxUsers.set(box, left);
      if (!left) boxes.unobserve(box);
    }
    ui.boxes.clear();
  }

  function showOverlay(el) {
    boxes.observe(el); // it gets a control as soon as it is large enough for one
    settle();
    placeSoon(el);
    placeLater();
  }

  function dropOverlay(el, st) {
    boxes.unobserve(el);
    toPlace.delete(el);
    if (!st.ui) return;
    clearTimeout(st.ui.flashTimer);
    boxes.unobserve(st.ui.pill);
    dropBoxes(st.ui);
    st.ui.host.remove();
    st.ui = null;
  }

  // Does this video carry a control? Not a camera picture or a call, and not a
  // video inside a text that is being edited: the control would be saved with it.
  function wantsOverlay(el) {
    const box = boxAround(el);
    return !!box && mayAdd(el) && settings.overlay !== "hidden" && !overlaysHidden && !isStream(el) &&
      bigEnough(el) && box.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
      !box.isContentEditable && document.designMode !== "on";
  }

  const BUILD_AT_ONCE = 20; // controls made in one frame

  function placeAll() {
    placing = 0;
    const els = Array.from(toPlace).filter((el) => state.has(el));
    toPlace.clear();
    if (!active) return;
    const wanted = els.map(wantsOverlay);
    const fresh = new Map(); // the videos that get a control now -> where they are without it
    els.forEach((el, i) => {
      if (!wanted[i] || state.get(el).ui) return;
      if (fresh.size < BUILD_AT_ONCE) fresh.set(el, el.getBoundingClientRect());
      else placeSoon(el);
    });
    const shown = [];
    els.forEach((el, i) => {
      const st = state.get(el);
      if (fresh.has(el)) buildOverlay(el, st);
      if (!st.ui) return;
      if (st.ui.gone === wanted[i]) {
        st.ui.gone = !wanted[i];
        st.ui.pill.classList.toggle("gone", !wanted[i]);
      }
      if (wanted[i]) shown.push(el);
    });
    keepLayout(fresh);
    for (const el of fresh.keys()) watchBoxes(el, state.get(el).ui);
    const plans = shown.map(measure);
    shown.forEach((el, i) => { if (plans[i]) put(el, state.get(el).ui, plans[i]); });
    shown.forEach((el, i) => { if (plans[i] && plans[i].box) liftIfCovered(el); });
  }

  // Some style sheets move whatever comes after another element ("* + *",
  // Tailwind's space-y). With a control before it, the video does. Then the
  // control goes to the end of its box instead, if that is any better.
  function keepLayout(fresh) {
    const moved = () => Array.from(fresh.keys()).filter((el) => {
      const was = fresh.get(el);
      const v = el.getBoundingClientRect();
      return Math.abs(v.left - was.left) + Math.abs(v.top - was.top) + Math.abs(v.width - was.width) + Math.abs(v.height - was.height) > 1;
    });
    const move = (el, last) => {
      const { ui } = state.get(el);
      ui.last = last;
      el.parentNode.insertBefore(ui.host, last ? null : el);
    };
    const first = moved();
    if (!first.length) return;
    for (const el of first) move(el, true);
    for (const el of moved()) if (first.includes(el)) move(el, false);
  }

  function buildOverlay(el, st) {
    const host = document.createElement("div");
    host.setAttribute(HOST_ATTR, "");
    host.style.cssText =
      "all: initial !important; direction: ltr !important; visibility: inherit !important; position: absolute !important; z-index: 2147483646 !important; " +
      "top: 0; left: 0; width: 0 !important; height: 0 !important; overflow: visible !important; display: block !important;";
    const root = host.attachShadow({ mode: "closed" });
    const style = document.createElement("style");
    style.textContent = CSS;
    const pill = document.createElement("div");
    pill.className = "pill";
    const mk = (action, sign, title) => {
      const b = document.createElement("button");
      b.type = "button";
      b.dataset.a = action;
      b.textContent = sign;
      b.title = title;
      b.setAttribute("aria-label", title);
      return b;
    };
    const rate = document.createElement("span");
    rate.className = "rate";
    rate.title = text("controlTitle");
    pill.append(
      mk("rewind", "«", text("rewind")),
      mk("slower", "−", text("slower")),
      rate,
      mk("faster", "+", text("faster")),
      mk("advance", "»", text("skipAhead")),
      mk("toggleOverlay", "×", text("controlHide"))
    );
    root.append(style, pill);
    pillOf.set(pill, el);
    // closedW/H: the size of the control when it shows only the speed. Its
    // place is worked out from that size, so it does not shift when the
    // buttons appear under the pointer. left/top: where its host was put.
    st.ui = {
      host, pill, rate, flashTimer: null, note: "", label: "", look: "", gone: false, folded: false, wheel: false,
      closedW: 54, closedH: 28, left: 0, top: 0, shift: "", scale: 1, tries: 0, missed: 0, byOffset: false,
      lifts: 0, moves: [], boxes: new Set(), last: false,
    };
    wirePill(el, st);
    el.parentNode.insertBefore(host, el);
    boxes.observe(pill); // it changes size when it opens: keep it inside the video
    restyle(st);
    updateOverlay(el);
  }

  // Something above the video grows or goes away: the boxes around it change size.
  function watchBoxes(el, ui) {
    dropBoxes(ui);
    watchBox(ui, boxAround(el));
    watchBox(ui, ui.host.offsetParent);
  }

  function restyle(st) {
    const { pill } = st.ui;
    pill.style.setProperty("--o", String(settings.overlay === "flash" ? 0 : Number(settings.overlayOpacity) || 0.45));
    // Listened to only when switched on: Firefox has to ask before it scrolls.
    if (st.ui.wheel === !!settings.wheel) return;
    st.ui.wheel = !!settings.wheel;
    if (st.ui.wheel) pill.addEventListener("wheel", st.ui.onWheel, { passive: false });
    else pill.removeEventListener("wheel", st.ui.onWheel);
  }

  function wirePill(el, st) {
    const ui = st.ui;
    const { pill } = ui;
    // Dragging: press anywhere on the control, move, let go (a press that does
    // not move is a click). While it is dragged the control shows only the
    // speed, and its middle follows the pointer. The place is kept as a share
    // of the free room in the video, so it holds in fullscreen and on a video
    // of another size, and it is remembered for the site.
    let drag = null;
    let dragged = false; // the click that ends a drag must not press a button or open the control
    // A touch or pen press on a closed control only opens it, even if a button
    // showed up under it meanwhile (a touch screen on which the page counts as
    // hovered by a mouse, for example).
    let pressedClosed = false;
    let pointed = false; // the pointer moved here itself, the page did not scroll the control under it
    let turned = 0;
    pill.addEventListener("pointerdown", (ev) => {
      dragged = false; // a new press: whatever the last one did is over
      pressedClosed = ev.pointerType !== "mouse" && !pill.classList.contains("open");
      if (ev.button !== 0) return;
      drag = { id: ev.pointerId, x: ev.clientX, y: ev.clientY, moving: false };
    });
    const endDrag = (ev) => {
      if (!drag || ev.pointerId !== drag.id) return;
      const moved = drag.moving;
      drag = null;
      pill.classList.remove("drag");
      if (!moved) return;
      dragged = true;
      pos = [Math.round(pos[0] * 1000) / 1000, Math.round(pos[1] * 1000) / 1000];
      placeAllSoon();
      send({ type: "tempo:setPos", pos });
    };
    pill.addEventListener("pointermove", (ev) => {
      pointed = true;
      if (!drag || ev.pointerId !== drag.id) return;
      // The button was let go outside of the control, which nothing told us.
      if (!(ev.buttons & 1)) {
        endDrag(ev);
        dragged = false;
        return;
      }
      if (!drag.moving) {
        if (Math.abs(ev.clientX - drag.x) < DRAG_START_PX && Math.abs(ev.clientY - drag.y) < DRAG_START_PX) return;
        drag.moving = true;
        pill.classList.remove("open");
        pill.classList.add("drag");
        try { pill.setPointerCapture(drag.id); } catch { /* the pointer is gone */ }
      }
      const box = shownBox(el, ui, el.getBoundingClientRect());
      if (!box) return;
      const room = roomIn(box, ui);
      const share = (px, max) => (max > 0 ? Math.min(1, Math.max(0, px / max)) : 0);
      pos = [
        share((ev.clientX - box.left) / ui.scale - PILL_MARGIN - ui.closedW / 2, room.x),
        share((ev.clientY - box.top) / ui.scale - PILL_MARGIN - ui.closedH / 2, room.y),
      ];
      placeAllSoon();
    });
    pill.addEventListener("pointerup", endDrag);
    pill.addEventListener("pointercancel", endDrag);
    pill.addEventListener("pointerleave", () => { pointed = false; turned = 0; });

    ui.onWheel = (ev) => {
      if (!pointed || ev.ctrlKey || !ev.deltaY) return;
      ev.preventDefault();
      ev.stopPropagation();
      // A mouse wheel sends one event for each notch, a touchpad many small ones.
      if (ev.deltaMode === 0) {
        turned = Math.sign(turned) === Math.sign(ev.deltaY) ? turned + ev.deltaY : ev.deltaY;
        if (Math.abs(turned) < 40) return;
        turned = 0;
      }
      run({ action: ev.deltaY < 0 ? "faster" : "slower" });
    };

    // Keep presses on the control from reaching the player, which would pause it.
    for (const t of ["click", "dblclick", "mousedown", "mouseup", "pointerdown", "pointerup", "touchstart", "touchend"]) {
      pill.addEventListener(t, (ev) => ev.stopPropagation());
    }
    // The keyboard stays with the page, or Space would press the button again
    // instead of pausing; and a link around the video is not dragged along.
    pill.addEventListener("mousedown", (ev) => {
      ev.preventDefault();
      const at = document.activeElement;
      if (at && at !== document.body && isTextBox(at)) at.blur(); // a press beside a text box leaves it
    });
    pill.addEventListener("click", (ev) => {
      ev.preventDefault();
      if (dragged) {
        dragged = false;
        return;
      }
      const b = ev.target.closest && ev.target.closest("button");
      if (b && !pressedClosed) run({ action: b.dataset.a });
      else pill.classList.toggle("open");
      pressedClosed = false;
    });
  }

  const around = (n) => n.parentElement || (n.parentNode && n.parentNode.host) || null;
  // The nearest one that takes up room: a <slot> does not, for example, nor
  // does anything else a page gives "display: contents" (Mux Player).
  function boxAround(n) {
    do n = around(n); while (n && getComputedStyle(n).display === "contents");
    return n;
  }
  function inside(box, n) {
    for (; n; n = n.parentNode || n.host) if (n === box) return true;
    return false;
  }

  // A box cuts off what is laid out in it, but not an "absolute" video in it
  // whose place is worked out from a box further out.
  function cuts(box, el) {
    let n = el;
    while (n && n !== box && inside(box, n)) n = /absolute|fixed/.test(getComputedStyle(n).position) ? n.offsetParent : around(n);
    return n === box;
  }

  // The part of the video that its page shows. A video that fills a box by
  // being larger than it (a cover picture) has its own corner out of sight,
  // and one in a closed fold is not seen at all (null).
  function shownBox(el, ui, v) {
    let { left, top, right, bottom } = v;
    for (let n = around(el), i = 0; n && n !== document.body && i < 5; n = around(n), i++) {
      const b = n.getBoundingClientRect();
      const wide = b.width < v.width - 2;
      const high = b.height < v.height - 2;
      if (!wide && !high) continue;
      const cs = getComputedStyle(n);
      watchBox(ui, n);
      const x = wide && /hidden|clip/.test(cs.overflowX);
      const y = high && /hidden|clip/.test(cs.overflowY);
      if (!(x || y) || !cuts(n, el)) continue;
      if (x) { left = Math.max(left, b.left); right = Math.min(right, b.right); }
      if (y) { top = Math.max(top, b.top); bottom = Math.min(bottom, b.bottom); }
    }
    if (right - left < 40 || bottom - top < 20) return null;
    return { left, top, width: right - left, height: bottom - top };
  }

  // How far the control can move inside its video, in its own pixels.
  const roomIn = (box, ui) => ({
    x: Math.max(0, box.width / ui.scale - ui.closedW - 2 * PILL_MARGIN),
    y: Math.max(0, box.height / ui.scale - ui.closedH - 2 * PILL_MARGIN),
  });

  // The control is placed by where it is seen: whatever the page does with
  // tables, transforms, scrolling boxes or its own layout, the distance
  // between the two boxes on screen is what it has to move.
  function measure(el) {
    const v = el.getBoundingClientRect();
    const far = window.innerHeight * 2;
    if (v.bottom < -far || v.top > window.innerHeight + far) return null; // scrolling there brings it here again
    const { ui } = state.get(el);
    const p = ui.pill.getBoundingClientRect();
    return {
      box: shownBox(el, ui, v),
      host: ui.host.getBoundingClientRect(),
      w: ui.pill.offsetWidth,
      h: ui.pill.offsetHeight,
      pw: p.width,
      still: !ui.note && !ui.pill.classList.contains("open") && !ui.pill.matches(":hover"),
      offset: ui.byOffset && ui.host.offsetParent === el.offsetParent ? [el.offsetLeft, el.offsetTop] : null,
    };
  }

  function put(el, ui, m) {
    if (ui.folded !== !m.box) {
      ui.folded = !m.box;
      ui.pill.classList.toggle("folded", ui.folded);
    }
    if (!m.box) return;
    // A page may show the whole player larger or smaller than it is laid out.
    if (m.w && m.pw) ui.scale = m.pw / m.w;
    const dx = (m.box.left - m.host.left) / ui.scale;
    const dy = (m.box.top - m.host.top) / ui.scale;
    const off = Math.abs(dx) + Math.abs(dy);
    let left = ui.left;
    let top = ui.top;
    if (m.offset) [left, top] = m.offset;
    else if (off > OFF_PX) {
      left += dx;
      top += dy;
      // Look again at the next frame. A turned or mirrored player sends it the
      // wrong way: then the page's own numbers have to do.
      if (ui.tries && off > ui.missed * 0.9 && ui.tries > 1) ui.byOffset = true;
      ui.missed = off;
      if (ui.tries < 3) {
        ui.tries += 1;
        placeSoon(el);
      } else ui.tries = 0;
    } else ui.tries = 0;
    if (Math.abs(left - ui.left) > 0.01 || Math.abs(top - ui.top) > 0.01) {
      ui.left = left;
      ui.top = top;
      ui.host.style.setProperty("left", left + "px", "important");
      ui.host.style.setProperty("top", top + "px", "important");
    }
    if (m.w && m.still) {
      ui.closedW = m.w;
      ui.closedH = m.h;
    }
    const room = roomIn(m.box, ui);
    // Near the right or bottom edge the opened control is pulled back in.
    const x = Math.round(Math.min(pos[0] * room.x, Math.max(0, m.box.width / ui.scale - m.w - 2 * PILL_MARGIN)));
    const y = Math.round(Math.min(pos[1] * room.y, Math.max(0, m.box.height / ui.scale - m.h - 2 * PILL_MARGIN)));
    const shift = x || y ? `translate(${x}px, ${y}px)` : "";
    if (shift !== ui.shift) {
      ui.shift = shift;
      ui.pill.style.transform = shift;
    }
  }

  function beside(el, ui) {
    ui.lifts = 0;
    ui.byOffset = false;
    el.parentNode.insertBefore(ui.host, ui.last ? null : el);
    watchBoxes(el, ui);
    placeSoon(el);
  }

  // A page that redraws part of its player can take the control away with it,
  // or move its video elsewhere. In fullscreen only what is inside the
  // fullscreen element shows. Then the control goes back beside its video.
  function keepOverlay(el) {
    const { ui } = state.get(el);
    if (!ui || !el.parentNode) return;
    const box = ui.host.parentNode;
    const fs = document.fullscreenElement;
    if (fs === el) return; // nothing but the video itself shows
    if (ui.host.isConnected && box.contains(el) && !(fs && inside(fs, el) && !inside(fs, ui.host))) return;
    // A page that removes it every time gets its way.
    const now = performance.now();
    ui.moves = ui.moves.filter((t) => now - t < 20000);
    if (ui.moves.length >= 10) return;
    ui.moves.push(now);
    beside(el, ui);
  }

  // The host starts next to its video, so it stacks with the video. Some
  // players lay a layer of their own over the video that takes every tap
  // (YouTube's mobile site does, even while its controls are hidden): the
  // control shows there but cannot be pressed. Then the host moves to the end
  // of the nearest element that holds both the video and that layer, where
  // it stacks above the layer. Only inside the player: a page-wide layer (a
  // cookie banner, a menu, a header the video scrolled under) stays on top,
  // unless the page is nothing but the player (an embedded one).
  function liftIfCovered(el) {
    const { ui } = state.get(el);
    if (!ui || ui.gone || ui.lifts >= 3 || !ui.host.isConnected) return;
    const b = ui.pill.getBoundingClientRect();
    const x = b.left + b.width / 2;
    const y = b.top + b.height / 2;
    // Hit testing only sees what is on screen.
    if (!b.width || x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight) return;
    const root = ui.host.getRootNode();
    const hit = (root.elementFromPoint ? root : document).elementFromPoint(x, y);
    if (!hit || hit.contains(ui.host) || hit.getRootNode() !== root) return;
    let box = ui.host.parentNode;
    while (box && box !== root && !box.contains(hit)) box = box.parentNode;
    const fs = document.fullscreenElement;
    if (fs && box && box !== fs && box.contains(fs) && fs.contains(el)) box = fs;
    if (!box || box === root || box === document.documentElement || box === ui.host.parentNode && box.lastChild === ui.host || shadowOf(box)) return;
    const v = el.getBoundingClientRect();
    const fills = v.width >= window.innerWidth * 0.9 && v.height >= window.innerHeight * 0.9;
    if (!fills && (box === document.body || box.getBoundingClientRect().height > v.height * 1.5 + 100)) return;
    ui.lifts += 1;
    ui.byOffset = false;
    box.append(ui.host);
    watchBoxes(el, ui);
    watchBox(ui, box);
    placeSoon(el);
  }

  // A press meant for the control that went to something laid over it: lift
  // the control now, so that the next press reaches it.
  function onPressAnywhere(e) {
    for (const el of media) {
      const { ui } = state.get(el);
      if (!ui || ui.gone) continue;
      const b = ui.pill.getBoundingClientRect();
      if (e.clientX >= b.left && e.clientX <= b.right && e.clientY >= b.top && e.clientY <= b.bottom) liftIfCovered(el);
    }
  }

  function updateOverlay(el) {
    const st = state.get(el);
    const ui = st && st.ui;
    if (!ui) return;
    // The hair's breadth that keeps a listened-to player off exactly 1x is not shown.
    const label = ui.note || fmt(Math.round((el.playbackRate || baseRate(st)) * 100) / 100);
    if (label !== ui.label) {
      ui.label = label;
      ui.rate.textContent = label;
    }
    const look = holdRate !== null || st.siteHold ? "hold" : st.tap && st.tap.skipping ? "skip" : "";
    if (look !== ui.look) {
      ui.look = look;
      ui.pill.classList.toggle("hold", look === "hold");
      ui.pill.classList.toggle("skip", look === "skip");
    }
  }

  // stay: keep the control lit until the next call (while the hold key is down).
  function flashOverlays(stay = false) {
    for (const el of media) {
      const { ui } = state.get(el);
      if (!ui) continue;
      updateOverlay(el);
      ui.pill.classList.add("flash");
      clearTimeout(ui.flashTimer);
      ui.flashTimer = stay ? null : setTimeout(() => ui.pill.classList.remove("flash"), 1400);
    }
  }

  // ------------------------------------------------------------ stats + reporting

  const STATS_MS = 120000; // each time wakes the background script and writes to disk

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
    if (pending.watched < 0.5) return undefined;
    const msg = { type: "tempo:stats", watched: pending.watched, saved: pending.saved };
    pending.watched = 0;
    pending.saved = 0;
    return send(msg);
  }

  // Skip silence, for the popup: is it on here, and how is it going for the
  // player that matters ("listening", "starting", "waiting", "blocked",
  // "protected", "live", "short", or "" with no player).
  function silenceState() {
    const on = silenceOn();
    let best = "";
    let skipping = false;
    const rank = ["", "short", "waiting", "live", "protected", "blocked", "starting", "listening"];
    for (const el of media) {
      const st = state.get(el);
      if (rank.indexOf(st.silence) > rank.indexOf(best)) best = st.silence;
      if (st.tap && st.tap.skipping) skipping = true;
    }
    return { on, status: on ? best : "", skipping };
  }

  // The speed the main player belongs at: the chosen one, or what the page
  // wants where that is left alone.
  function shownRate() {
    const p = primary();
    if (!p) return desired;
    return isStream(p) ? 1 : clamp(baseRate(state.get(p)));
  }

  // The number on the toolbar button. A small silent video in a frame has no
  // say in it as long as nobody chose a speed.
  let reported = null;
  function reportSoon() {
    clearTimeout(reportTimer);
    reportTimer = setTimeout(() => {
      if (active && !(media.size && (chosen || hasControllable()))) return;
      const rate = active ? shownRate() : 1;
      if (rate === reported || (reported === null && rate === 1)) return;
      reported = rate;
      send({ type: "tempo:report", rate });
    }, 150);
  }

  // ------------------------------------------------------------ lifecycle

  function start() {
    if (active) return;
    active = true;
    listenActive();
    watch();
    for (const el of Array.from(found)) if (el.isConnected) attach(el);
    found.clear();
  }

  function stop() {
    if (active) {
      releaseHold(false);
      active = false; // first, so that dropping a tap does not re-apply the speed
      for (const el of Array.from(media)) {
        letGo(el, state.get(el));
        detach(el);
      }
      life.abort();
      flushStats();
      reportSoon();
    }
    unwatch();
  }

  // The settings, or the speed for this site, are not what they were.
  function refresh() {
    for (const el of Array.from(media)) {
      const st = state.get(el);
      if (el instanceof HTMLAudioElement && !settings.controlAudio) {
        detach(el);
        letGo(el, st);
        continue;
      }
      if (st.ui) restyle(st);
      apply(el);
      placeSoon(el);
    }
    syncSilence();
    reportSoon();
  }

  // Firefox kept this page in its memory while another one was shown. Nothing
  // that was changed meanwhile was heard here.
  function onPageShow(e) {
    if (!e.persisted) return;
    reported = null;
    if (settings) wake(true);
  }

  function onPageHide() {
    dropHold();
    flushStats();
  }

  // From the start: what the user presses (see "whose speed is it"), and the
  // first key or player that needs Tempo.
  let always = null;
  function listenAlways() {
    if (always) always.abort();
    always = new AbortController();
    const on = (target, type, fn, capture = true) => target.addEventListener(type, fn, { capture, passive: type !== "keydown" && type !== "keyup", signal: always.signal });
    on(window, "keydown", onKey);
    on(window, "keyup", (e) => { onPressEnd(e); onKeyUp(e); });
    on(window, "pointerdown", onPress);
    on(window, "pointerup", onPressEnd);
    on(window, "pointercancel", onPressEnd);
    on(window, "contextmenu", onMenu);
    for (const t of ["change", "input", "click"]) on(window, t, onChoice);
    // A key that is held must be seen coming up. When this window cannot see
    // that any more (it lost the keyboard, was hidden or is going away), the
    // hold ends.
    on(window, "blur", (e) => {
      if (e.target !== window) return;
      endPress();
      dropHold();
    });
    on(window, "pagehide", onPageHide, false);
    on(window, "pageshow", onPageShow, false);
    on(document, "visibilitychange", onVisibility, false);
    // Media events don't bubble but do pass the capture phase: catch players
    // the observer missed.
    for (const t of ["play", "loadedmetadata"]) {
      on(document, t, (e) => { if (e.target instanceof HTMLMediaElement && !state.has(e.target)) meet(e.target); });
    }
  }

  function listenActive() {
    if (life) life.abort();
    life = new AbortController();
    const { signal } = life;
    window.addEventListener("ratechange", onRateSeen, { capture: true, signal });
    // A video in a scrolling box, or one that stays put while the page scrolls.
    window.addEventListener("scroll", placeAllSoon, { capture: true, passive: true, signal });
    for (const t of ["transitionend", "animationend"]) window.addEventListener(t, onShown, { capture: true, passive: true, signal });
    document.addEventListener("fullscreenchange", () => {
      for (const el of media) {
        keepOverlay(el);
        placeSoon(el);
      }
    }, { signal });
  }

  function answer() {
    const p = primary();
    const st = p && state.get(p);
    return {
      rate: shownRate(), live: !!(p && held(p) && !isStream(p)), camera: !!(p && isStream(p)),
      hasMedia: media.size > 0, count: media.size, chosen: !!(st && !leftAlone(st)),
      against: hasOwnSpeed(), blocked: isBlocked(), site, frame: IS_TOP ? "top" : "sub", silence: silenceState(),
    };
  }

  const later = (ms, value) => new Promise((r) => setTimeout(() => r(value()), ms));

  api.runtime.onMessage.addListener((msg) => {
    switch (msg && msg.type) {
      case "tempo:apply":
        if (msg.from === INSTANCE) return undefined;
        // Even an unchanged speed is applied: it is an explicit choice, which
        // releases a held live stream (the popup shows it at 1x).
        if (!settings) told = msg.rate;
        else if (active) setDesired(msg.rate, { persist: false });
        else useSpeed(msg.rate, true);
        return undefined;
      case "tempo:key":
        // A key pressed in another frame of this tab.
        if (active && hasControllable(true)) run(msg);
        return undefined;
      case "tempo:hold":
        // The hold key went down or up in another frame of this tab.
        if (msg.from === INSTANCE || !active) return undefined;
        if (!msg.on) endHold();
        else if (hasControllable(true)) startHold();
        return undefined;
      case "tempo:press": {
        // Another frame wants to know what was pressed last around it.
        const p = lastPress();
        const now = performance.now();
        return Promise.resolve(p && { ...p, at: now - p.at, up: p.up === null ? null : now - p.up });
      }
      case "tempo:query": {
        // From the popup. The first answer counts, so the frame that matters
        // most answers first, and the page around it last.
        if (!media.size) lookAgain();
        if (!settings) return IS_TOP ? wake().then(() => (settings ? later(200, answer) : undefined)) : undefined;
        flushStats();
        if (media.size) return later(hasControllable(true) ? 0 : hasControllable() ? 40 : 80, answer);
        return IS_TOP ? later(200, answer) : undefined;
      }
      default:
        return undefined;
    }
  });

  api.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || !settings) return;
    if (changes.positions) {
      // The control was dragged in another frame or tab of this site, or put back in the corner.
      usePosition((changes.positions.newValue || {})[site]);
      placeAllSoon();
    }
    if (!changes.settings) return;
    const wasSkipping = silenceOn();
    const hadAudio = settings.controlAudio;
    useSettings({ ...settings, ...changes.settings.newValue });
    if (isBlocked()) return void stop();
    if (!active) return void start();
    chosen = chosen || settings.lockSpeed;
    refresh();
    if (settings.controlAudio && !hadAudio) scan(document);
    if (silenceOn() !== wasSkipping) note(text(silenceOn() ? "noteSilenceOn" : "noteSilenceOff"));
  });

  listenAlways();
  watch();
})();
