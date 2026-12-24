"""How Tempo behaves on all sorts of pages, in a real Firefox (e2e_firefox.py covers its own parts one by one).

  python tools/release.py build
  python tests/e2e_pages.py [--headed] [part ...]

Each part starts a Firefox of its own with the built zip: speeds, youtube, keys, frames, life, places, wheel, private,
always_private, update, settings, silence, languages.
"""
import json
import shutil
import sys
import tempfile
import time
from pathlib import Path

from selenium.webdriver.common.action_chains import ActionChains
from selenium.webdriver.common.by import By
from selenium.webdriver.common.keys import Keys

from e2e_firefox import pattern_wav
from rig import HOST, OTHER, PORT, Rig, wait

HERE = Path(__file__).resolve().parent
results = []


def check(name, ok, detail=""):
    results.append((name, bool(ok)))
    print(("PASS " if ok else "FAIL ") + name + (f"  [{detail}]" if detail != "" else ""), flush=True)


HEAD = ('<!doctype html><html lang="en"><meta charset="utf-8"><title>page</title><style>body { margin: 0; font: 15px sans-serif } '
        'video { width: 640px; height: 360px; display: block; background: #222 }</style><h1 id="title">A page</h1>')
VIDEO = '<video id="main" src="/tone.wav"></video>'
LOOP = '<video id="hero" src="/tone.wav" muted loop></video>'

PAGES = {
    "/one.html": HEAD + VIDEO + '<button id="plain" class="btn btn-default px-1 fa-2x">Show comments</button> <button id="menu">1.25x</button> '
        '<select id="list"><option>Normal<option value="1.75">1.75<option value="2">2</select>',
    "/two.html": HEAD + VIDEO + LOOP,
    "/stepper.html": HEAD + VIDEO + '<div><button id="less">-</button> <span id="now"></span> <button id="more">+</button></div>'
                     "<script>const v = document.getElementById('main'); const show = () => { document.getElementById('now').textContent = v.playbackRate.toFixed(1) + 'x'; }; v.onratechange = show; show(); "
                     "for (const [id, by] of [['less', -1], ['more', 1]]) document.getElementById(id).onclick = () => { v.playbackRate = Math.round(v.playbackRate * 10 + by) / 10; };</script>",
    # A small bar of a player's own controls, one of which shows the speed.
    "/bar.html": HEAD + VIDEO + '<div class="bar" style="height: 40px"><button id="play">Play</button> <span>0:10 / 1:00</span> <button id="shown">1x</button></div>'
                 "<script>document.getElementById('play').onclick = () => { const v = document.getElementById('main'); if (v.paused) { v.play(); v.playbackRate = 1; } else v.pause(); };</script>",
    # A page with a speed of its own: it asks for 0.5 whenever its player starts something.
    "/own.html": HEAD + VIDEO + "<script>const v = document.getElementById('main'); for (const t of ['loadedmetadata', 'play']) v.addEventListener(t, () => { v.playbackRate = 0.5; });</script>",
    "/fields.html": HEAD + VIDEO + '<input type="range" id="range" value="50"> <input type="checkbox" id="tick"> <input type="button" id="push" value="b"> <input id="text">'
        '<div id="closed"></div><script>const r = document.getElementById("closed").attachShadow({ mode: "closed" }); window.inner = document.createElement("input"); r.append(inner);</script>',
    # The methods and the menu of YouTube's player, as far as Tempo uses them (tried on youtube.com, 2026-12-24).
    **{path: HEAD + '<div id="movie_player">' + VIDEO + '<button id="two" class="ytp-variable-speed-panel-preset-button"><span>2.0</span></button></div>'
       """<script>const p = document.getElementById('movie_player'), v = document.getElementById('main'); let own = 1; window.sets = 0;
         Object.assign(p, { getPlaybackRate: () => own, getAvailablePlaybackRates: () => [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2], getVideoData: () => ({ isLive: %s, video_id: 'aaaaaaaaaaa' }),
           setPlaybackRate: (r) => { r = Math.round(Math.min(2, Math.max(0.25, r)) * 20) / 20; if (r === own) return; own = r; sets += 1; v.playbackRate = r; } });
         document.getElementById('two').onclick = () => p.setPlaybackRate(2);
         let t, before; v.onpointerdown = () => { t = setTimeout(() => { before = own; p.setPlaybackRate(2); }, 500); }; v.onpointerup = () => { clearTimeout(t); if (before) p.setPlaybackRate(before); before = 0; };
       </script>""" % live for path, live in (("/player.html", "false"), ("/embed/videoseries", "true"))},
    # Shown by another add-on in Firefox's sidebar; it tells the server how it is doing.
    "/side.html": HEAD + '<style>video { width: 300px; height: 170px }</style>' + VIDEO + "<script>const v = document.getElementById('main'); v.loop = true; v.play(); "
                  "setTimeout(() => fetch('/heard?' + document.querySelectorAll('[data-tempo-overlay]').length + ' ' + v.playbackRate), 3000);</script>",
    "/design.html": HEAD + VIDEO + '<iframe id="editor" src="/editor.html" style="width: 400px; height: 100px"></iframe>',
    "/editor.html": "<!doctype html><title>e</title><body>text<script>document.designMode = 'on'</script>",
    "/embeds.html": HEAD + '<iframe id="f1" src="/one.html" style="width: 660px; height: 460px"></iframe><iframe id="f2" src="/one.html" style="width: 660px; height: 460px"></iframe>',
    "/blank.html": HEAD + '<iframe id="srcdoc" srcdoc=\'<body style="margin:0">' + VIDEO.replace('"', "&quot;").replace("<video", '<video style="width:320px;height:180px;display:block"') + "'></iframe>"
        '<iframe id="blank" style="width: 340px; height: 200px"></iframe><script>addEventListener("load", () => { const d = document.getElementById("blank").contentDocument; const v = d.createElement("video"); '
        'v.id = "main"; v.src = "/tone.wav"; v.style.cssText = "width: 320px; height: 180px; display: block"; d.body.append(v); });</script>',
    # Mail with its own one-letter shortcuts, and an ad in a frame of another site: a silent film that never ends.
    "/mail.html": HEAD + f'<p>Mail</p><iframe src="http://{OTHER}:{PORT}/ad.html" style="width: 660px; height: 400px"></iframe>'
        "<script>window.got = []; document.addEventListener('keydown', (e) => got.push(e.key));</script>",
    "/ad.html": HEAD + LOOP + "<script>document.getElementById('hero').play();</script>",
    # A page whose own menu steers a player in a frame of another site.
    "/steer.html": HEAD + f'<iframe id="embed" src="http://{OTHER}:{PORT}/steered.html" style="width: 660px; height: 460px"></iframe>'
        '<button id="menu">1.25x</button><button id="plain">Show comments</button>'
        "<script>for (const b of document.querySelectorAll('button')) b.onclick = () => document.getElementById('embed').contentWindow.postMessage(b.id === 'menu' ? 1.25 : 1, '*');</script>",
    "/steered.html": HEAD + VIDEO + "<script>const v = document.getElementById('main'); v.loop = true; v.play(); addEventListener('message', (e) => { v.playbackRate = e.data; });</script>",
    # Players that come without anything an observer would report.
    "/hidden.html": HEAD + '<late-player id="late"></late-player><div id="plainHost"></div><script>window.make = (host) => { const r = host.attachShadow({ mode: "open" }); '
        'r.innerHTML = \'<video src="/tone.wav" style="width: 320px; height: 180px; display: block"></video>\'; const v = r.querySelector("video"); v.loop = true; v.play(); return v; };</script>',
    # A box that takes up no room of its own: the <slot> Mux Player and its family put their video in, and "display: contents".
    "/slot.html": HEAD + '<style>video { width: 320px; height: 180px }</style><mux-like id="mux"></mux-like><div style="display: contents">' + VIDEO + "</div><script>customElements.define('mux-like', class extends HTMLElement { "
        """constructor() { super(); this.attachShadow({ mode: 'open' }).innerHTML = '<style>video { width: 320px; height: 180px; display: block }</style><slot name="media"><video src="/tone.wav"></video></slot>'; } });</script>""",
    "/absolute.html": HEAD + '<section style="position: relative; width: 640px; height: 360px"><div style="overflow: hidden"><video id="main" src="/tone.wav" style="position: absolute; inset: 0"></video></div></section>',
    "/fades.html": HEAD + '<div id="box" style="opacity: 0; transition: opacity .3s">' + VIDEO + "</div><script>document.getElementById('main').oncanplay = () => { document.getElementById('box').style.opacity = 1; };</script>",
    "/later.html": HEAD + '<div id="box" style="opacity: 0">' + VIDEO + "</div>",
    # A page made on a server, which React takes over some time after it has loaded: its mark is on each element by then.
    "/react.html": HEAD + '<div id="box"><video id="main" src="/tone.wav" autoplay muted loop></video></div><script>window.seen = null; addEventListener("load", () => setTimeout(() => { '
        "seen = document.querySelectorAll('[data-tempo-overlay]').length; for (const i of ['main', 'box']) document.getElementById(i).__reactFiber$k3j = {}; }, 900));</script>",
    # Style sheets that space out whatever follows another element, as Tailwind's space-y does.
    "/spaced.html": HEAD + '<style>.stack > * + * { margin-top: 40px }</style><div class="stack">' + VIDEO + "<p>text</p></div><script>window.top0 = document.getElementById('main').getBoundingClientRect().top;</script>",
    "/many.html": HEAD + '<style>video { width: 200px; height: 120px; display: inline-block }</style>' + "".join(f'<video id="{"main" if i == 0 else f"v{i}"}" src="/tone.wav" preload="none"></video>' for i in range(50)),
    "/shift.html": HEAD + '<div id="above"></div><p>text</p>' + VIDEO,
    "/scroller.html": HEAD + '<div id="box" style="height: 500px; overflow: auto; border: 4px solid #999"><div style="height: 300px">above</div>' + VIDEO + '<div style="height: 1500px">below</div></div>',
    "/table.html": HEAD + '<table style="margin: 50px 0 0 80px"><tr><td>side<td>' + VIDEO + "</table>",
    "/centred.html": HEAD + '<div style="position: relative; width: 900px; height: 500px"><video id="main" src="/tone.wav" style="position: absolute; left: 50%; top: 50%; transform: translate(-50%, -50%)"></video></div>',
    "/rtl.html": HEAD.replace("<html ", '<html dir="rtl" ') + VIDEO,
    "/layer.html": HEAD + '<div id="player" style="position: relative; width: 640px"><div style="position: relative; z-index: 1">' + VIDEO + "</div></div>",
    "/modal.html": HEAD + '<div id="modal" style="opacity: 0; pointer-events: none; position: fixed; top: 100px">' + VIDEO + "</div>",
    "/editing.html": HEAD + '<div id="text" contenteditable><p>My article</p>' + VIDEO + "</div>",
    "/call.html": HEAD + '<video id="main" autoplay></video><script>const c = document.createElement("canvas"); c.getContext("2d").fillRect(0, 0, 9, 9); document.getElementById("main").srcObject = c.captureStream(5); '
        "window.got = []; document.addEventListener('keydown', (e) => got.push(e.key));</script>",
    "/scroll.html": HEAD + VIDEO + '<div style="height: 3000px">long page</div>',
    "/slow.html": HEAD + VIDEO + "<script>window.log = []; const v = document.getElementById('main'); const seen = () => { log.push([document.readyState, document.querySelectorAll('[data-tempo-overlay]').length]); }; "
        "new MutationObserver(seen).observe(document.documentElement, { childList: true, subtree: true }); addEventListener('load', () => { window.loadedWith = document.querySelectorAll('[data-tempo-overlay]').length; });</script>"
        '<script async src="/wait"></script>',
    "/wait": lambda: time.sleep(2) or "",
    # Sound 0-1 s, silence 1-3 s, sound 3-4 s, a short pause, sound 4.3-5.1 s, silence 5.1-8.1 s, sound 8.1-10.1 s,
    # silence 10.1-30.1 s, sound to the end at 32.1 s. (See e2e_firefox.py, which has most checks of skip silence.)
    "/talk.wav": pattern_wav(),
    # The same after 8 seconds with no sound in them at all, not even noise.
    "/late.wav": (lambda talk: talk[:40] + (len(talk) - 44 + 8 * 32000).to_bytes(4, "little") + bytes(8 * 32000) + talk[44:])(pattern_wav()),
    **{f"/{name}.html": HEAD + f'<video id="main" src="/{name}.wav"></video><button id="menu">1.5x</button>'
       "<script>window.samples = []; const v = document.getElementById('main'); setInterval(() => { if (!v.paused) samples.push([v.currentTime, v.playbackRate]); }, 10); "
       "document.getElementById('menu').onclick = () => { v.playbackRate = 1.5; };</script>" for name in ("talk", "late")},
}


