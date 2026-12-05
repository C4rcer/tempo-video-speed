import { wireSupportLinks } from "../shared/support.js";
import { renderMoreAddons } from "../shared/more-addons.js";
import {
  ACTIONS, BACKUP_MAX_BYTES, DEFAULTS, SILENCE_LEVELS, SILENCE_MIN_CHOICES, clampRate, cleanSites, formatDuration, formatRate,
  getSettings, makeBackup, readBackup, saveSettings,
} from "../shared/settings.js";

const $ = (id) => document.getElementById(id);
let settings = null;
let toastTimer = null;

function toast() {
  const t = $("toast");
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 1200);
}

async function save(patch) {
  settings = await saveSettings(patch);
  toast();
}

const NUMBER_FIELDS = {
  defaultSpeed: (v) => clampRate(v),
  step: (v) => Math.min(4, Math.max(0.01, Math.round(Number(v) * 100) / 100 || DEFAULTS.step)),
  favoriteSpeed: (v) => clampRate(v),
  holdSpeed: (v) => clampRate(v),
  silenceSpeed: (v) => Math.max(1.5, clampRate(v)),
  seekSeconds: (v) => Math.min(600, Math.max(1, Math.round(Number(v)) || DEFAULTS.seekSeconds)),
};
const CHECKS = ["enabled", "lockSpeed", "preservePitch", "controlAudio"];
const SELECTS = ["remember", "overlay", "silenceLevel"];

// What the user typed as a list of sites, one per line or separated by spaces.
const sitesFrom = (text) => cleanSites(text.split(/\s+/).map((s) => s.trim().toLowerCase()
  .replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, "")).filter(Boolean));

function fill() {
  for (const k of Object.keys(NUMBER_FIELDS)) $(k).value = settings[k];
  for (const k of CHECKS) $(k).checked = !!settings[k];
  for (const k of SELECTS) $(k).value = settings[k];
  $("overlayOpacity").value = settings.overlayOpacity;
  $("presets").value = settings.presets.map(formatRate).join(", ");
  $("blockedSites").value = settings.blockedSites.join("\n");
  $("silenceSites").value = settings.silenceSites.join("\n");
  // The stored pause length is offered even if it is not one of the usual choices (a backup may hold any).
  const mins = SILENCE_MIN_CHOICES.includes(settings.silenceMin) ? SILENCE_MIN_CHOICES : [...SILENCE_MIN_CHOICES, settings.silenceMin].sort((a, b) => a - b);
  $("silenceMin").replaceChildren(...mins.map((m) => new Option(m === 1 ? "1 second" : `${m} seconds`, String(m))));
  $("silenceMin").value = String(settings.silenceMin);
  renderKeys();
}

async function renderPositions() {
  const { positions = {} } = await browser.storage.local.get("positions");
  const n = Object.keys(positions).length;
  $("posCount").textContent = n ? `Moved on ${n} site${n === 1 ? "" : "s"}.` : "";
  $("resetPositions").disabled = n === 0;
}

// ------------------------------------------------------------ backup

let pendingImport = null; // a backup that was read and waits for "Replace my settings"

function backupMsg(text) {
  $("backupMsg").textContent = text;
}

async function currentBackup() {
  const stored = await browser.storage.local.get(["settings", "sites", "positions", "lastSpeed"]);
  return JSON.stringify(makeBackup(stored, browser.runtime.getManifest().version), null, 2);
}

async function exportToFile() {
  const text = await currentBackup();
  const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = `tempo-settings-${new Date().toISOString().slice(0, 10)}.json`;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
  backupMsg(`Saved as ${a.download}.`);
}

const READ_ERRORS = {
  json: "That is not a Tempo backup: it is not the kind of file Export makes. Nothing was changed.",
  other: "That is not a Tempo backup: it is not the kind of file Export makes. Nothing was changed.",
  big: "That is too large to be a Tempo backup. Nothing was changed.",
};

