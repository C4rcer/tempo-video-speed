"""A throwaway, muted Firefox with Tempo in it, and a small web server. Used by e2e_pages.py."""
import http.server
import json
import math
import shutil
import struct
import tempfile
import threading
import time
import zipfile
from pathlib import Path

from selenium import webdriver
from selenium.webdriver.common.action_chains import ActionChains
from selenium.webdriver.common.actions.action_builder import ActionBuilder
from selenium.webdriver.common.by import By
from selenium.webdriver.firefox.options import Options
from selenium.webdriver.firefox.service import Service

ROOT = Path(__file__).resolve().parents[1]
ADDON_ID = "tempo-video-speed@c4rcer"
UUID = "6f1c2c1e-7e3a-4b8a-9d55-7e3a00c0ffee"
EXT = f"moz-extension://{UUID}"
PORT = 8932
HOST = "127.0.0.1"
OTHER = "tempo-other.test"  # the same server, seen as another site


def wait(fn, timeout=6.0, step=0.1):
    """Try fn until it gives something true; returns its last answer."""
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


def tone(secs=60, rate=8000):
    """A quiet 300 Hz tone as a WAV file: a long, seekable "video" without a binary fixture."""
    data = struct.pack("<%dh" % (secs * rate), *(int(6500 * math.sin(2 * math.pi * 300 * i / rate)) for i in range(secs * rate)))
    return (b"RIFF" + struct.pack("<I", 36 + len(data)) + b"WAVEfmt " + struct.pack("<IHHIIHH", 16, 1, 1, rate, rate * 2, 2, 16)
            + b"data" + struct.pack("<I", len(data)) + data)


TONE = tone()