def speeds(r):
    """Whose speed is it: the user's, or the page's?"""
    saved = lambda: (r.stored("sites") or {}).get(HOST)  # noqa: E731
    page_sets = lambda rate, i="main": r.js("const [i, x] = arguments; setTimeout(() => { document.getElementById(i).playbackRate = x; }, 10);", i, rate)  # noqa: E731
    r.go("/one.html")
    r.focus()
    r.keys("ddddd")
    check("five times faster: 1.5x, remembered for the site", r.plays_at(1.5) and wait(lambda: saved() == 1.5, 3) is True, (r.rate(), saved()))
    time.sleep(5)
    page_sets(1)
    time.sleep(0.8)
    check("a page that goes back to 1x by itself, long after it loaded: undone, and the speed stays remembered",
          r.plays_at(1.5) and saved() == 1.5, (r.rate(), saved()))
    r.js("document.getElementById('plain').onclick = () => { document.getElementById('main').playbackRate = 1; }")
    for _ in range(2):
        r.click("plain")
        time.sleep(0.6)
    check("after that, a click on something else does not make it a choice", r.plays_at(1.5) and saved() == 1.5, (r.rate(), saved()))
    r.go("/one.html")
    time.sleep(3)
    r.js("document.getElementById('plain').onclick = () => { document.getElementById('main').playbackRate = 1; }")
    r.click("plain")
    time.sleep(0.6)
    check("back to 1x after a click on something that says nothing about speed: undone", r.plays_at(1.5) and saved() == 1.5, (r.rate(), saved()))
    r.click("plain")
    time.sleep(0.6)
    check("asked for once more by the same button it is a choice: 1x", r.plays_at(1) and wait(lambda: saved() is None, 2) is True, (r.rate(), saved()))

    r.js("""const v = document.getElementById('main'); document.getElementById('menu').onclick = () => { v.playbackRate = 1.25; };
            document.getElementById('list').onchange = (e) => { v.playbackRate = Number(e.target.value) || 1; };
            document.addEventListener('keydown', (e) => { if (e.key === 'k') v.playbackRate = 2.25; });""")
    r.click("menu")
    check("a speed picked in the site's own menu is taken over and remembered", r.plays_at(1.25) and wait(lambda: saved() == 1.25, 3) is True, (r.rate(), saved()))
    time.sleep(0.6)
    r.js("document.getElementById('list').focus()")
    ActionChains(r.d).send_keys("2").perform()
    check("and one from a list, by keyboard", r.plays_at(2) and wait(lambda: saved() == 2, 3) is True, (r.rate(), saved()))
    time.sleep(0.6)
    r.focus()
    r.keys("k")
    check("and one set by a key of the site's own", r.plays_at(2.25) and wait(lambda: saved() == 2.25, 3) is True, (r.rate(), saved()))

    # The site plays at 2x while the mouse is held down on the video (as YouTube does), and goes back to 1x after that.
    r.pick(1.5)
    r.js("""const v = document.getElementById('main'); let t; v.onpointerdown = () => { t = setTimeout(() => { v.playbackRate = 2; }, 450); };
            v.onpointerup = () => { clearTimeout(t); if (v.playbackRate === 2) v.playbackRate = 1; }; window.during = [];
            v.addEventListener('ratechange', () => during.push(v.playbackRate));""")
    r.mouse(300, 200, "down", 1.2, "up")
    time.sleep(1.0)
    seen = r.js("return window.during")
    check("the site's own press-and-hold is left alone while it lasts, and Tempo's speed comes back after it",
          seen[:1] == [2] and r.plays_at(1.5) and saved() == 1.5, (seen, r.rate(), saved()))

    # Players that stop at 0 while they wait for data (Shaka Player, dash.js).
    r.js("window.during.length = 0; document.getElementById('main').playbackRate = 0;")
    time.sleep(1.0)
    parked = (r.rate(), len(r.js("return window.during")))
    page_sets(1)
    check("a player parked at 0 is not touched, nor is that remembered; when it goes on it plays at the chosen speed",
          parked == (0, 1) and r.plays_at(1.5) and saved() == 1.5, (parked, r.rate(), saved()))

    parks = "const v = document.getElementById('main'); window.before = v.playbackRate; v.playbackRate = 0;"
    goes_on = "document.getElementById('main').playbackRate = window.before;"
    seen = []
    for chosen in (1.5, None):
        if not chosen:
            r.forget_all()
            r.go("/one.html")
        r.focus()
        ActionChains(r.d).key_down("a").perform()
        held = r.plays_at(3)
        r.js(parks)
        time.sleep(0.3)
        ActionChains(r.d).key_up("a").perform()
        time.sleep(0.3)
        r.js(goes_on)
        time.sleep(0.6)
        seen.append((held, r.rate(), saved()))
    check("the hold key comes up while the player is parked: it doesn't go on at 3x", seen == [(True, 1.5, 1.5), (True, 1, None)], seen)
    r.go("/one.html")
    r.pick(1.5)
    r.js(parks + "document.getElementById('menu').onclick = () => { window.before = 1.25; };")
    r.click("menu")
    time.sleep(1.5)
    r.js(goes_on)
    check("a speed picked in the site's menu while the player is parked counts when it goes on", r.plays_at(1.25) and wait(lambda: saved() == 1.25, 3) is True, (r.rate(), saved()))
    r.go("/one.html")
    r.pick(1.5)

    r.js("window.during = []; const v = document.getElementById('main'); v.addEventListener('ratechange', () => { during.push(v.playbackRate); if (v.playbackRate > 2) v.playbackRate = 2; });")
    r.pick(2.5)
    time.sleep(1.2)
    check("a player that allows no more than 2x (Twitch) plays at 2.5x, without a fight", r.plays_at(2.5) and len(r.js("return window.during")) < 12, (r.rate(), r.js("return window.during")))
    r.set(blockedSites=[HOST])
    check("Tempo switched off there: back to 1x, not to the most it allows", r.plays_at(1), r.rate())
    r.set(blockedSites=[])

    # The site's doing, although the user does something at the same time.
    r.go("/one.html")
    r.pick(1.5)
    time.sleep(3)
    r.js("const v = document.getElementById('main'); v.onseeked = () => { v.playbackRate = 1; }; document.getElementById('plain').onclick = () => { v.currentTime += 5; };")
    for _ in range(3):
        r.click("plain")
        time.sleep(0.7)
    check("a site that goes back to 1x at every jump, three times in a row: undone each time", r.plays_at(1.5) and saved() == 1.5, (r.rate(), saved()))
    r.js("const v = document.getElementById('main'); v.onseeked = null; document.getElementById('plain').onclick = null; window.beat = setInterval(() => { v.playbackRate = 1; }, 1000);")
    time.sleep(2.5)
    for _ in range(4):
        r.click("plain")
        time.sleep(0.9)
    r.js("clearInterval(window.beat)")
    check("a site that does so every second, while the user clicks here and there: the same", r.plays_at(1.5) and saved() == 1.5, (r.rate(), saved()))
    r.go("/fields.html")
    time.sleep(3)
    r.js("const v = document.getElementById('main'); const t = document.getElementById('text'); t.oninput = () => { v.playbackRate = 1; }; t.focus();")
    ActionChains(r.d).send_keys("hello").perform()
    time.sleep(0.6)
    check("a site that does so while the user writes something: the same", r.js("return document.getElementById('text').value") == "hello" and r.plays_at(1.5) and saved() == 1.5,
          (r.js("return document.getElementById('text').value"), r.rate(), saved()))

    r.go("/bar.html")
    time.sleep(3)
    for _ in range(2):
        r.click("play")
        time.sleep(0.8)
    check("a site that does so with its Play button, in a bar that shows 1x as well: the same", r.js("return !document.getElementById('main').paused") and r.plays_at(1.5) and saved() == 1.5,
          (r.rate(), saved()))

    r.pick(1.2)
    r.go("/stepper.html")
    time.sleep(3)
    seen = []
    for step in ("less", "less", "less", "more"):
        r.click(step)
        time.sleep(0.5)
        seen.append(r.rate())
    check("a site's own buttons for slower and faster, which don't say what they are for, go through 1x as well", seen == [1.1, 1, 0.9, 1] and saved() is None, (seen, saved()))
    r.pick(1.5)

    # Firefox's own right-click menu has speeds too; the page's code has no part in it.
    r.go("/one.html")
    r.pick(1.5)
    ActionChains(r.d).context_click(r.d.find_element(By.ID, "main")).perform()
    time.sleep(0.5)
    r.chrome("document.getElementById('contentAreaContextMenu').hidePopup(); return true;")
    time.sleep(1.2)
    r.js("const v = document.getElementById('main'); v.src = '/tone.wav?next'; v.addEventListener('playing', () => { v.playbackRate = 1; }, { once: true }); v.play();")
    time.sleep(1.2)
    check("the next video starts after that menu was opened, and the site sets 1x for it: undone", r.plays_at(1.5) and saved() == 1.5, (r.rate(), saved()))
    ActionChains(r.d).context_click(r.d.find_element(By.ID, "main")).perform()
    time.sleep(0.5)
    r.chrome("document.getElementById('contentAreaContextMenu').hidePopup(); return true;")
    time.sleep(0.8)
    r.in_page("content.document.getElementById('main').playbackRate = 1.25; return 1;")
    check("a speed from Firefox's right-click menu is a choice", r.plays_at(1.25) and wait(lambda: saved() == 1.25, 3) is True, (r.rate(), saved()))

    r.set(lockSpeed=True)
    r.pick(1.5)
    time.sleep(0.6)
    r.js("document.getElementById('menu').onclick = () => { document.getElementById('main').playbackRate = 1.25; };")
    r.click("menu")
    time.sleep(0.6)
    check("with 'Lock speed' the site's menu is undone, as before", r.plays_at(1.5) and saved() == 1.5, (r.rate(), saved()))

    r.forget_all()
    r.go("/two.html", play=("main", "hero"))
    page_sets(0.5, "hero")
    time.sleep(0.8)
    check("a page that slows one of its videos by itself: the other plays on, and nothing is remembered",
          r.rate() == 1 and r.rate("hero") == 0.5 and saved() is None, (r.rate(), r.rate("hero"), saved()))
    r.pick(1.5)
    check("a chosen speed is for all of them", r.plays_at(1.5) and r.plays_at(1.5, "hero"), (r.rate(), r.rate("hero")))

    r.forget_all()
    r.go("/own.html")
    check("a page with a speed of its own keeps it until the user chooses one", r.plays_at(0.5) and saved() is None, (r.rate(), saved()))
    said = r.popup("rate", "mediaInfo")
    check("the popup shows it and says whose it is", said[0] == "0.5×" and "of its own" in said[1], said)
    r.focus()
    r.keys("d")
    check("faster steps on from there", r.plays_at(0.6) and wait(lambda: saved() == 0.6, 3) is True, (r.rate(), saved()))
    r.keys("r")
    wait(lambda: saved() == 1, 3)
    kept = saved()
    r.go("/own.html")
    check("1x chosen on such a page is remembered, though it is the usual speed", kept == 1 and r.plays_at(1), (kept, r.rate()))
    r.forget_all()
    r.go("/own.html")
    r.tab(f"popup/popup.html?tab={r_tab(r)}")
    time.sleep(0.9)
    r.js("[...document.querySelectorAll('#presets button')].find((b) => b.dataset.rate === '1').click()")
    time.sleep(0.5)
    r.back()
    kept = wait(saved, 3)
    r.go("/own.html")
    check("and so it is when it is picked in the popup", kept == 1 and r.plays_at(1), (kept, r.rate()))
    r.set(blockedSites=[HOST])
    check("switched off for the site, the page has its own speed back", r.plays_at(0.5), r.rate())