function offerImport(text, name) {
  pendingImport = null;
  $("importBox").hidden = true;
  const got = readBackup(text);
  if (!got.ok) return backupMsg(READ_ERRORS[got.reason] || READ_ERRORS.other);
  pendingImport = got.data;
  const c = got.counts;
  const parts = [`speeds for ${c.sites} site${c.sites === 1 ? "" : "s"}`];
  if (c.positions) parts.push(`the control's place on ${c.positions}`);
  if (c.blocked) parts.push(`${c.blocked} where Tempo is off`);
  if (c.silence) parts.push(`${c.silence} where silence is skipped`);
  const when = got.exported ? ` from ${got.exported.slice(0, 10)}` : "";
  $("importText").textContent = `${name}${when} holds your settings and shortcuts, with ${parts.join(", ")}. ` +
    "Importing replaces what is set now, including the speeds remembered per site. The time-saved counter stays.";
  $("importBox").hidden = false;
  backupMsg("");
  $("importBox").scrollIntoView({ block: "nearest" });
}

async function applyImport() {
  const data = pendingImport;
  pendingImport = null;
  $("importBox").hidden = true;
  if (!data) return;
  await browser.storage.local.set({ settings: data.settings, sites: data.sites, positions: data.positions });
  if (data.lastSpeed != null) await browser.storage.local.set({ lastSpeed: data.lastSpeed });
  else await browser.storage.local.remove("lastSpeed");
  settings = await getSettings();
  fill();
  renderSites();
  renderPositions();
  backupMsg("Imported. Your settings are as in the backup.");
  toast();
}

function keyLabel(k) {
  if (!k) return "off";
  if (k === " ") return "Space";
  return k.length === 1 ? k.toUpperCase() : k;
}

function renderKeys() {
  const box = $("keys");
  box.replaceChildren();
  for (const [action, label] of Object.entries(ACTIONS)) {
    const row = document.createElement("div");
    row.className = "key-row";
    const name = document.createElement("span");
    name.textContent = label;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "key-btn" + (settings.keys[action] ? "" : " off");
    btn.textContent = keyLabel(settings.keys[action]);
    btn.addEventListener("click", () => listen(btn, action));
    row.append(name, btn);
    box.append(row);
  }
}

function listen(btn, action) {
  btn.classList.add("listening");
  btn.textContent = "press a key";
  const onKey = async (e) => {
    e.preventDefault();
    e.stopPropagation();
    window.removeEventListener("keydown", onKey, true);
    btn.classList.remove("listening");
    if (e.key === "Escape") return renderKeys();
    if (["Shift", "Control", "Alt", "Meta", "Tab"].includes(e.key)) return renderKeys();
    const key = e.key === "Backspace" || e.key === "Delete" ? "" : (e.key.length === 1 ? e.key.toLowerCase() : e.key);
    const keys = { ...settings.keys };
    // One key, one action: steal it from whichever action had it.
    if (key) for (const a of Object.keys(keys)) if (keys[a] === key) keys[a] = "";
    keys[action] = key;
    await save({ keys });
    renderKeys();
  };
  window.addEventListener("keydown", onKey, true);
}

async function renderSites() {
  const { sites = {} } = await browser.storage.local.get("sites");
  const box = $("sites");
  box.replaceChildren();
  const entries = Object.entries(sites).sort((a, b) => a[0].localeCompare(b[0]));
  if (!entries.length) {
    const p = document.createElement("p");
    p.className = "muted";
    p.textContent = "None yet. Change the speed on a site and Tempo remembers it there.";
    box.append(p);
    return;
  }
  for (const [name, rate] of entries) {
    const row = document.createElement("div");
    row.className = "site";
    const n = document.createElement("span");
    n.className = "name";
    n.textContent = name;
    const s = document.createElement("span");
    s.className = "spd";
    s.textContent = formatRate(rate) + "×";
    const del = document.createElement("button");
    del.type = "button";
    del.className = "link-btn";
    del.textContent = "Forget";
    del.addEventListener("click", async () => {
      const cur = (await browser.storage.local.get("sites")).sites || {};
      delete cur[name];
      await browser.storage.local.set({ sites: cur });
      renderSites();
      toast();
    });
    row.append(n, s, del);
    box.append(row);
  }
}

