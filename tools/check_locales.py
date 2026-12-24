#!/usr/bin/env python3
"""Check the interface texts in src/_locales against the code and against each other.

usage: python tools/check_locales.py [--write-html]

Finds: a text the code uses that no file has, a text nothing uses, a language that misses one
or has one too many, a $1 that got lost, English left standing in the HTML that differs from the
English file (--write-html puts the file's text there), a missing plural form, a text left in
English, two names that Firefox takes for one, and long dashes. No packages needed. The same file works in every add-on built on
shared/i18n.js: texts looked up by a name the code puts together are listed in DYNAMIC.
"""
import json
import re
import sys
from html import escape, unescape
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / "src"
LOCALES = SRC / "_locales"

# Names put together in the code: t("action_" + action), browser.i18n.getMessage("shared_what_" + ...)
DYNAMIC = [r"action_\w+", r"import_\w+", r"level_\w+", r"shared_what_\w+"]
# The forms each language needs for whole numbers (Intl.PluralRules), besides _other.
PLURALS = {"en": ["one"], "de": ["one"], "es": ["one"], "fr": ["one"], "it": ["one"], "pt_BR": ["one"],
           "pl": ["one", "few", "many"], "ru": ["one", "few", "many"], "ja": [], "zh_CN": []}
# Texts that are rightly the same as in English.
SAME = {"comma", "keyCtrl", "keyShift"}

problems = []


def say(where, what):
    problems.append(f"{where}: {what}")


def load(folder):
    try:
        raw = json.loads((folder / "messages.json").read_text(encoding="utf-8"), object_pairs_hook=unique)
    except ValueError as e:
        say(folder.name, f"not valid: {e}")
        return {}
    return {k: v["message"] for k, v in raw.items()}


def unique(pairs):
    keys = [k for k, _ in pairs]
    for k in set(keys):
        if keys.count(k) > 1:
            raise ValueError(f"{k} is there twice")
        if any(k != other and k.lower() == other.lower() for other in keys):
            raise ValueError(f"{k}: Firefox does not tell capitals in names apart, and another name differs only in them")
    return dict(pairs)


def stem(key):
    return re.sub(r"_(one|few|many|other)$", "", key)


def subs(text):
    return sorted(set(re.findall(r"\$\d", text)))


english = load(LOCALES / "en")
stems = {stem(k) for k in english}

# ---- what the code asks for
used = set()
for p in sorted(SRC.rglob("*")):
    if p.suffix not in (".js", ".html", ".json") or "_locales" in p.parts:
        continue
    code = p.read_text(encoding="utf-8")
    if p.suffix == ".js":  # comments may show how to look up a text
        code = re.sub(r"(^|\s)//.*$", r"\1", re.sub(r"/\*.*?\*/", "", code, flags=re.S), flags=re.M)
    names = re.findall(r'data-i18n(?:-[a-z-]+)?="([\w]+)"', code) + re.findall(r"__MSG_(\w+)__", code)
    if p.suffix == ".js":
        # Any string that is the name of a text counts as a use, so that names kept in tables are seen too.
        names += [n for n in re.findall(r'["\'`](\w+)["\'`]', code) if n in english or n in stems]
        for call in re.findall(r'\b(?:t|plural|around|text|getMessage)\("(\w+)"', code):
            if call not in english and call not in stems and not call.endswith("_"):
                say(p.relative_to(SRC).as_posix(), f'asks for "{call}", which the English file does not have')
    else:
        for n in names:
            if n not in english:
                say(p.relative_to(SRC).as_posix(), f'asks for "{n}", which the English file does not have')
    used.update(names)

for k in english:
    if k == "lang" or k in used or stem(k) in used or any(re.fullmatch(d, k) for d in DYNAMIC):
        continue
    say("en", f'"{k}" is not used anywhere')

# ---- the English that stands in the HTML
TEXT = re.compile(r'(<(?P<tag>\w+)\b[^>]*\bdata-i18n="(?P<key>\w+)"[^>]*>)(?P<text>[^<]*)(</(?P=tag)>)')
write = "--write-html" in sys.argv
for p in sorted(SRC.rglob("*.html")):
    html = p.read_text(encoding="utf-8")
    fixed = TEXT.sub(lambda m: m[1] + escape(english.get(m["key"], m["text"]), quote=False) + m[5], html)
    for name in ("title", "aria-label", "placeholder"):
        def attr(m, name=name):
            want = escape(english.get(m[2], ""))
            return re.sub(rf'(?<![\w-]){name}="[^"]*"', f'{name}="{want}"'.replace("&#x27;", "'"), m[0])
        fixed = re.sub(rf'<[^>]*\b(data-i18n-{name})="(\w+)"[^>]*>', attr, fixed)
    if fixed != html:
        if write:
            p.write_text(fixed, encoding="utf-8", newline="\n")
            print(f"{p.relative_to(ROOT)}: put in line with the English file")
        else:
            for a, b in zip(html.splitlines(), fixed.splitlines()):
                if a != b:
                    say(p.name, f"differs from the English file: {unescape(a.strip())[:150]}")
    for m in re.finditer(r'<(\w+)\b[^>]*\bdata-i18n="(\w+)"[^>]*>(?=[^<]*<(?!/\1>))', html):
        say(p.name, f'"{m[2]}" is on an element with children: its text would replace them')

# ---- the other languages
for folder in sorted(p for p in LOCALES.iterdir() if p.is_dir()):
    name = folder.name
    texts = english if name == "en" else load(folder)
    if name not in PLURALS:
        say(name, "add it to PLURALS")
    if texts.get("lang", "").replace("-", "_") != name:
        say(name, f'"lang" says {texts.get("lang")}')
    want = set()
    for k in english:
        if stem(k) != k and f"{stem(k)}_other" in english:
            want.update(f"{stem(k)}_{form}" for form in [*PLURALS.get(name, []), "other"])
        else:
            want.add(k)
    for k in sorted(want - set(texts)):
        say(name, f'"{k}" is missing')
    for k in sorted(set(texts) - want):
        say(name, f'"{k}" is one too many')
    for k, text in texts.items():
        source = english.get(k) or english.get(f"{stem(k)}_other") or ""
        if subs(text) != subs(source) and not (k.endswith("_one") and set(subs(text)) <= set(subs(source))):
            say(name, f'"{k}" has {subs(text) or "no numbers"}, English has {subs(source)}')
        if re.search("[\u2013\u2014]", text):
            say(name, f'"{k}" has a long dash')
        if text != text.strip() and k != "comma":
            say(name, f'"{k}" begins or ends with a space')
        if not text.strip():
            say(name, f'"{k}" is empty')
        if name != "en" and text == source and re.search(r"[a-z]{3}", re.sub(r"Tempo|Ko-fi|Firefox", "", text)) and k not in SAME:
            print(f"  note  {name}: \"{k}\" is the same as in English: {text}")

for line in problems:
    print("  " + line)
langs = len([p for p in LOCALES.iterdir() if p.is_dir()])
print(f"{len(english)} texts in {langs} languages, {len(problems)} problem{'' if len(problems) == 1 else 's'}")
sys.exit(1 if problems else 0)
