import { wireSupportLinks, maybeShowMilestone } from "../shared/support.js";
import { around, formatDuration, formatNumber, localize, plural, t } from "../shared/i18n.js";
import { RESTRICTED_HOSTS, SILENCE_MAX_RATE, clampRate, getSettings, isSiteOff, saveSettings, siteKey, siteSwitch } from "../shared/settings.js";

const $ = (id) => document.getElementById(id);
const IS_ANDROID = /Android/i.test(navigator.userAgent);
let tab = null;
let site = "";
let settings = null;
let rate = 1;
let picked = false; // a speed was picked in this popup: an answer from the page that comes later is older
let against = false; // the page wants a speed of its own

const showRate = (r) => formatNumber(clampRate(r)) + "×";

/** Only what has changed is written: a screen reader reads a line out again each time it is written. */
function say(el, text) {
  if (el.textContent !== text) el.textContent = text;
}

// Firefox for Android shows the popup full screen: it may fill the width there (popup.css).
browser.runtime.getPlatformInfo().then((info) => {
  if (info.os === "android") document.documentElement.classList.add("android");
}, () => {});

function render() {
  say($("rate"), showRate(rate));
  $("slider").value = String(Math.min(4, Math.max(0.25, rate)));
  $("muteInfo").hidden = rate <= SILENCE_MAX_RATE;
  for (const b of $("presets").children) b.setAttribute("aria-pressed", String(Math.abs(Number(b.dataset.rate) - rate) < 0.001));
}

async function setRate(r) {
  picked = true;
  rate = clampRate(r);
  render();
  if (!tab) return;
  await browser.runtime.sendMessage({ type: "tempo:setRate", tabId: tab.id, rate, against }).catch(() => {});
}

function renderPresets() {
  $("presets").replaceChildren(...settings.presets.map((p) => {
    const b = document.createElement("button");
    b.type = "button";
    b.dataset.rate = String(p);
    b.textContent = showRate(p);
    b.addEventListener("click", () => setRate(p));
    return b;
  }));
}

function notice(text, button) {
  const p = document.createElement("div");
  p.textContent = text;
  $("notice").replaceChildren(p, ...(button ? [button] : []));
  $("notice").hidden = false;
}

function primaryButton(text, onClick) {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "primary";
  b.textContent = text;
  b.addEventListener("click", onClick);
  return b;
}

// Tempo off, for this site or everywhere: nothing here does anything, by mouse or by keyboard.
function setControlsEnabled(on) {
  $("controls").classList.toggle("disabled", !on);
  $("controls").inert = !on;
  $("silenceOn").disabled = !on;
}

const mediaInfo = (text) => say($("mediaInfo"), text);

/** What the frame with the main player says about it, or null when Tempo is not in this page. */
async function query() {
  try {
    return (await browser.tabs.sendMessage(tab.id, { type: "tempo:query" })) || null;
  } catch {
    return null;
  }
}

// A page that was open before Tempo was allowed on it.
async function inject() {
  try {
    await browser.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, files: ["shared/keys.js", "content/tempo.js"] });
    await new Promise((r) => setTimeout(r, 250));
    return await query();
  } catch {
    return null;
  }
}

async function renderStats() {
  const { stats } = await browser.storage.local.get("stats");
  const saved = stats ? stats.saved : 0;
  $("saved").textContent = saved >= 60 ? t("saved", formatDuration(saved)) : t("savedNone");
  await maybeShowMilestone($("supportCard"), saved / 3600, [1, 10, 50, 200], (h) => plural("milestone", h));
}

function renderKeysHint() {
  if (IS_ANDROID) return;
  const k = settings.keys;
  const name = (key) => TempoKeys.label(key, { space: t("keySpace"), ctrl: t("keyCtrl"), shift: t("keyShift") });
  const speed = [k.slower, k.faster].filter(Boolean).map(name).join(" / ");
  $("keysHint").textContent = [
    speed && t("hintSpeed", speed),
    k.reset && t("hintReset", name(k.reset)),
    k.hold && t("hintHold", name(k.hold), showRate(settings.holdSpeed)),
  ].filter(Boolean).join(t("comma"));
}

async function onSiteToggle(e) {
  const on = e.target.checked;
  settings = await saveSettings(siteSwitch(settings, site, on));
  setControlsEnabled(on && settings.enabled);
  mediaInfo(on ? "" : t("infoOff"));
  showSilence(null);
  if (on) askPage(400); // the page starts over
}

