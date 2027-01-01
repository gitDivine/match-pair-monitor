# Match Pair Monitor

Local, site-agnostic live monitor for two-number score blocks (e.g. basketball
Home/Away) with a background two-step click executor. Every match is an isolated
"pair" with its own watch zone, its own click zones, its own watch mode and its
own `generation` counter.

Nothing is injected into the site's JS and no extension is needed: zones are
coordinate rectangles that are sampled on the live DOM, and clicks are dispatched
through the CDP input channel, so the OS pointer never moves and tabs do not need
focus.

![dashboard card](docs/card.png)

## Quick start

```powershell
git clone https://github.com/gitDivine/match-pair-monitor
cd match-pair-monitor
npm install
npm start
```

Then open `http://localhost:3000`, add a pair and follow the numbered steps on
the card: watch zone → confirm the digits → click zones → power on, arm. The full
walkthrough, including the Chrome debug-port start, is below.

The dashboard binds to `127.0.0.1` only and keeps all state in `config.json` next
to the code. Book logins live in the dedicated Chrome profile, never in here.

---

## Requirements

- Windows, Node 18+
- Google Chrome installed
- One Chrome window per page, each left open while you work

## 1. Start Chrome with the debug port

Close every Chrome window first (the port only opens on a fresh start), then run:

```powershell
npm run launch
```

That forks your everyday Chrome profile into `~\.mpm-chrome-profile` - cookies,
login state and earned clearance included, caches left behind - and then starts
Chrome with the debug port and the anti-throttle switches. The forked values are
encrypted with the key in `Local State`, so that file is carried over too; a stub
one leaves the copied cookie database unreadable. If Chrome is still running the
script says so and waits, because the cookie database stays locked while it is
open. Close Chrome, run it, and let it relaunch; your daily browsing is untouched.
`--replace` closes a Chrome that still holds port 9222, `--no-fork` starts on the
scratch profile alone, `--force` skips the wait and accepts an empty jar.

Forking matters because a scratch profile looks brand new to the edge: no
history, no clearance, and a session token that fights the one your normal window
holds. Measured on a cold scratch jar, betano.ng answered `403` while the UA was
genuine and `navigator.webdriver` was already `false` - the jar is what gets
challenged, not the automation. On the fork both books answer `200`.

Re-run `npm run launch` when a book starts blocking again: the fork drifts from
your real profile as both age.

The manual equivalent, if you want it without the script:

```powershell
& "C:\Program Files\Google\Chrome\Application\chrome.exe" --remote-debugging-port=9222 --user-data-dir="$env:USERPROFILE\.mpm-chrome-profile" --profile-directory=Default --disable-background-timer-throttling --disable-backgrounding-occluded-windows --disable-renderer-backgrounding --disable-features=AutomaticTabDiscarding,CalculateNativeWinOcclusion --disable-blink-features=AutomationControlled
```

Keep it on one line. If you wrap it, every line except the last needs a trailing
backtick, and the arguments must not be sent as their own statement - a bare
`--remote-debugging-port=9222` gives `Missing expression after unary operator '--'`.

Log into your books in those windows, open the match pages, and leave them
running - one page per window, not several tabs in one. The dedicated
`--user-data-dir` keeps this profile separate from your daily browsing profile.

You can skip this step entirely: `npm start` runs a launch itself
when nothing is listening on 9222 (see below), so the app opens the same profile
for you.

## 2. Install and start

```powershell
cd C:\Users\njoku\match-pair-monitor
npm install
npm start
```

Open http://localhost:3000

`npm start` attaches to the Chrome you just started (`127.0.0.1:9222`). If the
port is dead it falls back to launching the same persistent profile itself -
still exactly one browser context, still logged in.

## 3. Configure a pair

The card is laid out in the order you work:

1. `+ Add Pair`
2. Paste the source (watch) URL and the target (click) URL. Use `Open` to load
   them, or pick an already-open tab from the `pin open tab…` dropdown.
3. **1 - Watch the digits:** `Pick Watch Zone` → drag a box over the score digits
   in the browser tab. The box is read immediately afterwards.
4. **2 - Confirm what the box reads:** the card shows `numbers detected (x, y)`
   (`number detected (x)` for a single digit block). If that is not the score,
   box again or press `Re-check` - it re-reads the same rectangle on demand.
5. **3 - Where to click:** `Pick Click Zone 1`, plus `Click Zone 2` if the flow
   needs two clicks. Both are only used when firing, never for detection. The
   card echoes what the box currently says on the target site (`PLACE BET`,
   `ACCEPT ODDS`, …), refreshed twice a second, so you can see a bookie swap the
   button before arming.
