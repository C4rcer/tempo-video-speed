// How Tempo writes a key down: "s", "shift+s", "ctrl+alt+ArrowRight", "+".
// The page script reads key presses with this and the settings page records
// them with it, so both always agree. A classic script (page scripts can't
// import modules), and `var` because it may be injected twice into a page.
var TempoKeys = (() => {
  "use strict";

  // Pressed alone these are no shortcut: they only change what another key does.
  const MODIFIERS = new Set(["Shift", "Control", "Alt", "Meta", "OS", ""]);
  // Nor can these be chosen as one. (Tempo up to 0.1.10 took them, so they still work where they were.)
  const NO_CHOICE = new Set([...MODIFIERS, "AltGraph", "Super", "Hyper", "Fn", "FnLock", "Symbol", "SymbolLock", "Dead", "Process", "Unidentified", "Compose"]);

  // What the keys of a US keyboard type. Used for keyboards that write another
  // script (Cyrillic, Greek, Hebrew, ...): their keys carry these signs too.
  const SIGNS = {
    Backquote: "`", Minus: "-", Equal: "=", BracketLeft: "[", BracketRight: "]", Backslash: "\\",
    Semicolon: ";", Quote: "'", Comma: ",", Period: ".", Slash: "/", IntlBackslash: "\\",
  };
  function fromCode(code) {
    let m = /^Key([A-Z])$/.exec(code || "");
    if (m) return m[1].toLowerCase();
    m = /^(?:Digit|Numpad)(\d)$/.exec(code || "");
    if (m) return m[1];
    return SIGNS[code] || "";
  }

  const isLetter = (k) => k.length === 1 && k.toLowerCase() !== k.toUpperCase();
  const isLatin = (k) => k.codePointAt(0) <= 0x24f;

  // [the key as typed, the same key on a US keyboard when what it types is not Latin]
  function signs(e) {
    const k = typeof e.key === "string" ? e.key : "";
    if (MODIFIERS.has(k)) return [];
    if (k.length > 1 && k.codePointAt(0) <= 0xffff) return [k]; // ArrowRight, F9, ...
    const low = k.length === 1 ? k.toLowerCase() : k;
    const other = !isLatin(low) && /[\p{L}\p{N}\p{M}]/u.test(low); // (not a sign such as the euro)
    const us = other || (e.altKey && low.codePointAt(0) > 0x7e) ? fromCode(e.code) : "";
    return us && us !== low ? [low, us] : [low];
  }

  function withMods(e, k) {
    // For a sign such as "+" or "!" Shift is part of typing it; it only counts for letters and named keys.
    const shift = e.shiftKey && (isLetter(k) || k.length > 1 || k === " ");
    return (e.ctrlKey ? "ctrl+" : "") + (e.altKey ? "alt+" : "") + (e.metaKey ? "meta+" : "") + (shift ? "shift+" : "") + k;
  }

  /**
   * Every way this key press may be written down in the settings, best first.
   * With Shift alone the plain key counts too, as it always has: S works with
   * Shift or Caps Lock on, unless Shift+S has a job of its own.
   */
  function read(e) {
    const out = [];
    for (const k of signs(e)) {
      const full = withMods(e, k);
      if (!out.includes(full)) out.push(full);
      if (e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && !out.includes(k)) out.push(k);
    }
    return out;
  }

  /** The one way the settings page writes a pressed key down, or "" for a key that can't be a shortcut. */
  function record(e) {
    const all = signs(e);
    return all.length && canRecord(e) ? withMods(e, all[all.length - 1]) : "";
  }

  /** False while a modifier is held and the user is still choosing the key to go with it. */
  const canRecord = (e) => !NO_CHOICE.has(e.key);

  /** The key without its modifiers: "ctrl+shift+s" -> "s". */
  function bare(key) {
    let rest = String(key || "");
    for (const mod of MODS) if (rest.startsWith(mod + "+") && rest.length > mod.length + 1) rest = rest.slice(mod.length + 1);
    return rest;
  }

  const MODS = ["ctrl", "alt", "meta", "shift"];
  const NAMES = { ArrowLeft: "\u2190", ArrowRight: "\u2192", ArrowUp: "\u2191", ArrowDown: "\u2193" };

  /** "shift+s" -> "Shift+S". `words` are the names of the keys on the reader's keyboard: { space, ctrl, shift }. */
  function label(key, words) {
    let rest = String(key || "");
    const parts = [];
    for (const mod of MODS) {
      if (rest.startsWith(mod + "+") && rest.length > mod.length + 1) {
        parts.push(words[mod] || { alt: "Alt", meta: "Meta" }[mod]);
        rest = rest.slice(mod.length + 1);
      }
    }
    if (rest === " ") rest = words.space;
    else if (rest.length === 1 && rest.toUpperCase().length === 1) rest = rest.toUpperCase();
    parts.push(NAMES[rest] || rest);
    return parts.join("+");
  }

  return { read, record, canRecord, bare, label };
})();
