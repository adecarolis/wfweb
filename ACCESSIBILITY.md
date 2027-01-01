# The accessible page

`accessible.html` is a second page on the wfweb server for operators who use a
screen reader (NVDA, JAWS, VoiceOver). It is served next to the standard page:

    https://<host>:8080/accessible.html

The standard page's start screen links to it first in reading order. Both
pages can be open at once, on the same or on different computers, and drive
the same radio: they share the server, the WebSocket, the commands and the
audio. Nothing in the standard page changes for sighted operators.

## What it does now

| Area | On the page |
|------|-------------|
| Connection | What the server and the radio are doing, in a sentence; spoken when the connection is lost and back |
| Shared Station | Sign-in form; the seat in words, with Take, Release, Ask, Withdraw, Hand over and Decline buttons; an Account section with Change password and Sign out; a visitor the station lets in without an account is told what they may do and gets a Sign in button (Cancel puts the form away and they go on listening) |
| Frequency | Shown as text (`14.074 MHz`); a box to type one (`14.074`, `14074`, `7074k`); tuning step; Tune up and down |
| VFO | A, B, swap, copy A to B, split |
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
| `Escape` | Back to receive |

Space and the arrow keys never key or tune the radio here, unlike the
standard page; a focused button or list behaves as the screen reader expects.

## Not on this page yet

The standard page's other features: FT8/FT4, JS8, CW keyer and decoder,
RTTY, SSTV, packet, FreeDV and RADE, the contest keyer, memories, the
logbook, band stacking, the scope, DSP (NB, NR, notch, AGC), preamp and
attenuator, antenna, tuner, repeater tones and offset, filter width and PBT,
compressor and monitor, recording, the station settings, Shared Station first-time setup and
administration. The Standalone (browser-only) build has no accessible page
yet either.

`tests/a11y_parity_gaps.txt` is the exact list, kept by the parity check below.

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
   `Alt+Shift+T`. Escape always unkeys. No plain key does anything.
5. **Same protocol as index.html.** The page sends the same commands and
   reads the same messages. When a handler here follows one in index.html,
   the comment names it.
6. **Plain words.** "Take the seat first" rather than a code or an icon name.

## Keeping up with new features

`tests/a11y_parity.py` reads index.html's `handleMessage()` and the commands
it sends, and checks which of them the accessible page uses. The ones it
does not are listed in `tests/a11y_parity_gaps.txt`. The check
(`tests/test_a11y_parity.py`, or `python3 tests/a11y_parity.py`) fails
when index.html gains a message or command that is in neither, so a new
feature is not missed:

- add it to `accessible.js` (and its controls to `accessible.html`), or
- run `python3 tests/a11y_parity.py --update` to list it as a known gap,
  and add it to "Not on this page yet" above.

It also says when a listed gap is covered and can come off the list.

## Testing a change

- Run `scripts/testrig.sh up 1` and open `https://127.0.0.1:9080/accessible.html`
  for a radio without a radio.
- Try the change with a screen reader: NVDA with Firefox or Chrome on
  Windows, VoiceOver with Safari on a Mac. Move by headings (`H`), by form
  controls (`F`), and listen to what is spoken by itself.
- An automated check (axe-core) catches missing labels and contrast, but not
  whether the page makes sense spoken. Blind operators testing it does.
