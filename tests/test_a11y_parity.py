"""The screen reader page (resources/web/accessible.html) against index.html.

tests/a11y_parity.py lists what index.html handles and sends that the
accessible page does not; the known gaps are in tests/a11y_parity_gaps.txt.
This fails when index.html gains a message or command that is in neither,
so a new feature is either added to the accessible page or listed as a gap.
"""

import subprocess
import sys
from pathlib import Path


def test_accessible_page_parity():
    script = Path(__file__).with_name('a11y_parity.py')
    r = subprocess.run([sys.executable, str(script)], capture_output=True, text=True)
    assert r.returncode == 0, r.stdout + r.stderr