class Rig:
    """pages: path -> HTML, a function that returns it (a slow one makes a slow page), or the bytes of a WAV file."""

    def __init__(self, pages, headed=False, prefs=None):
        self.asked = []  # every address that was asked for, with what follows its question mark
        self.httpd = http.server.ThreadingHTTPServer((HOST, PORT), self._handler(pages))
        self.httpd.handle_error = lambda *args: None  # Firefox hangs up on a sound it has heard enough of
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()
        self.unpacked = Path(tempfile.mkdtemp(prefix="tempo-e2e-"))
        zips = sorted((ROOT / "dist").glob("*.zip"), key=lambda p: p.stat().st_mtime)
        with zipfile.ZipFile(zips[-1]) as z:
            z.extractall(self.unpacked)
        opts = Options()
        opts.binary_location = r"C:\Program Files\Mozilla Firefox\firefox.exe"
        if not headed:
            opts.add_argument("-headless")
        for name, value in {
            "extensions.webextensions.uuids": json.dumps({ADDON_ID: UUID}),
            "media.autoplay.default": 0, "media.autoplay.blocking_policy": 0, "media.volume_scale": "0.0",
            "network.dns.localDomains": OTHER,
            **(prefs or {}),
        }.items():
            opts.set_preference(name, value)
        self.d = webdriver.Firefox(options=opts, service=Service(service_args=["--allow-system-access"]))
        self.d.set_window_size(1280, 900)
        self.d.set_script_timeout(60)
        self.page = self.d.current_window_handle
        self.ext = None
        try:
            self.install()
        except BaseException:
            self.close()
            raise

    def _handler(self, pages):
        paths = self.asked

        class Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *args):
                pass

            def do_GET(self):
                paths.append(self.path)
                path = self.path.split("?")[0]
                status, headers = 200, {}
                sound = TONE if path == "/tone.wav" else pages.get(path)
                if isinstance(sound, bytes):
                    kind, body = "audio/wav", sound
                    asked = (self.headers.get("Range") or "").removeprefix("bytes=").partition("-")
                    if asked[1]:
                        start, end = int(asked[0] or 0), int(asked[2] or len(sound) - 1)
                        status, body = 206, sound[start:end + 1]
                        headers["Content-Range"] = f"bytes {start}-{end}/{len(sound)}"
                    headers["Accept-Ranges"] = "bytes"
                elif path in pages:
                    html = pages[path]
                    kind, body = "text/html; charset=utf-8", (html() if callable(html) else html).encode("utf-8")
                else:
                    status, kind, body = 404, "text/plain", b""
                try:
                    self.send_response(status)
                    for name, value in {"Content-Type": kind, "Content-Length": str(len(body)), **headers}.items():
                        self.send_header(name, value)
                    self.end_headers()
                    self.wfile.write(body)
                except OSError:
                    pass

        return Handler

    def close(self):
        try:
            self.d.quit()
        finally:
            self.httpd.shutdown()
            self.httpd.server_close()
            shutil.rmtree(self.unpacked, ignore_errors=True)

    def language(self, tag):
        """Firefox in another language, for an add-on that is started after this. (No language pack is needed: only what
        Firefox says about itself changes.)"""
        self.chrome("Services.locale.availableLocales = [arguments[0], 'en-US']; Services.locale.requestedLocales = [arguments[0]]; return true;", tag)

    def allow_private(self):
        """Tempo may run in private windows, as if that was ticked in the list of add-ons."""
        self.chrome("""const { ExtensionPermissions } = ChromeUtils.importESModule("resource://gre/modules/ExtensionPermissions.sys.mjs");
          await ExtensionPermissions.add(arguments[0], { permissions: ["internal:privateBrowsingAllowed"], origins: [] }, WebExtensionPolicy.getByID(arguments[0]).extension);
          return true;""", ADDON_ID, later=True)
        self.ext = None
        self.install()
        time.sleep(0.5)
        self.back()

    def install(self):
        self.d.execute("INSTALL_ADDON", {"path": str(self.unpacked), "temporary": True})
        time.sleep(1.0)

    # ---- running code: in the page, in an extension page, in Firefox itself, in the page's process with Firefox's rights

    def js(self, code, *args):
        return self.d.execute_script(code, *args)

    def later(self, code, *args):
        return self.d.execute_async_script(
            "const done = arguments[arguments.length - 1]; (async () => {" + code + "})().then(done, (e) => done('ERR ' + e));", *args)

    def chrome(self, code, *args, later=False):
        with self.d.context("chrome"):
            return self.later(code, *args) if later else self.d.execute_script(code, *args)

    def tab(self, path=None):
        """Go to the tab with an extension page (made at the first call)."""
        if self.ext is None:
            self.d.switch_to.new_window("tab")
            self.ext = self.d.current_window_handle
            self.d.get(f"{EXT}/options/options.html")
        self.d.switch_to.window(self.ext)
        if path:
            self.d.get(f"{EXT}/{path}")

    def back(self):
        self.d.switch_to.window(self.page)

    def api(self, code):
        """Code with the WebExtension API, run in the extension tab; the tab in front stays the same one."""
        front = self.d.current_window_handle
        self.tab()
        try:
            return self.later(code)
        finally:
            self.d.switch_to.window(front)

    def stored(self, key):
        return self.api(f"return (await browser.storage.local.get('{key}')).{key} ?? null;")

    def set(self, **settings):
        self.api(f"const {{ settings = {{}} }} = await browser.storage.local.get('settings'); await browser.storage.local.set({{ settings: {{ ...settings, ...{json.dumps(settings)} }} }}); return true;")
        time.sleep(0.3)

    def forget_all(self):
        self.api("await browser.storage.local.clear(); return true;")
        time.sleep(0.2)

    def in_page(self, code):
        """`content` is the page's window; closed shadow roots can be read with openOrClosedShadowRoot."""
        self.chrome("""window.__got = null; const mm = gBrowser.selectedBrowser.messageManager;
          mm.addMessageListener("tempo-test", function once(m) { mm.removeMessageListener("tempo-test", once); window.__got = { value: m.data }; });
          mm.loadFrameScript("data:," + encodeURIComponent("sendAsyncMessage('tempo-test', (() => { try { " + arguments[0] + " } catch (e) { return 'ERR ' + e; } })());"), false);""", code)
        got = wait(lambda: self.chrome("return window.__got;"), 4, 0.05)
        return got["value"] if isinstance(got, dict) else None

    def tab_id(self):
        url = self.js("return location.href")
        return self.api(f"const t = (await browser.tabs.query({{}})).find((x) => x.url === {json.dumps(url)}); return t ? t.id : null;")

    def badge(self):
        return self.api(f"return await browser.action.getBadgeText({{ tabId: {self.tab_id()} }});")

    def popup(self, *ids):
        """The texts of these elements of the popup, opened for the page's tab."""
        tab = self.tab_id()
        self.tab(f"popup/popup.html?tab={tab}")
        time.sleep(0.9)
        out = [self.d.find_element(By.ID, i).text for i in ids]
        self.back()
        return out

    def pick(self, rate):
        """A speed picked in the popup."""
        self.api(f"await browser.runtime.sendMessage({{ type: 'tempo:setRate', tabId: {self.tab_id()}, rate: {rate} }}); return true;")
        time.sleep(0.4)

    # ---- the page

    def go(self, path, host=HOST, play=("main",)):
        self.back()
        self.d.get(f"http://{host}:{PORT}{path}")
        for i in play:
            self.js("const v = document.getElementById(arguments[0]); v.loop = true; v.play();", i)
        time.sleep(0.5)

    def rate(self, i="main"):
        return round(self.js("return document.getElementById(arguments[0]).playbackRate", i), 3)

    def plays_at(self, want, i="main", timeout=4):
        return wait(lambda: abs(self.rate(i) - want) < 0.002, timeout) is True

    def focus(self):
        """The keyboard to the page itself."""
        self.js("document.activeElement && document.activeElement.blur(); window.focus();")
        self.click("title")

    def click(self, i):
        self.d.find_element(By.ID, i).click()

    def keys(self, text):
        ActionChains(self.d).send_keys(text).perform()
        time.sleep(0.4)

    def chord(self, *held, key):
        """Press a key while others are held."""
        chain = ActionChains(self.d)
        for k in held:
            chain.key_down(k)
        chain.send_keys(key)
        for k in held:
            chain.key_up(k)
        chain.perform()
        time.sleep(0.4)

    def layout_key(self, key, code, number):
        """A key press as a keyboard with another layout gives it: what it types, and which key it is."""
        out = self.chrome("""const tip = Cc["@mozilla.org/text-input-processor;1"].createInstance(Ci.nsITextInputProcessor);
          gBrowser.selectedBrowser.focus();
          if (!tip.beginInputTransactionForTests(window)) return false;
          const e = new KeyboardEvent("", { key: arguments[0], code: arguments[1], keyCode: arguments[2] });
          tip.keydown(e); tip.keyup(e); return true;""", key, code, number)
        time.sleep(0.4)
        return out

    def mouse(self, x, y, *then):
        """The mouse to a point of the window, then "down", "up", "click", or a number of seconds to wait."""
        ab = ActionBuilder(self.d)
        p = ab.pointer_action
        p.move_to_location(int(x), int(y))
        for step in then:
            if isinstance(step, (int, float)):
                p.pause(step)
            elif step == "click":
                p.click()
            elif step == "down":
                p.pointer_down()
            else:
                p.pointer_up()
        ab.perform()

    def controls(self, i="main"):
        """The visible on-video controls of the page, each with its distance from the corner of video `i`."""
        return self.in_page("""const v = content.document.getElementById('%s').getBoundingClientRect(); const out = [];
          for (const h of content.document.querySelectorAll('[data-tempo-overlay]')) {
            const p = h.openOrClosedShadowRoot.querySelector('.pill'); const b = p.getBoundingClientRect();
            if (!b.width || content.getComputedStyle(p).visibility === 'hidden') continue;
            out.push({ dx: Math.round(b.left - v.left), dy: Math.round(b.top - v.top), x: b.left + b.width / 2, y: b.top + b.height / 2, w: b.width, text: p.querySelector('.rate').textContent });
          } return out;""" % i) or []

    def control(self, i="main", timeout=6):
        """The page's one control, once it is there."""
        got = wait(lambda: self.controls(i), timeout)
        return got[0] if isinstance(got, list) and len(got) == 1 else {"dx": None, "dy": None, "found": got}