async function renderStats() {
  const { stats } = await browser.storage.local.get("stats");
  if (!stats || stats.watched < 1) {
    $("stats").textContent = "Nothing yet. Watch something faster than 1x and the time you get back adds up here.";
    return;
  }
  const since = new Date(stats.since).toLocaleDateString();
  $("stats").textContent =
    `${formatDuration(Math.max(0, stats.saved))} saved across ${formatDuration(stats.watched)} of video since ${since}.`;
}

async function init() {
  wireSupportLinks();
  renderMoreAddons(document.getElementById("moreAddons")).catch(() => {});
  settings = await getSettings();
  $("silenceLevel").replaceChildren(...Object.entries(SILENCE_LEVELS).map(([v, label]) => new Option(label, v)));
  fill();
  renderSites();
  renderStats();
  renderPositions();

  for (const [k, norm] of Object.entries(NUMBER_FIELDS)) {
    $(k).addEventListener("change", async (e) => {
      const v = norm(e.target.value);
      e.target.value = v;
      await save({ [k]: v });
    });
  }
  for (const k of CHECKS) $(k).addEventListener("change", (e) => save({ [k]: e.target.checked }));
  for (const k of SELECTS) $(k).addEventListener("change", (e) => save({ [k]: e.target.value }));
  $("overlayOpacity").addEventListener("change", (e) => save({ overlayOpacity: Number(e.target.value) }));
  $("presets").addEventListener("change", async (e) => {
    const list = e.target.value.split(/[\s,;]+/).map(Number).filter((n) => n > 0).map(clampRate);
    const presets = Array.from(new Set(list)).sort((a, b) => a - b).slice(0, 12);
    await save({ presets: presets.length ? presets : DEFAULTS.presets.slice() });
    $("presets").value = settings.presets.map(formatRate).join(", ");
  });
  $("blockedSites").addEventListener("change", async (e) => {
    await save({ blockedSites: sitesFrom(e.target.value) });
    $("blockedSites").value = settings.blockedSites.join("\n");
  });
  $("silenceSites").addEventListener("change", async (e) => {
    await save({ silenceSites: sitesFrom(e.target.value) });
    $("silenceSites").value = settings.silenceSites.join("\n");
  });
  $("silenceMin").addEventListener("change", (e) => save({ silenceMin: Number(e.target.value) }));
  $("resetPositions").addEventListener("click", async () => {
    await browser.storage.local.set({ positions: {} });
    renderPositions();
    toast();
  });

  $("exportBtn").addEventListener("click", exportToFile);
  $("importBtn").addEventListener("click", () => {
    $("importFile").value = "";
    $("importFile").click();
  });
  $("importFile").addEventListener("change", async () => {
    const file = $("importFile").files[0];
    if (!file) return;
    if (file.size > BACKUP_MAX_BYTES) return backupMsg(READ_ERRORS.big);
    let text = "";
    try {
      text = await file.text();
    } catch {
      return backupMsg("Firefox could not read that file. Nothing was changed.");
    }
    offerImport(text, file.name);
  });
  $("backupPaste").addEventListener("toggle", async () => {
    if ($("backupPaste").open && !$("backupText").value) $("backupText").value = await currentBackup();
  });
  $("backupCopy").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText($("backupText").value);
      backupMsg("Copied.");
    } catch {
      $("backupText").select();
      backupMsg("Could not copy by itself. The text is selected: copy it with Ctrl+C.");
    }
  });
  $("backupImportText").addEventListener("click", () => offerImport($("backupText").value, "This text"));
  $("importYes").addEventListener("click", applyImport);
  $("importNo").addEventListener("click", () => {
    pendingImport = null;
    $("importBox").hidden = true;
    backupMsg("Nothing was changed.");
  });
  $("resetStats").addEventListener("click", async () => {
    await browser.storage.local.set({ stats: { watched: 0, saved: 0, since: new Date().toISOString() } });
    renderStats();
    toast();
  });

  browser.storage.onChanged.addListener(async (changes) => {
    if (changes.sites) renderSites();
    if (changes.stats) renderStats();
    if (changes.positions) renderPositions();
    if (changes.settings) {
      // Changed elsewhere (the popup's switches, the skip-silence key): show it, but not in a box being typed in.
      settings = await getSettings();
      if (!document.activeElement || !["TEXTAREA", "INPUT", "SELECT"].includes(document.activeElement.tagName)) fill();
    }
  });
}

init();