def youtube(r):
    """A stand-in for YouTube's player, which keeps a speed of its own."""
    saved = lambda: (r.stored("sites") or {}).get(HOST)  # noqa: E731
    own = lambda: r.js("return document.getElementById('movie_player').getPlaybackRate()")  # noqa: E731
    r.go("/player.html")
    time.sleep(2.5)
    r.pick(1.5)
    check("the player is told the speed, so its menu shows it and its keys step from it", r.plays_at(1.5) and own() == 1.5, (r.rate(), own()))
    r.pick(1.33)
    check("it takes steps of 0.05 only; the video itself plays at the exact speed", r.plays_at(1.33) and own() == 1.3, (r.rate(), own()))
    r.pick(1.5)
    r.mouse(300, 200, "down", 1.0)
    time.sleep(0.2)
    during = r.rate()
    r.mouse(300, 200, "up")
    time.sleep(0.8)
    check("2x while the mouse is held down, then the speed from before; the 2x is not remembered", during == 2 and r.plays_at(1.5) and saved() == 1.5 and own() == 1.5, (during, r.rate(), saved(), own()))
    r.pick(3)
    said = own()
    check("above the 2x it can do it is told a little less, and the video plays at 3x", r.plays_at(3) and said == 1.95, (r.rate(), said))
    r.mouse(300, 200, "down", 1.0, "up")
    time.sleep(0.8)
    check("also after its press-and-hold, which goes back to what it was told", r.plays_at(3) and saved() == 3, (r.rate(), saved()))
    r.set(blockedSites=[HOST])
    check("Tempo switched off: the player is back at its own 1x", r.plays_at(1) and own() == 1, (r.rate(), own()))
    r.set(blockedSites=[])
    r.plays_at(3)
    time.sleep(1)
    r.click("two")
    check("so that 2.0 in its own menu is a change to it, and is taken over", r.plays_at(2) and wait(lambda: saved() == 2, 3) is True and own() == 2, (r.rate(), saved(), own()))
    r.set(blockedSites=[HOST])
    check("and then it is the player's own speed, also without Tempo", r.plays_at(2) and own() == 2, (r.rate(), own()))
    r.set(blockedSites=[])
    r.go("/embed/videoseries")
    time.sleep(1)
    check("a live stream in an embedded playlist is known as one, and stays at 1x until the user picks a speed", r.rate() == 1 and saved() == 2 and "live" in r.popup("mediaInfo")[0].lower(), (r.rate(), saved(), r.popup("mediaInfo")))


