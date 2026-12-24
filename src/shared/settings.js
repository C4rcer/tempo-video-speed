// Settings shared by background, popup and options (ES module).
// The content script is a classic script, so it receives the merged settings
// from the background in its hello reply instead of importing this.

export const MIN_RATE = 0.07;
export const MAX_RATE = 16;

// What a key can do. The names are in _locales: action_slower, action_faster, ...
export const ACTIONS = ["slower", "faster", "reset", "favorite", "rewind", "advance", "toggleOverlay", "hold", "skipSilence"];
export const MAX_SPEED_KEYS = 12;

// How quiet counts as silence, relative to the loud parts of what is playing (level_low, ...).
export const SILENCE_LEVELS = ["low", "normal", "high"];
export const SILENCE_MIN_CHOICES = [0.3, 0.5, 1, 2];
// Above this Firefox plays no sound, and Tempo could not hear a silence end.
export const SILENCE_MAX_RATE = 8;

export const DEFAULTS = {
  enabled: true,
  defaultSpeed: 1,
  step: 0.1,
  favoriteSpeed: 1.8,
  holdSpeed: 3, // while the hold key is down; never remembered
  seekSeconds: 10,
  remember: "site", // site | global | off
  lockSpeed: false,
  preservePitch: true,
  controlAudio: true,
  overlay: "always", // always | flash | hidden
  overlayOpacity: 0.45,
  wheel: false, // turning the wheel over the on-video control changes the speed
  presets: [1, 1.25, 1.5, 1.75, 2, 2.5, 3],
  // skipSilence has no key until the user gives it one: it changes how a site
  // plays from then on, which a stray key press should not do.
  keys: { slower: "s", faster: "d", reset: "r", favorite: "g", rewind: "z", advance: "x", toggleOverlay: "v", hold: "a", skipSilence: "" },
  speedKeys: [], // keys that go straight to one speed: { key, speed }
  blockedSites: [],
  onlyChosenSites: false, // true: Tempo works on chosenSites and nowhere else
  chosenSites: [],
  silenceSites: [], // sites where silence is skipped
  silenceSpeed: 3, // speed through a silence
  silenceLevel: "normal", // low | normal | high
  silenceMin: 0.5, // seconds of silence before it is skipped
};

// Pages where Firefox never lets extensions run.
export const RESTRICTED_HOSTS = new Set([
  "addons.mozilla.org", "accounts.firefox.com", "accounts-static.cdn.mozilla.net",
  "addons.cdn.mozilla.net", "api.accounts.firefox.com", "content.cdn.mozilla.net",
  "discovery.addons.mozilla.org", "install.mozilla.org", "oauth.accounts.firefox.com",
  "profile.accounts.firefox.com", "support.mozilla.org", "sync.services.mozilla.com",
]);

export function clampRate(r) {
  const n = Number(r);
  if (!Number.isFinite(n)) return 1;
  return Math.min(MAX_RATE, Math.max(MIN_RATE, Math.round(n * 100) / 100));
}

