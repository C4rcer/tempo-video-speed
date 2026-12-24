"""End-to-end test of Tempo in a real Firefox (Selenium + geckodriver).

  python -m pip install selenium        (once, ideally in a venv)
  python tools/release.py build
  python tests/e2e_firefox.py [--headed]

Loads the built zip as a temporary add-on in a throwaway profile, serves
tests/test-page.html on 127.0.0.1:8931 and drives keys, popup and options.
"""
import http.server
import json
import math
import random
import shutil
import struct
import sys
import tempfile
import threading
import time
import zipfile
from pathlib import Path

from selenium import webdriver
from selenium.webdriver.common.action_chains import ActionChains
from selenium.webdriver.common.actions import interaction
from selenium.webdriver.common.actions.action_builder import ActionBuilder
from selenium.webdriver.common.actions.pointer_input import PointerInput
from selenium.webdriver.common.by import By
from selenium.webdriver.firefox.options import Options
from selenium.webdriver.firefox.service import Service

ROOT = Path(__file__).resolve().parents[1]
ADDON_ID = "tempo-video-speed@c4rcer"
WIDGET_ID = "tempo-video-speed_c4rcer-browser-action"  # Firefox's id for Tempo's toolbar button
UUID = "6f1c2c1e-7e3a-4b8a-9d55-7e3a00c0ffee"
PORT = 8931
BASE = f"http://127.0.0.1:{PORT}/test-page.html"
EXT = f"moz-extension://{UUID}"
HEADED = "--headed" in sys.argv

results = []


def check(name, ok, detail=""):
    results.append((name, bool(ok)))
    print(("PASS " if ok else "FAIL ") + name + (f"  [{detail}]" if detail else ""), flush=True)


def wait(fn, timeout=10.0, step=0.1):
    end = time.time() + timeout
    last = None
    while time.time() < end:
        try:
            last = fn()
            if last:
                return last
        except Exception as e:  # noqa: BLE001
            last = e
        time.sleep(step)
    return last


OTHER_HOST = "tempo-other.test"  # mapped to 127.0.0.1: the same server seen as another site
LONG_HOST = "averyveryveryveryveryverylongsitenamewithouthyphens.test"  # a site name with nowhere to break
# The sound for the skip-silence checks: (kind, seconds). 32.1 s in all (Tempo
# leaves clips under 30 s alone), with one long pause from 10.1 s to 30.1 s for
# the checks that need a skip to last a while.
PATTERN = [("tone", 1.0), ("quiet", 2.0), ("tone", 1.0), ("quiet", 0.3), ("tone", 0.8), ("quiet", 3.0), ("tone", 2.0),
           ("quiet", 20.0), ("tone", 2.0)]


def pattern_wav(rate=16000):
    """Bursts of a 300 Hz tone at a quarter of full scale, and pauses with faint room noise (about -66 dB)."""
    rnd = random.Random(7)
    out = []
    for kind, secs in PATTERN:
        n = int(secs * rate)
        if kind == "tone":
            for i in range(n):
                fade = min(1.0, i / 160, (n - i) / 160)  # 10 ms in and out, no clicks
                out.append(int(32767 * 0.25 * fade * math.sin(2 * math.pi * 300 * i / rate)))
        else:
            out.extend(int(32767 * 0.0005 * (rnd.random() * 2 - 1)) for _ in range(n))
    data = struct.pack("<%dh" % len(out), *out)
    head = (b"RIFF" + struct.pack("<I", 36 + len(data)) + b"WAVEfmt " + struct.pack("<IHHIIHH", 16, 1, 1, rate, rate * 2, 2, 16)
            + b"data" + struct.pack("<I", len(data)))
    return head + data


def serve():
    wav = pattern_wav()

    class Handler(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, directory=str(ROOT / "tests"), **kwargs)

        def log_message(self, *args):
            pass

        def do_GET(self):
            if self.path.startswith("/pattern.wav"):
                # No Access-Control-Allow-Origin: seen from another site, this sound is not shared.
                self.send_response(200)
                self.send_header("Content-Type", "audio/wav")
                self.send_header("Content-Length", str(len(wav)))
                self.end_headers()
                try:
                    self.wfile.write(wav)
                except OSError:
                    pass
                return
            super().do_GET()

    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd


def check_milestone_card(api):
    """The shared thank-you card, driven directly on the extension page that is open now:
    the first card a user ever gets asks for a rating, later ones for a tip. Leaves storage as it found it."""
    out = api("""
      const m = await import('/shared/support.js');
      const lists = await import('/shared/more-addons.js');
      const self = lists.ADDONS.find((a) => a.id === browser.runtime.id);
      const KEY = 'supportNudge';
      const saved = (await browser.storage.local.get(KEY))[KEY];
      const box = document.createElement('div');
      document.body.append(box);
      box.addEventListener('click', (e) => e.preventDefault(), true);  // a test click must not open AMO or Ko-fi
      const fact = (n) => `Fact ${n}.`;
      const stored = async () => (await browser.storage.local.get(KEY))[KEY];
      const settle = async (pred) => {
        for (let i = 0; i < 60; i++) {
          const s = await stored();
          if (s && pred(s)) return s;
          await new Promise((r) => setTimeout(r, 50));
        }
        return (await stored()) || null;
      };
      const snap = () => {
        const rate = box.querySelector('a[data-rate-ask]');
        const tip = box.querySelector('a[data-support]');
        return {
          text: box.querySelector('p') ? box.querySelector('p').textContent : '',
          rate: rate ? rate.href : null, rateLabel: rate ? rate.textContent.trim() : null,
          rateNewTab: rate ? rate.target === '_blank' && rate.rel === 'noopener' : null,
          tip: tip ? tip.href : null,
          buttons: [...box.querySelectorAll('button')].map((b) => b.textContent),
        };
      };
      const out = { slug: self ? self.slug : null, name: self ? self.name : null };
      try {
        await browser.storage.local.remove(KEY);
        out.early = await m.maybeShowMilestone(box, 4, [5, 50], fact);
        out.shown1 = await m.maybeShowMilestone(box, 5, [5, 50], fact);
        out.first = snap();
        box.querySelectorAll('button')[0].click();  // Not now
        out.after1 = await settle((s) => (s.seen || []).includes(5));
        out.hidden1 = box.hidden;
        out.again = await m.maybeShowMilestone(box, 5, [5, 50], fact);
        out.shown2 = await m.maybeShowMilestone(box, 50, [5, 50], fact);
        out.second = snap();
        box.querySelectorAll('button')[1].click();  // Don't ask again
        out.after2 = await settle((s) => s.optOut === true);
        out.afterOptOut = await m.maybeShowMilestone(box, 500, [5, 50, 500], fact);
        // Someone who saw a tip card under an older version: no rating ask recorded yet.
        await browser.storage.local.set({ [KEY]: { seen: [5], optOut: false } });
        out.shown3 = await m.maybeShowMilestone(box, 50, [5, 50], fact);
        out.third = snap();
        const link = box.querySelector('a[data-rate-ask]');
        if (link) link.click();
        out.after3 = await settle((s) => s.rateAsked === true && (s.seen || []).includes(50));
      } finally {
        if (saved === undefined) await browser.storage.local.remove(KEY);
        else await browser.storage.local.set({ [KEY]: saved });
        box.remove();
      }
      return out;
    """)
    out = out if isinstance(out, dict) else {"error": out}
    amo = "https://addons.mozilla.org/firefox/addon/%s/" % out.get("slug")
    first, second, third = (out.get(k) or {} for k in ("first", "second", "third"))
    check("thank-you card: nothing before the first milestone", out.get("early") is False, out.get("error") or out.get("early"))
    check("thank-you card: the first one a user ever gets asks for a rating, not a tip",
          out.get("shown1") is True and bool(out.get("slug")) and first.get("rate") == amo and first.get("rateNewTab") is True
          and first.get("tip") is None and first.get("rateLabel") == "\u2605 Rate %s" % out.get("name")
          and first.get("text") == "Fact 5. It's free, with no ads and no tracking. If it's useful to you, a rating on Firefox Add-ons helps other people find it."
          and first.get("buttons") == ["Not now", "Don't ask again"], first)
    check("thank-you card: 'Not now' closes it and that milestone never comes back",
          out.get("hidden1") is True and 5 in ((out.get("after1") or {}).get("seen") or [])
          and (out.get("after1") or {}).get("rateAsked") is True and out.get("again") is False, (out.get("after1"), out.get("again")))
    check("thank-you card: the next milestone asks for a tip on Ko-fi",
          out.get("shown2") is True and second.get("tip") == "https://ko-fi.com/carcer7378" and second.get("rate") is None
          and second.get("text") == "Fact 50. It's free, with no ads and no tracking. If that's worth a coffee, tips keep it maintained.", second)
    check("thank-you card: 'Don't ask again' is final",
          (out.get("after2") or {}).get("optOut") is True and out.get("afterOptOut") is False, (out.get("after2"), out.get("afterOptOut")))
    check("thank-you card: someone who saw a tip card under an older version is asked to rate once",
          out.get("shown3") is True and third.get("rate") == amo and third.get("tip") is None
          and (out.get("after3") or {}).get("rateAsked") is True and 50 in ((out.get("after3") or {}).get("seen") or []), (third, out.get("after3")))


