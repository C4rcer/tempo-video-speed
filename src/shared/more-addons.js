// The portfolio's other free add-ons, for the "More free add-ons" card and the
// "Rate on Firefox Add-ons" link in each add-on's settings page. This file is
// identical in every add-on; the current one is found by its gecko id.
//
// `live` means the listing is public on AMO. A listing still in review answers
// "not found" to visitors, so it stays hidden until a later version flips it
// on. The author page link shows newly approved add-ons in the meantime.
// `android` false hides desktop-only add-ons on Firefox for Android.
// `what` is the English text; an add-on with _locales shows its message shared_what_<key> instead.

export const AMO_ADDON = "https://addons.mozilla.org/firefox/addon/";
export const AUTHOR_URL = "https://addons.mozilla.org/firefox/user/20013808/";

export const ADDONS = [
  { id: "tempo-video-speed@c4rcer", slug: "tempo-video-speed-controller", name: "Tempo",
    key: "tempo", what: "Speed up or slow down any video, with shortcuts and per-site memory", android: true, live: true },
  { id: "forte-volume-booster@c4rcer", slug: "forte-volume-booster-equalizer", name: "Forte",
    key: "forte", what: "Make any site louder, up to 600%, with a 10-band equalizer", android: true, live: true },
  { id: "youtube-blocker@c4rcer", slug: "youtube-twitch-enhancer", name: "YouTube/Twitch Enhancer",
    key: "enhancer", what: "Block channels, remove Shorts, chat overlay and more for YouTube and Twitch", android: true, live: true },
  { id: "prune-bookmark-cleaner@c4rcer", slug: "prune-bookmark-cleaner", name: "Prune",
    key: "prune", what: "Find dead links and duplicate bookmarks, and clean up with undo", android: false, live: true },
  { id: "pipette-color-picker@c4rcer", slug: "pipette-color-picker", name: "Pipette",
    key: "pipette", what: "Pick any color on a page and copy it as HEX, RGB or HSL", android: false, live: true },
  { id: "excerpt-markdown-clipper@c4rcer", slug: "excerpt-markdown-web-clipper", name: "Excerpt",
    key: "excerpt", what: "Clip an article or a selection to clean Markdown", android: true, live: true },
  { id: "heron-website-change-monitor@c4rcer", slug: "heron-website-change-monitor", name: "Heron",
    key: "heron", what: "Get told when a web page, or one part of it, changes", android: true, live: true },
  { id: "dustpan-cookie-cleaner@c4rcer", slug: "dustpan-cookie-cleaner", name: "Dustpan",
    key: "dustpan", what: "Delete a site's cookies after you close its last tab, except the sites you keep", android: true, live: true },
  { id: "talent-ledger@spikespegal", slug: "talent-ledger", name: "TalentLedger",
    key: "talentledger", what: "Track candidates, notes and follow-ups for recruiting, privately, beside LinkedIn", android: false, live: true },
  { id: "quire-epub-reader@c4rcer", slug: "quire-epub-reader", name: "Quire",
    key: "quire", what: "Read EPUB books in Firefox, offline, with your library and your place kept", android: true, live: false },
];

export function amoUrl(addon) {
  return AMO_ADDON + addon.slug + "/";
}

/** Which add-ons to recommend from the one with `selfId`, on platform `os`. */
export function moreAddons(selfId, os, list = ADDONS) {
  return list.filter((a) => a.live && a.id !== selfId && (os !== "android" || a.android));
}

function link(href, className) {
  const a = document.createElement("a");
  a.href = href;
  a.target = "_blank";
  a.rel = "noopener";
  if (className) a.className = className;
  return a;
}

/**
 * Fill the list in `container` (its [data-more-list] element) and point every
 * [data-rate] link at this add-on's AMO page. Built with DOM calls only.
 */
export async function renderMoreAddons(container, root = document) {
  const selfId = browser.runtime.id;
  let os = "";
  try {
    os = (await browser.runtime.getPlatformInfo()).os;
  } catch {
    // Unknown platform: show the full list.
  }
  const self = ADDONS.find((a) => a.id === selfId);
  for (const rate of root.querySelectorAll("[data-rate]")) {
    if (!self) {
      rate.hidden = true;
      continue;
    }
    rate.href = amoUrl(self);
    rate.target = "_blank";
    rate.rel = "noopener";
  }
  if (!container) return;
  const list = container.querySelector("[data-more-list]");
  const items = moreAddons(selfId, os).map((addon) => {
    const li = document.createElement("li");
    li.className = "more-item";
    const a = link(amoUrl(addon));
    const name = document.createElement("span");
    name.className = "more-name";
    name.textContent = addon.name;
    const what = document.createElement("span");
    what.className = "more-what";
    what.textContent = browser.i18n.getMessage("shared_what_" + addon.key) || addon.what;
    a.append(name, what);
    li.append(a);
    return li;
  });
  if (list) {
    list.replaceChildren(...items);
    list.hidden = items.length === 0;
  }
  const all = container.querySelector("[data-more-all]");
  if (all) {
    all.href = AUTHOR_URL;
    all.target = "_blank";
    all.rel = "noopener";
  }
}