6. **4 - Power on, then arm:** choose the watch mode (`Home Only` / `Away Only` /
   `Both`) and the delay between the two clicks, toggle `OFF` → `ON`, press
   `Arm single-shot`.

Arming is refused with the reason spelled out (`cannot arm - missing Watch Zone`,
`missing a read number`) until the zone exists, the click zone exists and the
box has actually produced digits. Arming is one-shot: the first valid increase
disarms the pair again. Picking a zone always drops the pair to `OFF` first, so
nothing fires while you draw.

The mode selector is parked when the zone holds one number - that number is then
the watched one, and any increase fires.

Picking stays on whatever the tab shows. If you clicked through to a specific
match by hand, `Pick Watch Zone` keeps you there (the `+` crosshair only blocks
the page while you drag; `Esc` cancels) and the source/target URL is updated to
that page, so arming and restarts reopen the match you picked on.

Every card has a free-text note field under its header for what you are watching
on it. Notes are never parsed - they do not affect detection and do not bump the
generation, so you can write one on an armed pair.

## Window size, minimising, refreshes

Zone boxes remember the window they were drawn on. Resizing or un-maximising
Chrome rescales the watch box and the click zones instead of leaving them on the
old layout, so a resize costs nothing. While a resize is in flight the read can
miss the digits for a moment - that is the normal `RECONNECTING` path, the
baseline is kept and the pair stays armed.

A book reloading or re-rendering its score block produces exactly the same
`RECONNECTING`, and that is on purpose: during the gap there is nothing to
compare, so nothing fires. Digits returning re-baseline silently, which means an
increase that lands *inside* a refresh gap is absorbed as the new baseline and
does not click.

Backgrounding is where Chrome does most of the damage. A tab behind another tab
of the *same* window is throttled to roughly one timer tick per second with its
frame loop stopped; measured on this app, a click fired into that tab took up to
1.9 s to be seen by the page. A tab that is the front tab of its **own** window
is not throttled at all, even when the whole window sits behind another window:
the same measurement gives 45-96 ms, `document.hidden` stays false and the page
renders at 30-60 fps. That is why a pair's source page and its target page each
get their own Chrome window instead of sharing one - the watcher keeps full
speed while the target window is the one on screen, and vice versa.

To keep that true, leave Memory Saver off (`chrome://settings/performance`).
Discarding is a separate mechanism from throttling: it *unloads* an idle tab to
free RAM, which throws away the injected observer on a watch page and forces a
target page to reload before it could take a bet. `npm start` already launches
Chrome with the anti-throttling switches and
`--disable-features=AutomaticTabDiscarding,CalculateNativeWinOcclusion`; a Chrome
you start yourself only gets those if you put them on its command line.

Without the switches a hidden tab degrades in two stages: its timers clamp to
about one tick per second at once, and after roughly five minutes hidden,
intensive wake-up throttling hands a chained timer about one wake per *minute*.
The page then holds a stale view and snaps to the present in one burst when you
return - the clock jump. Detection itself survives either stage: a mutation inside
the zone still marks that zone dirty even in a clamped tab, and the sweep from the
browser process collects a zone that has gone quiet. What dies with the switches
is the page's own idea of time.

The switches are only read at process start, so they are easy to lose without
noticing: launching a shortcut while Chrome is already running just opens a tab in
the existing process, and Chrome's own restart after an update relaunches without
the shortcut arguments. The app therefore checks the attached browser's command
line once after attaching and marks the link state with "throttling flags missing"
(full text in its tooltip) when they are absent. Chrome only surrenders that
command line over CDP when it carries `--enable-automation`, which is exactly the
flag it is most useful without, so the check falls back to the OS process table
(`SystemInfo.getProcessInfo` for the pid, then `Get-CimInstance Win32_Process` on
Windows, `/proc/<pid>/cmdline` on Linux, `ps` elsewhere). To check by hand, hide a
live odds tab for six minutes: if its clock is already current on return, the
switches are live; if it jumps, they are not.

For a Chrome you started yourself (attach mode) there are two weaker substitutes
that need no command line: "Always keep these sites active" under
`chrome://settings/performance` exempts sites from discarding, and `chrome://discards`
has a per-tab **Pin** for the same thing on a single tab. Neither touches timer
clamping. List a betting iframe's own origin as well - a cross-origin frame counts
as a different site from the page that hosts it and is not covered by the host's
entry. Both cost RAM: an exempt tab never gives its renderer back.

