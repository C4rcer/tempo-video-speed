import { formatNumber } from "./shared/i18n.js";
import { clampRate, cleanPositions, getSettings, mergeSettings, siteKey, writeSettings } from "./shared/settings.js";

// Firefox stops this script when it has had nothing to do for a while, so
// nothing that matters is kept in a variable. It listens to nothing but
// messages and closing windows: a tab that keeps changing its title does not
// wake it.

// Serialise every read-modify-write of storage so concurrent frames never
// lose each other's updates.
let queue = Promise.resolve();
function serial(fn) {
  const run = queue.then(fn, fn);
  queue = run.catch(() => {});
  return run;
}

// Which sites are watched in a private window is never written to disk: the
// speed and the control's place are kept in memory there (storage.session),
// until the last private window closes. In a Firefox that is set to browse
// privately for good every window is one, and this script's own context too:
// there Tempo remembers as it does anywhere else, or it never would.
const ALWAYS_PRIVATE = browser.extension.inIncognitoContext;
const isPrivate = (tab) => !ALWAYS_PRIVATE && !!(tab && tab.incognito);
const storeOf = (tab) => (isPrivate(tab) ? browser.storage.session : browser.storage.local);

async function forgetPrivate(isGone) {
  const left = await browser.tabs.query({});
  if (!left.some((t) => t.incognito && !isGone(t))) await browser.storage.session.remove(["sites", "lastSpeed", "positions"]);
}
if (browser.windows) browser.windows.onRemoved.addListener((id) => forgetPrivate((t) => t.windowId === id));
else browser.tabs.onRemoved.addListener((id) => forgetPrivate((t) => t.id === id)); // Android

// ------------------------------------------------------------ remembered speeds

// Speeds on their way to storage. A page that is reloaded right after a choice
// must not get the old one.
const unsaved = new Map(); // "site", or "" for the one speed used everywhere -> { rate, keep, tab }
const slot = (tab, name) => (isPrivate(tab) ? "private " : "") + name;
let saving = null;

function saveRates() {
  if (!saving) {
    saving = (async () => {
      while (unsaved.size) {
        const batch = Array.from(unsaved);
        await serial(() => writeRates(batch));
        for (const [key, entry] of batch) if (unsaved.get(key) === entry) unsaved.delete(key);
        // A key that is held down changes the speed 30 times a second.
        await new Promise((r) => setTimeout(r, 250));
      }
    })().finally(() => { saving = null; });
  }
  return saving;
}

async function writeRates(batch) {
  for (const incognito of [false, true]) {
    const mine = batch.filter(([, e]) => isPrivate(e.tab) === incognito).map(([, e]) => e);
    if (!mine.length) continue;
    const store = storeOf(mine[0].tab);
    const patch = {};
    for (const e of mine) if (!e.site) patch.lastSpeed = e.rate;
    if (mine.some((e) => e.site)) {
      const { sites = {} } = await store.get("sites");
      for (const e of mine) {
        if (!e.site) continue;
        if (e.keep || incognito) sites[e.site] = e.rate;
        else delete sites[e.site];
      }
      patch.sites = sites;
    }
    await store.set(patch).catch(() => {}); // a full disk: the page plays at the new speed all the same
  }
}

/** Everything a page needs to know: the settings, and what is remembered for its site. */
async function hello(tab) {
  const got = await browser.storage.local.get(["settings", "sites", "lastSpeed", "positions"]);
  const own = isPrivate(tab) ? await browser.storage.session.get(["sites", "lastSpeed", "positions"]) : {};
  const settings = mergeSettings(got.settings);
  const site = siteKey(tab ? tab.url : "");
  const pick = (name) => {
    for (const from of [own[name], got[name]]) if (site && from && Object.hasOwn(from, site)) return from[site];
    return undefined;
  };
  // chosen: did the user ever pick a speed that counts here? Where not, the page's own speed is left alone.
  let rate = settings.defaultSpeed;
  let chosen = rate !== 1;
  if (settings.remember !== "off") {
    const everywhere = settings.remember === "global";
    const late = unsaved.get(slot(tab, everywhere ? "" : site));
    const last = own.lastSpeed != null ? own.lastSpeed : got.lastSpeed;
    const known = late ? late.rate : everywhere ? last : pick("sites");
    if (known != null) {
      rate = known;
      chosen = late && !late.keep ? chosen : true;
    }
  }
  return { settings, site, rate: clampRate(rate), chosen, pos: pick("positions") || [0, 0] };
}

// ------------------------------------------------------------ one tab

const broadcast = (tabId, msg, options) => browser.tabs.sendMessage(tabId, msg, options)
  .catch(() => null); // no content script in this tab (a closed page, or one not allowed yet)