def keys(r):
    r.go("/fields.html")
    base = 1.0
    for i, what in (("range", "a slider"), ("tick", "a checkbox"), ("push", "a button")):
        r.js("document.getElementById(arguments[0]).focus()", i)
        r.keys("d")
        base = round(base + 0.1, 2)
        check(f"the keys work while {what} of the page has the focus", r.plays_at(base), (r.rate(), base))
    r.set(keys={"slower": "s", "faster": "d", "reset": "r", "favorite": "g", "rewind": "z", "advance": "ArrowRight", "toggleOverlay": "v", "hold": "a", "skipSilence": ""})
    r.js("document.getElementById('range').focus(); document.getElementById('main').pause(); document.getElementById('main').currentTime = 5;")
    r.keys(Keys.ARROW_RIGHT)
    check("but the arrow keys still move a slider", r.js("return [document.getElementById('range').value, document.getElementById('main').currentTime]") == ["51", 5],
          r.js("return [document.getElementById('range').value, document.getElementById('main').currentTime]"))
    r.focus()
    r.keys(Keys.ARROW_RIGHT)
    check("and jump ahead anywhere else, once that is the key for it", abs(r.js("return document.getElementById('main').currentTime") - 15) < 0.5, r.js("return document.getElementById('main').currentTime"))
    r.js("window.inner.focus()")
    r.keys("sadx")
    check("letters typed into a box in a closed shadow root arrive there", r.js("return window.inner.value") == "sadx" and r.rate() == base, (r.js("return window.inner.value"), r.rate()))
    r.focus()
    r.js("for (const t of ['keydown', 'keyup']) document.body.dispatchEvent(new KeyboardEvent(t, { key: 'd', code: 'KeyD', bubbles: true, cancelable: true }));")
    time.sleep(0.4)
    check("keys that a page makes up are not the user's", r.rate() == base, r.rate())
    r.layout_key("в", "KeyD", 68)
    base = round(base + 0.1, 2)
    check("on a Russian keyboard the key where D is does what D does", r.plays_at(base), (r.rate(), base))
    r.keys("r")
    check("reset", r.plays_at(1), r.rate())
    ActionChains(r.d).key_down("r").key_down("r").key_down("r").key_up("r").perform()  # held down a little long
    time.sleep(0.4)
    check("a reset key held a moment too long does not go back and forth", r.plays_at(base), (r.rate(), base))

    r.set(speedKeys=[{"key": "2", "speed": 2}, {"key": "alt+shift+f", "speed": 1.35}])
    r.focus()
    r.keys("2")
    check("a key for a fixed speed", r.plays_at(2), r.rate())
    r.chord(Keys.ALT, Keys.SHIFT, key="f")
    check("a shortcut with Alt and Shift", r.plays_at(1.35), r.rate())
    r.keys("f")
    check("and that letter alone does nothing", r.rate() == 1.35, r.rate())
    r.chord(Keys.SHIFT, key="d")
    check("a plain key still works with Shift or Caps Lock on, as it always has", r.plays_at(1.45), r.rate())

    r.go("/design.html")
    before = r.rate()
    r.d.switch_to.frame(r.d.find_element(By.ID, "editor"))
    r.js("window.focus(); document.body.focus(); getSelection().collapse(document.body, 0);")
    r.keys("sss")
    typed = r.js("return document.body.innerText")
    r.d.switch_to.default_content()
    check("typing in a page that edits text as a whole", typed.startswith("sss") and r.rate() == before, (typed[:12], before, r.rate()))

    r.go("/call.html", play=())
    time.sleep(1)
    r.focus()
    r.keys("sdg")
    check("on a page with nothing but a camera picture or a call every key is the page's, and there is no control",
          r.js("return window.got") == ["s", "d", "g"] and r.controls() == [], (r.js("return window.got"), r.controls()))
    r.go("/mail.html", play=())
    time.sleep(1)
    r.focus()
    r.keys("sdg")
    check("a silent film in an ad's frame takes no key away from the page", r.js("return window.got") == ["s", "d", "g"], r.js("return window.got"))
    r.d.switch_to.frame(0)
    rate = r.rate("hero")
    r.d.switch_to.default_content()
    check("nor do they change its speed", rate == before, (rate, before))


def frames(r):
    in_frame = lambda i, code="return document.getElementById('main').playbackRate": r.js(  # noqa: E731
        "return new (document.getElementById(arguments[0]).contentWindow.Function)(arguments[1])()", i, code)
    r.go("/blank.html", play=())
    r.focus()
    for i in ("srcdoc", "blank"):
        in_frame(i, "const v = document.getElementById('main'); v.loop = true; v.play();")
    time.sleep(0.6)
    r.keys("dd")
    check("players in frames without an address of their own follow the keys of the page",
          wait(lambda: abs(in_frame("srcdoc") - 1.2) < 0.001 and abs(in_frame("blank") - 1.2) < 0.001, 4) is True, (in_frame("srcdoc"), in_frame("blank")))
    count = "return content.document.getElementById('%s').contentDocument.querySelectorAll('[data-tempo-overlay]').length;"
    check("and have their control", wait(lambda: [r.in_page(count % i) for i in ("srcdoc", "blank")] == [1, 1], 4) is True, [r.in_page(count % i) for i in ("srcdoc", "blank")])

    r.set(keys={"skipSilence": "q"})
    r.go("/embeds.html", play=())
    r.focus()
    r.keys("q")
    check("two players in frames: the skip-silence key switches it on once, not on and off again",
          wait(lambda: (r.stored("settings") or {}).get("silenceSites") == [HOST], 3) is True, (r.stored("settings") or {}).get("silenceSites"))
    r.keys("q")
    check("and off with the next press", wait(lambda: (r.stored("settings") or {}).get("silenceSites") == [], 3) is True, (r.stored("settings") or {}).get("silenceSites"))

    def embedded():
        r.d.switch_to.frame(0)
        try:
            return r.rate()
        finally:
            r.d.switch_to.default_content()

    r.forget_all()
    r.go("/steer.html", play=())
    time.sleep(3)
    r.focus()
    r.keys("ddddd")
    check("a player in a frame of another site follows the page's keys", wait(lambda: embedded() == 1.5, 3) is True, embedded())
    time.sleep(1.5)
    r.click("plain")
    time.sleep(1)
    check("the page's own code sets it back to 1x: undone", embedded() == 1.5, embedded())
    r.click("menu")
    time.sleep(1)
    check("the page's own speed menu steers it: taken over, and remembered for the page's site",
          embedded() == 1.25 and (r.stored("sites") or {}) == {HOST: 1.25}, (embedded(), r.stored("sites")))

    r.forget_all()
    r.go("/hidden.html", play=())
    r.js("customElements.define('late-player', class extends HTMLElement { connectedCallback() { window.a = make(this); } });")
    time.sleep(1)
    r.focus()
    r.keys("dd")
    check("a player in an element of its own that the page defines late", wait(lambda: abs(r.js("return window.a.playbackRate") - 1.2) < 0.001, 3) is True, r.js("return window.a.playbackRate"))
    r.go("/hidden.html", play=())
    r.js("window.b = make(document.getElementById('plainHost'));")
    time.sleep(1.2)
    r.focus()
    r.keys("d")
    check("and one in a shadow root put on an ordinary element, from the first key on", wait(lambda: abs(r.js("return window.b.playbackRate") - 1.3) < 0.001, 3) is True, r.js("return window.b.playbackRate"))

    # A page in another add-on's sidebar belongs to no tab.
    r.forget_all()
    r.set(defaultSpeed=1.5)
    side = Path(tempfile.mkdtemp(prefix="tempo-side-"))
    (side / "manifest.json").write_text(json.dumps({"manifest_version": 2, "name": "side", "version": "1.0", "browser_specific_settings": {"gecko": {"id": "side@test.invalid"}},
                                                    "sidebar_action": {"default_panel": "side.html", "default_title": "side", "open_at_install": False}}), encoding="utf-8")
    (side / "side.html").write_text(f'<!doctype html><title>side</title><iframe src="http://{HOST}:{PORT}/side.html" style="width: 320px; height: 260px; border: 0"></iframe>', encoding="utf-8")
    r.d.execute("INSTALL_ADDON", {"path": str(side), "temporary": True})
    time.sleep(1)
    r.chrome("await SidebarController.show([...SidebarController.sidebars.keys()].find((k) => k.includes('side_test_invalid'))); return true;", later=True)
    heard = wait(lambda: [a for a in r.asked if a.startswith("/heard?")], 12)
    check("a video that another add-on shows in the sidebar has the control and the default speed", heard == ["/heard?1%201.5"], heard)
    r.chrome("SidebarController.hide(); return true;")
    r.d.uninstall_addon("side@test.invalid")
    shutil.rmtree(side, ignore_errors=True)


def life(r):
    r.go("/one.html")
    r.js("setTimeout(() => { location.href = '/slow.html'; }, 10)")  # (driver.get would wait until it has loaded)
    wait(lambda: r.js("return location.pathname") == "/slow.html" and r.js("return !!document.getElementById('main')"), 5)
    r.pick(1.3)
    loading = (r.js("return document.readyState"), r.rate(), len(r.controls()))
    got = r.control(timeout=8)
    log = r.js("return [window.loadedWith, window.log.filter(([state, n]) => n && state !== 'complete').length]")
    check("nothing is added to a page while it loads (React starts over when something is), but its speed can be set; the control comes after that",
          loading == ("interactive", 1.3, 0) and log == [0, 0] and got["dx"] == 10, (loading, log, got))
    r.pick(1)

    r.go("/one.html")
    r.js("window.mark = 1; addEventListener('pageshow', (e) => { window.cached = e.persisted; });")
    r.go("/two.html")
    r.focus()
    r.keys("ddddd")
    wait(lambda: (r.stored("sites") or {}).get(HOST) == 1.5, 3)
    r.d.back()
    time.sleep(1)
    check("back to a page that Firefox kept: it has the speed chosen meanwhile, and so has the badge",
          r.js("return [window.mark, window.cached]") == [1, True] and r.plays_at(1.5) and wait(lambda: r.badge() == "1.5", 3) is True, (r.js("return [window.mark, window.cached]"), r.rate(), r.badge()))
    r.d.forward()
    time.sleep(0.6)
    r.set(blockedSites=[HOST])
    r.d.back()
    check("and if Tempo was switched off for the site meanwhile, it is off there too",
          wait(lambda: r.controls() == [], 3) is True and r.plays_at(1), (r.controls(), r.rate()))
    r.set(blockedSites=[])
    check("switched on again: the remembered speed and the control are back, without a reload", r.plays_at(1.5) and r.control()["dx"] == 10, (r.rate(), r.controls()))

    r.go("/two.html")
    r.api(f"await browser.runtime.sendMessage({{ type: 'tempo:forget', site: '{HOST}' }}); return true;")
    r.d.back()
    time.sleep(1)
    check("and after its speed was forgotten in the settings, such a page plays at its own", r.js("return window.mark") == 1 and r.plays_at(1) and r.stored("sites") == {}, (r.js("return window.mark"), r.rate(), r.stored("sites")))
    r.pick(1.5)

    r.ext = None
    r.install()
    r.back()
    time.sleep(1)
    r.focus()
    r.keys("d")
    check("Tempo updated while the page was open: one control, and one step for each key", len(r.controls()) == 1 and r.plays_at(1.6), (r.controls(), r.rate()))

    r.js("document.open(); document.write(arguments[0]); document.close(); const v = document.getElementById('main'); v.loop = true; v.play();", PAGES["/one.html"])
    time.sleep(1.5)
    r.focus()
    r.keys("d")
    check("a page that writes itself anew keeps its shortcuts", r.plays_at(1.7), r.rate())