The mirror under a card's target zone is deliberately not a screenshot-style
single sample. It tries the centre of the box first, then a grid of points inside
it, and at each point walks the stack returned by `document.elementsFromPoint`
downwards past anything `pointer-events: none` (a tracking veil), a sticky header
or a tooltip, until an element with text turns up. From there it climbs at most
three ancestors and keeps the widest text that still fits in 40 characters, so a
badge reading `0` yields to the button wording one level up instead of the other
way round. A same-origin iframe is read out of its own document, because a frame's
text is not part of its parent's. A box with nothing reachable in it comes back as
an empty read, which the card shows as `(blank box)`; `readText` returns null only
when the document carries no instrumentation at all, and the card then says it is
not reading.

That is also the reader the *watch* zone uses, so the same veil/overlay shapes are
covered on the detection side. The reason is the topmost-element shortcut it
replaced: a `pointer-events: none` overlay, a pinned header or a hover tooltip all
sit above the number and made it read empty, intermittently, depending on where
the pointer happened to be - which is what made the misses look random.

The target-zone readout on a card is one extra read per pair, on an idle cadence
that stretches with the pair count (500 ms flat, 45 ms times the pair count once
there are more than eleven, so 900 ms at twenty). It stands down completely while
a sequence runs - on *any* pair - so a fire never queues behind it. Measured back
to back on the same machine, hidden-tab worst was 61 ms with the echo live and
59 ms with `MPM_NO_TARGET_READ=1`; the read is free to within the noise. Set
`MPM_NO_TARGET_READ=1` if you would rather not have the extra evaluate at all.

## How many pairs

There is no built-in cap. Every pair is independent: its own windows, its own
generation, its own log. What used to make a wide board slow was the watchdog
shape: every pair was force-scanned eight times a second whether or not anything
had moved, so twenty pairs meant 160 full zone walks a second, and the click path
queued behind them.

Since then the page owns the decision. Its observer marks only mutations that
actually intersect a Watch Zone, an in-place rewrite that leaves the text
identical is dropped before any collect happens, and the sweep from the browser
process is capped at six pairs per tick (oldest first) and only touches a pair
that is dirty or that has gone quiet for 900 ms - the liveness guarantee for
clamped or frozen tabs. The click path stopped waiting on an ack per synthesized
event as well: the three input events are queued back to back over a cached CDP
channel and only the release is awaited, and the stamp, the point description and
the viewport read now share two evaluates instead of four.

Measured on a four-core box, `npm run stress` in bursts where every pair is made
to fire in the same instant:

- ten pairs, three rounds: 113/113 checks green, detect-to-click p50 375 ms, p95
  696 ms, worst 822 ms - against p50 368-517, p95 786-861, worst 837-1161 before
  the change, on the same box. Inside that total the app's own share is about
  60 ms: the fixture contributes a ~350 ms floor on average because its score only
  moves when the page re-polls.
- twenty pairs, two rounds: 116/116 checks green, every pair fired exactly once on
  its own target, p50 523 ms, p95 1053 ms, worst 1207 ms. App-side share was
  ~100 ms (report to click 27 ms, input dispatch 49 ms, delivery proof 23 ms) -
  the rest is fixture floor plus four cores sharing twenty renderers.

So the wall is CPU, not the app. Rough guide, one pair at a time in simultaneous
bursts: 8-12 pairs comfortable on four logical cores, and scale from there with
the core count. Twenty runs and stays correct, but the tail doubles. RAM is a
separate limit: about 75 MB per pair on the bare fixture, 300-400 MB for a loaded
bookmaker tab pair, so ten pairs is around half of 16 GB and twenty is where that
gets tight too.

To find your own number, run `STRESS_PAIRS=<n> npm run stress` and read the three
segment lines with `MPM_LAT_DEBUG=lat.log` set: `report->stamp` is detection
hand-off, `send` is the input dispatch, `verify` is the delivery proof. If `send`
or `verify` p95 passes a few hundred milliseconds you are past the machine's
comfortable width - drop pairs, or turn the card readout off.

All pairs share one Chrome. A separate browser per pair was measured as
unnecessary: what keeps a hidden tab fast is focus emulation plus an active
lifecycle (`Emulation.setFocusEmulationEnabled`, `Page.setWebLifecycleState`),
both applied per tab at start, and a hidden pair still answers in 51-61 ms inside
the shared browser. `MPM_NO_PIN=1` drops the pinning for comparison. One process
per tab is not something to arrange either: Chrome already hands every tab its own
renderer here (ten tabs, ten renderers, with and without `--process-per-tab`).

