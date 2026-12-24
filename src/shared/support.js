// Shared support helpers, identical in every add-on built from the template.
// Rules we hold ourselves to (and that keep AMO reviewers happy):
//   * Donations and ratings unlock nothing. Every feature is free for everyone.
//   * Asks live only in our own UI (popup / options), never in web pages,
//     never as a new tab on install or update, never as a notification.
//   * The milestone card shows at most once per milestone and has a
//     permanent "don't show again".
//   * The first card a user ever gets asks for a rating on Firefox Add-ons:
//     it costs them nothing, and ratings are what let other people find the
//     add-on. Every later card asks for a tip. Nobody is asked to rate twice.

import { ADDONS, amoUrl } from "./more-addons.js";

export const KOFI_URL = "https://ko-fi.com/carcer7378";

const NUDGE_KEY = "supportNudge";

// The reader's language where the add-on has _locales, and else the English given here.
const say = (key, english, sub = "") => browser.i18n.getMessage(key, sub) || english.replace("$1", sub);
const FREE = () => say("shared_free", "It's free, with no ads and no tracking.");
const ASKS = {
  rate: () => say("shared_askRate", "If it's useful to you, a rating on Firefox Add-ons helps other people find it."),
  tip: () => say("shared_askTip", "If that's worth a coffee, tips keep it maintained."),
};

// Firefox for Android loads a target=_blank link from an add-on's popup inside the popup
// itself, and Back then closes the page and the popup together. There the link opens as a
// normal tab and the popup closes. Everywhere else (desktop, a page in a tab) the link
// behaves as it always did.
function inAndroidPopup() {
  try {
    return /Android/i.test(navigator.userAgent)
      && browser.extension.getViews({ type: "popup" }).includes(window);
  } catch {
    return false;
  }
}

function openAsTab(e) {
  if (!inAndroidPopup()) return;
  e.preventDefault();
  browser.tabs.create({ url: e.currentTarget.href }).then(() => window.close(), () => {});
}

/** Wire every element with [data-support] to open Ko-fi in a new tab. */
export function wireSupportLinks(root = document) {
  for (const a of root.querySelectorAll("[data-support]")) {
    a.href = KOFI_URL;
    a.target = "_blank";
    a.rel = "noopener";
    a.addEventListener("click", openAsTab);
  }
}

function pill(className, symbolClass, symbol, label) {
  const a = document.createElement("a");
  a.className = className;
  const s = document.createElement("span");
  s.className = symbolClass;
  s.setAttribute("aria-hidden", "true");
  s.textContent = symbol;
  a.append(s, " " + label);
  return a;
}

function linkButton(text) {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "link-btn";
  b.textContent = text;
  return b;
}

/**
 * Show a one-off thank-you card when `value` has crossed a milestone the user
 * has not seen yet. `fact(milestone)` returns one sentence saying what the
 * add-on has done for them ("You've picked 50 colors with Pipette."); the card
 * adds the rest. Returns true if a card was shown.
 */
export async function maybeShowMilestone(container, value, milestones, fact) {
  if (!container) return false;
  let state = { seen: [], optOut: false, rateAsked: false };
  try {
    const got = await browser.storage.local.get(NUDGE_KEY);
    state = { ...state, ...(got[NUDGE_KEY] || {}) };
  } catch {
    return false;
  }
  if (state.optOut) return false;
  const reached = milestones.filter((m) => value >= m && !state.seen.includes(m));
  if (!reached.length) return false;
  const milestone = reached[reached.length - 1];
  // Without a listing to point at (an add-on not in the shared list yet) there is nothing to rate.
  const self = ADDONS.find((a) => a.id === browser.runtime.id);
  const ask = !state.rateAsked && self ? "rate" : "tip";

  container.replaceChildren();
  container.hidden = false;
  container.className = "support-card";

  const msg = document.createElement("p");
  // Japanese and Chinese put no space between sentences.
  msg.textContent = [fact(milestone), FREE(), ASKS[ask]()].reduce((a, b) => a + (/[\u3002\uff01]$/.test(a) ? "" : " ") + b);
  const row = document.createElement("div");
  row.className = "support-card-row";

  let action;
  if (ask === "rate") {
    action = pill("support-pill rate", "star", "★", say("shared_rate", "Rate $1", self.name));
    action.setAttribute("data-rate-ask", "");
    action.href = amoUrl(self);
    action.target = "_blank";
    action.rel = "noopener";
    action.addEventListener("click", openAsTab);
  } else {
    action = pill("support-pill", "heart", "♥", say("shared_coffee", "Buy me a coffee"));
    action.setAttribute("data-support", "");
  }
  const later = linkButton(say("shared_notNow", "Not now"));
  const never = linkButton(say("shared_never", "Don't ask again"));

  row.append(action, later, never);
  container.append(msg, row);
  wireSupportLinks(container);

  const close = async (optOut) => {
    // Mark every reached milestone as seen so we never stack prompts.
    const seen = Array.from(new Set([...state.seen, ...reached]));
    const rateAsked = state.rateAsked || ask === "rate";
    await browser.storage.local.set({ [NUDGE_KEY]: { seen, optOut, rateAsked } });
    container.hidden = true;
  };
  action.addEventListener("click", () => close(false));
  later.addEventListener("click", () => close(false));
  never.addEventListener("click", () => close(true));
  return true;
}
