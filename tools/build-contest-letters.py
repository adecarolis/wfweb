#!/usr/bin/env python3
"""Make the default letter clips of the contest keyer's voice side:
resources/web-shared/contest-letters/<name>.wav, one per letter word, digit
and "stroke" (12 kHz, 16 bit, mono; names as clipFileName() in
contest-clips.mjs: K, K_alt, 7, stroke).

    uv run --with kokoro-onnx --with numpy --with scipy tools/build-contest-letters.py

The clips are committed; run this only to change the voice or the words.
They come from Kokoro-82M (Apache-2.0, hexgrad/Kokoro-82M) through the
kokoro-onnx package, voice am_michael at 1.3 times its own speed (the
operator's choice: slower sounded dragged on the air): the Piper voices the
keyer speaks free text with cannot say a word on its own ("Mike." in 170 ms,
heard as "Life"; a local Whisper read 30 of the 52 back, 45 of these,
2026-12-06).  The model (325 MB) and the voices file are downloaded once to
~/.cache/wfweb-tests/kokoro and checked against the hashes below.
"""
import hashlib, os, sys, urllib.request, wave
import numpy as np
from scipy.signal import resample_poly

VOICE = "am_michael"
SPEED = 1.3
RATE = 12000
BASE = "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/"
FILES = {
    "kokoro-v1.0.onnx": "7d5df8ecf7d4b1878015a32686053fd0eebe2bc377234608764cc0ef3636a6c5",
    "voices-v1.0.bin": "bca610b8308e8d99f32e6fe4197e7ec01679264efed0cac9140fe9c29f1fbf7d",
}
NATO = dict(A="Alfa", B="Bravo", C="Charlie", D="Delta", E="Echo", F="Foxtrot", G="Golf", H="Hotel", I="India",
            J="Juliett", K="Kilo", L="Lima", M="Mike", N="November", O="Oscar", P="Papa", Q="Quebec", R="Romeo",
            S="Sierra", T="Tango", U="Uniform", V="Victor", W="Whiskey", X="X-ray", Y="Yankee", Z="Zulu")
ALT = dict(A="America", F="Florida", G="Germany", H="Honolulu", I="Italy", J="Japan", K="Kilowatt", M="Mexico",
           O="Ontario", P="Portugal", R="Radio", U="United", X="X-ray", Y="Yokohama", Z="Zanzibar")
DIGITS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"]
SAY = {"Alfa": "Alpha", "Juliett": "Juliet"}        # the spelling the model reads right
# The free text of the default voice messages (DEFAULT_MC_VOICE in
# contest-keyer.mjs), as the keyer hands it to the voice: file -> (the text
# piece, what the model is given).  phrases.json maps phraseKey(piece) to the
# file; tests/contest_clips_sim.mjs checks every default message is covered.
PHRASES = {
    "p_cq_contest": ("C Q contest", "C Q contest."),
    "p_contest": ("contest", "Contest."),
    "p_thanks": ("thanks", "Thanks."),
    "p_qso_before_thanks": ("Q S O before, thanks", "Q S O before, thanks."),
    "p_again": ("again?", "Again?"),
    "p_number": ("number?", "Number?"),
    "p_call": ("call?", "Call?"),
    "p_is_the_frequency_in_use": ("is the frequency in use?", "Is the frequency in use?"),
}


# Contest words, each spoken alone: free text the operator writes is spliced
# from these when every word of it is here (phrasePlan in contest-clips.mjs),
# so a rewritten message keeps the voice of the letters.  ASK: the same word
# ending a question.  LETTER_NAMES: a letter said as a letter ("C T", "Q S O").
VOCAB = """a about again ahead all already and anyone as at back be before best bye call
called calling check class clear confirm contest copy correct did do down dupe
end exchange fast field fine for frequency from fun get go good got great grid
have hear hello here hi i in is it just last later listening location log
logged luck many me more my name need nice no not now number of ok okay on
only operator other over partial please power qrz quick received regards
repeat report roger running say section serial signal slow slowly sorry
standby state station still strong sure test thanks that there this time to
too try up use very wait was we weak what who with work worked yes you your
zone""".split()
ASK = """again call class copy correct exchange grid name number ok okay please power
qrz repeat report section serial state there use what who zone""".split()
LETTER_NAMES = dict(A="A", B="Bee", C="See", D="Dee", E="Ee", F="Eff", G="Gee", H="Aitch", I="Eye", J="Jay",
                    K="Kay", L="El", M="Em", N="N", O="Oh", P="Pee", Q="Cue", R="R", S="Ess", T="Tee",
                    U="You", V="Vee", W="Double you", X="Ex", Y="Why", Z="Z")