def places(r):
    corner = lambda c: isinstance(c.get("dx"), int) and abs(c["dx"] - 10) <= 2 and abs(c["dy"] - 10) <= 2  # noqa: E731
    for path, what in (("/one.html", "a plain page"), ("/table.html", "a table"), ("/centred.html", "a video centred by a transform"),
                       ("/rtl.html", "a page written from right to left"), ("/scroller.html", "a box that scrolls")):
        r.go(path)
        got = r.control()
        check(f"the control sits in the corner of its video: {what}", corner(got), got)
    r.js("document.getElementById('box').scrollTop = 250;")
    time.sleep(0.6)
    check("and stays there when that box is scrolled", corner(r.control()), r.control())
    r.go("/shift.html")
    r.control()
    r.js("document.getElementById('main').pause(); document.getElementById('above').style.height = '200px';")
    time.sleep(0.8)
    check("and when something above it grows, even while the video is paused", corner(r.control()), r.control())

    r.go("/slot.html")
    got = wait(lambda: r.in_page("""const out = []; for (const root of [content.document.getElementById('mux').openOrClosedShadowRoot, content.document]) for (const h of root.querySelectorAll('[data-tempo-overlay]')) {
        const v = root.querySelector('video').getBoundingClientRect(); const p = h.openOrClosedShadowRoot.querySelector('.pill').getBoundingClientRect(); out.push([Math.round(p.left - v.left), Math.round(p.top - v.top)]); } return out;""")
        == [[10, 10], [10, 10]], 6)
    check("a video in a box that takes up no room of its own (Mux Player) has its control", got is True, got)
    r.go("/absolute.html")
    check("and one that is laid out from further out than the box that cuts off", corner(r.control()), r.control())
    r.go("/fades.html", play=())
    check("and a paused one that is faded in after a while", wait(lambda: corner(r.control(timeout=1)), 5) is True, r.controls())
    r.go("/later.html", play=())
    time.sleep(3.5)
    none = r.controls()
    r.js("document.getElementById('box').style.cssText = 'transition: opacity .3s';")
    check("also when nothing else happens on the page any more", none == [] and wait(lambda: corner(r.control(timeout=1)), 3) is True, (none, r.controls()))
    r.go("/react.html", play=())
    got = r.control(timeout=2)
    check("a page that React takes over late is left alone until then, and has its control right after that", corner(got) and r.js("return window.seen") == 0, (got, r.js("return window.seen")))

    r.go("/spaced.html")
    c = r.control()
    top = r.js("return [window.top0, document.getElementById('main').getBoundingClientRect().top]")
    check("on a page that spaces out whatever follows another element the video stays where it is", corner(c) and top[0] == top[1], (c, top))
    r.go("/many.html", play=())
    check("fifty videos: a control on each", wait(lambda: len(r.controls()) == 50, 6) is True, len(r.controls()))

    r.go("/one.html")
    r.control()
    r.js("""const v = document.getElementById('main'); window.moves = 0; new MutationObserver((rs) => { moves += rs.length; }).observe(v.parentNode, { childList: true });
            document.getElementById('plain').onclick = () => v.requestFullscreen();""")
    r.click("plain")
    full = wait(lambda: r.js("return document.fullscreenElement && document.fullscreenElement.id") == "main", 5) is True
    time.sleep(1.5)
    moves = r.js("return window.moves")
    r.js("document.exitFullscreen()")
    time.sleep(1)
    check("the bare video in fullscreen: the control stays where it was, as nothing beside the video shows", full and moves == 0 and corner(r.control()), (full, moves, r.control()))

    r.go("/layer.html")
    r.control()
    r.js("""window.presses = 0; const l = document.createElement('div'); l.style.cssText = 'position: absolute; inset: 0; z-index: 2';
            l.addEventListener('pointerdown', () => { presses += 1; }); document.getElementById('player').append(l);""")
    time.sleep(1.2)
    c = r.control()
    r.mouse(c.get("x") or 1, c.get("y") or 1, "click")
    time.sleep(0.4)
    check("a layer laid over a playing video: the control comes up through it by itself, the first press reaches it",
          corner(c) and r.js("return window.presses") == 0 and (r.controls() or [{"w": 0}])[0]["w"] > c["w"] + 40, (c, r.js("return window.presses"), r.controls()))

    r.go("/modal.html")
    time.sleep(1.2)
    hidden = r.controls()
    r.js("const m = document.getElementById('modal').style; m.opacity = 1; m.pointerEvents = 'auto';")
    shown = wait(lambda: len(r.controls()) == 1, 3) is True
    r.js("const m = document.getElementById('modal').style; m.opacity = 0; m.pointerEvents = 'none';")
    check("a video in a dialog that is out of sight has no control on top of the page; it comes and goes with the dialog",
          hidden == [] and shown and wait(lambda: r.controls() == [], 3) is True, (hidden, shown, r.controls()))
    r.go("/editing.html")
    r.focus()
    r.keys("d")
    time.sleep(1)
    check("nothing is put into a text that is being edited, where it would be saved with it",
          r.js("return document.querySelectorAll('[data-tempo-overlay]').length") == 0 and r.plays_at(1.1), (r.js("return document.getElementById('text').innerHTML")[-120:], r.rate()))


def wheel(r):
    turn = lambda c, by: ActionChains(r.d).move_by_offset(0, 0).perform() or r.d.execute(  # noqa: E731
        "actions", {"actions": [{"type": "wheel", "id": "wheel", "actions": [{"type": "scroll", "x": int(c["x"]), "y": int(c["y"]), "deltaX": 0, "deltaY": by, "duration": 0, "origin": "viewport"}]}]})
    r.go("/scroll.html")
    c = r.control()
    r.mouse(c["x"], c["y"])
    turn(c, 100)
    time.sleep(0.6)
    check("the wheel over the control scrolls the page, as long as nobody switched it on", r.rate() == 1 and r.js("return scrollY") > 20, (r.rate(), r.js("return scrollY")))
    r.js("scrollTo({ top: 0, behavior: 'instant' })")
    r.set(wheel=True)
    time.sleep(0.4)
    c = r.control()
    r.mouse(c["x"] + 3, c["y"] + 2)
    r.mouse(c["x"], c["y"])
    turn(c, -100)
    turn(c, -100)
    check("switched on, each notch up is one step faster, and the page stays where it is", r.plays_at(1.2) and r.js("return scrollY") == 0, (r.rate(), r.js("return scrollY")))
    turn(c, 100)
    check("and down is slower", r.plays_at(1.1), r.rate())
    r.mouse(300, 300)
    turn({"x": 300, "y": 300}, 100)
    time.sleep(0.6)
    check("anywhere else on the video the wheel scrolls the page", r.rate() == 1.1 and r.js("return scrollY") > 20, (r.rate(), r.js("return scrollY")))


def private(r):
    r.api("await browser.storage.local.set({ sites: { 'tempo-other.test': 1.75 } }); return true;")
    before = r.api("return await browser.storage.local.get(null);")
    r.allow_private()

    def private_window():
        known = set(r.d.window_handles)
        r.chrome("OpenBrowserWindow({ private: true }); return true;")
        new = wait(lambda: [h for h in r.d.window_handles if h not in known], 8)
        time.sleep(1.5)
        r.d.switch_to.window(new[0])

    def visit(host):
        r.d.get(f"http://{host}:{PORT}/one.html")
        r.js("const v = document.getElementById('main'); v.loop = true; v.play();")
        time.sleep(0.8)

    private_window()
    visit(OTHER)
    known = r.rate()
    visit(HOST)
    r.focus()
    r.keys("ddddd")
    chosen = r.rate()
    time.sleep(2.5)
    visit(HOST)
    again = r.rate()
    r.d.close()
    r.back()
    time.sleep(1)
    after = r.api("return await browser.storage.local.get(null);")
    check("a private window plays a site at the speed remembered for it", known == 1.75, known)
    check("a speed chosen there holds for the next page of that site", chosen == 1.5 and again == 1.5, (chosen, again))
    check("nothing about it is written to disk: no site, no speed, no time watched", after == before, (before, after))
    private_window()
    visit(HOST)
    left = r.rate()
    r.d.close()
    r.back()
    check("and it is forgotten when the last private window has closed", left == 1, left)


def always_private(r):
    """Firefox set to browse privately for good: every window is a private one, and Tempo would never remember anything."""
    r.allow_private()
    r.go("/one.html")
    r.focus()
    r.keys("ddddd")
    kept = wait(lambda: r.stored("sites") == {HOST: 1.5}, 3) is True
    r.ext = None
    r.install()
    r.go("/one.html")
    check("in a Firefox that always browses privately speeds are remembered as in any other", r.chrome("return PrivateBrowsingUtils.permanentPrivateBrowsing") and kept and r.plays_at(1.5), (r.stored("sites"), r.rate()))


always_private.prefs = {"browser.privatebrowsing.autostart": True}