- Watch one book per window. Ten pages of one heavy site cost more than ten light
  ones.
- Two pairs can share a window only if their zones do not overlap and neither
  pair's page sits behind another tab - a shared window means one of them is
  throttled again.
- Pages behind other *windows* are fine; pages behind another *tab* are not.

## Safety model

- Detection is the parsed integer the box holds, compared with the previous read:
  only a strictly larger number fires. A pixel change, a repaint or the cursor
  moving over the digits cannot.
- `generation` bumps on every edit. In-page reports, queued restarts and the
  running click sequence all carry the generation they were born with; anything
  that no longer matches is dropped. Toggling `OFF` mid-sequence therefore
  aborts before click 2.
- Guarded arming: a pair without a Watch Zone, without a Click Zone 1, or without
  a read number in the box cannot be armed.
- Dry run logs the plan without clicking.
- Emergency Stop forces every pair `OFF` in one shot.
- Sessions are shared: everything runs in the browser's single default context,
  never in a fresh one.

## Reload / skeleton handling

If the watch zone stops yielding digits the pair goes `RECONNECTING` and keeps
the old value for ~1.2 s. A live reload re-attaches the watcher; when digits come
back the baseline is restored silently, so a reload never fires on its own and
the pair stays armed and ready for the next real increase.

A book that reloads itself can still look broken for a while: its shell paints,
the score area stays blank, and after a few seconds the content appears out of
nowhere - or the tab appears to hang and never gets there. Two things stack up
here, and only one of them is ours.

The site's own part is the big one. Measured on a real in-play page on this
machine: while it hydrates it burns 2-3 seconds of main thread in a handful of
long tasks, with no automation attached at all. During exactly that window the
tab cannot paint what has not been parsed yet, and a tab that is hidden does it
slower still. A few of those at once is the "grey page": the work is real, the
CPU has four cores, and a reload is at the back of the queue behind the other
pairs.

Our part used to make it much worse, and no longer does. The observer first
reacted to every single DOM record, building a `textContent` string per record
and forcing a layout per record, which on a hydrating book came to thousands of
forced layouts. It now compares a text node against its own `oldValue` (no string
built), only builds text for small containers, collapses the batch to distinct
nodes so a node that flickers 200 times costs one rect read, and past 60 distinct
nodes marks the whole board dirty and stops reading layout. Same page, same
measurement (12 s window): 10.7 s of blocked main thread before, 2.3 s after,
and the pair reported more often in the same window (15 against 5) because the
observer is no longer its own bottleneck.

Pinning is not the cost - the same page with `MPM_NO_PIN=1` measured the same
2.5 s. If a book has to reload, give it a few seconds and do not arm or pick into
it in the meantime: `revive` waits for the navigation to settle first, but a pick
during a reload is a pick against a half-built document.

### When the board never comes back

Cost was one cause; the worse one is that a reloaded in-play match page can dead-
end on its own and stay dead. Measured here, on a rendered match with nothing
attached: reload it and the document comes back as header and footer only - no
markets, no score, about 1.9 kB of text where the live page has 11 kB - while the
site's own socket keeps receiving frames. It does not recover by waiting, and a
second reload lands on the same shell. `/api/state` shows the pair `RECONNECTING`
forever, because there is simply nothing in the zone to compare.

What does work is arriving at the match the way a user does: open the in-play
list, let it render, and click the fixture. So the watcher now recovers that way
instead of sitting on a blank board:

1. A reload is re-attached only after `domcontentloaded`, so no evaluate lands in
   a half-parsed document (that early write is what could hold the boot back).
2. After the re-attach, a watch zone that held digits before and now reads empty
   twice in a row is treated as a dead board - not as a scoreless one.
3. It then re-enters the match: list, open a row, and only accept the row whose URL
   carries the pair's own fixture id - another match renders digits of its own, so
   "somewhere on the match route" is not good enough. Rows get a real double
   click: two presses, `CLICK_GAP` (140 ms) apart, so it is one press pair inside
   the double-click threshold and not two singles, and not the back-to-back pair
   `mouse.dblclick()` fires. After the re-inject and the reads, two attempts, then a
   plain reload as a last resort, then an `error` in the pair log - never an endless
   loop.
4. A recovery re-baselines silently. The score can move while the board is dead and
   an intermediate row shows another match's numbers, so the baseline is dropped
   before every press: the board that comes back is what the next increase is
   measured against, not an `error`-free guess that fires a bet on arrival.
5. `revive` got the same treatment on the pick side: an 8 s answer window and two
   tries, so a merely busy match page is no longer mistaken for a wedged tab and
   reloaded under the picker.