SAY_WORD = {"qrz": "Q R Z", "i": "I", "ok": "Okay", "dupe": "Dupe", "luck": "Luck!", "state": "State!", "up": "Up!"}
# Words a local Whisper read back right only at another speed (a word alone
# at 1.3 can come out clipped); "are", "copied", "how", "the", "us" and
# "thank" never did and are left out: text with them is the Piper voice's.
WORD_SPEED = {"class": 1.15, "just": 1.15, "with": 1.0, "your": 1.0, "test": 1.0}


def phrase_key(text):
    """phraseKey() in contest-clips.mjs."""
    import re
    return re.sub(r"\s+", " ", re.sub(r"[.,;:!]", " ", text.lower())).strip()


def fetch(cache):
    os.makedirs(cache, exist_ok=True)
    for name, want in FILES.items():
        path = os.path.join(cache, name)
        if not os.path.exists(path):
            print("fetching", BASE + name)
            urllib.request.urlretrieve(BASE + name, path + ".part")
            os.rename(path + ".part", path)
        h = hashlib.sha256()
        with open(path, "rb") as f:
            for block in iter(lambda: f.read(1 << 20), b""):
                h.update(block)
        if h.hexdigest() != want:
            sys.exit(f"{path}: sha256 {h.hexdigest()}, expected {want}")


def trim(a, sr):
    """The word without the silence around it: 20 ms before, 40 ms after, 5 ms fades."""
    win = sr // 100
    n = len(a) // win
    db = np.array([10 * np.log10(np.mean(a[i * win:(i + 1) * win] ** 2) + 1e-12) for i in range(n)])
    on = np.where(db > db.max() - 40)[0]
    a = a[max(0, on[0] * win - sr // 50): min(len(a), (on[-1] + 1) * win + sr // 25)].copy()
    f = sr // 200
    ramp = 0.5 - 0.5 * np.cos(np.pi * np.arange(f) / f)
    a[:f] *= ramp
    a[-f:] *= ramp[::-1]
    return a


def main():
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    out = os.path.join(root, "resources", "web-shared", "contest-letters")
    cache = os.environ.get("WFWEB_KOKORO_CACHE", os.path.expanduser("~/.cache/wfweb-tests/kokoro"))
    fetch(cache)
    from kokoro_onnx import Kokoro
    k = Kokoro(os.path.join(cache, "kokoro-v1.0.onnx"), os.path.join(cache, "voices-v1.0.bin"))
    words = {key: w for key, w in NATO.items()}
    words.update({key + "_alt": w for key, w in ALT.items()})
    words.update({str(i): w for i, w in enumerate(DIGITS)})
    words["stroke"] = "stroke"
    say = {name: SAY.get(word, word) + "." for name, word in words.items()}
    say.update({name: text for name, (_, text) in PHRASES.items()})
    words.update({name: piece for name, (piece, _) in PHRASES.items()})
    for w in VOCAB:
        words["v_" + w] = w
        say["v_" + w] = SAY_WORD.get(w, w.capitalize() + ".")
    for w in ASK:
        words["q_" + w] = w + "?"
        say["q_" + w] = SAY_WORD.get(w, w.capitalize()).rstrip(".!") + "?"
    for c, name in LETTER_NAMES.items():
        words["l_" + c] = c
        say["l_" + c] = name + "."
    for f in os.listdir(out):
        if f.endswith(".wav"):
            os.remove(os.path.join(out, f))
    os.makedirs(out, exist_ok=True)
    total = 0
    for name, word in words.items():
        speed = WORD_SPEED.get(name[2:], SPEED) if name[:2] in ("v_", "q_") else SPEED
        a, sr = k.create(say[name], voice=VOICE, speed=speed, lang="en-us")
        a = np.asarray(a, np.float64)
        if sr != RATE:
            g = np.gcd(sr, RATE)
            a = resample_poly(a, RATE // g, sr // g)
        a = trim(a, RATE)
        a = a / max(1e-9, np.abs(a).max()) * 0.7
        with wave.open(os.path.join(out, name + ".wav"), "wb") as w:
            w.setnchannels(1); w.setsampwidth(2); w.setframerate(RATE)
            w.writeframes(np.round(a * 32767).astype("<i2").tobytes())
        total += len(a)
        print(f"{name:26} {word:26} {len(a) * 1000 // RATE} ms")
    import json
    with open(os.path.join(out, "phrases.json"), "w") as f:
        json.dump({
            "phrases": {phrase_key(piece): name + ".wav" for name, (piece, _) in PHRASES.items()},
            "words": {w: "v_" + w + ".wav" for w in VOCAB},
            "ask": {w: "q_" + w + ".wav" for w in ASK},
            "letters": {c.lower(): "l_" + c + ".wav" for c in LETTER_NAMES},
            "digits": {str(i): str(i) + ".wav" for i in range(10)},
        }, f, indent=1, sort_keys=True)
        f.write("\n")
    print(f"{len(words)} clips, {total / RATE:.1f} s, voice {VOICE}")


if __name__ == "__main__":
    main()