// What skip silence is doing on this page, in one line under its switch.
// `sil` is the page's own report ({ on, status }), or null when there is none yet.
function showSilence(sil) {
  const info = $("silenceInfo");
  const on = $("silenceOn").checked && !$("silenceOn").disabled;
  info.hidden = !on;
  if (!on) return;
  const speed = showRate(settings.silenceSpeed);
  const pause = formatNumber(settings.silenceMin);
  const status = sil && sil.on ? sil.status : "";
  if (status === "listening") {
    say(info, rate * 1.2 > settings.silenceSpeed ? t("silenceNoGain", speed) : t("silenceListening", pause, speed));
    return;
  }
  const lines = { starting: "silenceStarting", blocked: "silenceBlocked", protected: "silenceProtected", live: "silenceLive", short: "silenceShort" };
  say(info, lines[status] ? t(lines[status]) : t("silenceWaiting", pause, speed));
}

async function onSilenceToggle(e) {
  const list = settings.silenceSites.filter((s) => s !== site);
  if (e.target.checked) list.push(site);
  settings = await saveSettings({ silenceSites: list });
  showSilence(null);
  askPage(700); // the page starts listening when something plays: ask it how that went
}

function askPage(after) {
  setTimeout(async () => {
    const st = tab && await query();
    if (st) showPage(st);
  }, after);
}

function showPage(st) {
  if (!picked) rate = st.rate;
  against = st.against;
  let text = "";
  if (settings.enabled) {
    if (isSiteOff(settings, site)) text = t("infoOff");
    else if (st.live) text = t("infoLive");
    else if (st.camera) text = t("infoCamera");
    else if (st.hasMedia && !st.chosen && st.rate !== 1) text = t("infoOwn");
    else if (st.hasMedia) text = plural("infoPlayers", st.count);
    else text = t("infoNone");
  }
  mediaInfo(text);
  render();
  showSilence(st.silence);
}

async function init() {
  localize();
  wireSupportLinks();
  $("btnOptions").addEventListener("click", () => {
    browser.runtime.openOptionsPage();
    window.close();
  });
  $("btnSlower").addEventListener("click", () => setRate(rate - settings.step));
  $("btnFaster").addEventListener("click", () => setRate(rate + settings.step));
  $("slider").addEventListener("input", (e) => setRate(e.target.value));
  $("siteEnabled").addEventListener("change", onSiteToggle);
  $("silenceOn").addEventListener("change", onSilenceToggle);

  settings = await getSettings();
  renderPresets();
  renderKeysHint();
  renderStats();

  // ?tab=<id> lets the popup be opened in a normal tab for tests and store screenshots.
  const forced = Number(new URLSearchParams(location.search).get("tab"));
  if (forced) tab = await browser.tabs.get(forced).catch(() => null);
  else [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  site = siteKey(tab && tab.url ? tab.url : "");
  let host = "";
  try { host = new URL(tab.url).hostname; } catch { /* about: pages */ }

  const closed = !site || RESTRICTED_HOSTS.has(host);
  // "Enabled on youtube.com", with the name in bold wherever it stands in the sentence.
  for (const [id, onSite, onFiles, onThisSite] of [["siteLabel", "onSite", "onFiles", "onThisSite"], ["silenceLabel", "silenceOnSite", "silenceOnFiles", "silenceOnThisSite"]]) {
    const name = document.createElement("strong");
    name.textContent = site;
    $(id).replaceChildren(...(closed ? [t(onThisSite)] : site === "file" ? [t(onFiles)] : around(onSite, name)));
  }

  if (closed) {
    notice(t("noticeRestricted"));
    setControlsEnabled(false);
    $("siteEnabled").disabled = true;
    tab = null;
    render();
    return;
  }

  const siteOn = !isSiteOff(settings, site);
  $("siteEnabled").checked = siteOn;
  $("silenceOn").checked = settings.silenceSites.includes(site);
  setControlsEnabled(siteOn && settings.enabled);
  if (!settings.enabled) {
    notice(t("noticePaused"), primaryButton(t("turnOn"), async () => {
      await saveSettings({ enabled: true });
      window.location.reload();
    }));
  } else if (!siteOn) mediaInfo(t("infoOff"));

  // The page may be busy for a while: until it answers, show the speed that is remembered for it.
  const known = await browser.runtime.sendMessage({ type: "tempo:hello", tabId: tab.id }).catch(() => null);
  if (known && !picked) rate = known.rate;
  render();
  showSilence(null);

  // All websites, or at least this one: Firefox lets the user allow single sites.
  const { protocol } = new URL(tab.url);
  const allowed = await browser.permissions.contains({ origins: ["<all_urls>"] })
    || (site !== "file" && await browser.permissions.contains({ origins: [`${protocol}//${host}/*`] }).catch(() => false));
  if (!allowed) {
    notice(t("noticeAccess"), primaryButton(t("allowAccess"), async () => {
      // permissions.request must run straight from the click.
      if (await browser.permissions.request({ origins: ["<all_urls>"] })) window.location.reload();
    }));
  }

  const st = await query() || (allowed ? await inject() : null);
  if (st) showPage(st);
  else if (allowed && settings.enabled) mediaInfo(t("infoReload"));
}

init();
