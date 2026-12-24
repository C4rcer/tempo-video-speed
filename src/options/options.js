import { wireSupportLinks } from "../shared/support.js";
import { renderMoreAddons } from "../shared/more-addons.js";
import { formatDate, formatDuration, formatNumber, localize, plural, t } from "../shared/i18n.js";
import {
  ACTIONS, BACKUP_MAX_BYTES, DEFAULTS, MAX_SPEED_KEYS, SILENCE_MAX_RATE, SILENCE_MIN_CHOICES, clampRate, cleanSites,
  getSettings, makeBackup, readBackup, saveSettings, siteKey,
} from "../shared/settings.js";

const $ = (id) => document.getElementById(id);
let settings = null;
let toastTimer = null;

const showRate = (r) => formatNumber(clampRate(r)) + "×";

function el(tag, className, text) {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text) e.textContent = text;
  return e;
}

function button(className, text, onClick) {
  const b = el("button", className, text);
  b.type = "button";
  b.addEventListener("click", onClick);
  return b;
}

function toast() {
  $("toast").textContent = t("savedToast");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $("toast").textContent = ""; }, 1400);
}

async function save(patch) {
  settings = await saveSettings(patch);
  toast();
}

// ------------------------------------------------------------ the fields

const between = (min, max) => (v) => Math.min(max, Math.max(min, Math.round(v * 100) / 100));
const NUMBER_FIELDS = {
  defaultSpeed: clampRate,
  step: between(0.01, 4),
  favoriteSpeed: clampRate,
  holdSpeed: clampRate,
  silenceSpeed: between(1.5, SILENCE_MAX_RATE),
  seekSeconds: (v) => between(1, 600)(Math.round(v)),
};
const CHECKS = ["enabled", "lockSpeed", "preservePitch", "controlAudio", "wheel"];
const SELECTS = ["remember", "overlay", "silenceLevel"];
const LISTS = ["blockedSites", "chosenSites", "silenceSites"];
const shown = {}; // each list of sites as this page last showed it

