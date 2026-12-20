#!/usr/bin/env python3
"""Keep the screen reader page (accessible.html) in step with index.html.

Lists every server message type index.html's handleMessage() handles and
every command it sends, and checks which of them accessible.js / .html do
not use. Those gaps are expected - the accessible page grows a feature at a
time - so they are kept in tests/a11y_parity_gaps.txt. What this catches is a
NEW message or command: one that index.html learned and that is neither on
the accessible page nor in that list. Then either:

  - add it to the accessible page, or
  - run `python3 tests/a11y_parity.py --update` to list it as a known gap,
    so docs/ACCESSIBILITY.md can say what the page is still missing.

Exit status: 0 in step, 1 a new gap, 2 a file not found.
No browser, no server: plain text scanning, runs in a second.
"""
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
INDEX = os.path.join(ROOT, 'resources', 'web', 'index.html')
A11Y = [os.path.join(ROOT, 'resources', 'web', 'accessible.js'),
        os.path.join(ROOT, 'resources', 'web', 'accessible.html')]
GAPS = os.path.join(HERE, 'a11y_parity_gaps.txt')


def read(path):
    try:
        with open(path, encoding='utf-8') as f:
            return f.read()
    except OSError as e:
        print('a11y_parity: cannot read %s: %s' % (path, e), file=sys.stderr)
        sys.exit(2)


def handle_message_body(src):
    start = src.find('function handleMessage(msg)')
    if start < 0:
        print('a11y_parity: handleMessage() not found in index.html', file=sys.stderr)
        sys.exit(2)
    end = src.find('\n}\n', start)
    return src[start:end]


def index_surface(src):
    msgs = set(re.findall(r"case '([A-Za-z]\w*)':", handle_message_body(src)))
    cmds = set(re.findall(r"cmd:\s*'([A-Za-z]\w*)'", src))
    cmds |= set(re.findall(r"throttledSend\([^,]+,\s*'([A-Za-z]\w*)'", src))
    cmds |= set(re.findall(r"seatAction\('([A-Za-z]\w*)'", src))
    return {'message ' + m for m in msgs} | {'command ' + c for c in cmds}


def covered(item, a11y_src):
    name = item.split(' ', 1)[1]
    return re.search(r"['\"]" + re.escape(name) + r"['\"]", a11y_src) is not None


def load_gaps():
    if not os.path.exists(GAPS):
        return set()
    with open(GAPS, encoding='utf-8') as f:
        return {l.strip() for l in f if l.strip() and not l.startswith('#')}


def main():
    index_src = read(INDEX)
    a11y_src = '\n'.join(read(p) for p in A11Y)
    surface = index_surface(index_src)
    gaps_now = sorted(i for i in surface if not covered(i, a11y_src))
    known = load_gaps()

    if '--update' in sys.argv:
        with open(GAPS, 'w', encoding='utf-8') as f:
            f.write('# What index.html handles or sends that accessible.html does not, yet.\n')
            f.write('# Written by: python3 tests/a11y_parity.py --update\n')
            for g in gaps_now:
                f.write(g + '\n')
        print('a11y_parity: %d known gaps written to %s' % (len(gaps_now), os.path.relpath(GAPS, ROOT)))
        return 0

    new = [g for g in gaps_now if g not in known]
    done = sorted(g for g in known if g in surface and g not in gaps_now)
    gone = sorted(g for g in known if g not in surface)
    print('a11y_parity: index.html has %d messages and commands; the accessible page covers %d, %d known gaps.'
          % (len(surface), len(surface) - len(gaps_now), len(gaps_now)))
    if done:
        print('Now covered, take them off the gap list (--update):\n  ' + '\n  '.join(done))
    if gone:
        print('No longer in index.html, take them off the gap list (--update):\n  ' + '\n  '.join(gone))
    if new:
        print('NEW in index.html and not on the accessible page:\n  ' + '\n  '.join(new))
        print('Add them to accessible.js, or list them as known gaps with --update.')
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
