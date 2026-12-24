// Interface language, identical in every add-on that has one.
//
// Every visible text lives in _locales/<language>/messages.json. Firefox picks
// the language and falls back to English, message by message. The English text
// also stays in the HTML, so a page is never empty and is easy to read here;
// tools/check_locales.py keeps the two the same.
//
//   <span data-i18n="key">English</span>    the text of an element without children
//   data-i18n-title, data-i18n-aria-label, data-i18n-placeholder    its attributes
//   t("key", a, b)         $1 and $2 in the message become a and b
//   plural("key", n, a)    the message key_one, key_few, key_many or key_other, whichever n needs
//   around("key", node)    the message as [text, node, text], with the node where $1 stands

const ATTRIBUTES = ["title", "aria-label", "placeholder"];

/** The language the texts are in: "en", "de", "pt-BR", ... */
export const lang = browser.i18n.getMessage("lang") || "en";

// How numbers and dates are written: as in the reader's own region, when Tempo
// speaks their language (en-GB, es-MX), and else as in the language of the texts.
const ui = browser.i18n.getUILanguage();
export const locale = ui.split("-")[0] === lang.split("-")[0] ? ui : lang;

export function t(key, ...subs) {
  return browser.i18n.getMessage(key, subs.map(String)) || key;
}

export function plural(key, n, ...subs) {
  const args = (subs.length ? subs : [formatNumber(n)]).map(String);
  const form = new Intl.PluralRules(lang).select(n);
  return browser.i18n.getMessage(`${key}_${form}`, args) || t(`${key}_other`, ...args);
}

export function around(key, node) {
  const [before, after = ""] = t(key, "\uE000").split("\uE000");
  return [before, node, after];
}

export function formatNumber(n, digits = 2) {
  return new Intl.NumberFormat(locale, { maximumFractionDigits: digits, useGrouping: false }).format(n);
}

export function formatDate(date) {
  return new Date(date).toLocaleDateString(locale);
}

/** A length of time in seconds: "27h 46m", "12m", "40s". */
export function formatDuration(seconds) {
  // (Not Intl.DurationFormat: it writes "27h, 46 Min." in German and "27 h i 46 min" in Polish.)
  const unit = (n, name) => new Intl.NumberFormat(locale, { style: "unit", unit: name, unitDisplay: lang === "en" ? "narrow" : "short", useGrouping: false }).format(n);
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return unit(s, "second");
  const m = Math.floor(s / 60);
  if (m < 60) return unit(m, "minute");
  return [unit(Math.floor(m / 60), "hour"), m % 60 && unit(m % 60, "minute")].filter(Boolean).join(lang.startsWith("zh") ? "" : " ");
}

/** Put the texts of the reader's language into a page. */
export function localize(root = document) {
  document.documentElement.lang = locale;
  for (const el of root.querySelectorAll("[data-i18n]")) el.textContent = t(el.dataset.i18n);
  for (const name of ATTRIBUTES) {
    for (const el of root.querySelectorAll(`[data-i18n-${name}]`)) el.setAttribute(name, t(el.getAttribute(`data-i18n-${name}`)));
  }
}