async function setRate(tab, msg) {
  const rate = clampRate(msg.rate);
  // The page first: whatever storage does, the speed that was picked is the speed that plays.
  broadcast(tab.id, { type: "tempo:apply", rate, from: msg.from });
  const settings = await getSettings();
  if (settings.remember === "off") return;
  const site = settings.remember === "site" ? siteKey(tab.url) : "";
  if (settings.remember === "site" && !site) return;
  // The default needs no entry, unless the page would play at a speed of its own (against).
  const keep = !site || rate !== settings.defaultSpeed || !!msg.against;
  unsaved.set(slot(tab, site), { rate, keep, site, tab });
  await saveRates();
}

// From the settings page.
function forget(site) {
  return serial(async () => {
    const { sites = {} } = await browser.storage.local.get("sites");
    delete sites[site];
    await browser.storage.local.set({ sites });
  });
}

function addStats(watched, saved) {
  if (!(watched > 0)) return undefined;
  return serial(async () => {
    const { stats } = await browser.storage.local.get("stats");
    const s = stats || { watched: 0, saved: 0, since: new Date().toISOString() };
    s.watched += watched;
    s.saved += saved;
    await browser.storage.local.set({ stats: s });
  });
}

function setPlace(tab, pos) {
  const site = siteKey(tab.url);
  if (!site) return undefined;
  return serial(async () => {
    const store = storeOf(tab);
    const { positions = {} } = await store.get("positions");
    const next = cleanPositions({ ...positions, [site]: pos });
    if (!isPrivate(tab) && next[site] && !next[site][0] && !next[site][1]) delete next[site]; // back in its corner
    await store.set({ positions: next });
  });
}

function setSilence(tab, on) {
  const site = siteKey(tab.url);
  if (!site) return undefined;
  return serial(async () => {
    const { silenceSites } = await getSettings();
    if (silenceSites.includes(site) === on) return;
    await writeSettings({ silenceSites: on ? [...silenceSites, site] : silenceSites.filter((s) => s !== site) });
  });
}

const TEMPO = browser.runtime.getURL("");

browser.runtime.onMessage.addListener((msg, sender) => {
  const type = msg && msg.type;
  // From the popup or the settings page. A page script speaks for its own tab only.
  if (sender.url && sender.url.startsWith(TEMPO)) {
    switch (type) {
      case "tempo:hello":
        return browser.tabs.get(msg.tabId).then(hello);
      case "tempo:setRate":
        return browser.tabs.get(msg.tabId).then((t) => setRate(t, msg));
      case "tempo:save":
        return serial(() => writeSettings(msg.patch));
      case "tempo:forget":
        return forget(String(msg.site));
      default:
        return undefined;
    }
  }
  const { tab } = sender;
  // A page that another add-on shows in the sidebar or in its popup has no tab. Tempo works there, and remembers nothing.
  if (!tab) return type === "tempo:hello" ? hello() : undefined;
  switch (type) {
    case "tempo:hello":
      return hello(tab);
    case "tempo:setRate":
      return setRate(tab, msg);
    case "tempo:report":
      // The badge belongs to the page: Firefox takes it away when the tab goes to another one.
      browser.action.setBadgeText({ tabId: tab.id, text: Number(msg.rate) === 1 ? "" : formatNumber(clampRate(msg.rate)) }).catch(() => {});
      return undefined;
    case "tempo:relayKey":
      // Sent to every frame of the tab; only a frame with a player acts on it.
      broadcast(tab.id, { type: "tempo:key", action: msg.action, speed: msg.speed });
      return undefined;
    case "tempo:relayHold":
      // The hold key went down or up in one frame; every frame of the tab
      // follows. Nothing is stored: a hold is never remembered.
      broadcast(tab.id, { type: "tempo:hold", on: !!msg.on, from: msg.from });
      return undefined;
    case "tempo:askPress":
      // A player in a frame may be steered from the page around it.
      return broadcast(tab.id, { type: "tempo:press" }, { frameId: 0 });
    case "tempo:setPos":
      return setPlace(tab, msg.pos);
    case "tempo:setSilence":
      return setSilence(tab, !!msg.on);
    case "tempo:stats":
      return isPrivate(tab) ? undefined : addStats(Number(msg.watched) || 0, Number(msg.saved) || 0);
    default:
      return undefined;
  }
});

browser.action.setBadgeBackgroundColor({ color: "#5b21b6" }).catch(() => {});
if (browser.action.setBadgeTextColor) browser.action.setBadgeTextColor({ color: "#ffffff" }).catch(() => {});
