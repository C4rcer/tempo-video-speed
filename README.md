# Tempo: Video Speed Controller

Firefox add-on (desktop + Android) that controls the playback speed of any HTML5
video or audio. Free, every feature unlocked, no ads, no tracking, optional Ko-fi tip.

Why this one first: the long-standing "Video Speed Controller" listing on AMO
still has ~105k daily users but hasn't been updated since April 2021. Tempo is
a maintained, modern alternative built on stable web APIs (no site-specific
scraping), so it should need very little upkeep.

## Features

- 0.07x to 16x, configurable step, presets in the popup
- Shortcuts on every site (S / D / R / G / Z / X / V / A, all rebindable, with Ctrl, Alt and Shift
  if wanted); ignored while typing, and left to the page when it has no player (only a video big
  enough to be one, anything playing with sound, or paused media of 30 s or more that has played
  takes a key; a camera picture or a call never does). On a Russian, Greek, Arabic, ... keyboard
  the key in the place of D does what D does
- Keys for fixed speeds, up to twelve ("2" for 2x, "Alt+Shift+F" for 1.35x)
- Hold key (A): plays at the hold speed (3x unless changed) while the key is down and returns to
  the speed before when it comes up. Nothing about it is remembered: not for the site, and not
  a speed the site sets meanwhile. It ends by itself when the window loses the keyboard or the
  tab is hidden, reaches every frame of the tab like the other keys, and speeds a live stream up
  only while it is down. Someone updating who already uses A for another shortcut keeps that:
  the hold key then stays off until they give it a key
- Small on-video control (always faint / flash on change / hidden), tap-to-open on Android.
  It can be dragged anywhere inside its video (mouse, pen or finger); the place is kept per
  site as a share of the free room, so it holds in fullscreen and on a video of another size.
  "Back to the corner everywhere" is in the settings. The mouse wheel over it changes the speed
  when that is switched on
- Skip silence, per site and off until switched on (popup switch, or a shortcut you give a key):
  pauses longer than half a second play at the silence speed (3x unless changed), sound at your
  speed. See "Skip silence" below for how it listens and where it can not
- Settings backup: export to a file (or copy as text) and import on another computer or
  profile. Covers the settings, the per-site speeds and the control's places, not the
  time-saved counter. An import shows what it holds and asks before it replaces anything,
  and every value in it is checked like a stored one (unknown keys dropped, numbers clamped)
- Per-site or global speed memory; one-click "off on this site", or the other way round: only on
  the sites in a list
- Puts your speed back when a site resets it, but adopts a speed you pick in the site's own
  player menu (optional hard lock). See "Whose speed is it?" below
- What is watched in a private window is not written to disk: speeds chosen and controls moved
  there last until the last such window closes, and the time does not count. A switch set by hand
  (Tempo off for a site, skip silence) is a setting and is kept. A Firefox that always browses
  privately remembers as usual, as there would be no memory at all otherwise
- Interface in English, German, Spanish, French, Italian, Japanese, Polish, Portuguese (Brazil),
  Russian and Simplified Chinese, with numbers and dates in the reader's own way
- Works in iframes (keys pressed in the page are relayed to the embedded player)
  and shadow-DOM players
