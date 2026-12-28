# The accessible page

`accessible.html` is a second page on the wfweb server for operators who use a
screen reader (NVDA, JAWS, VoiceOver). It is served next to the standard page:

    https://<host>:8080/accessible.html

The standard page begins with a link to it: the first thing a screen reader
reads there and the first stop of the Tab key, on screen only while it has
keyboard focus. With a screen reader, press Ctrl+Home and then Enter to follow
it: the reader is already on the link when the page opens, so Tab moves past
it to the start button (found with NVDA in Chrome). Without a screen reader,
press Tab once and then Enter.

Both pages can be open at once, on the same or on different computers, and
drive the same radio: they share the server, the WebSocket, the commands and
the audio. Nothing in the standard page changes for sighted operators.

**This is a first version.** It has been checked by machine (see "Testing a
change") and not yet by the operators it is for. If you use a screen reader,
what you find is what the page needs most:
[discussion #178](https://github.com/adecarolis/wfweb/discussions/178).

## What it does now

| Area | On the page |
|------|-------------|
| Connection | What the server and the radio are doing, in a sentence; spoken when the connection is lost and back |
| Shared Station | Sign-in form; the seat in words, with Take, Release, Ask, Withdraw, Hand over and Decline buttons; an Account section with Change password and Sign out; a visitor the station lets in without an account is told what they may do and gets a Sign in button (Cancel puts the form away and they go on listening) |
| Frequency | Shown as text (`14.074 MHz`); a box to type one (`14.074`, `14074`, `7074k`); tuning step; Tune up and down |
| VFO | A, B, swap, make A and B the same, split; only those the radio has, and what is spoken is what the radio reports |
| Mode and filter | Two lists, the radio's own modes and filters |
| Transmit | One button: press to transmit, again to receive. Escape always unkeys. 3 minutes at most, as on the standard page |
| Audio | Receive audio and microphone on and off, volume in this browser |
| Levels | AF gain, RF gain, squelch, RF power, mic gain, in percent |
| Meters | S-meter in S units (`S7`, `S9 plus 20 dB`); power in watts and SWR while transmitting, read on request |

Spoken by themselves (an option turns each off): the frequency where tuning
stops, the mode and the filter, transmit and receive, the seat changing
hands, sign-in, errors and refusals ("Take the seat first").

## Keyboard

The page uses no single-key shortcuts, so the screen reader's own keys and
every form control work as on any web page. Shortcuts are `Alt+Shift`
chords and work anywhere on the page, also in a text box:

| Keys | Does |
|------|------|
| `Alt+Shift+F` | Say the frequency, mode and VFO |
| `Alt+Shift+S` | Say the S-meter, or power and SWR while transmitting |
| `Alt+Shift+G` | Go to the frequency box |
| `Alt+Shift+Up` / `Down` | Tune one step |
| `Alt+Shift+T` | Transmit, or back to receive |
| `Alt+Shift+X` | Back to receive, also from inside a text box |
| `Escape` | Back to receive |

In a text box a screen reader keeps the first Escape for itself (NVDA leaves
focus mode with it), so the radio stays on transmit until a second Escape.
There, press Escape twice, or use `Alt+Shift+X` or `Alt+Shift+T`: Alt chords
reach the page at once. Found on a real FT-991A with NVDA.

Space and the arrow keys never key or tune the radio here, unlike the
standard page; a focused button or list behaves as the screen reader expects.

## Not on this page yet

The standard page's other features: FT8/FT4, JS8, JTTY, CW keyer and
decoder, RTTY, SSTV, packet, digital voice (RADE V2, Mondrian, NORA), the
contest keyer, memories, the logbook, band stacking, the scope, DSP (NB, NR,
notch, AGC), preamp and attenuator, antenna, tuner, repeater tones and
offset, filter width and PBT, compressor and monitor, recording, the station
settings, Shared Station first-time setup, schedule and administration. The
Standalone (browser-only) build has no accessible page yet either.

The page is not kept in step with the standard page feature by feature, and
no test asks it to be: this list is what it leaves out. A feature comes off
it when somebody builds it here, by the rules below.

## Rules for this page

1. **Real HTML controls, each with a label.** A button, a list, a slider, a
   text box. No canvas or icon carries information that is not also text.
2. **One heading per section.** Screen reader users move by headings: every
   feature gets an `h2` and stays under it.
3. **Speak results, not streams.** Use `announce()` in `accessible.js`:
   polite for news, urgent (`announce(text, true)`) only for transmit state
   and errors. Anything that updates many times a second (meters, the knob)
   is debounced or read on request.
4. **Nothing transmits by accident.** Keying is the Transmit button or
   `Alt+Shift+T`. Escape and `Alt+Shift+X` always unkey (in a text box,
   Escape twice). No plain key does anything.
   Outside CW they refuse until receive audio and the microphone are on.
   In CW they key without either, since the radio's keyer makes the
   signal, and the page says "Transmitting, CW".
5. **A client of the server's protocol, not a port of index.html.** The page
   sends the server's commands, reads its messages and uses the modules in
   `resources/web-shared/` (the transport, `rx-jitter.js`). It does not copy
   logic out of `index.html`: a feature whose logic lives inside that page is
   moved to `web-shared` first, in a change of its own, and then both pages
   use it. Every command the page sends must be one the server handles
   (`tests/test_accessible_commands.py`).
6. **Plain words.** "Take the seat first" rather than a code or an icon name.

## Testing a change

- `python3 -m pytest tests/test_accessible_page.py tests/test_accessible_commands.py`
  (needs the built server, node, playwright-core and a Chromium; skipped
  without them). `tests/accessible_browser.mjs` operates the page from the
  keyboard on an open server, a Shared Station and a station with visitors,
  all on mock radios, and checks what the live regions say, what is sent to
  the server, that plain keys send nothing, that every control has a name in
  the browser's accessibility tree, and axe-core's rules (WCAG 2 A / AA) in
  each state. Add to it with the feature. `tests/test_start_screen.py` has
  the link from the standard page.
- That catches missing labels, contrast, a control that says one thing and
  sends another. It does not say whether the page makes sense spoken: only a
  screen reader does, and best of all a blind operator using it.
- Try the change with a screen reader: NVDA with Firefox or Chrome on
  Windows, VoiceOver with Safari on a Mac. Move by headings (`H`), by form
  controls (`F`), and listen to what is spoken by itself.
- For a radio without a radio, run `scripts/testrig.sh up 1` and open
  `https://127.0.0.1:9080/accessible.html`.
