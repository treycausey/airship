#!/usr/bin/env python3
"""Fake `uv` for the cold-cache e2e test: a machine with no uv cache and no GitHub SSH.

`uv run --script airship.py …` (how the suite launches airship) passes through to the
real uv named by AIRSHIP_TEST_REAL_UV. Any `uv run --with <kit>` (the push child
fetching kit) is recorded to AIRSHIP_TEST_FORBIDDEN_MARKER and fails the way uv does
when the git+ssh fetch cannot reach GitHub. It never runs the child, so no push and no
credential read can happen.
"""

from __future__ import annotations

import json
import os
import sys


def main(argv: list[str]) -> int:
    if "--with" in argv:
        marker = os.environ.get("AIRSHIP_TEST_FORBIDDEN_MARKER")
        if marker:
            with open(marker, "a") as f:
                f.write(json.dumps({"bin": "uv", "argv": argv}) + "\n")
        sys.stderr.write(
            "error: Failed to fetch: `git+ssh://git@github.com/treycausey/kit.git@v0.26.0`\n"
            "  Caused by: ssh: Could not resolve hostname github.com\n"
        )
        return 2
    real = os.environ["AIRSHIP_TEST_REAL_UV"]
    os.execv(real, [real, *argv])
    return 1  # unreachable


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