def update(r):
    """What Tempo 0.1.10 left in storage: every setting and memory of it still counts. (Made with 0.1.10 itself, see the file.)"""
    old = json.loads((HERE / "storage-0.1.10.json").read_text(encoding="utf-8"))
    old.pop("about", None)
    r.api(f"await browser.storage.local.clear(); await browser.storage.local.set({json.dumps(old)}); return true;")
    r.ext = None
    r.install()  # the background script and every page start with it
    r.go("/one.html")
    s = old["settings"]
    check("the speed remembered for the site", r.plays_at(old["sites"][HOST]), (r.rate(), old["sites"][HOST]))
    c = r.control()
    want = old["positions"][HOST]
    place = r.in_page("const v = content.document.getElementById('main'); const p = content.document.querySelector('[data-tempo-overlay]').openOrClosedShadowRoot.querySelector('.pill'); return [v.offsetWidth - p.offsetWidth - 20, v.offsetHeight - p.offsetHeight - 20];")
    check("the control is where it was dragged to", c.get("dx") is not None and abs(c["dx"] - 10 - want[0] * place[0]) < 3 and abs(c["dy"] - 10 - want[1] * place[1]) < 3, (c, want, place))
    r.focus()
    base = old["sites"][HOST]
    r.keys(s["keys"]["faster"])
    base = round(base + s["step"], 2)
    check("the user's own key for faster, and their step", r.plays_at(base), (r.rate(), base))
    r.keys("d")
    check("the key that was replaced does nothing", r.rate() == base, r.rate())
    r.keys(s["keys"]["favorite"])
    check("their favourite speed", r.plays_at(s["favoriteSpeed"]), (r.rate(), s["favoriteSpeed"]))
    ActionChains(r.d).key_down(s["keys"]["hold"]).perform()
    held = r.plays_at(s["holdSpeed"])
    ActionChains(r.d).key_up(s["keys"]["hold"]).perform()
    check("their hold key and hold speed", held and r.plays_at(s["favoriteSpeed"]), (held, r.rate()))
    r.js("document.getElementById('main').pause(); document.getElementById('main').currentTime = 5;")
    r.keys(s["keys"]["advance"])
    check("their seconds to skip ahead", abs(r.js("return document.getElementById('main').currentTime") - 5 - s["seekSeconds"]) < 0.3, (r.js("return document.getElementById('main').currentTime"), s["seekSeconds"]))
    check("voices keep their pitch, or not, as set", r.js("return document.getElementById('main').preservesPitch") is s["preservePitch"], s["preservePitch"])
    r.go("/one.html", host=OTHER)
    check("a site where Tempo was off is still left alone", r.rate() == 1 and r.controls() == [] and OTHER in s["blockedSites"], (r.rate(), r.controls()))

    r.tab("options/options.html")
    time.sleep(0.8)
    page = r.js("""const v = (id) => document.getElementById(id).value; const c = (id) => document.getElementById(id).checked;
      return { enabled: c('enabled'), defaultSpeed: Number(v('defaultSpeed')), step: Number(v('step')), favoriteSpeed: Number(v('favoriteSpeed')), holdSpeed: Number(v('holdSpeed')),
        seekSeconds: Number(v('seekSeconds')), remember: v('remember'), lockSpeed: c('lockSpeed'), preservePitch: c('preservePitch'), controlAudio: c('controlAudio'), overlay: v('overlay'),
        overlayOpacity: Number(v('overlayOpacity')), presets: v('presets').split(', ').map(Number), blockedSites: v('blockedSites').split('\\n').filter(Boolean), silenceSites: v('silenceSites').split('\\n').filter(Boolean),
        silenceSpeed: Number(v('silenceSpeed')), silenceLevel: v('silenceLevel'), silenceMin: Number(v('silenceMin')) };""")
    wrong = {k: (page[k], s[k]) for k in page if page[k] != s[k]}
    check("the settings page shows every setting as it was", not wrong, wrong or len(page))
    shown = r.js("return Object.fromEntries([...document.querySelectorAll('#keys .key-btn')].map((b) => [b.id.slice(4), b.textContent.toLowerCase()]))")
    check("and the shortcuts", shown == {action: key or "none" for action, key in s["keys"].items()}, shown)
    listed = r.js("return [...document.querySelectorAll('#sites .site')].map((x) => [x.querySelector('.name').textContent, parseFloat(x.querySelector('.spd').textContent)])")
    now = r.api("return await browser.storage.local.get(null);")
    check("every remembered site is listed, and none was lost", {k: v for k, v in now["sites"].items() if k != HOST} == {k: v for k, v in old["sites"].items() if k != HOST}
          and sorted(x[0] for x in listed) == sorted(now["sites"]), (listed, old["sites"]))
    check("the time saved counts on from where it was", now["stats"]["since"] == old["stats"]["since"] and now["stats"]["saved"] >= old["stats"]["saved"]
          and now["stats"]["watched"] >= old["stats"]["watched"] and f"{int(old['stats']['saved'] // 3600)}h" in r.d.find_element(By.ID, "stats").text, (now["stats"], old["stats"], r.d.find_element(By.ID, "stats").text))
    check("nothing asks again that was already answered", now["supportNudge"] == old["supportNudge"], now["supportNudge"])
    check("control positions, the settings and the last speed are untouched", now["positions"] == old["positions"] and now["settings"] == s and now.get("lastSpeed") == old.get("lastSpeed"),
          {k: now.get(k) for k in ("positions", "lastSpeed")})
    r.back()


def settings(r):
    r.api("await browser.storage.local.set({ sites: { 'a.example': 1.5, 'b.example': 2 } }); return true;")
    r.tab("options/options.html")
    time.sleep(0.8)
    d = r.d
    now = lambda k: r.later("return (await browser.storage.local.get('settings')).settings?.[arguments[0]] ?? null;", k)  # noqa: E731
    el = lambda i: d.find_element(By.ID, i)  # noqa: E731

    def type_in(i, text, leave=Keys.TAB):
        box = el(i)
        box.click()
        box.send_keys(Keys.CONTROL, "a")
        box.send_keys(Keys.BACKSPACE if text == "" else text)
        box.send_keys(leave)
        time.sleep(0.3)

    el("defaultSpeed").click()
    ActionChains(d).send_keys(Keys.ARROW_UP).send_keys(Keys.ARROW_UP).send_keys(Keys.TAB).perform()
    time.sleep(0.3)
    check("the arrows of a speed field go 1.05, 1.1", now("defaultSpeed") == 1.1 and el("defaultSpeed").get_attribute("value") == "1.1", (now("defaultSpeed"), el("defaultSpeed").get_attribute("value")))
    type_in("defaultSpeed", "")
    check("an emptied field takes its old value back", now("defaultSpeed") == 1.1 and el("defaultSpeed").get_attribute("value") == "1.1", (now("defaultSpeed"), el("defaultSpeed").get_attribute("value")))
    type_in("defaultSpeed", "1")
    type_in("presets", "1.5x, 2x 3")
    check("preset speeds may be written as 1.5x, with commas or spaces", now("presets") == [1.5, 2, 3] and el("presets").get_attribute("value") == "1.5, 2, 3", (now("presets"), el("presets").get_attribute("value")))

    el("blockedSites").click()
    r.api("const { settings } = await browser.storage.local.get('settings'); settings.blockedSites = ['popup.example']; await browser.storage.local.set({ settings }); return true;")
    time.sleep(0.3)
    el("blockedSites").send_keys("https://www.youtube.com/watch?v=1, *.example.com; münchen.de\nlocalhost:3000", Keys.TAB)
    time.sleep(0.4)
    want = ["popup.example", "youtube.com", "example.com", "xn--mnchen-3ya.de", "localhost"]
    check("a list of sites takes links, *. and umlauts, and keeps what the popup added while it was being typed in", now("blockedSites") == want, now("blockedSites"))

    btn = lambda i: el("key-" + i)  # noqa: E731
    btn("faster").click()
    waiting = btn("faster").text
    ActionChains(d).key_down(Keys.CONTROL).perform()
    holding = btn("faster").text
    ActionChains(d).send_keys("k").key_up(Keys.CONTROL).perform()
    time.sleep(0.4)
    check("a shortcut with Ctrl: the button says what is held, and then the whole of it", waiting == "press a key" and holding == "Ctrl+" and now("keys")["faster"] == "ctrl+k" and btn("faster").text == "Ctrl+K",
          (waiting, holding, now("keys")["faster"], btn("faster").text))
    check("the keyboard stays on that button", r.js("return document.activeElement.id") == "key-faster", r.js("return document.activeElement.id"))
    for how, leave in (("Escape", lambda: ActionChains(d).send_keys(Keys.ESCAPE).perform()), ("a click elsewhere", lambda: el("stats").click()), ("Tab", lambda: ActionChains(d).send_keys(Keys.TAB).perform())):
        btn("slower").click()
        leave()
        time.sleep(0.2)
        check(f"choosing a key is called off by {how}", btn("slower").text == "S" and now("keys")["slower"] == "s", (btn("slower").text, now("keys")["slower"]))
    btn("slower").click()
    ActionChains(d).send_keys("r").perform()
    time.sleep(0.4)
    check("one key, one job: R moves from reset to slower", now("keys")["slower"] == "r" and now("keys")["reset"] == "" and btn("reset").text == "none", now("keys"))
    btn("rewind").click()
    ActionChains(d).send_keys(Keys.BACKSPACE).perform()
    time.sleep(0.4)
    check("Backspace leaves a shortcut without a key", now("keys")["rewind"] == "" and btn("rewind").text == "none", now("keys"))

    el("addSpeedKey").click()
    time.sleep(0.2)
    ActionChains(d).send_keys("4").perform()
    time.sleep(0.4)
    got = now("speedKeys")
    check("a key for a fixed speed is added", [k["key"] for k in got] == ["4"] and len(d.find_elements(By.CSS_SELECTOR, ".speed-key")) == 1, got)
    field = d.find_element(By.CSS_SELECTOR, ".speed-key input")
    field.click()
    field.send_keys(Keys.CONTROL, "a")
    field.send_keys("2.75", Keys.TAB)
    time.sleep(0.4)
    check("and its speed changed", now("speedKeys") == [{"key": "4", "speed": 2.75}], now("speedKeys"))
    btn("reset").click()
    ActionChains(d).send_keys("4").perform()
    time.sleep(0.4)
    check("given to an action, the key leaves the fixed speed", now("keys")["reset"] == "4" and now("speedKeys") == [] and not d.find_elements(By.CSS_SELECTOR, ".speed-key"), (now("keys")["reset"], now("speedKeys")))

    for speed in ("1.2", "2.4"):
        el("addSpeedKey").click()
        ActionChains(d).send_keys("5" if speed == "1.2" else "6").perform()
        time.sleep(0.4)
    first, second = d.find_elements(By.CSS_SELECTOR, ".speed-key input")
    first.click()
    first.send_keys(Keys.CONTROL, "a")
    first.send_keys("3.5")
    d.find_elements(By.CSS_SELECTOR, ".speed-key .link-btn")[1].click()
    time.sleep(0.5)
    got = now("speedKeys")
    check("a speed typed in, and at once a click on Remove in another row: both count", len(got) == 1 and got[0]["speed"] == 3.5 and len(d.find_elements(By.CSS_SELECTOR, ".speed-key")) == 1, got)
    d.find_element(By.CSS_SELECTOR, ".speed-key .key-btn").click()
    ActionChains(d).key_down(Keys.ENTER).key_down(Keys.ENTER).key_down(Keys.ENTER).key_up(Keys.ENTER).perform()
    time.sleep(0.4)
    said = d.find_element(By.CSS_SELECTOR, ".speed-key .key-btn").text
    check("Enter chosen as a key and held a little long is chosen once", now("speedKeys") == [{"key": "Enter", "speed": 3.5}] and said == "Enter", (now("speedKeys"), said))
    d.find_element(By.CSS_SELECTOR, ".speed-key .link-btn").click()
    time.sleep(0.3)

    box = el("blockedBox").is_displayed(), el("chosenBox").is_displayed()
    r.js("const s = document.getElementById('onlyChosenSites'); s.value = '1'; s.dispatchEvent(new Event('change', { bubbles: true }));")
    time.sleep(0.4)
    check("'Only the sites I list' brings up a list of its own; the other one is kept", box == (True, False) and (el("blockedBox").is_displayed(), el("chosenBox").is_displayed()) == (False, True)
          and now("onlyChosenSites") is True and now("blockedSites") == want, (box, now("onlyChosenSites"), now("blockedSites")))
    r.go("/one.html")
    time.sleep(1)
    off = r.controls()
    said = r.popup("siteLabel", "mediaInfo")
    r.tab(f"popup/popup.html?tab={r_tab(r)}")
    time.sleep(0.8)
    dead = r.js("return [document.getElementById('siteEnabled').checked, document.getElementById('controls').inert]")
    el("siteEnabled").click()
    time.sleep(0.6)
    r.back()
    check("then Tempo is off on any other site, and the popup says so", off == [] and said == [f"Enabled on {HOST}", "Tempo is off here. Videos play at the site's own speed."] and dead == [False, True], (off, said, dead))
    check("the popup's switch puts the site on the list, and Tempo works there at once", r.stored("settings")["chosenSites"] == [HOST] and r.control()["dx"] == 10, (r.stored("settings")["chosenSites"], r.controls()))

    r.tab(f"popup/popup.html?tab={r_tab(r)}")
    time.sleep(0.8)
    r.js("document.getElementById('silenceOn').click(); location.href = 'about:blank';")
    check("a popup that closes right after a switch: the change is kept", wait(lambda: r.stored("settings")["silenceSites"] == [HOST], 3) is True, r.stored("settings")["silenceSites"])

    r.tab("options/options.html")
    time.sleep(0.8)
    r.js("document.querySelector('#sites button').focus()")
    ActionChains(d).send_keys(Keys.ENTER).perform()
    time.sleep(0.5)
    check("Forget drops one site, and the keyboard goes to the next", r.stored("sites") == {"b.example": 2} and r.js("return document.activeElement.getAttribute('aria-label')") == "Forget: b.example",
          (r.stored("sites"), r.js("return document.activeElement.getAttribute('aria-label')")))
    ActionChains(d).send_keys(Keys.ENTER).perform()
    time.sleep(0.5)
    check("and after the last one it stays at the list", r.stored("sites") == {} and r.js("return document.activeElement.id") == "sites", (r.stored("sites"), r.js("return document.activeElement.id")))
    r.js("document.getElementById('backupPaste').open = true;")
    time.sleep(0.5)
    el("backupImportText").click()
    time.sleep(0.3)
    at = r.js("return document.activeElement.id")
    el("importNo").click()
    check("a backup that waits for an answer gets the keyboard, and gives it back", (at, r.js("return document.activeElement.id")) == ("importBox", "importBtn"), (at, r.js("return document.activeElement.id")))
    r.back()


