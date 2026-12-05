# Tempo: Video Speed Controller

Firefox add-on (desktop + Android) that controls the playback speed of any HTML5
video or audio. Free, every feature unlocked, no ads, no tracking, optional Ko-fi tip.

Why this one first: the long-standing "Video Speed Controller" listing on AMO
still has ~105k daily users but hasn't been updated since April 2021. Tempo is
a maintained, modern alternative built on stable web APIs (no site-specific
scraping), so it should need very little upkeep.

## Features

- 0.07x to 16x, configurable step, presets in the popup
- Shortcuts on every site (S / D / R / G / Z / X / V / A, all rebindable); ignored while typing,
  and left to the page when it has no player (only a video big enough to be one, anything
  playing with sound, or paused media of 30 s or more that has played takes a key)
- Hold key (A): plays at the hold speed (3x unless changed) while the key is down and returns to
  the speed before when it comes up. Nothing about it is remembered: not for the site, and not
  a speed the site sets meanwhile. It ends by itself when the window loses the keyboard or the
  tab is hidden, reaches every frame of the tab like the other keys, and speeds a live stream up
  only while it is down. Someone updating who already uses A for another shortcut keeps that:
  the hold key then stays off until they give it a key
- Small on-video control (always faint / flash on change / hidden), tap-to-open on Android.
  It can be dragged anywhere inside its video (mouse, pen or finger); the place is kept per
  site as a share of the free room, so it holds in fullscreen and on a video of another size.
  "Put it back in the corner everywhere" is in the settings
- Skip silence, per site and off until switched on (popup switch, or a shortcut you give a key):
  pauses longer than half a second play at the silence speed (3x unless changed), sound at your
  speed. See "Skip silence" below for how it listens and where it can not
- Settings backup: export to a file (or copy as text) and import on another computer or
  profile. Covers the settings, the per-site speeds and the control's places, not the
  time-saved counter. An import shows what it holds and asks before it replaces anything,
  and every value in it is checked like a stored one (unknown keys dropped, numbers clamped)
- Per-site or global speed memory; one-click "off on this site"
- Re-applies speed when a site resets it on the next video, but adopts a speed
  you pick in the site's own player menu (optional hard lock)
- Works in iframes (keys pressed in the page are relayed to the embedded player)
  and shadow-DOM players
- Leaves live streams at 1x (a remembered 1.5x would race to the live edge and
  stall) until you pick a speed for that stream. Detected by duration (Infinity,
  or Twitch's ~9.2e12 s) or, on YouTube, the player's own `getVideoData().isLive`
- Toolbar badge with the tab's speed; time-saved counter
- Injects into already-open tabs on install, so no reload needed

## Skip silence

How it works, measured in Firefox 147 (headless, muted, so timing and levels were measured,
not listened to):

- `mozCaptureStream()` gives a copy of a player's sound. Read through a
  `MediaStreamAudioSourceNode` and an `AnalyserNode` into a zero-gain sink, the copy does not
  take the sound away from the player and does not set `mozAudioCaptured`, so a volume add-on
  (Forte) can still route the same player.
- The level is read every 15 ms, also in a background tab (median 15 ms, longest 17 ms with
  the tab hidden). Silence is anything well below the loud parts of what is playing (three
  sensitivities in the settings), so a quiet recording and a loud one both work.
- After a pause the sound is back at your speed about a tenth of a second late: Firefox has
  already stretched that much sound for the fast speed. This can not be avoided from an
  add-on and the settings say so.
- Each time a player goes from exactly 1x to a faster speed, Firefox replays a fragment of the
  sound it stretched last: a loud blip in every pause. It does not when the speed is never
  exactly 1x, so a player Tempo listens to plays at 1.0001x in place of 1x (one second in
  about three hours). The popup, the badge and the control still say 1x.
- Left alone on purpose: live streams, anything shorter than 30 s, copy-protected video
  (it can not be captured), and media that comes from another site without sharing its sound
  (CORS): that copy is exact silence, so nothing is ever skipped on a guess. The popup says
  which of these applies.
- The hold key wins over a skip, and a skipped pause is never remembered as the site's speed.
- A silence speed below 1.2 times your own speed skips nothing ("Nothing to skip at this speed").

## Layout

```
src/                     everything that ships
  manifest.json
  background.js          site memory, broadcasting, badge, stats (event page, ES module)
  content/tempo.js       per-frame player detection, shortcuts, overlay (classic script)
  popup/                 toolbar popup (?tab=<id> opens it against a tab, for tests)
  options/               settings page
  shared/settings.js     defaults + helpers for background/popup/options
  shared/support.*       Ko-fi pill + one-time milestone card: a rating ask first, tips later (from the template)
  shared/more-addons.*   "More free add-ons" card + rate link (same file in every add-on; set `live: true` as listings are approved)
store-assets/listing.json  AMO listing text, categories, Ko-fi contributions_url
store-assets/screenshots/  1280x800 listing images (made by tests/screenshots.py)
tests/                   real-Firefox E2E + screenshot generator (not shipped)
tools/release.py         build / lint / submit / status / contrib / screenshots
```

## Develop and test

```powershell
python tools/release.py lint                 # build + web-ext lint the zip (expect 0/0/0)
python -m pip install selenium pillow        # once, for the tests
python tests/e2e_firefox.py                  # 144 checks in headless Firefox
python tests/screenshots.py                  # regenerate store screenshots
```

Manual: `about:debugging#/runtime/this-firefox` → Load Temporary Add-on → `src/manifest.json`.

## Release

```powershell
python tools/release.py submit --notes "First release"
python tools/release.py screenshots          # after the listing exists
python tools/release.py status
```

Bump `version` in `src/manifest.json` for every later submit.