def main():
    zips = sorted((ROOT / "dist").glob("*.zip"), key=lambda p: p.stat().st_mtime)
    if not zips:
        sys.exit("build first: python tools/release.py build")
    httpd = serve()

    opts = Options()
    opts.binary_location = r"C:\Program Files\Mozilla Firefox\firefox.exe"
    if not HEADED:
        opts.add_argument("-headless")
    opts.set_preference("extensions.webextensions.uuids", json.dumps({ADDON_ID: UUID}))
    opts.set_preference("media.autoplay.default", 0)
    opts.set_preference("media.autoplay.blocking_policy", 0)
    opts.set_preference("media.volume_scale", "0.0")  # muted: the test page plays a tone, nothing should be audible
    opts.set_preference("network.dns.localDomains", OTHER_HOST + "," + LONG_HOST)
    downloads = Path(tempfile.mkdtemp(prefix="tempo-dl-"))  # where "Export to a file" lands
    opts.set_preference("browser.download.folderList", 2)
    opts.set_preference("browser.download.dir", str(downloads))
    opts.set_preference("browser.download.useDownloadDir", True)
    opts.set_preference("browser.download.alwaysOpenPanel", False)
    driver = webdriver.Firefox(options=opts, service=Service(service_args=["--allow-system-access"]))
    driver.set_window_size(1280, 900)
    js = driver.execute_script

    def ext_call(code):
        """Run async code with the WebExtension API inside an extension page."""
        return driver.execute_async_script(
            "const done = arguments[arguments.length - 1];"
            f"(async () => {{ {code} }})().then(done, (e) => done('ERR ' + e));"
        )

    unpacked = None
    try:
        # Install the *built zip*, extracted, by path. Handing geckodriver the zip
        # itself installs from a temp copy it deletes, so content scripts then
        # fail to load ("Unable to load script").
        unpacked = Path(tempfile.mkdtemp(prefix="tempo-e2e-"))
        with zipfile.ZipFile(zips[-1]) as z:
            z.extractall(unpacked)
        version = json.loads((unpacked / "manifest.json").read_text(encoding="utf-8"))["version"]
        driver.execute("INSTALL_ADDON", {"path": str(unpacked), "temporary": True})
        time.sleep(1.0)

        def load(url=BASE):
            driver.get(url)
            driver.execute_async_script(
                "const d = arguments[arguments.length - 1]; window.ready.then(() => d(true));")
            js("""
              const vids = [document.getElementById('main'),
                            document.getElementById('shadowHost')?.shadowRoot?.getElementById('shadowVideo'),
                            document.getElementById('frame')?.contentDocument?.getElementById('main')];
              for (const v of vids) if (v) { v.loop = true; v.play(); }
            """)

        main_rate = lambda: js("return document.getElementById('main').playbackRate")  # noqa: E731
        shadow_rate = lambda: js(  # noqa: E731
            "return document.getElementById('shadowHost').shadowRoot.getElementById('shadowVideo').playbackRate")
        frame_rate = lambda: js(  # noqa: E731
            "return document.getElementById('frame').contentDocument.getElementById('main').playbackRate")
        keys = lambda s: ActionChains(driver).send_keys(s).perform()  # noqa: E731

        def focus_page():
            js("document.activeElement && document.activeElement.blur(); window.focus();")
            driver.find_element(By.ID, "title").click()

        def background_state():
            with driver.context("chrome"):
                return driver.execute_script(
                    "return WebExtensionPolicy.getByID(arguments[0]).extension.backgroundState;", ADDON_ID)

        def stop_background():
            """What Firefox does after 30 s without work: stop the background script."""
            with driver.context("chrome"):
                driver.execute_async_script(
                    "const done = arguments[arguments.length - 1];"
                    "WebExtensionPolicy.getByID(arguments[0]).extension.terminateBackground()"
                    ".then(() => done(true), (e) => done('ERR ' + e));", ADDON_ID)
            return wait(lambda: background_state() == "stopped", 5) is True

        # ---- basic control
        load()
        check("starts at 1x", abs(main_rate() - 1) < 0.001, main_rate())
        check("overlay injected on main video",
              wait(lambda: js("return document.querySelectorAll('[data-tempo-overlay]').length") >= 1))
        focus_page()
        keys("ddddd")
        check("D x5 -> 1.5x", wait(lambda: abs(main_rate() - 1.5) < 0.001), main_rate())
        check("shadow-DOM player follows", wait(lambda: abs(shadow_rate() - 1.5) < 0.001), shadow_rate())
        check("iframe player follows (broadcast)", wait(lambda: abs(frame_rate() - 1.5) < 0.001), frame_rate())
        keys("ss")
        check("S x2 -> 1.3x", wait(lambda: abs(main_rate() - 1.3) < 0.001), main_rate())
        keys("dd")

        # ---- typing in a text box must not trigger shortcuts
        js("const i = document.createElement('input'); i.id = 'box'; document.querySelector('.wrap').prepend(i); i.focus();")
        keys("ddd")
        check("keys ignored while typing", abs(main_rate() - 1.5) < 0.001, main_rate())
        js("document.getElementById('box').remove()")

        # ---- per-site memory survives reload
        load()
        check("site speed remembered after reload", wait(lambda: abs(main_rate() - 1.5) < 0.001), main_rate())

        # ---- site resets speed while loading the next video -> Tempo re-applies
        js("const v = document.getElementById('main'); const s = v.src; v.src = s; v.playbackRate = 1; v.play();")
        time.sleep(1.0)
        check("site reset to 1x on new video is undone", abs(main_rate() - 1.5) < 0.001, main_rate())

        # ---- user picks a speed in the site's own menu after playback -> adopted
        time.sleep(3.0)
        js("""const b = document.createElement('button'); b.id = 'siteMenu'; b.textContent = '1.25x';
              b.style.cssText = 'position: fixed; right: 0; bottom: 0; z-index: 9';
              b.addEventListener('click', () => { document.getElementById('main').playbackRate = 1.25; });
              document.body.append(b);""")
        driver.find_element(By.ID, "siteMenu").click()
        time.sleep(0.8)
        js("document.getElementById('siteMenu').remove()")
        check("site-menu speed adopted", abs(main_rate() - 1.25) < 0.001, main_rate())
        check("adopted speed broadcast to iframe", wait(lambda: abs(frame_rate() - 1.25) < 0.001), frame_rate())

        # ---- reset toggle and favourite
        focus_page()
        keys("r")
        check("R -> 1x", wait(lambda: abs(main_rate() - 1) < 0.001), main_rate())
        keys("r")
        check("R again -> back to 1.25x", wait(lambda: abs(main_rate() - 1.25) < 0.001), main_rate())
        keys("g")
        check("G -> favourite 1.8x", wait(lambda: abs(main_rate() - 1.8) < 0.001), main_rate())
        keys("g")
        check("G again -> 1x", wait(lambda: abs(main_rate() - 1) < 0.001), main_rate())
        keys("ddddd")
        wait(lambda: abs(main_rate() - 1.5) < 0.001)

        # ---- seek keys
        t0 = js("return document.getElementById('main').currentTime")
        keys("z")
        t1 = js("return document.getElementById('main').currentTime")
        check("Z rewinds", t1 < t0 or t1 < 0.5, f"{t0:.2f} -> {t1:.2f}")

        # ---- overlay buttons don't pause the player and change speed
        js("document.getElementById('main').play()")
        time.sleep(0.3)

        # ---- popup (opened as a tab with ?tab=<id>)
        page_handle = driver.current_window_handle
        driver.switch_to.new_window("tab")
        driver.get(f"{EXT}/popup/popup.html")
        tab_id = ext_call(f"const t = (await browser.tabs.query({{}})).find((x) => x.url.startsWith('{BASE}')); return t ? t.id : null;")
        check("extension API reachable from test harness", isinstance(tab_id, int), tab_id)
        perms = ext_call("return await browser.permissions.contains({origins: ['<all_urls>']});")
        check("host permission granted at install", perms is True, perms)
        driver.get(f"{EXT}/popup/popup.html?tab={tab_id}")
        check("popup shows current speed", wait(lambda: driver.find_element(By.ID, "rate").text == "1.5\u00d7"),
              driver.find_element(By.ID, "rate").text)
        info = wait(lambda: driver.find_element(By.ID, "mediaInfo").text)
        check("popup sees the page's media", "Controlling" in (info or ""), info)
        hint = driver.find_element(By.ID, "keysHint").text
        check("popup's shortcut hint names the hold key and its speed", hint == "S / D speed, R reset, hold A 3\u00d7", hint)
        driver.find_element(By.CSS_SELECTOR, '#presets button[data-rate="2"]').click()
        driver.switch_to.window(page_handle)
        check("popup preset 2x applied to page", wait(lambda: abs(main_rate() - 2) < 0.001), main_rate())
        check("popup preset reaches iframe", wait(lambda: abs(frame_rate() - 2) < 0.001), frame_rate())

        # ---- site toggle off -> the speed the site itself has (1.25x, picked in its own menu), and control removed
        driver.switch_to.window(driver.window_handles[-1])
        driver.get(f"{EXT}/popup/popup.html?tab={tab_id}")
        wait(lambda: driver.find_element(By.CSS_SELECTOR, "#siteLabel strong").text == "127.0.0.1")
        driver.find_element(By.ID, "siteEnabled").click()
        driver.switch_to.window(page_handle)
        check("disabling site gives the video the site's own speed again", wait(lambda: abs(main_rate() - 1.25) < 0.001), main_rate())
        check("disabling site removes control",
              wait(lambda: js("return document.querySelectorAll('[data-tempo-overlay]').length") == 0))
        driver.switch_to.window(driver.window_handles[-1])
        driver.find_element(By.ID, "siteEnabled").click()
        driver.switch_to.window(page_handle)
        check("re-enabling restores remembered 2x", wait(lambda: abs(main_rate() - 2) < 0.001), main_rate())
        check("and a player inside shadow DOM is picked up again",
              wait(lambda: abs(shadow_rate() - 2) < 0.001, 4) is True, shadow_rate())

        # ---- hold key (A): the hold speed while it is down, and nothing of it is remembered
        def hold(down, ch="a"):
            chain = ActionChains(driver)
            (chain.key_down(ch) if down else chain.key_up(ch)).perform()

        def site_rate():
            driver.switch_to.window(driver.window_handles[-1])
            try:
                return ext_call("const {sites = {}} = await browser.storage.local.get('sites'); return sites['127.0.0.1'] ?? 1;")
            finally:
                driver.switch_to.window(page_handle)

        near = lambda fn, want: wait(lambda: abs(fn() - want) < 0.001, 4) is True  # noqa: E731
        saved_before = site_rate()
        focus_page()
        hold(True)
        check("holding A plays at the hold speed (3x)", near(main_rate, 3), main_rate())
        check("the shadow-DOM player and the embedded player follow",
              near(shadow_rate, 3) and near(frame_rate, 3), (shadow_rate(), frame_rate()))
        js("""window.sawFirst = []; window.sawPage = [];
              window.addEventListener('keydown', (e) => window.sawFirst.push([e.key, e.repeat, e.defaultPrevented]), true);
              document.addEventListener('keydown', (e) => window.sawPage.push(e.key));""")
        hold(True)  # down again while it is down: what a held key sends
        time.sleep(0.3)
        saw = js("return [window.sawFirst, window.sawPage]")
        check("the key's auto-repeat while it is down is kept from the page and changes nothing",
              saw == [[["a", True, True]], []] and abs(main_rate() - 3) < 0.001, (saw, main_rate()))
        js("document.getElementById('main').playbackRate = 1.25")  # the site's own menu, mid-hold
        time.sleep(0.6)
        hold(False)
        check("letting go returns to the remembered speed, everywhere",
              near(main_rate, 2) and near(shadow_rate, 2) and near(frame_rate, 2), (main_rate(), shadow_rate(), frame_rate()))
        time.sleep(0.5)
        check("neither the hold speed nor a speed the site set during the hold is remembered",
              site_rate() == saved_before == 2 and abs(main_rate() - 2) < 0.001, (saved_before, site_rate(), main_rate()))
        focus_page()
        hold(True)
        hold(False)
        time.sleep(0.5)
        check("a quick tap ends at the remembered speed", abs(main_rate() - 2) < 0.001, main_rate())
        hold(True)
        wait(lambda: abs(main_rate() - 3) < 0.001, 4)
        keys("s")
        check("another speed key during a hold replaces it: slower steps from the remembered speed",
              near(main_rate, 1.9), main_rate())
        hold(False)
        time.sleep(0.4)
        check("and letting go afterwards changes nothing more", abs(main_rate() - 1.9) < 0.001, main_rate())
        keys("d")
        wait(lambda: abs(main_rate() - 2) < 0.001, 4)
        js("const i = document.createElement('input'); i.id = 'box'; document.querySelector('.wrap').prepend(i); i.focus();")
        hold(True)
        time.sleep(0.5)
        typed = js("return document.getElementById('box').value")
        hold(False)
        check("the hold key is ignored while typing, and the letter is typed", abs(main_rate() - 2) < 0.001 and typed == "a",
              (main_rate(), typed))
        js("document.getElementById('box').remove()")
        focus_page()
        hold(True)
        wait(lambda: abs(main_rate() - 3) < 0.001, 4)
        js("window.dispatchEvent(new Event('blur'))")  # the window loses the keyboard with the key still down
        check("a window that loses the keyboard lets go of the hold", near(main_rate, 2) and near(frame_rate, 2),
              (main_rate(), frame_rate()))
        hold(False)
        focus_page()
        hold(True)
        wait(lambda: abs(main_rate() - 3) < 0.001, 4)
        driver.switch_to.window(driver.window_handles[-1])  # the tab is hidden with the key still down
        time.sleep(0.6)
        driver.switch_to.window(page_handle)
        check("a tab that is hidden lets go of the hold", near(main_rate, 2) and near(frame_rate, 2), (main_rate(), frame_rate()))
        hold(False)
        time.sleep(0.4)
        check("and the key coming up later changes nothing", abs(main_rate() - 2) < 0.001 and site_rate() == 2,
              (main_rate(), site_rate()))
        load()
        check("the remembered speed is unchanged after a reload", near(main_rate, 2), main_rate())

        # ---- options: rebind "faster" to F
        driver.switch_to.window(driver.window_handles[-1])
        driver.get(f"{EXT}/options/options.html")
        wait(lambda: driver.find_elements(By.CSS_SELECTOR, ".key-btn"))
        sites_text = wait(lambda: driver.find_element(By.ID, "sites").text)
        check("options lists remembered site", "127.0.0.1" in (sites_text or ""), sites_text)
        # ---- settings: rate link and "More free add-ons" (expected list comes from the shared file)
        more = wait(lambda: ext_call("""
          const items = [...document.querySelectorAll('#moreAddons .more-item a')];
          if (!items.length) return null;
          const rate = document.querySelector('[data-rate]');
          const all = document.querySelector('[data-more-all]');
          const m = await import('/shared/more-addons.js');
          const me = browser.runtime.id;
          const self = m.ADDONS.find((a) => a.id === me);
          const fake = [{id: 'a', live: true, android: false}, {id: 'b', live: true, android: true},
                        {id: 'self', live: true, android: true}, {id: 'c', live: false, android: true}];
          return {
            names: items.map((a) => a.querySelector('.more-name').textContent),
            expected: m.ADDONS.filter((a) => a.live && a.id !== me).map((a) => a.name),
            left_out: m.ADDONS.filter((a) => !a.live || a.id === me).map((a) => a.name),
            self_slug: self ? self.slug : null, self_live: self ? self.live : null,
            hrefs: items.map((a) => a.href),
            newTab: items.every((a) => a.target === '_blank' && a.rel === 'noopener'),
            rate: rate.hidden ? null : rate.href, rateNewTab: rate.target === '_blank',
            all: all.href,
            androidPick: m.moreAddons('self', 'android', fake).map((x) => x.id),
            desktopPick: m.moreAddons('self', 'win', fake).map((x) => x.id),
          };
        """))
        more = more if isinstance(more, dict) else {}
        check("this add-on is marked live in the shared add-on list", more.get("self_live") is True, more.get("self_slug"))
        check("settings page lists every other live add-on, in order",
              bool(more.get("names")) and more.get("names") == more.get("expected"), (more.get("names"), more.get("expected")))
        check("it leaves out itself and add-ons still in review",
              bool(more.get("names")) and not set(more["names"]) & set(more.get("left_out") or []), more.get("left_out"))
        check("each listed add-on links to its AMO page in a new tab",
              bool(more.get("hrefs")) and all(h.startswith("https://addons.mozilla.org/firefox/addon/") for h in more["hrefs"])
              and more.get("newTab") is True, more.get("hrefs"))
        check("rate link opens this add-on's own AMO page",
              bool(more.get("self_slug")) and more.get("rate") == "https://addons.mozilla.org/firefox/addon/%s/" % more.get("self_slug")
              and more.get("rateNewTab") is True, more.get("rate"))
        check("see-all link opens the author's AMO page",
              more.get("all") == "https://addons.mozilla.org/firefox/user/20013808/", more.get("all"))
        check("list skips itself and unreleased add-ons, and desktop-only ones on Android",
              more.get("desktopPick") == ["a", "b"] and more.get("androidPick") == ["b"],
              (more.get("desktopPick"), more.get("androidPick")))
        check_milestone_card(ext_call)
        rows = js("return [...document.querySelectorAll('.key-row')].map((r) => [r.querySelector('span').textContent, r.querySelector('button').textContent]);")
        check("settings list the hold key with the other shortcuts",
              len(rows) == 9 and rows[7] == ["Hold speed (as long as the key is down)", "A"], rows)
        merged = ext_call("""
          const m = await import('/shared/settings.js');
          return {
            fresh: m.mergeSettings(undefined).keys.hold,
            older: m.mergeSettings({keys: {slower: 's', faster: 'd'}}).keys.hold,
            taken: m.mergeSettings({keys: {faster: 'a'}}).keys,
            chosen: m.mergeSettings({keys: {faster: 'a', hold: 'h'}}).keys.hold,
            off: m.mergeSettings({keys: {hold: ''}}).keys.hold,
            speed: [m.mergeSettings({}).holdSpeed, m.mergeSettings({holdSpeed: 99}).holdSpeed, m.mergeSettings({holdSpeed: 'x'}).holdSpeed],
          };""")
        merged = merged if isinstance(merged, dict) else {"error": merged}
        check("someone updating from an older version gets the hold key on A",
              merged.get("fresh") == "a" and merged.get("older") == "a", merged)
        check("unless they already use A for something else: then it stays off and their key keeps its action",
              (merged.get("taken") or {}).get("hold") == "" and (merged.get("taken") or {}).get("faster") == "a"
              and merged.get("chosen") == "h" and merged.get("off") == "", merged)
        check("the hold speed is kept within Tempo's range", merged.get("speed") == [3, 16, 1], merged.get("speed"))
        box = driver.find_element(By.ID, "holdSpeed")
        check("settings show the hold speed", box.get_attribute("value") == "3", box.get_attribute("value"))
        js("const b = document.getElementById('holdSpeed'); b.value = '2.5'; b.dispatchEvent(new Event('change', {bubbles: true}));")
        saved_hold = wait(lambda: ext_call("const {settings} = await browser.storage.local.get('settings'); return settings && settings.holdSpeed;") == 2.5)
        check("a new hold speed is saved", saved_hold is True)
        driver.find_elements(By.CSS_SELECTOR, ".key-btn")[1].click()
        ActionChains(driver).send_keys("f").perform()
        stored = wait(lambda: ext_call("const {settings} = await browser.storage.local.get('settings'); return settings && settings.keys.faster;") == "f")
        check("rebinding saved", stored is True)
        driver.switch_to.window(page_handle)
        focus_page()
        keys("f")
        check("new key F works", wait(lambda: abs(main_rate() - 2.1) < 0.001), main_rate())
        keys("d")
        time.sleep(0.4)
        check("old key D no longer bound", abs(main_rate() - 2.1) < 0.001, main_rate())
        hold(True)
        check("the changed hold speed (2.5x) applies without a reload", near(main_rate, 2.5), main_rate())
        hold(False)
        check("and letting go returns to 2.1x", near(main_rate, 2.1), main_rate())

        # ---- key relay into an iframe-only page
        load(BASE + "?relay=1")
        before = frame_rate()
        focus_page()
        keys("s")
        check("key in top page reaches iframe player", wait(lambda: abs(frame_rate() - (before - 0.1)) < 0.001),
              f"{before} -> {frame_rate()}")
        # Firefox stops the idle background script after 30 s. The relay must not
        # depend on anything that script remembered.
        check("background script stopped, as Firefox does when it is idle", stop_background(), background_state())
        focus_page()
        keys("s")
        check("key in top page still reaches the iframe player after the background script was stopped",
              wait(lambda: abs(frame_rate() - (before - 0.2)) < 0.001), f"{before} -> {frame_rate()}")
        focus_page()
        hold(True)
        check("holding the key in the top page reaches the embedded player", near(frame_rate, 2.5), frame_rate())
        check("background script stopped while the key is down", stop_background(), background_state())
        hold(False)
        check("letting go still reaches the embedded player after that",
              near(frame_rate, round(before - 0.2, 2)), f"{frame_rate()} vs {before - 0.2}")
        driver.switch_to.window(driver.window_handles[-1])
        want_badge = ("%.2f" % (before - 0.2)).rstrip("0").rstrip(".")
        badge = wait(lambda: ext_call(f"return await browser.action.getBadgeText({{tabId: {tab_id}}});") == want_badge, 4)
        check("and the badge still shows that tab's speed", badge is True,
              ext_call(f"return await browser.action.getBadgeText({{tabId: {tab_id}}});"))
        driver.switch_to.window(page_handle)

        # ---- a site's own single-key shortcuts: a page with no player, only <audio> elements
        load(BASE + "?keys=1")
        driver.switch_to.window(driver.window_handles[-1])
        bound = ext_call("const {settings} = await browser.storage.local.get('settings'); return Object.values(settings.keys).filter(Boolean);")
        driver.switch_to.window(page_handle)

        def stored_site_rate():
            driver.switch_to.window(driver.window_handles[-1])
            try:
                return ext_call("const {sites = {}} = await browser.storage.local.get('sites'); return sites['127.0.0.1'] ?? 1;")
            finally:
                driver.switch_to.window(page_handle)

        def press(chars):
            js("window.seen.length = 0;")
            focus_page()
            for k in chars:
                keys(k)
            time.sleep(0.4)
            return js("return window.seen")

        rate_before = stored_site_rate()
        seen = press(bound)
        check("an audio element that never played leaves the page all of its keys, the hold key included",
              len(bound) == 8 and "a" in bound and seen == bound, (bound, seen))
        js("const a = document.getElementById('ping'); a.src = window.makeWav(1); a.play();")
        wait(lambda: js("return document.getElementById('ping').ended"), 6)
        seen = press(bound)
        check("a short sound that has played (a notification ping) still leaves the page its keys",
              js("return document.getElementById('ping').ended") is True and seen == bound, seen)
        check("and none of those key presses changed the speed remembered for the site",
              stored_site_rate() == rate_before, (rate_before, stored_site_rate()))
        pod_rate = lambda: js("return document.getElementById('podcast').playbackRate")  # noqa: E731
        js("const a = document.getElementById('podcast'); a.src = window.makeWav(40); a.play();")
        wait(lambda: js("return document.getElementById('podcast').currentTime") > 0.3, 6)
        r0 = pod_rate()
        seen = press("s")
        check("long audio that is playing gets the key, and the page does not",
              wait(lambda: abs(pod_rate() - (r0 - 0.1)) < 0.001) is True and seen == [], (r0, pod_rate(), seen))
        js("document.getElementById('podcast').pause();")
        time.sleep(0.3)
        seen = press("s")
        check("paused long audio that has played still gets the key",
              wait(lambda: abs(pod_rate() - (r0 - 0.2)) < 0.001) is True and seen == [], (r0, pod_rate(), seen))
        remembered = round(r0 - 0.2, 2)
        js("window.seen.length = 0;")
        focus_page()
        hold(True)
        check("long audio follows the hold key, and the page does not see it",
              near(pod_rate, 2.5) and js("return window.seen") == [], (pod_rate(), js("return window.seen")))
        hold(False)
        check("and returns to its speed", near(pod_rate, remembered), pod_rate())

        # ---- live streams stay at 1x (a remembered speed would stall them)
        load(BASE + "?live=stream")
        time.sleep(1.5)
        check("live stream stays at 1x", abs(main_rate() - 1) < 0.001, main_rate())
        driver.switch_to.window(driver.window_handles[-1])
        driver.get(f"{EXT}/popup/popup.html?tab={tab_id}")
        info = wait(lambda: driver.find_element(By.ID, "mediaInfo").text)
        check("popup explains the live hold", "Live stream" in (info or ""), info)
        check("popup shows the live stream's real speed", driver.find_element(By.ID, "rate").text == "1×",
              driver.find_element(By.ID, "rate").text)
        driver.switch_to.window(page_handle)
        js("const v = document.getElementById('main'); v.src = window.vodUrl; v.play();")
        check("next regular video gets the remembered speed",
              wait(lambda: abs(main_rate() - remembered) < 0.001), f"{main_rate()} vs {remembered}")
        js("window.goLive(); document.getElementById('main').play();")
        check("switching back to live returns to 1x", wait(lambda: abs(main_rate() - 1) < 0.001), main_rate())
        focus_page()
        keys("f")
        check("a speed picked for the live stream is used", near(main_rate, 1.1), main_rate())
        # A camera, a call or a shared screen is another matter: Firefox plays it at 1x whatever is set.
        load(BASE + "?live=camera")
        time.sleep(1.5)
        driver.switch_to.window(driver.window_handles[-1])
        driver.get(f"{EXT}/popup/popup.html?tab={tab_id}")
        info = wait(lambda: driver.find_element(By.ID, "mediaInfo").text)
        check("popup says that a camera picture or a call always plays at 1x",
              "camera" in (info or "") and driver.find_element(By.ID, "rate").text == "1×", info)
        driver.switch_to.window(page_handle)
        load(BASE + "?live=yt")
        time.sleep(1.5)
        check("YouTube-style live (player reports isLive) stays at 1x", abs(main_rate() - 1) < 0.001, main_rate())
        focus_page()
        hold(True)
        check("a live stream follows the hold key while it is down", near(main_rate, 2.5), main_rate())
        hold(False)
        check("and goes back to 1x, not to the remembered speed", near(main_rate, 1), main_rate())
        time.sleep(0.5)
        keys("f")
        check("faster on a live stream steps up from 1x, not the remembered speed",
              wait(lambda: abs(main_rate() - 1.1) < 0.001), main_rate())

        # ---- the on-video control can be dragged, and its place is remembered for the site
        load()

        def in_page(code, popup=False):
            """Run privileged code inside the page's process, where the control's closed shadow root can be
            read (`content` is the page's window), or with popup=True inside the real toolbar popup.
            Returns what the code evaluates to."""
            with driver.context("chrome"):
                driver.execute_script("""
                  const b = arguments[1] ? document.querySelector("browser.webextension-popup-browser") : gBrowser.selectedBrowser;
                  window.__tempoTest = b ? undefined : { value: null };
                  if (!b) return;
                  const mm = b.messageManager;
                  mm.addMessageListener("tempo-test", function once(m) {
                    mm.removeMessageListener("tempo-test", once);
                    window.__tempoTest = { value: m.data };
                  });
                  mm.loadFrameScript("data:," + encodeURIComponent(
                    "sendAsyncMessage('tempo-test', (() => { try { " + arguments[0] + " } catch (e) { return 'ERR ' + e; } })());"), false);
                """, code, popup)
                got = wait(lambda: driver.execute_script("return window.__tempoTest"), 4)
            return got["value"] if isinstance(got, dict) else None

        PILL = """
          const host = content.document.querySelector('#mainPlayer [data-tempo-overlay]');
          const pill = host && host.openOrClosedShadowRoot.querySelector('.pill');
          const v = content.document.getElementById('main').getBoundingClientRect();
          if (!pill) return null;
          const r = pill.getBoundingClientRect();
          return { x: r.left - v.left, y: r.top - v.top, w: r.width, h: r.height, right: v.right - r.right, bottom: v.bottom - r.bottom,
                   open: pill.classList.contains('open'), cls: pill.className, text: pill.querySelector('.rate').textContent,
                   vw: v.width, vh: v.height };"""

        def stored(key):
            driver.switch_to.window(driver.window_handles[-1])
            try:
                return ext_call(f"return (await browser.storage.local.get('{key}')).{key} ?? null;")
            finally:
                driver.switch_to.window(page_handle)

        def drag_pill(dx, dy, steps=6):
            """Press on the control's speed label, move, let go: a real mouse drag."""
            p = in_page(PILL)
            v = driver.find_element(By.ID, "main")
            ac = ActionChains(driver)
            # move_to_element_with_offset counts from the element's centre
            ac.move_to_element_with_offset(v, int(-p["vw"] / 2 + p["x"] + p["w"] / 2), int(-p["vh"] / 2 + p["y"] + p["h"] / 2))
            ac.click_and_hold()
            for i in range(steps):
                ac.move_by_offset(int(dx * (i + 1) / steps) - int(dx * i / steps), int(dy * (i + 1) / steps) - int(dy * i / steps))
            ac.release()
            ac.perform()
            time.sleep(0.4)

        start = in_page(PILL)
        check("the control starts in the top left corner of its video", isinstance(start, dict) and abs(start["x"] - 10) < 2 and abs(start["y"] - 10) < 2, start)
        v = driver.find_element(By.ID, "main")
        ActionChains(driver).move_to_element_with_offset(
            v, int(-start["vw"] / 2 + start["x"] + start["w"] / 2), int(-start["vh"] / 2 + start["y"] + start["h"] / 2)).click().perform()
        time.sleep(0.3)
        opened = in_page(PILL)
        check("a click on it still opens its buttons, moves nothing and stores nothing",
              opened["open"] is True and abs(opened["x"] - start["x"]) < 2 and stored("positions") in (None, {}), (opened, stored("positions")))
        js("document.getElementById('title').click()")
        was_playing = js("return !document.getElementById('main').paused")
        drag_pill(240, 150)
        moved = in_page(PILL)
        # The press was on the middle of the opened control. Dragged, it shows only the speed (as wide and high as at the
        # start), with its middle under the pointer; let go, it opens again under the mouse without moving its corner.
        want = (opened["x"] + opened["w"] / 2 + 240 - start["w"] / 2, opened["y"] + opened["h"] / 2 + 150 - start["h"] / 2)
        check("dragging moves the control with the mouse: the speed stays under the pointer",
              abs(moved["x"] - want[0]) < 8 and abs(moved["y"] - want[1]) < 8, (want, moved["x"], moved["y"]))
        check("the drag does not open the control, and the player under it is not paused or clicked",
              moved["open"] is False and was_playing and js("return !document.getElementById('main').paused"), moved)
        place = (stored("positions") or {}).get("127.0.0.1")
        check("its place is remembered for the site, as a share of the room in the video",
              isinstance(place, list) and len(place) == 2 and 0 < place[0] < 1 and 0 < place[1] < 1, stored("positions"))
        drag_pill(int(moved["vw"] - moved["x"] + 10), int(moved["vh"] - moved["y"] + 10))  # past the far corner
        edge = in_page(PILL)
        check("it can not be dragged out of its video", abs(edge["right"] - 10) < 3 and abs(edge["bottom"] - 10) < 3 and edge["x"] > 0, edge)
        check("the far corner is stored as 1, 1", (stored("positions") or {}).get("127.0.0.1") == [1, 1], stored("positions"))
        ActionChains(driver).move_to_element_with_offset(
            v, int(-edge["vw"] / 2 + edge["x"] + edge["w"] / 2), int(-edge["vh"] / 2 + edge["y"] + edge["h"] / 2)).perform()
        time.sleep(0.4)
        hovered = in_page(PILL)
        check("at the edge it still fits when its buttons show", hovered["w"] > edge["w"] + 40 and hovered["right"] > 8 and hovered["bottom"] > 8, hovered)
        js("document.getElementById('title').click()")
        drag_pill(-300, -200)
        mid = in_page(PILL)
        load()
        after = wait(lambda: (lambda p: p if isinstance(p, dict) and p["x"] > 20 else None)(in_page(PILL)), 5)
        check("after a reload the control is where it was left",
              isinstance(after, dict) and abs(after["x"] - mid["x"]) < 4 and abs(after["y"] - mid["y"]) < 4, (mid, after))
        driver.switch_to.window(driver.window_handles[-1])
        driver.get(f"{EXT}/options/options.html")
        check("settings say on how many sites it was moved", wait(lambda: driver.find_element(By.ID, "posCount").text == "Moved on 1 site.", 4),
              driver.find_element(By.ID, "posCount").text)
        driver.find_element(By.ID, "resetPositions").click()
        driver.switch_to.window(page_handle)
        back = wait(lambda: (lambda p: p if isinstance(p, dict) and abs(p["x"] - 10) < 2 else None)(in_page(PILL)), 5)
        check("'Back to the corner everywhere' puts it back at once, without a reload",
              isinstance(back, dict) and abs(back["y"] - 10) < 2 and stored("positions") in (None, {}), (back, stored("positions")))

        # ---- a player that lays a layer of its own over the video (YouTube's mobile site does, even while its
        # controls are hidden): the control moves up into the player, above that layer, so it can be pressed
        COVER = """
          const host = content.document.querySelector('#mainPlayer [data-tempo-overlay]');
          const pill = host && host.openOrClosedShadowRoot.querySelector('.pill');
          if (!pill) return null;
          const mid = (e) => { const r = e.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; };
          const v = content.document.getElementById('main').getBoundingClientRect();
          const r = pill.getBoundingClientRect();
          const [cx, cy] = mid(pill);
          const fs = content.document.fullscreenElement;
          return { parent: host.parentNode.id, onTop: content.document.elementFromPoint(cx, cy) === host, fs: fs ? fs.id : null,
                   x: r.left - v.left, y: r.top - v.top, w: r.width, left: r.left, cx, cy, open: pill.classList.contains('open'),
                   rate: mid(pill.querySelector('.rate')), faster: mid(pill.querySelector('[data-a=faster]')) };"""

        def cover():
            got = in_page(COVER)
            return got if isinstance(got, dict) else {"error": got}

        def mouse_at(x, y, click=False):
            """The mouse to a point in the window, and a click there."""
            ab = ActionBuilder(driver)
            ab.pointer_action.move_to_location(int(x), int(y))
            if click:
                ab.pointer_action.click()
            ab.perform()
            time.sleep(0.4)

        def tap_at(x, y):
            """A finger's tap, as on a touch screen."""
            ab = ActionBuilder(driver, mouse=PointerInput(interaction.POINTER_TOUCH, "finger"))
            ab.pointer_action.move_to_location(int(x), int(y)).pointer_down().pause(0.06).pointer_up()
            ab.perform()
            ab.clear_actions()
            time.sleep(0.4)

        def close_control():
            """Start a check from a closed control, whatever the one before left."""
            in_page("const h = content.document.querySelector('#mainPlayer [data-tempo-overlay]'); if (!h) return false;"
                    " h.openOrClosedShadowRoot.querySelector('.pill').classList.remove('open'); return true;")

        def playing_at():
            return (main_rate(), js("return document.getElementById('main').currentTime"))

        def same(a, b):
            return abs(a[0] - b[0]) < 0.001 and abs(a[1] - b[1]) < 0.05

        load(BASE + "?covered=1")
        mouse_at(5, 5)  # the mouse away from the control
        c = wait(lambda: (lambda p: p if p.get("parent") == "mainPlayer" else None)(cover()), 5) or cover()
        check("a control covered by the player's own layer moves up into the player", c.get("parent") == "mainPlayer", c)
        check("there it is on top of the layer, at its usual place on the video",
              c.get("onTop") is True and abs(c.get("x", -99) - 10) < 2 and abs(c.get("y", -99) - 10) < 2, c)
        r0 = main_rate()
        mouse_at(c.get("cx", 1), c.get("cy", 1))
        mouse_at(*cover().get("faster", (1, 1)), click=True)
        check("its + button works through the layer, the layer gets no press, and the video keeps playing",
              wait(lambda: abs(main_rate() - (r0 + 0.1)) < 0.001, 3) is True and js("return window.layerPresses") == 0
              and js("return !document.getElementById('main').paused"), (r0, main_rate(), js("return window.layerPresses")))

        # Touch: a tap on the closed control only opens it, even where a button shows up under the finger in the
        # middle of the tap (the tapped spot counts as hovered), and a tap on the speed closes it again.
        mouse_at(5, 5)
        close_control()
        js("const v = document.getElementById('main'); v.pause(); v.currentTime = 3;")
        c = wait(lambda: (lambda p: p if p.get("open") is False else None)(cover()), 3) or cover()
        was = playing_at()
        tap_at(c.get("left", 1) + 12, c.get("cy", 1))  # where the rewind button shows up
        tapped = cover()
        check("a finger tap on the closed control opens it, even where a button shows up under the finger, and presses nothing",
              tapped.get("open") is True and same(playing_at(), was) and js("return window.layerPresses") == 0, (tapped, was, playing_at()))
        tap_at(*tapped.get("rate", (1, 1)))
        check("a tap on the speed closes it again", cover().get("open") is False, cover())

        # A phone cannot hover at all: pointing at the control shows no buttons there, and a tap opens it.
        def pointer_caps(value):
            with driver.context("chrome"):
                if value is None:
                    driver.execute_script("Services.prefs.clearUserPref('ui.primaryPointerCapabilities');")
                else:
                    driver.execute_script("Services.prefs.setIntPref('ui.primaryPointerCapabilities', arguments[0]);", value)

        pointer_caps(1)  # a coarse pointer that cannot hover, like a phone's touch screen
        try:
            phone = wait(lambda: js("return matchMedia('(hover: none)').matches"), 3)
            mouse_at(5, 5)
            close_control()
            c = cover()
            mouse_at(c.get("cx", 1), c.get("cy", 1))
            pointed = cover()
            check("on a device that cannot hover, pointing at the closed control shows no buttons",
                  phone is True and c.get("open") is False and abs(pointed.get("w", 0) - c.get("w", -9)) < 1,
                  (phone, c.get("open"), c.get("w"), pointed.get("w")))
            mouse_at(5, 5)
            close_control()
            was = playing_at()
            tap_at(c.get("left", 1) + 12, c.get("cy", 1))
            tapped = cover()
            check("and a tap there opens it, pressing nothing", tapped.get("open") is True and same(playing_at(), was), (tapped, was, playing_at()))
            tap_at(*tapped.get("rate", (1, 1)))
        finally:
            pointer_caps(None)

        # Fullscreen on the video's own box: only what is inside it shows, so the control goes back next to the video.
        ActionChains(driver).double_click(driver.find_element(By.ID, "title")).perform()
        full = wait(lambda: (lambda p: p if p.get("fs") == "videoBox" and p.get("parent") == "videoBox" else None)(cover()), 5) or cover()
        check("in fullscreen the control goes back into the video's box, on top",
              full.get("fs") == "videoBox" and full.get("parent") == "videoBox" and full.get("onTop") is True, full)
        js("document.exitFullscreen()")
        after_fs = wait(lambda: (lambda p: p if p.get("fs") is None and p.get("parent") == "mainPlayer" else None)(cover()), 5) or cover()
        check("after fullscreen it moves up above the layer again", after_fs.get("parent") == "mainPlayer" and after_fs.get("onTop") is True, after_fs)

        # A layer laid over the video after the control was placed. While the video plays Tempo notices by itself
        # (see e2e_pages.py); on a paused one the first press goes to the layer and moves the control up, so the
        # next one reaches it.
        load(BASE + "?covered=late")
        mouse_at(5, 5)
        c = wait(lambda: (lambda p: p if p.get("parent") == "videoBox" else None)(cover()), 5) or cover()
        check("with nothing over the video the control stays next to it", c.get("parent") == "videoBox" and c.get("onTop") is True, c)
        js("document.getElementById('main').pause()")
        time.sleep(0.6)
        js("window.addLayer()")
        mouse_at(*c.get("rate", (1, 1)), click=True)
        first = cover()
        check("a layer laid over it later: the first press goes to the layer, moves the control up and opens nothing",
              js("return window.layerPresses") == 1 and first.get("parent") == "mainPlayer" and first.get("onTop") is True
              and first.get("open") is False, (js("return window.layerPresses"), first))
        mouse_at(*first.get("rate", (1, 1)))  # let the hover settle before reading where the speed is
        mouse_at(*cover().get("rate", (1, 1)), click=True)
        second = cover()
        check("and the next press reaches the control", js("return window.layerPresses") == 1 and second.get("open") is True,
              (js("return window.layerPresses"), second))

        # ---- backup: export, change things, import
        driver.switch_to.window(driver.window_handles[-1])
        driver.get(f"{EXT}/options/options.html")
        wait(lambda: driver.find_elements(By.CSS_SELECTOR, ".key-btn"))
        before = ext_call("return await browser.storage.local.get(['settings', 'sites', 'positions', 'lastSpeed', 'stats']);")
        for f in downloads.glob("*"):
            f.unlink()
        driver.find_element(By.ID, "exportBtn").click()
        saved = wait(lambda: [f for f in downloads.glob("tempo-settings-*.json") if f.stat().st_size > 0], 8)
        check("Export saves a dated .json file", bool(saved), list(downloads.glob("*")))
        backup = json.loads(saved[0].read_text(encoding="utf-8")) if saved else {}
        check("the file holds the settings, the speeds per site, and nothing about what was watched",
              backup.get("tempo") == 1 and backup.get("version") == version and backup.get("settings", {}).get("keys", {}).get("faster") == "f"
              and backup.get("sites") == before.get("sites") and sorted(backup) == ["exported", "positions", "settings", "sites", "tempo", "version"],
              sorted(backup))
        ext_call("""
          const { settings, sites } = await browser.storage.local.get(['settings', 'sites']);
          settings.step = 0.5; settings.keys.faster = 'k'; settings.blockedSites = ['example.org'];
          await browser.storage.local.set({ settings, sites: { 'other.example': 3 }, positions: { 'other.example': [0.5, 0.5] } });
          return true;""")
        junk = downloads / "notes.json"
        junk.write_text('{"hello": "world"}', encoding="utf-8")
        driver.find_element(By.ID, "importFile").send_keys(str(junk))
        check("a file that is not a Tempo backup is refused and changes nothing",
              wait(lambda: "not a Tempo backup" in driver.find_element(By.ID, "backupMsg").text, 4)
              and not driver.find_element(By.ID, "importBox").is_displayed()
              and ext_call("return (await browser.storage.local.get('settings')).settings.step;") == 0.5, driver.find_element(By.ID, "backupMsg").text)
        driver.find_element(By.ID, "importFile").send_keys(str(saved[0]))
        said = wait(lambda: driver.find_element(By.ID, "importBox").is_displayed() and driver.find_element(By.ID, "importText").text, 4) or ""
        check("a backup is shown first: what it holds, and that it replaces what is set now",
              saved[0].name in said and "for 1 site" in driver.find_element(By.ID, "importList").text
              and "replaces what is set now" in driver.find_element(By.ID, "importBox").text
              and ext_call("return (await browser.storage.local.get('settings')).settings.step;") == 0.5, said)
        driver.find_element(By.ID, "importNo").click()
        check("Cancel changes nothing", ext_call("return (await browser.storage.local.get('settings')).settings.keys.faster;") == "k"
              and "Nothing was changed" in driver.find_element(By.ID, "backupMsg").text)
        driver.find_element(By.ID, "importFile").send_keys(str(saved[0]))
        wait(lambda: driver.find_element(By.ID, "importBox").is_displayed(), 4)
        driver.find_element(By.ID, "importYes").click()
        now = wait(lambda: (lambda s: s if s.get("settings", {}).get("step") == before["settings"]["step"] else None)(
            ext_call("return await browser.storage.local.get(['settings', 'sites', 'positions', 'lastSpeed', 'stats']);")), 4) or {}
        check("'Replace my settings' brings back the settings, shortcuts and site speeds exactly",
              now.get("settings") == before.get("settings") and now.get("sites") == before.get("sites") and now.get("positions") in (None, {}),
              {k: now.get(k) for k in ("sites", "positions")})
        check("the time-saved counter is left alone", now.get("stats") == before.get("stats"), now.get("stats"))
        check("the page shows the restored values", driver.find_element(By.ID, "step").get_attribute("value") == str(before["settings"]["step"])
              and "127.0.0.1" in driver.find_element(By.ID, "sites").text, driver.find_element(By.ID, "step").get_attribute("value"))
        driver.find_element(By.CSS_SELECTOR, "#backupPaste summary").click()
        text = wait(lambda: driver.find_element(By.ID, "backupText").get_attribute("value"), 4) or ""
        check("'copy and paste' shows the same backup as text", text.startswith("{") and json.loads(text).get("sites") == before.get("sites"), text[:60])
        edited = json.loads(text)
        edited["settings"]["favoriteSpeed"] = 99
        edited["settings"]["remember"] = "sometimes"
        edited["settings"]["nonsense"] = True
        edited["sites"]["bad host!"] = 2
        edited["sites"]["fine.example"] = 2.5
        js("document.getElementById('backupText').value = arguments[0];", json.dumps(edited))
        driver.find_element(By.ID, "backupImportText").click()
        wait(lambda: driver.find_element(By.ID, "importBox").is_displayed(), 4)
        driver.find_element(By.ID, "importYes").click()
        got = wait(lambda: (lambda s: s if s.get("sites", {}).get("fine.example") == 2.5 else None)(
            ext_call("return await browser.storage.local.get(['settings', 'sites']);")), 4) or {}
        check("pasted text is imported too, and values that make no sense are put right or dropped",
              got.get("settings", {}).get("favoriteSpeed") == 16 and got.get("settings", {}).get("remember") == "site"
              and "nonsense" not in got.get("settings", {}) and "bad host!" not in got.get("sites", {}), got.get("sites"))
        ext_call(f"await browser.storage.local.set({json.dumps({'settings': before['settings'], 'sites': before['sites']})}); return true;")
        driver.switch_to.window(page_handle)

        # ---- skip silence
        # /pattern.wav: sound 0-1 s, silence 1-3 s, sound 3-4 s, a short pause 4-4.3 s, sound 4.3-5.1 s,
        # silence 5.1-8.1 s, then sound to the end (30.1 s).
        def set_rate(r):
            driver.switch_to.window(driver.window_handles[-1])
            ext_call(f"await browser.runtime.sendMessage({{type: 'tempo:setRate', tabId: {tab_id}, url: '{BASE}', rate: {r}}}); return true;")
            driver.switch_to.window(page_handle)

        def silence_state():
            driver.switch_to.window(driver.window_handles[-1])
            try:
                got = ext_call(f"const r = await browser.tabs.sendMessage({tab_id}, {{type: 'tempo:query'}}); return r && r.silence;")
                return got if isinstance(got, dict) else {}
            finally:
                driver.switch_to.window(page_handle)

        def play_through(until, hidden=False, start=0):
            """Play /pattern.wav from `start` to the media time `until`; returns (seconds it took, samples)."""
            js("const v = document.getElementById('main'); v.pause(); v.currentTime = arguments[0]; window.samples.length = 0;", start)
            time.sleep(0.3)
            t0 = time.time()
            js("document.getElementById('main').play();")
            if hidden:
                driver.switch_to.window(driver.window_handles[-1])  # the player's tab is now behind another one
            took = None
            while time.time() - t0 < 40:
                if hidden:
                    time.sleep(0.2)
                    driver.switch_to.window(page_handle)
                    pos = js("return document.getElementById('main').currentTime")
                    if pos < until:
                        driver.switch_to.window(driver.window_handles[-1])
                else:
                    pos = js("return document.getElementById('main').currentTime")
                if pos >= until:
                    took = time.time() - t0
                    break
                time.sleep(0.03)
            if hidden:
                driver.switch_to.window(page_handle)
            js("document.getElementById('main').pause();")
            return took, js("return window.samples")

        def rates(samples, a, b):
            return [s[2] for s in samples if a <= s[1] <= b]

        def load_silence(kind="1"):
            driver.get(BASE + "?silence=" + kind)
            driver.execute_async_script("const d = arguments[arguments.length - 1]; window.ready.then(() => d(true));")

        load_silence()
        set_rate(1)
        check("the test sound is long enough to count (30 s or more)", js("return document.getElementById('main').duration") >= 30)
        took, s = play_through(3.4)
        check("skip silence is off until it is switched on: a 2 s pause plays at 1x like the rest",
              took is not None and took > 3.2 and bool(s) and all(abs(x[2] - 1) < 1e-9 for x in s) and silence_state().get("on") is False,
              (took, sorted(set(x[2] for x in s))))

        driver.switch_to.window(driver.window_handles[-1])
        driver.get(f"{EXT}/popup/popup.html?tab={tab_id}")
        wait(lambda: driver.find_element(By.CSS_SELECTOR, "#silenceLabel strong").text == "127.0.0.1")
        check("the popup has a 'Skip silence on this site' switch, off to begin with",
              not driver.find_element(By.ID, "silenceOn").is_selected() and not driver.find_element(By.ID, "silenceInfo").is_displayed())
        driver.find_element(By.ID, "silenceOn").click()
        check("switching it on is remembered for the site", wait(lambda: ext_call(
            "return (await browser.storage.local.get('settings')).settings.silenceSites;") == ["127.0.0.1"], 4))
        check("the popup says when it starts", "Starts when something plays with sound" in driver.find_element(By.ID, "silenceInfo").text
              and "0.5 s" in driver.find_element(By.ID, "silenceInfo").text and "3×" in driver.find_element(By.ID, "silenceInfo").text,
              driver.find_element(By.ID, "silenceInfo").text)
        driver.switch_to.window(page_handle)

        took, s = play_through(8.6)
        tones = rates(s, 0.25, 0.9) + rates(s, 3.45, 3.9) + rates(s, 4.5, 5.0) + rates(s, 8.45, 8.6)
        check("with it on, the pauses of 2 s and 3 s play at the silence speed (3x)",
              bool(rates(s, 1.9, 2.7)) and all(abs(r - 3) < 0.001 for r in rates(s, 1.9, 2.7))
              and bool(rates(s, 6.0, 7.8)) and all(abs(r - 3) < 0.001 for r in rates(s, 6.0, 7.8)),
              (sorted(set(rates(s, 1.9, 2.7))), sorted(set(rates(s, 6.0, 7.8)))))
        check("sound plays at the chosen speed", len(tones) > 100 and all(r < 1.01 for r in tones), sorted(set(tones)))
        first_fast = min((x[1] for x in s if x[2] > 2 and 1.0 < x[1] < 3.0), default=None)
        check("a pause is only skipped once it has lasted half a second", first_fast is not None and 1.42 <= first_fast <= 1.75, first_fast)
        check("a short pause (0.3 s) is not skipped", not any(r > 1.5 for r in rates(s, 3.9, 4.45)), sorted(set(rates(s, 3.9, 4.45))))
        late = [max((x[1] for x in s if x[2] > 2 and a - 0.5 < x[1] < a + 1), default=None) for a in (3.0, 8.1)]
        check("normal speed is back within about a tenth of a second of sound returning",
              all(v is not None and v <= a + 0.22 for v, a in zip(late, (3.0, 8.1))), late)
        check("the pauses took a third of their time: 8.6 s of sound and silence played in about 6 s",
              took is not None and 5.5 <= took <= 6.9, took)
        check("a player that is listened to plays a hair off 1x, which keeps Firefox from replaying old sound at each skip",
              all(abs(r - 1.0001) < 1e-6 for r in tones), sorted(set(tones)))
        check("listening does not take the player's sound: no AudioContext has routed it, so a volume add-on still can",
              all(x[3] == 0 for x in s))
        state_now = silence_state()
        check("the page reports that it is listening", state_now.get("on") is True and state_now.get("status") == "listening", state_now)
        driver.switch_to.window(driver.window_handles[-1])
        driver.get(f"{EXT}/popup/popup.html?tab={tab_id}")
        check("and the popup says so, with the pause length and the speed",
              wait(lambda: driver.find_element(By.ID, "silenceInfo").text == "Listening. Pauses longer than 0.5 s play at 3×.", 4),
              driver.find_element(By.ID, "silenceInfo").text)
        check("the popup still shows the chosen speed as 1x", driver.find_element(By.ID, "rate").text == "1×", driver.find_element(By.ID, "rate").text)
        driver.switch_to.window(page_handle)
        pill = in_page(PILL)
        check("so does the on-video control", isinstance(pill, dict) and pill["text"] == "1×", pill)

        took, s = play_through(3.4, hidden=True)
        check("it keeps working while the tab is behind another one (a podcast in the background)",
              took is not None and bool(rates(s, 1.9, 2.7)) and all(abs(r - 3) < 0.001 for r in rates(s, 1.9, 2.7))
              and all(r < 1.01 for r in rates(s, 3.3, 3.4)), (took, sorted(set(rates(s, 1.9, 2.7)))))

        js("const v = document.getElementById('main'); v.pause(); v.currentTime = 10.3; window.samples.length = 0; v.play();")  # in the long pause
        wait(lambda: abs(main_rate() - 3) < 0.001, 4)
        skipping = in_page(PILL)
        focus_page()
        hold(True)
        check("the hold key takes over during a skipped pause", near(main_rate, 2.5), main_rate())
        hold(False)
        check("and the pause is skipped again once it is let go", wait(lambda: abs(main_rate() - 3) < 0.001, 4) is True, main_rate())
        check("the on-video control shows a pause being skipped", isinstance(skipping, dict) and "skip" in skipping["cls"].split() and skipping["text"] == "3×",
              skipping)
        js("document.getElementById('main').pause();")
        check("nothing about a skipped pause is remembered as the site's speed", stored("sites").get("127.0.0.1") is None, stored("sites"))

        set_rate(3)
        took, s = play_through(3.3)
        check("at a chosen speed as fast as the silence speed nothing changes during a pause",
              bool(s) and all(abs(x[2] - 3) < 0.001 for x in s), sorted(set(x[2] for x in s)))
        driver.switch_to.window(driver.window_handles[-1])
        driver.get(f"{EXT}/popup/popup.html?tab={tab_id}")
        check("and the popup says why", wait(lambda: "Skipping gains nothing at this speed" in driver.find_element(By.ID, "silenceInfo").text, 4),
              driver.find_element(By.ID, "silenceInfo").text)
        driver.switch_to.window(page_handle)
        set_rate(1.5)
        took, s = play_through(3.4)
        check("at 1.5x pauses are skipped at 3x and sound plays at exactly 1.5x",
              bool(rates(s, 1.9, 2.7)) and all(abs(r - 3) < 0.001 for r in rates(s, 1.9, 2.7))
              and all(abs(r - 1.5) < 1e-9 for r in rates(s, 0.25, 0.9) + rates(s, 3.3, 3.4)), sorted(set(x[2] for x in s)))
        set_rate(1)

        # the key: none until the user picks one
        driver.switch_to.window(driver.window_handles[-1])
        driver.get(f"{EXT}/options/options.html")
        wait(lambda: len(driver.find_elements(By.CSS_SELECTOR, ".key-btn")) == 9)
        rows = js("return [...document.querySelectorAll('.key-row')].map((r) => [r.querySelector('span').textContent, r.querySelector('button').textContent]);")
        check("settings list a skip-silence shortcut that has no key until one is chosen",
              rows[-1] == ["Skip silence on this site (on / off)", "none"], rows[-1])
        card = driver.find_element(By.ID, "silenceCard").text
        check("settings explain skip silence, its limits, and list the sites where it is on",
              "plays faster through the pauses" in card and "about a tenth of a second" in card and "copy-protected" in card
              and driver.find_element(By.ID, "silenceSites").get_attribute("value") == "127.0.0.1"
              and driver.find_element(By.ID, "silenceSpeed").get_attribute("value") == "3"
              and driver.find_element(By.ID, "silenceMin").get_attribute("value") == "0.5"
              and driver.find_element(By.ID, "silenceLevel").get_attribute("value") == "normal", card[:80])
        driver.find_elements(By.CSS_SELECTOR, ".key-btn")[8].click()
        ActionChains(driver).send_keys("q").perform()
        wait(lambda: ext_call("return (await browser.storage.local.get('settings')).settings.keys.skipSilence;") == "q", 4)
        driver.switch_to.window(page_handle)
        js("document.getElementById('main').play();")
        focus_page()
        keys("q")
        check("the chosen key switches skip silence off for the site", wait(lambda: stored("settings")["silenceSites"] == [], 4), stored("settings")["silenceSites"])
        check("a player that is no longer listened to plays at exactly 1x again", wait(lambda: main_rate() == 1, 4) is True, main_rate())
        noted = in_page(PILL)
        focus_page()
        keys("q")
        check("and on again", wait(lambda: stored("settings")["silenceSites"] == ["127.0.0.1"], 4), stored("settings")["silenceSites"])
        check("the on-video control says which way it went", isinstance(noted, dict) and noted["text"] == "Skip silence off", noted)
        js("document.getElementById('main').pause();")

        # a player whose sound comes from another site that does not share it
        load_silence("cross")
        js("document.getElementById('main').play();")
        wait(lambda: js("return document.getElementById('main').currentTime") > 1.2, 8)
        state_now = wait(lambda: (lambda st: st if st.get("status") == "blocked" else None)(silence_state()), 5) or silence_state()
        check("sound from another site that does not share it: Tempo does not try to listen", state_now.get("status") == "blocked", state_now)
        wait(lambda: js("return document.getElementById('main').currentTime") > 2.8, 8)
        s = js("return window.samples")
        check("that player is left exactly as it was: 1x through sound and silence",
              len(s) > 100 and all(x[2] == 1 for x in s), sorted(set(x[2] for x in s)))
        js("document.getElementById('main').pause();")
        driver.switch_to.window(driver.window_handles[-1])
        driver.get(f"{EXT}/popup/popup.html?tab={tab_id}")
        check("the popup says that Tempo can't listen to it, and why",
              wait(lambda: "can't listen to this player" in driver.find_element(By.ID, "silenceInfo").text, 4)
              and "another site" in driver.find_element(By.ID, "silenceInfo").text, driver.find_element(By.ID, "silenceInfo").text)
        driver.find_element(By.ID, "silenceOn").click()
        wait(lambda: ext_call("return (await browser.storage.local.get('settings')).settings.silenceSites;") == [], 4)
        driver.switch_to.window(page_handle)
        set_rate(1.5)

        # ---- stats flush (page hidden -> flush)
        load()
        time.sleep(4)
        driver.switch_to.window(driver.window_handles[-1])
        time.sleep(1.0)
        stats = wait(lambda: ext_call("const {stats} = await browser.storage.local.get('stats'); return stats && stats.saved > 0 ? stats : null;"), 8)
        check("time-saved stats recorded", isinstance(stats, dict), stats)

        # ---- the real toolbar popup, opened the way a user opens it
        # Every popup check above lays popup.html out in a tab. In the real panel the popup's viewport is as
        # wide as its body, so a phone rule such as @media (max-width: 500px) widens the panel: only here.
        def open_real_popup(pinned):
            """Click Tempo's button where a new install has it, in the Extensions panel, or on the toolbar
            once pinned there. Returns where the button was."""
            driver.switch_to.window(page_handle)
            with driver.context("chrome"):
                return driver.execute_async_script("""
                  const [id, pinned, done] = arguments;
                  (async () => {
                    if (pinned) CustomizableUI.addWidgetToArea(id, CustomizableUI.AREA_NAVBAR);
                    else if (gUnifiedExtensions.panel.state !== "open") {
                      const shown = new Promise((r) => gUnifiedExtensions.panel.addEventListener("popupshown", r, { once: true }));
                      gUnifiedExtensions.togglePanel();
                      await shown;
                    }
                    const item = document.getElementById(id);
                    if (!item) return "no toolbar item";
                    const where = item.closest("#nav-bar") ? "nav-bar" : (item.closest("panel, toolbar") || {}).id;
                    item.querySelector(".unified-extensions-item-action-button").click();
                    return where;
                  })().then(done, (e) => done("ERR " + e));""", WIDGET_ID, pinned)

        def real_panel():
            """The last widths of the real panel, read until it holds still, and what the popup measures inside it."""
            widths = []

            def still():
                with driver.context("chrome"):
                    widths.append(driver.execute_script("""
                      const b = document.querySelector("browser.webextension-popup-browser");
                      return b ? Math.round(b.getBoundingClientRect().width) : null;"""))
                return len(widths) >= 3 and bool(widths[-1]) and widths[-1] == widths[-2] == widths[-3]

            wait(still, 6, 0.25)
            inside = in_page("const d = content.document;"
                             " return { inner: content.innerWidth, body: d.body.offsetWidth, scroll: d.documentElement.scrollWidth };",
                             popup=True)
            return widths[-4:], inside

        def close_real_popup():
            with driver.context("chrome"):
                driver.execute_async_script("""
                  const done = arguments[arguments.length - 1];
                  (async () => {
                    const b = document.querySelector("browser.webextension-popup-browser");
                    const panel = b && b.closest("panel");
                    if (panel && panel.state === "open") panel.hidePopup();
                    for (let i = 0; i < 60 && document.querySelector("browser.webextension-popup-browser"); i++)
                      await new Promise((r) => setTimeout(r, 50));
                  })().then(() => done(true), () => done(false));""")

        # The site the real popup names, read once its line about the page's videos (its last step) is in.
        popup_site = lambda: in_page(  # noqa: E731
            "const d = content.document; return d.getElementById('mediaInfo').textContent ? d.querySelector('#siteLabel strong').textContent : null;",
            popup=True)
        for pinned, place, spot in ((False, "the Extensions panel", "unified-extensions-panel"), (True, "the toolbar", "nav-bar")):
            where = open_real_popup(pinned)
            shown = wait(lambda: popup_site() == "127.0.0.1", 6)
            check(f"the real popup opens from {place} and shows the tab's site", where == spot and shown is True, (where, popup_site()))
            widths, inside = real_panel()
            check(f"opened from {place}, the real panel stays 330 px wide and nothing in it sticks out: no phone rule widens it",
                  widths[-1:] == [330] and inside == {"inner": 330, "body": 330, "scroll": 330}, (widths, inside))
            close_real_popup()

        # A site name with nowhere to break (a long host name without hyphens) wraps instead of pushing the 330 px
        # popup sideways. The page goes back to the usual site afterwards.
        driver.switch_to.window(page_handle)
        load(f"http://{LONG_HOST}:{PORT}/test-page.html")
        open_real_popup(True)
        named = wait(lambda: popup_site() == LONG_HOST, 6)
        widths, inside = real_panel()
        check("a site name too long for one line wraps instead of pushing the real popup sideways",
              named is True and widths[-1:] == [330] and inside == {"inner": 330, "body": 330, "scroll": 330}, (named, widths, inside))
        close_real_popup()
        driver.switch_to.window(page_handle)
        load()

        # ---- Firefox for Android shows the popup full screen: the popup laid out 360 px wide, as on a phone,
        # in a frame on the add-on's tab. Only the class popup.js sets on Android lets it fill that width.
        driver.switch_to.window(driver.window_handles[-1])
        phone = ext_call(f"""
          const f = document.createElement('iframe');
          f.style.cssText = 'width: 360px; height: 640px; border: 0';
          const loaded = new Promise((r) => f.addEventListener('load', r, {{ once: true }}));
          f.src = '/popup/popup.html?tab={tab_id}';
          document.body.append(f);
          await loaded;
          const d = f.contentDocument;
          await new Promise((r) => setTimeout(r, 500));
          const out = {{ desktop: d.body.offsetWidth }};
          d.documentElement.classList.add('android');
          out.android = d.body.offsetWidth;
          out.scroll = d.documentElement.scrollWidth;
          f.remove();
          return out;""")
        check("a popup 360 px wide keeps its 330 px on a computer, and fills the width on Android, with nothing sticking out",
              phone == {"desktop": 330, "android": 360, "scroll": 360}, phone)
    finally:
        failed = [n for n, ok in results if not ok]
        print(f"\n{len(results) - len(failed)}/{len(results)} passed")
        if failed:
            print("FAILED: " + ", ".join(failed))
        driver.quit()
        httpd.shutdown()
        if unpacked:
            shutil.rmtree(unpacked, ignore_errors=True)
        shutil.rmtree(downloads, ignore_errors=True)
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