def r_tab(r):
    r.back()
    return r.tab_id()


def silence(r):
    """Skip silence where it used to go wrong."""
    def play(start, until, volume=1):
        """The speeds seen while playing from one time to another: a function (from, to) -> the set of them."""
        r.js("const v = document.getElementById('main'); v.pause(); v.volume = arguments[1]; v.currentTime = arguments[0]; window.samples.length = 0; v.play();", start, volume)
        wait(lambda: r.js("const v = document.getElementById('main'); return v.ended || v.currentTime >= arguments[0]", until), 40, 0.05)
        got = r.js("return window.samples")
        return lambda a, b: sorted({round(s[1], 3) for s in got if a <= s[0] <= b})

    r.set(silenceSites=[HOST])
    r.go("/talk.html", play=())
    play(29, 99)
    ended = r.js("return document.getElementById('main').ended")
    r.js("document.getElementById('main').currentTime = 0;")
    at = play(0, 5)
    check("played again from its end, a video is listened to again: sound at 1x, the pause at 3x",
          ended is True and at(0.3, 0.9) == [1] and at(1.9, 2.7) == [3] and at(3.4, 3.9) == [1], (ended, at(0.3, 0.9), at(1.9, 2.7), at(3.4, 3.9)))
    at = play(0, 5, volume=0.05)
    check("speech with the volume turned down to 5 percent is not taken for silence", at(0.3, 0.9) == [1] and at(1.9, 2.7) == [3] and at(3.4, 3.9) == [1], (at(0.3, 0.9), at(1.9, 2.7), at(3.4, 3.9)))
    r.api("const { settings } = await browser.storage.local.get('settings'); settings.silenceSpeed = 12; await browser.storage.local.set({ settings }); return true;")
    time.sleep(0.3)
    at = play(0, 5)
    check("a silence speed that Firefox plays without sound (above 8x) becomes 8x, and the sound after a pause is heard",
          at(2.0, 2.4) == [8] and at(3.6, 3.95) == [1], (at(2.0, 2.4), at(3.6, 3.95)))
    r.set(silenceSpeed=3)
    r.js("const v = document.getElementById('main'); v.volume = 1; v.currentTime = 10.3; v.play();")
    r.plays_at(3)
    r.click("menu")
    check("a speed picked in the site's menu while a pause is being skipped is kept", wait(lambda: (r.stored("sites") or {}).get(HOST) == 1.5, 3) is True, r.stored("sites"))
    at = play(8.3, 9.5)
    check("and the sound plays at it", at(8.6, 9.4) == [1.5], at(8.6, 9.4))

    def in_long_pause():
        """Play from the start of the long silence, and wait until it is being skipped."""
        r.js("const v = document.getElementById('main'); v.currentTime = 10.3; v.play();")
        return r.plays_at(3)

    def speeds_seen(until):
        """Every speed since the last look, in order, until this one comes back."""
        came = r.plays_at(until)
        time.sleep(0.1)  # the page writes its speed down every 10 ms
        seen = [round(s[1], 3) for s in r.js("return window.samples")]
        return came, [v for i, v in enumerate(seen) if i == 0 or v != seen[i - 1]]

    r.pick(1)
    r.js("document.getElementById('main').pause();")
    ActionChains(r.d).context_click(r.d.find_element(By.ID, "main")).perform()
    time.sleep(0.5)
    r.chrome("document.getElementById('contentAreaContextMenu').hidePopup(); return true;")
    in_long_pause()
    r.in_page("content.document.getElementById('main').playbackRate = 1.25; return 1;")
    check("the same for a speed from Firefox's right-click menu", wait(lambda: (r.stored("sites") or {}).get(HOST) == 1.25, 3) is True, r.stored("sites"))
    r.pick(1)
    r.js("const b = document.getElementById('menu'); b.textContent = '1x'; b.onclick = () => { document.getElementById('main').playbackRate = 1; };")
    skipped = in_long_pause()
    r.js("window.samples.length = 0;")
    r.click("menu")
    wait(lambda: r.rate() != 3, 2, 0.02)
    came, seen = speeds_seen(3)
    check("the speed it had anyway, picked there: silences are skipped again after that", skipped and came and seen in ([3, 1, 3], [1, 3]), (skipped, came, seen))
    r.js("const v = document.getElementById('main'); v.onpointerdown = () => { window.t = setTimeout(() => { v.playbackRate = 2; }, 500); }; v.onpointerup = () => { clearTimeout(t); v.playbackRate = 1; };")
    skipped = in_long_pause()
    r.js("window.samples.length = 0;")
    ActionChains(r.d).click_and_hold(r.d.find_element(By.ID, "main")).pause(1.3).release().perform()
    came, seen = speeds_seen(3)
    held = r.js("return window.samples.filter((s) => s[1] === 2).length")
    check("the site's own press-and-hold (2x) works during a silence too, and isn't kept", skipped and came and seen == [3, 2, 1, 3] and held > 20 and HOST not in (r.stored("sites") or {}),
          (skipped, came, seen, held, r.stored("sites")))
    r.js("window.addEventListener('ratechange', (e) => e.stopImmediatePropagation(), true);")
    skipped = in_long_pause()
    r.js("window.samples.length = 0;")
    r.in_page("content.document.getElementById('main').playbackRate = 1.4; return 1;")
    wait(lambda: r.rate() != 1.4, 3, 0.02)
    came, seen = speeds_seen(3)
    check("a page that changes the speed and keeps the news of it to itself doesn't end the skipping", skipped and came and seen[-3:] == [1.4, 1, 3], (skipped, came, seen))
    r.forget_all()
    r.set(silenceSites=[HOST])
    r.go("/talk.html", play=())
    # It runs out of data in a pause that is being skipped, and its page sets it to 0 until there is more (Shaka Player, dash.js).
    seen = [r.later("""const v = document.getElementById('main'); const sleep = (ms) => new Promise((f) => setTimeout(f, ms)); const t0 = performance.now();
        v.currentTime = 5; v.play(); while (v.playbackRate < 2.9 && performance.now() - t0 < 6000) await sleep(5);
        const was = v.playbackRate; v.playbackRate = 0; await sleep(arguments[0]); v.playbackRate = was; window.samples.length = 0;
        while (v.currentTime < 10 && performance.now() - t0 < 20000) await sleep(20); v.pause();
        return [was, [...new Set(window.samples.filter((s) => s[0] > 8.3).map((s) => Math.round(s[1] * 1000) / 1000))]];""", ms) for ms in (300, 900)]
    check("a player that is parked at 0 in a pause being skipped, for a short or a long time, plays the sound after it at 1x", seen == [[3, [1]], [3, [1]]], seen)
    r.js("setInterval(() => { const v = document.getElementById('main'); if (v.playbackRate > 2) v.playbackRate = 2; }, 100);")
    at = play(24, 31.9)
    check("so does one whose page looks all the time that nothing plays above 2x", at(26, 29)[-1:] == [3] and at(30.8, 31.8) == [1], (at(26, 29), at(30.8, 31.8)))
    r.go("/talk.html", play=())
    skipped = in_long_pause()
    r.ext = None
    r.install()
    r.back()
    at = play(8.3, 9.5)
    check("Tempo is updated in the middle of a pause that is being skipped: the sound plays at 1x, and pauses are skipped again", skipped and at(8.6, 9.4) == [1] and in_long_pause(), (skipped, at(8.6, 9.4), r.rate()))
    r.pick(1)
    r.go("/late.html", play=())
    at = play(0, 30)
    # (Eight seconds of nothing look like a player Firefox won't let us hear: Tempo gives up, and tries again ten seconds later.)
    check("a video that begins with seconds of nothing at all is listened to later on", at(16.3, 17.9) == [1] and at(19, 27) == [3], (at(16.3, 17.9), at(19, 27)))