// What the user typed as a list of sites: one per line, or with spaces, commas or semicolons between them. Each
// is read the way a page's address is, so a pasted link, "localhost:3000" and "münchen.de" all match their site.
const sitesFrom = (text) => cleanSites(text.split(/[\s,;]+/).map((s) => {
  const name = s.toLowerCase().replace(/^[a-z-]+:\/\//, "").replace(/^\*\./, "");
  return name === "file" ? name : siteKey("https://" + name);
}).filter(Boolean));

// A list of speeds: "1, 1.25, 1.5", or "1; 1,25; 1,5" where a comma is the decimal sign.
const COMMA = formatNumber(1.5).includes(",");
const showSpeeds = (list) => list.map((r) => formatNumber(r)).join(COMMA ? "; " : ", ");
function speedsFrom(text) {
  // A space, a semicolon, an "x", and a comma before a space or at the end, end a number.
  // In what is left a comma may be a decimal sign: "1,5" is one number, "1,2,3" are three.
  return text.split(/[\s;]+|[x×],?|,(?=\s|$)/i)
    .flatMap((s) => (COMMA && /^\d*,\d+$/.test(s) ? [s.replace(",", ".")] : s.split(",")))
    .map(Number).filter((n) => n > 0).map(clampRate);
}

/** Everything that is stored, except into the box that is being typed in. */
function fill() {
  const put = (id, value) => { if ($(id) !== document.activeElement) $(id).value = value; };
  for (const k of Object.keys(NUMBER_FIELDS)) put(k, settings[k]);
  for (const k of CHECKS) $(k).checked = settings[k];
  for (const k of SELECTS) put(k, settings[k]);
  put("onlyChosenSites", settings.onlyChosenSites ? "1" : "");
  put("overlayOpacity", settings.overlayOpacity);
  put("presets", showSpeeds(settings.presets));
  for (const k of LISTS) if ($(k) !== document.activeElement) showList(k);
  $("blockedBox").hidden = settings.onlyChosenSites;
  $("chosenBox").hidden = !settings.onlyChosenSites;
  if ($("silenceMin") !== document.activeElement) {
    // The stored pause length is offered even if it is not one of the usual choices (a backup may hold any).
    const mins = Array.from(new Set([...SILENCE_MIN_CHOICES, settings.silenceMin])).sort((a, b) => a - b);
    $("silenceMin").replaceChildren(...mins.map((m) => new Option(plural("seconds", m), String(m))));
    $("silenceMin").value = String(settings.silenceMin);
  }
  renderKeys();
}

function showList(k) {
  shown[k] = settings[k];
  $(k).value = settings[k].join("\n");
}

function wireFields() {
  for (const [k, norm] of Object.entries(NUMBER_FIELDS)) {
    $(k).addEventListener("change", async (e) => {
      // Emptied, or no number to Firefox: keep what was set.
      if (e.target.value === "") e.target.value = settings[k];
      else {
        const v = norm(Number(e.target.value));
        e.target.value = v;
        await save({ [k]: v });
      }
    });
  }
  for (const k of CHECKS) $(k).addEventListener("change", (e) => save({ [k]: e.target.checked }));
  for (const k of SELECTS) $(k).addEventListener("change", (e) => save({ [k]: e.target.value }));
  $("overlayOpacity").addEventListener("change", (e) => save({ overlayOpacity: Number(e.target.value) }));
  $("silenceMin").addEventListener("change", (e) => save({ silenceMin: Number(e.target.value) }));
  $("onlyChosenSites").addEventListener("change", async (e) => {
    await save({ onlyChosenSites: e.target.value === "1" });
    fill();
  });
  $("presets").addEventListener("change", async (e) => {
    const list = speedsFrom(e.target.value);
    if (list.length) await save({ presets: list });
    else if (!e.target.value.trim()) await save({ presets: DEFAULTS.presets });
    e.target.value = showSpeeds(settings.presets);
  });
  for (const k of LISTS) {
    $(k).addEventListener("change", async (e) => {
      // Only what was added or taken out here: the popup may have changed the list since this box was filled.
      const typed = sitesFrom(e.target.value);
      const had = shown[k];
      const now = settings[k];
      await save({ [k]: [...now.filter((s) => typed.includes(s) || !had.includes(s)), ...typed.filter((s) => !now.includes(s))] });
      showList(k);
    });
  }
}

// ------------------------------------------------------------ keys

const keyName = (key) => (key ? TempoKeys.label(key, { space: t("keySpace"), ctrl: t("keyCtrl"), shift: t("keyShift") }) : t("keyOff"));

let draft = null; // a speed that has no key yet: { speed }
let stopListening = null;

/** Wait for a key and hand it to `done`: "" for none. Anything else the user does calls it off. */
function listen(btn, done) {
  if (stopListening) stopListening();
  const name = btn.textContent;
  const held = (e) => [e.ctrlKey && t("keyCtrl"), e.altKey && "Alt", e.metaKey && "Meta", e.shiftKey && t("keyShift")].filter(Boolean);
  const invite = (e) => { btn.textContent = e && held(e).length ? held(e).join("+") + "+" : t("pressKey"); };
  const onKey = (e) => {
    if (e.key === "Tab") return stopListening();
    e.preventDefault();
    e.stopPropagation();
    if (e.repeat) return undefined; // still the key that pressed this button
    if (!TempoKeys.canRecord(e)) return invite(e); // on the way to another key
    stopListening();
    // The key is still down: Space would press the button again when it comes up, Enter while it repeats.
    const still = new AbortController();
    for (const type of ["keydown", "keyup"]) {
      window.addEventListener(type, (ev) => {
        if (type === "keydown" && !ev.repeat) return still.abort();
        ev.preventDefault();
        return ev.code === e.code && type === "keyup" ? still.abort() : undefined;
      }, { capture: true, signal: still.signal });
    }
    const alone = !held(e).length;
    if (alone && e.key === "Escape") return undefined;
    return done(alone && /^(Backspace|Delete)$/.test(e.key) ? "" : TempoKeys.record(e));
  };
  const onPress = (e) => { if (e.target !== btn) stopListening(); };
  const listeners = [["keydown", onKey], ["keyup", invite], ["pointerdown", onPress], ["blur", (e) => { if (e.target === window) stopListening(); }]];
  stopListening = () => {
    stopListening = null;
    for (const [type, fn] of listeners) window.removeEventListener(type, fn, true);
    btn.classList.remove("listening");
    btn.textContent = name;
  };
  btn.classList.add("listening");
  invite();
  for (const [type, fn] of listeners) window.addEventListener(type, fn, true);
}

/** Give a key to an action or to a speed. One key, one job: whatever had it loses it. */
async function giveKey(key, { action, speed, was }) {
  const keys = { ...settings.keys };
  let speedKeys = settings.speedKeys.filter((k) => k.key !== was);
  if (key) {
    for (const a of ACTIONS) if (keys[a] === key) keys[a] = "";
    speedKeys = speedKeys.filter((k) => k.key !== key);
  }
  if (action) keys[action] = key;
  else if (key) speedKeys.push({ key, speed });
  await save({ keys, speedKeys });
}

let keysShown = "";
const keysNow = () => JSON.stringify([settings.keys, settings.speedKeys, draft]);

/** The rows are made anew when something in them changed. The keyboard stays where it was, or goes to `focus`. */
function renderKeys(focus = "") {
  if (keysShown === keysNow()) return;
  keysShown = keysNow();
  if (stopListening) stopListening();
  const at = focus || (document.activeElement && document.activeElement.id);
  $("keys").replaceChildren(...ACTIONS.map((action) => {
    const row = el("div", "key-row");
    const name = el("span", "", t("action_" + action));
    name.id = "name-" + action;
    row.append(name, keyButton("key-" + action, name.id, settings.keys[action], async (key) => {
      await giveKey(key, { action });
      renderKeys("key-" + action);
    }));
    return row;
  }));
  const rows = settings.speedKeys.slice().sort((a, b) => a.speed - b.speed).map((k) => speedRow(k.speed, k.key));
  if (draft) rows.push(speedRow(draft.speed, ""));
  $("speedKeys").replaceChildren(...rows);
  $("addSpeedKey").hidden = !!draft || settings.speedKeys.length >= MAX_SPEED_KEYS;
  if (at && $(at) && document.activeElement !== $(at)) $(at).focus();
}

function keyButton(id, nameId, key, done) {
  const btn = button("key-btn" + (key ? "" : " off"), keyName(key), () => listen(btn, done));
  btn.id = id;
  btn.setAttribute("aria-labelledby", `${nameId} ${id}`); // "Slower S"
  return btn;
}

function speedRow(rate, was) {
  let speed = rate;
  const row = el("div", "key-row speed-key");
  const field = el("input");
  Object.assign(field, { type: "number", min: "0", max: "16", step: "0.05", value: String(speed), id: "speed-" + was });
  field.setAttribute("aria-label", t("speed"));
  field.addEventListener("change", async () => {
    if (field.value !== "") speed = clampRate(field.value);
    field.value = String(speed);
    nameRemove();
    if (was) settings = { ...settings, speedKeys: settings.speedKeys.map((k) => (k.key === was ? { key: was, speed } : k)) };
    else draft = { speed };
    // The rows stay as they are: the press that ended the typing may be on a button in one of them.
    keysShown = keysNow();
    if (was) await save({ speedKeys: settings.speedKeys });
  });
  const btn = keyButton("speedkey-" + was, field.id, was, async (key) => {
    if (key) draft = null;
    if (key || was) await giveKey(key, { speed, was });
    renderKeys(key ? "speedkey-" + key : "addSpeedKey");
  });
  const remove = button("link-btn", t("remove"), async () => {
    if (was) await save({ speedKeys: settings.speedKeys.filter((k) => k.key !== was) });
    else draft = null;
    renderKeys("addSpeedKey");
  });
  const nameRemove = () => remove.setAttribute("aria-label", `${t("remove")}: ${showRate(speed)}`);
  nameRemove();
  row.append(field, btn, remove);
  return row;
}

function addSpeedKey() {
  const taken = settings.speedKeys.map((k) => k.speed);
  draft = { speed: settings.presets.find((p) => p !== 1 && !taken.includes(p)) || 2 };
  renderKeys("speedkey-");
  $("speedkey-").click();
}

// ------------------------------------------------------------ what is remembered

async function renderPositions() {
  const { positions = {} } = await browser.storage.local.get("positions");
  const n = Object.keys(positions).length;
  $("posCount").textContent = n ? plural("placeCount", n) : "";
  $("resetPositions").disabled = n === 0;
}

async function renderSites() {
  const { sites = {} } = await browser.storage.local.get("sites");
  const entries = Object.entries(sites).sort((a, b) => a[0].localeCompare(b[0]));
  if (!entries.length) {
    $("sites").replaceChildren(el("p", "muted", t("sitesNone")));
    return;
  }
  $("sites").replaceChildren(...entries.map(([name, rate], i) => {
    const row = el("div", "site");
    const forget = button("link-btn", t("forget"), async () => {
      await browser.runtime.sendMessage({ type: "tempo:forget", site: name });
      await renderSites();
      toast();
      const left = $("sites").querySelectorAll("button");
      (left.length ? left[Math.min(i, left.length - 1)] : $("sites")).focus();
    });
    forget.setAttribute("aria-label", `${t("forget")}: ${name}`);
    row.append(el("span", "name", name), el("span", "spd", showRate(rate)), forget);
    return row;
  }));
}

async function renderStats() {
  const { stats } = await browser.storage.local.get("stats");
  $("stats").textContent = !stats || stats.watched < 1
    ? t("statsNone")
    : t("stats", formatDuration(stats.saved), formatDuration(stats.watched), formatDate(stats.since));
}

// ------------------------------------------------------------ backup

let pendingImport = null; // a backup that was read and waits for "Replace my settings"
let given = ""; // the backup text this page put into the box

const backupMsg = (text) => { $("backupMsg").textContent = text; };

async function currentBackup() {
  const stored = await browser.storage.local.get(["settings", "sites", "positions", "lastSpeed"]);
  return JSON.stringify(makeBackup(stored, browser.runtime.getManifest().version), null, 2);
}

async function exportToFile() {
  const text = await currentBackup();
  const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
  const a = el("a");
  a.href = url;
  a.download = `tempo-settings-${new Date().toISOString().slice(0, 10)}.json`;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
  backupMsg(t("exported", a.download));
}

/** Show what a backup holds and ask. `name` is its file name, or "" for pasted text. */
function offerImport(text, name) {
  pendingImport = null;
  $("importBox").hidden = true;
  const got = readBackup(text);
  if (!got.ok) return backupMsg(t(got.reason === "big" ? "importTooBig" : "importNotOne"));
  pendingImport = got.data;
  const from = got.exported && !Number.isNaN(Date.parse(got.exported)) ? ` (${formatDate(got.exported)})` : "";
  $("importText").textContent = t("importHolds", (name || t("importPasted")) + from);
  $("importList").replaceChildren(...Object.entries(got.counts).filter(([, n]) => n).map(([what, n]) => el("li", "", plural("import_" + what, n))));
  $("importBox").hidden = false;
  backupMsg("");
  $("importBox").scrollIntoView({ block: "nearest" });
  return $("importBox").focus({ preventScroll: true }); // a screen reader reads what is in it
}

function closeImport() {
  pendingImport = null;
  $("importBox").hidden = true;
  $("importBtn").focus({ preventScroll: true });
}

async function applyImport() {
  const data = pendingImport;
  closeImport();
  if (!data) return;
  await browser.storage.local.set({ settings: data.settings, sites: data.sites, positions: data.positions });
  if (data.lastSpeed != null) await browser.storage.local.set({ lastSpeed: data.lastSpeed });
  else await browser.storage.local.remove("lastSpeed");
  settings = await getSettings();
  draft = null;
  fill();
  renderSites();
  renderPositions();
  backupMsg(t("imported"));
  toast();
}

function wireBackup() {
  $("exportBtn").addEventListener("click", exportToFile);
  $("importBtn").addEventListener("click", () => {
    $("importFile").value = "";
    $("importFile").click();
  });
  $("importFile").addEventListener("change", async () => {
    const file = $("importFile").files[0];
    if (!file) return;
    if (file.size > BACKUP_MAX_BYTES) return backupMsg(t("importTooBig"));
    try {
      offerImport(await file.text(), file.name);
    } catch {
      backupMsg(t("importUnreadable"));
    }
  });
  $("backupPaste").addEventListener("toggle", async () => {
    // Made anew each time, unless the user has put something else there.
    const box = $("backupText");
    if ($("backupPaste").open && (!box.value || box.value === given)) box.value = given = await currentBackup();
  });
  $("backupCopy").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText($("backupText").value);
      backupMsg(t("copied"));
    } catch {
      $("backupText").select();
      backupMsg(t("copyFailed"));
    }
  });
  $("backupImportText").addEventListener("click", () => offerImport($("backupText").value, ""));
  $("importYes").addEventListener("click", applyImport);
  $("importNo").addEventListener("click", () => {
    closeImport();
    backupMsg(t("nothingChanged"));
  });
}