/** Hostname used for per-site memory and blocking ("" when not a web page). */
export function siteKey(url) {
  try {
    const u = new URL(url);
    if (u.protocol === "file:") return "file";
    if (!/^https?:$/.test(u.protocol)) return "";
    return u.hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

const SITE_RE = /^[a-z0-9.:[\]_-]{1,253}$/;

/** A list of site names as siteKey() spells them: lower case, no doubles, nothing that is not a host. */
export function cleanSites(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const x of list) {
    const s = String(x == null ? "" : x).trim().toLowerCase();
    if (s && SITE_RE.test(s) && !out.includes(s)) out.push(s);
    if (out.length >= 2000) break;
  }
  return out;
}

function numberIn(v, min, max, fallback, digits = 2) {
  const n = Number(v);
  if (v === "" || v == null || typeof v === "boolean" || !Number.isFinite(n)) return fallback;
  const k = 10 ** digits;
  return Math.min(max, Math.max(min, Math.round(n * k) / k));
}

/**
 * Stored settings (from any version, a backup file, or nothing) -> a complete,
 * valid settings object. Every reader goes through this, so a damaged value
 * can never reach a player.
 */
export function mergeSettings(stored) {
  const src = stored && typeof stored === "object" ? stored : {};
  const s = { ...DEFAULTS, ...src };
  const own = src.keys && typeof src.keys === "object" ? src.keys : {};
  const keys = {};
  const isKey = (k) => typeof k === "string" && k.length <= 40;
  for (const a of Object.keys(DEFAULTS.keys)) {
    const k = own[a] === undefined ? DEFAULTS.keys[a] : own[a];
    keys[a] = isKey(k) ? k : "";
  }
  const speedKeys = [];
  for (const k of Array.isArray(s.speedKeys) ? s.speedKeys.slice(0, 200) : []) {
    const rate = Number(k && k.speed);
    if (!k || !isKey(k.key) || !k.key || !(rate > 0) || speedKeys.some((o) => o.key === k.key)) continue;
    speedKeys.push({ key: k.key, speed: clampRate(rate) });
  }
  // A shortcut that a newer version adds must not land on a key the user has
  // already given to something else: it stays off until they pick one.
  for (const a of Object.keys(keys)) {
    if (own[a] === undefined && keys[a] && (Object.keys(keys).some((b) => b !== a && keys[b] === keys[a]) || speedKeys.some((o) => o.key === keys[a]))) keys[a] = "";
  }
  s.keys = keys;
  s.speedKeys = speedKeys.filter((o) => !Object.values(keys).includes(o.key)).slice(0, MAX_SPEED_KEYS);
  for (const k of ["enabled", "lockSpeed", "preservePitch", "controlAudio", "wheel", "onlyChosenSites"]) s[k] = typeof s[k] === "boolean" ? s[k] : DEFAULTS[k];
  s.defaultSpeed = clampRate(s.defaultSpeed);
  s.favoriteSpeed = clampRate(s.favoriteSpeed);
  s.holdSpeed = clampRate(s.holdSpeed);
  s.silenceSpeed = Math.min(SILENCE_MAX_RATE, clampRate(s.silenceSpeed));
  s.step = numberIn(s.step, 0.01, 4, DEFAULTS.step);
  s.seekSeconds = numberIn(s.seekSeconds, 1, 600, DEFAULTS.seekSeconds, 0);
  s.overlayOpacity = numberIn(s.overlayOpacity, 0.1, 1, DEFAULTS.overlayOpacity);
  s.silenceMin = numberIn(s.silenceMin, 0.2, 10, DEFAULTS.silenceMin);
  if (!["site", "global", "off"].includes(s.remember)) s.remember = DEFAULTS.remember;
  if (!["always", "flash", "hidden"].includes(s.overlay)) s.overlay = DEFAULTS.overlay;
  if (!SILENCE_LEVELS.includes(s.silenceLevel)) s.silenceLevel = DEFAULTS.silenceLevel;
  const presets = Array.isArray(s.presets)
    ? Array.from(new Set(s.presets.map(Number).filter((n) => Number.isFinite(n) && n > 0).map(clampRate))).sort((a, b) => a - b).slice(0, 12)
    : [];
  s.presets = presets.length ? presets : DEFAULTS.presets.slice();
  s.blockedSites = cleanSites(s.blockedSites);
  s.chosenSites = cleanSites(s.chosenSites);
  s.silenceSites = cleanSites(s.silenceSites);
  // Nothing but the settings this version knows.
  for (const k of Object.keys(s)) if (!(k in DEFAULTS)) delete s[k];
  return s;
}

export async function getSettings() {
  const { settings } = await browser.storage.local.get("settings");
  return mergeSettings(settings);
}

/** For the background script only, which writes the settings: one change after the other. */
export async function writeSettings(patch) {
  const next = mergeSettings({ ...(await getSettings()), ...patch });
  await browser.storage.local.set({ settings: next });
  return next;
}

/**
 * For the popup and the settings page: the background script writes it down.
 * So two pages open at the same time never undo each other's change, and a
 * popup that closes at once loses nothing.
 */
export async function saveSettings(patch) {
  const next = await browser.runtime.sendMessage({ type: "tempo:save", patch });
  if (!next) throw new Error("The settings were not saved");
  return next;
}

/** Is Tempo switched off for this site? (Not whether it is switched off as a whole: that is `enabled`.) */
export function isSiteOff(settings, site) {
  return settings.onlyChosenSites ? !settings.chosenSites.includes(site) : settings.blockedSites.includes(site);
}

/** The settings to save so that Tempo works on this site, or does not. */
export function siteSwitch(settings, site, on) {
  const name = settings.onlyChosenSites ? "chosenSites" : "blockedSites";
  const rest = settings[name].filter((s) => s !== site);
  return { [name]: on === settings.onlyChosenSites ? [...rest, site] : rest };
}

// ------------------------------------------------------------ backup

/** Per-site speeds as stored under "sites": { site: rate }. */
export function cleanRates(obj) {
  const out = {};
  if (!obj || typeof obj !== "object") return out;
  for (const site of cleanSites(Object.keys(obj))) {
    const n = Number(obj[site]);
    if (Number.isFinite(n) && n > 0) out[site] = clampRate(n);
  }
  return out;
}

/** Where the on-video control was dragged to, per site: { site: [x, y] }, each from 0 to 1. */
export function cleanPositions(obj) {
  const out = {};
  if (!obj || typeof obj !== "object") return out;
  for (const site of cleanSites(Object.keys(obj))) {
    const p = obj[site];
    if (!Array.isArray(p) || p.length !== 2) continue;
    const x = Number(p[0]);
    const y = Number(p[1]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    out[site] = [Math.min(1, Math.max(0, Math.round(x * 1000) / 1000)), Math.min(1, Math.max(0, Math.round(y * 1000) / 1000))];
  }
  return out;
}

export const BACKUP_MAX_BYTES = 1024 * 1024;

/** Everything a backup holds, from what is in storage right now. */
export function makeBackup(stored, version) {
  const out = {
    tempo: 1,
    version: String(version || ""),
    exported: new Date().toISOString(),
    settings: mergeSettings(stored && stored.settings),
    sites: cleanRates(stored && stored.sites),
    positions: cleanPositions(stored && stored.positions),
  };
  const last = Number(stored && stored.lastSpeed);
  if (Number.isFinite(last) && last > 0) out.lastSpeed = clampRate(last);
  return out;
}

/**
 * The text of a backup file -> { ok: true, data, counts } with everything
 * cleaned, or { ok: false, reason }: "json" (not JSON), "other" (JSON, but not
 * a Tempo backup), "big".
 */
export function readBackup(text) {
  const t = String(text == null ? "" : text);
  if (t.length > BACKUP_MAX_BYTES) return { ok: false, reason: "big" };
  let raw;
  try {
    raw = JSON.parse(t.charCodeAt(0) === 0xfeff ? t.slice(1) : t);
  } catch {
    return { ok: false, reason: "json" };
  }
  if (!raw || typeof raw !== "object" || raw.tempo !== 1 || !raw.settings || typeof raw.settings !== "object") {
    return { ok: false, reason: "other" };
  }
  const data = {
    settings: mergeSettings(raw.settings),
    sites: cleanRates(raw.sites),
    positions: cleanPositions(raw.positions),
  };
  const last = Number(raw.lastSpeed);
  if (Number.isFinite(last) && last > 0) data.lastSpeed = clampRate(last);
  return {
    ok: true,
    data,
    counts: {
      sites: Object.keys(data.sites).length,
      positions: Object.keys(data.positions).length,
      off: data.settings.blockedSites.length,
      chosen: data.settings.chosenSites.length,
      silence: data.settings.silenceSites.length,
    },
    from: typeof raw.version === "string" ? raw.version.slice(0, 20) : "",
    exported: typeof raw.exported === "string" ? raw.exported.slice(0, 30) : "",
  };
}