- Leaves live streams at 1x (a remembered 1.5x would race to the live edge and
  stall) until you pick a speed for that stream. Detected by duration (Infinity,
  or Twitch's ~9.2e12 s) or, on YouTube, the player's own `getVideoData().isLive`
- Toolbar badge with the tab's speed; time-saved counter
- Works in tabs that are already open (Firefox starts the page script there on install and on
  update), so no reload is needed

## Whose speed is it?

A page can change the speed too, and nothing in the browser says who did it. `content/tempo.js`
goes by the last real press (when, how long, and on what):

| What happened | What Tempo does |
|---|---|
| A press on something that speaks of speed ("1.25x", "Playback speed", "Normal", the words in some thirty languages), a list, a key of the site's own, Firefox's right-click menu | your choice: adopted and remembered |
| No press, and the speed changes | the site did it: undone |
| A click on something that says nothing about speed, and the speed goes back to 1x | undone; a second click for it within ten seconds makes it a choice, and so does a pick made on the site just before (its own - and + buttons) |
| A new source, a jump, the first seconds of a video, or you are typing | the site setting its player up: undone |
| The site plays faster while the mouse or a key is held (YouTube, 2x) | left alone, never remembered; your speed comes back when it ends |
| The speed goes to 0 (Shaka Player and dash.js while they wait for data) | left alone, never remembered |
| The page sets a speed and you never chose one | left alone; the popup says "a speed of its own" |
| "Lock speed" is on | everything is undone |

A player in a frame of another site asks the page around it what was pressed. If a player answers
every change with its own (Twitch above 2x), the first correction is visible to the page and the
next ones are not, so that the two don't fight. After eight in two seconds Tempo rests for ten.
YouTube's own player is told the speed as well (`setPlaybackRate`, 0.25 to 2, in steps of 0.05),
so its menu, its `<` and `>` keys and its captions agree. For anything above 2x it is told 1.95:
told 2, it would do nothing when "2" is picked in its menu.

Switched off for a site, a video gets the page's own speed back.

## When and where the control appears

- Not while a page loads. React compares the HTML a server sent with what it builds, and starts
  over when it finds an element it does not know: the video begins again, typed text is gone. Of 18
  sites tried, 10 do this after the load event. So a video that came with the HTML gets its control
  when React's mark is on it, when something other than its `autoplay` started it, or 2 seconds
  after the page has loaded (10 on Next.js pages). The speed and the keys don't wait.
- Beside its video, in a closed shadow root, and at the distance measured on screen, so tables,
  transforms, scrolling boxes and right-to-left pages don't matter. If a rule of the page
  (`* + *`) would move the video because of it, it goes to the end of the box.
- On top of a layer that the player lays over its video, but never of a menu, a banner or a dialog
  of the page. Not at all on videos under 160 x 90, out of sight, in a text being edited, or on a
  camera picture.

## What it costs

Measured in Firefox 147 on a fast desktop, 0.1.10 against 0.2.0:

| What | 0.1.10 | 0.2.0 |
|---|---|---|
| First look at a page of 20,000 elements without a video | 9 ms, after 27 ms of waiting for the background script | 7 ms, and no message |
| A page that builds 12,027 elements one inside the other | 96 ms in one go | 5.5 ms |
| 100 videos on a page: taking them on, and their controls | 108 ms in one go | about 40 ms, never more than 12 ms in one go |
| One key press with 100 videos | 19 ms | under 5 ms |
| Background process, for loading a page with 51 frames | 35 to 62 ms | 1 to 10 ms |
| Skip silence, 12 seconds of a playing video, in the page | 143 ms | 19 ms |

The rules behind it: a page without a player asks the background script nothing (settings are
fetched with the first player, or the first key that could be a shortcut); an element whose parent
was added too is looked at once; all videos of a frame are measured first and moved afterwards; a
control is written only when it shows something else; the background script listens to no tab events.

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
- A silence speed below 1.2 times your own speed skips nothing ("Skipping gains nothing at this speed").

## Layout

```
src/                     everything that ships
  manifest.json
  _locales/<language>/   every text of the interface; English is the original
  background.js          site memory, broadcasting, badge, stats (event page, ES module)
  content/tempo.js       per-frame player detection, whose speed it is, shortcuts, skip silence, overlay (classic script)
  popup/                 toolbar popup (?tab=<id> opens it against a tab, for tests)
  options/               settings page
  shared/settings.js     defaults, checks and backups for background/popup/options
  shared/keys.js         names of keys and shortcuts (classic script, for the page and the settings)
  shared/i18n.js         texts, plurals, numbers and dates in the reader's language (same file in every add-on)
  shared/support.*       Ko-fi pill + one-time milestone card: a rating ask first, tips later (from the template)
  shared/more-addons.*   "More free add-ons" card + rate link (same file in every add-on; set `live: true` as listings are approved)
store-assets/listing.json  AMO listing text, categories, Ko-fi contributions_url
store-assets/screenshots/  1280x800 listing images (made by tests/screenshots.py)
store-assets/translations/  the listing in nine more languages
tests/e2e_firefox.py     every part by itself, in a real Firefox
tests/e2e_pages.py       behavior on all sorts of pages, private windows, updates, settings, languages
tests/rig.py             server, Firefox and helpers for it
tests/storage-0.1.10.json  what 0.1.10 left in storage, for the update test
tests/screenshots.py     store screenshots
tools/release.py         build / lint / submit / status / contrib / screenshots
tools/check_locales.py   texts used and missing, plural forms, English in the HTML
```

## Develop and test

```powershell
python tools/release.py lint                 # build + web-ext lint the zip (expect 0/0/0)
python -m pip install selenium pillow        # once, for the tests
python tools/check_locales.py                # every text there, in every language
python tests/e2e_firefox.py                  # 164 checks in headless Firefox
python tests/e2e_pages.py [part ...]         # 164 more, a fresh Firefox for each part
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

A new or changed text: change `_locales/en/messages.json`, run
`python tools/check_locales.py --write-html`, then change the nine others.