## Scripts

| script | purpose |
| --- | --- |
| `npm start` | run the monitor + dashboard on port 3000 |
| `npm run launch` | fork your everyday Chrome profile into `~\.mpm-chrome-profile` (cookies and clearance, no caches) and start Chrome on it with the debug port and anti-throttle switches. Waits if Chrome is still open, because the cookie database is locked until it closes; `--replace` closes a Chrome holding 9222, `--no-fork` uses the plain scratch profile. Prints `PASS` only when the fork carries clearance cookies, and checks `navigator.webdriver` is still false |
| `npm run attach-test` | check that CDP is reachable and list the open tabs |
| `npm run e2e` | full live run against two throwaway fixture sites: picks with real mouse drags, readouts, cross-fire isolation, single-number zone, mid-sequence behaviour, reload re-baseline, dry run, and three reader shapes - a number under a `pointer-events: none` veil, a number inside a same-origin `srcdoc` frame, and a two-number zone where the away side moves. Starts its own Chrome (9333) and its own server (3100), so a dashboard on 3000 is untouched |
| `npm run probe` | bot-wall / reachability probe of a real book: starts a real Chrome on 9222 and reports status, `navigator.webdriver`, iframes and Cloudflare/CAPTCHA markers |
| `npm run selftest` | end-to-end proof of isolation, mid-sequence abort, reload re-baseline and dry run (uses its own profile/port) |
| `npm run ui-smoke` | drives the dashboard headlessly: add, label, reload, power, arm guard, kill, delete, and saves `ui-card.png` so the card can be eyeballed. Wipes existing pairs (also via its emergency-stop check), needs the server running |
| `npm run latency` | measures detection-to-click latency on a throwaway page in two throwaway Chromes (9334/9335): a front sample, then five samples with the watched window pushed behind another window. Prints `PASS`/`FAIL` against a 500 ms budget. Set `MPM_LAT_DEBUG=lat.click.log` for a per-attempt trace, `MPM_NO_PIN=1` to compare without pinning |
| `npm run load-cost <url>` | loads a real book in the dedicated profile and measures how much main thread the load spends blocked, bare against the same load with a pair armed over the viewport. Prints the delta against a 1500 ms budget (`--budget=`) and `PASS`/`FAIL`. `--nopin` adds a third shape without pinning, a round count is the second argument, `WINDOW_MS` sets the sample window |
| `npm run flags-note` | starts a throwaway Chrome *without* the anti-throttle switches, attaches the server to it, connects a dashboard socket and asserts the connect snapshot carries the "throttling flags missing" note; then repeats against a Chrome that has the switches and asserts the note stays away. Own ports (9344/3124) |
| `npm run stress` | ten pairs on the fixture at once, own browser and port: half-board bursts, then whole-board bursts, repeated. Checks exact click counts per port, cross-port silence, no aborts, every sequence reaching `done`, and the readout returning, while sampling the Chrome's working set. `STRESS_PAIRS=12` to widen, `STRESS_ROUNDS=4` to lengthen, `STRESS_NO_RAM=1` to drop the sampler (it lifts latency by itself) |
| `node live-recover.js` | proof on a real book, not a fixture: attaches to the Chrome on 9222, uses the open match (or opens one), arms a dry pair over the header score, reloads, and asserts that the recovery fires, the markets and digits come back, the pair is `ARMED` again and no bet went out. Backs up and restores `config.json`; needs a logged-in tab and a match already open |

Both `e2e`, `latency`, `stress` and `ui-smoke` print `PASS`/`FAIL` per check and exit
non-zero on any failure.

## Files

- `config.json` - pairs and their zones (created on first run, git-ignored)
- `zones/` - zone preview screenshots
- `lib/` - store, browser bridge, injector, picker, executor, watcher

## Troubleshooting

- **"browser not attached"** - Chrome is not listening on 9222. Close all Chrome
  windows and restart step 1.
- **"profile is already in use"** - two monitor instances share the same profile.
  Stop the other instance (or the leftover Chrome) first.
- **picks land in the wrong tab** - the tab was navigated after pinning; re-pin
  it from the dropdown and re-pick the zones.
- **"tab stopped answering - close it and pick again"** - the tab outlived the
  browser session that created it (its isolated world is stale). The monitor
  reloads a wedged tab once on its own; if that fails, close the tab and pick
  again.
- **readout says `Nothing readable in the box`** - the rectangle holds no text the
  reader can reach: widen it so the numbers are fully inside (a cross-origin frame
  is read only when it is same-origin), then `Re-check`.