LANGUAGES = ["en", "de", "es", "fr", "it", "ja", "pl", "pt_BR", "ru", "zh_CN"]


def languages(r):
    r.go("/one.html")
    r.pick(1.25)
    seen = {}
    for folder in LANGUAGES:
        tag = {"en": "en-US", "es": "es-ES"}.get(folder, folder.replace("_", "-"))
        texts = {k: v["message"] for k, v in json.loads((r.unpacked / "_locales" / folder / "messages.json").read_text(encoding="utf-8")).items()}
        r.ext = None
        r.language(tag)
        r.install()
        r.back()
        time.sleep(0.6)
        problems = []
        # Every text the page asks for by name is there, in this language, and nothing is cut off or sticks out.
        look = """const texts = arguments[0]; const out = [];
          for (const e of document.querySelectorAll('[data-i18n]')) if (e.textContent !== texts[e.dataset.i18n]) out.push(e.dataset.i18n + ': ' + e.textContent);
          for (const a of ['title', 'aria-label', 'placeholder']) for (const e of document.querySelectorAll('[data-i18n-' + a + ']')) if (e.getAttribute(a) !== texts[e.getAttribute('data-i18n-' + a)]) out.push(a + ' ' + e.id);
          for (const e of document.querySelectorAll('body *')) if (/^(shared_)?[a-z]+(_[a-z]+|[A-Z][a-z]+)+$/.test(e.childElementCount ? '' : e.textContent.trim()) && !/^(YouTube|GitHub|[a-z]+\\.)/.test(e.textContent)) out.push('a name instead of a text? ' + e.textContent);
          for (const e of document.querySelectorAll('button, select, a, label span')) if (e.offsetWidth && getComputedStyle(e).display !== 'inline' && e.scrollWidth > e.clientWidth + 1) out.push('cut off: ' + (e.textContent || e.id).trim().slice(0, 40));
          if (document.documentElement.scrollWidth > innerWidth) out.push('wider than its window: ' + document.documentElement.scrollWidth);
          return out;"""
        tab = r.tab_id()
        r.tab(f"popup/popup.html?tab={tab}")
        time.sleep(0.8)
        problems += ["popup: " + p for p in r.js(look, texts)]
        inside = r.js("return [document.documentElement.lang, document.getElementById('rate').textContent, document.getElementById('siteLabel').textContent, document.getElementById('mediaInfo').textContent, "
                      "Math.max(...[...document.querySelectorAll('body *')].map((e) => e.getBoundingClientRect().right))]")
        if inside[4] > 330.5:
            problems.append(f"popup: something reaches {inside[4]} px")
        if inside[0] != {"en": "en-US", "es": "es-ES"}.get(folder, folder.replace("_", "-")):
            problems.append(f"popup: lang is {inside[0]}")
        if inside[1] != ("1.25×" if folder in ("en", "ja", "zh_CN") else "1,25×"):
            problems.append(f"popup: the speed is written {inside[1]}")
        if inside[2] != texts["onSite"].replace("$1", HOST):
            problems.append(f"popup: {inside[2]}")
        r.tab("options/options.html")
        for width in (1280, 480):
            r.d.set_window_size(width, 900)
            time.sleep(0.6)
            problems += [f"settings, {width} px: " + p for p in r.js(look, texts)]
        r.d.set_window_size(1280, 900)
        time.sleep(0.3)
        # What is chosen in a list shows whole. (The text of a list can't be measured, so a copy of it is.)
        problems += r.js("""const out = []; for (const s of document.querySelectorAll('select')) for (const o of s.options) {
            const c = s.cloneNode(false); c.append(new Option(o.text)); c.style.cssText = 'position: absolute; width: auto; max-width: none'; s.after(c);
            if (s.offsetWidth && c.offsetWidth > s.offsetWidth + 1) out.push('settings: cut off in a list: ' + o.text + ' ' + c.offsetWidth + ' in ' + s.offsetWidth); c.remove(); } return out;""")
        presets = r.js("return document.getElementById('presets').value")
        if not presets.startswith("1, 1.25, 1.5" if folder in ("en", "ja", "zh_CN") else "1; 1,25; 1,5"):
            problems.append(f"settings: presets are written {presets}")
        if folder == "de":
            for typed, want in (("1,2,3", "1; 2; 3"), ("1,5 2", "1,5; 2"), ("1,25", "1,25"), ("1, 1,5, 2", "1; 1,5; 2"), ("1.25, 1.5", "1,25; 1,5"),
                                ("1.25; 1,5", "1,25; 1,5"), ("1,5,", "1,5"), ("1,5x,2x", "1,5; 2")):
                r.js("const p = document.getElementById('presets'); p.value = arguments[0]; p.dispatchEvent(new Event('change', { bubbles: true }));", typed)
                shown = lambda: r.js("return document.getElementById('presets').value")  # noqa: E731
                if wait(lambda: shown() == want, 2) is not True:  # noqa: B023
                    problems.append(f"presets typed as {typed}: {shown()}")
            r.api("await browser.storage.local.remove('settings'); return true;")
        r.back()
        tip = r.in_page("return content.document.querySelector('[data-tempo-overlay]').openOrClosedShadowRoot.querySelector('.rate').title;")
        if tip != texts["controlTitle"]:
            problems.append(f"the control on the video says {tip}")
        named = r.chrome("const e = WebExtensionPolicy.getByID(arguments[0]); return [e.name, e.extension.manifest.description];", "tempo-video-speed@c4rcer")
        if named != [texts["extensionName"], texts["extensionDescription"]]:
            problems.append(f"the list of add-ons says {named}")
        seen[folder] = inside[3]
        check(f"{folder}: popup, settings page, control and add-on list are in the language, and everything fits", not problems, problems or inside[3])
    check("the languages really differ", len(set(seen.values())) == len(LANGUAGES), seen)
    r.ext = None
    r.language("nl")
    r.install()
    r.back()
    check("any other language gets English", r.popup("mediaInfo")[0] == seen["en"], r.popup("mediaInfo"))


PARTS = [speeds, youtube, keys, frames, life, places, wheel, private, always_private, update, settings, silence, languages]


def main():
    wanted = [a for a in sys.argv[1:] if not a.startswith("-")]
    for part in PARTS:
        if wanted and part.__name__ not in wanted:
            continue
        print(f"---- {part.__name__}", flush=True)
        rig = None
        try:
            rig = Rig(PAGES, headed="--headed" in sys.argv, prefs=getattr(part, "prefs", None))
            part(rig)
        except Exception as e:  # noqa: BLE001 - a part that breaks off must not take the others with it
            check(f"{part.__name__} ran to its end", False, f"{type(e).__name__}: {str(e)[:300]}")
        finally:
            if rig:
                rig.close()
    failed = [n for n, ok in results if not ok]
    print(f"\n{len(results) - len(failed)}/{len(results)} passed")
    if failed:
        print("FAILED: " + ", ".join(failed))
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
