#!/usr/bin/env python3
"""Fake `varlock` that DOES run the wrapped command, with dummy credentials.

Used only together with fake_uv_no_kit.py, which refuses the push child, so the
command it runs can never send anything. It never reads any `.env.local`.
"""

from __future__ import annotations

import os
import sys


def main(argv: list[str]) -> int:
    if "--" not in argv:
        sys.stderr.write("fake varlock: expected `-- <command>`\n")
        return 2
    cmd = argv[argv.index("--") + 1:]
    env = dict(os.environ, PUSHOVER_TOKEN="dummy-not-a-real-token", PUSHOVER_USER="dummy-not-a-real-user")
    os.execvpe(cmd[0], cmd, env)
    return 1  # unreachable


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