// ------------------------------------------------------------ start

async function init() {
  localize();
  wireSupportLinks();
  renderMoreAddons($("moreAddons")).catch(() => {});
  $("page").addEventListener("submit", (e) => e.preventDefault());
  const { os } = await browser.runtime.getPlatformInfo().catch(() => ({ os: "" }));
  if (os === "android") document.documentElement.classList.add("android");
  // On a phone YouTube is a site of its own.
  for (const k of LISTS) $(k).placeholder = t("sitesPlaceholder", os === "android" ? "m.youtube.com" : "youtube.com");

  settings = await getSettings();
  fill();
  wireFields();
  wireBackup();
  renderSites();
  renderStats();
  renderPositions();
  $("addSpeedKey").addEventListener("click", addSpeedKey);
  $("resetPositions").addEventListener("click", async () => {
    await browser.storage.local.set({ positions: {} });
    renderPositions();
    toast();
  });
  $("resetStats").addEventListener("click", async () => {
    await browser.storage.local.set({ stats: { watched: 0, saved: 0, since: new Date().toISOString() } });
    renderStats();
    toast();
  });

  browser.storage.onChanged.addListener(async (changes, area) => {
    if (area !== "local") return;
    if (changes.sites) renderSites();
    if (changes.stats) renderStats();
    if (changes.positions) renderPositions();
    if (changes.settings) {
      // Changed elsewhere too: the popup's switches, the skip-silence key.
      settings = await getSettings();
      fill();
    }
  });
}

init();
