#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = [
#   "segno",
# ]
# ///
# file-length: accept — single-file uv script by design.
"""airship — install a finished iOS .ipa onto your iPhone over the air via Tailscale.

Usage:
    ./airship.py [app.ipa] [--stay] [--https-port N]
    ./airship.py drop <app.ipa> [--repo PATH] [--commit SHA] [--notes TEXT]
                                [--wait opened] [--timeout S] [--json] [--shelf URL]
    ./airship.py pack <App.xcarchive> [--out FILE.ipa]
    ./airship.py pack --project P.xcodeproj|--workspace W.xcworkspace --scheme S
                      [--configuration Release] [--out FILE.ipa]

With no argument, serves the newest .ipa found under the current directory.
`drop` and `pack` talk to the shelf service (shelf/ in this repo); see README.md.

To stop a backgrounded airship, prefer SIGINT: `pkill -INT -f airship.py`. That
runs the full cleanup — Serve mapping released, staging dir removed. Signalling
either pid works; uv forwards SIGINT to the python process it runs.

Avoid `pkill -TERM -f airship.py`. It matches uv's wrapper process as well as
the python one, and uv responds by killing python before the cleanup finishes,
which leaves the staging dir under $TMPDIR until the next run sweeps it. A
SIGTERM aimed at a single pid (either the uv pid or the python pid) is fine.

No cable, no shared WiFi. Both the Mac and the iPhone must be on the same
Tailscale tailnet, with HTTPS certs enabled. The .ipa must be ad-hoc/development
signed with the iPhone's UDID in its provisioning profile.

See docs/2026-06-24-airship-design.md for the full design.
"""

from __future__ import annotations

import argparse
import datetime
import http.server
import json
import os
import plistlib
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import zipfile
from collections.abc import Callable, Iterator
from html import escape
from pathlib import Path
from urllib.parse import quote


def _env_override(name: str) -> str | None:
    """Read an env-var override, treating an empty value the same as unset —
    `FOO=` in a shell or a blank value in a launched env dict must fall back
    to the default, not silently become `""` (which for a path override would
    resolve to the current directory, and for a port override would crash
    `int("")` with an unreadable traceback at import time)."""
    raw = os.environ.get(name)
    return raw if raw else None


def _env_port(name: str, default: int) -> int:
    raw = _env_override(name)
    if raw is None:
        return default
    try:
        value = int(raw)
    except ValueError:
        sys.exit(f"✗ {name}={raw!r} is not a valid integer port.")
    if not (0 <= value <= 65535):
        sys.exit(f"✗ {name}={raw!r} must be a port between 0 and 65535.")
    return value


def _env_path(name: str, default: Path) -> Path:
    raw = _env_override(name)
    return Path(raw) if raw is not None else default


# AIRSHIP_PREFERRED_PORT overrides this (default: 4190, airship's allocated
# dev-server block, unchanged). Exists so the e2e suite (tests/e2e/) can force
# a real airship.py subprocess to hit the "preferred port already taken"
# fallback deterministically, instead of depending on whatever else happens
# to be running on 4190 on the machine the suite runs on.
PREFERRED_PORT = _env_port("AIRSHIP_PREFERRED_PORT", 4190)
# The HTTPS port Tailscale Serve publishes on. 443 is the tailnet default and
# the right answer almost always — but it is a SHARED origin, and a service
# worker registered there by any other project will serve its own cached shell
# in place of the install page (this happened: a PWA on 443 swallowed the OTA
# landing page). A different port is a different origin, which sidesteps that
# entirely. See --https-port.
DEFAULT_HTTPS_PORT = 443
IDLE_EXIT_GRACE = 45.0  # seconds of quiet after the IPA download before auto-exit
PROFILE_EXPIRY_WARN = datetime.timedelta(days=14)
SKIP_DIRS = {"node_modules"}  # pruned (with dotdirs) during no-arg .ipa discovery

# Ownership marker: lets the next run positively identify this run's processes
# (previous airship, or an orphaned serve child after a crash) without guessing.
# One record per HTTPS port, so concurrent runs on different ports never mistake
# each other for a leftover and SIGTERM a live ship.
# AIRSHIP_INSTANCE_DIR overrides where this lives (default: the system temp
# dir, unchanged). Exists so the e2e suite (tests/e2e/) can point a real
# airship.py subprocess at a throwaway directory instead of ever touching a
# real machine's live instance records.
INSTANCE_DIR = _env_path("AIRSHIP_INSTANCE_DIR", Path(tempfile.gettempdir()))

# Ports tried in order when the caller does not pass --https-port.
AUTO_HTTPS_PORTS = (DEFAULT_HTTPS_PORT, 4443, 4444, 4445, 4446, 4447, 4448, 4449)

# Stable, URL-safe staged filenames (never the original IPA basename).
IPA_NAME = "app.ipa"
MANIFEST_NAME = "manifest.plist"
INDEX_NAME = "index.html"
ICON_NAME = "icon.svg"

CONTENT_TYPES = {
    ".ipa": "application/octet-stream",
    ".plist": "text/xml",
    ".html": "text/html; charset=utf-8",
    ".svg": "image/svg+xml",
}

# Served for ANY `*.js` request. The install page ships no JavaScript of its
# own, so every script request that reaches airship is a browser updating a
# service worker that some PWA registered on this origin earlier (443 is
# shared: one app did exactly this on 2026-07-24 and its cached shell replaced
# the install page). A worker's update check fetches its own script URL and
# installs whatever comes back if the bytes differ, so the reply is a worker
# whose only job is to clear the caches, unregister, and reload the page onto
# the real install page. Answering every script name (sw.js, service-worker.js,
# workbox imports, ...) covers every PWA toolchain without guessing. A phone
# that cached such a shell BEFORE the offending app learned to disown foreign
# origins cannot heal itself any other way -- its update fetch used to 404 here.
KILL_SWITCH_WORKER = """\
// airship: this origin is an OTA install page, not the app that registered
// this worker. Clear its caches, hand the origin back, and reload.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => {
  const cleanup = (async () => {
    await self.clients.claim();
    for (const key of await caches.keys()) await caches.delete(key);
    await self.registration.unregister();
  })();
  event.waitUntil(cleanup);
  // Reload only after activation has finished: a navigation waits for an
  // activating worker to become active, so awaiting navigate() inside
  // waitUntil() deadlocks (verified in headless Chromium). This worker has
  // no fetch handler and is already unregistered, so the reload hits the
  // network and lands on the real install page.
  cleanup.then(() => setTimeout(async () => {
    for (const client of await self.clients.matchAll({ type: "window" })) {
      client.navigate(client.url).catch((err) => console.error("airship: reload failed", err));
    }
  }, 100));
});
"""

# Favicon for the install page, embedded rather than shipped as an asset file
# because airship is one file by design (see CLAUDE.md). SVG only: Safari has
# supported SVG favicons since 12, and an apple-touch-icon PNG would mean
# base64 in the source for a page that auto-expires ~45s after the download
# and is never added to a home screen. Palette is the install page's own.
ICON_SVG = """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024">
  <rect width="1024" height="1024" fill="#f5f5f7"/>
  <g transform="rotate(-8 512 512)">
    <path d="M118 430 L242 512 L118 594 Z" fill="#0071e3"/>
    <rect x="214" y="356" width="56" height="312" rx="22" fill="#0071e3"/>
    <path d="M250 512 C 250 394, 428 318, 624 318 C 820 318, 912 426, 942 512
             C 912 598, 820 706, 624 706 C 428 706, 250 630, 250 512 Z" fill="#0071e3"/>
    <rect x="536" y="702" width="184" height="86" rx="30" fill="#1d1d1f"/>
    <rect x="580" y="678" width="22" height="42" fill="#1d1d1f"/>
    <rect x="654" y="678" width="22" height="42" fill="#1d1d1f"/>
  </g>
</svg>
"""


class AirshipError(Exception):
    """User-facing error with a clear message (no stack trace shown)."""


def _printable(s: str) -> str:
    """Strip control characters before echoing externally-sourced text (IPA
    metadata, HTTP request lines) to the terminal — ANSI/OSC sequences could
    otherwise rewrite what the user sees."""
    return re.sub(r"[\x00-\x1f\x7f]", "�", s)


def _colour(stream) -> bool:
    """ANSI colour only on a terminal, and never with NO_COLOR set (no-color.org)."""
    if os.environ.get("NO_COLOR"):
        return False
    try:
        return stream.isatty()
    except (AttributeError, ValueError):
        return False


def _paint(code: str, text: str, stream=None) -> str:
    return f"\033[{code}m{text}\033[0m" if _colour(stream or sys.stdout) else text


def warn(msg: str) -> None:
    print(_paint("33", f"⚠ {msg}", sys.stderr), file=sys.stderr)


def ok(msg: str) -> None:
    print(f"\n  {_paint('32', f'✓ {msg}')}")


def fail(msg: str) -> None:
    print(_paint("31", f"✗ {msg}", sys.stderr), file=sys.stderr)


# --------------------------------------------------------------------------- #
# IPA inspection
# --------------------------------------------------------------------------- #


def read_ipa_metadata(ipa_path: Path) -> dict[str, str]:
    """Pull bundle id, version, and display name from the IPA's Info.plist."""
    if not ipa_path.exists():
        raise AirshipError(f"IPA not found: {ipa_path}")
    if not zipfile.is_zipfile(ipa_path):
        raise AirshipError(f"Not a valid .ipa (zip) file: {ipa_path}")

    with zipfile.ZipFile(ipa_path) as zf:
        names = zf.namelist()
        # Find the single Payload/<App>.app/Info.plist at the bundle root.
        info_candidates = [
            n
            for n in names
            if n.startswith("Payload/")
            and n.endswith(".app/Info.plist")
            and n.count("/") == 2
        ]
        if not info_candidates:
            raise AirshipError(
                "No Payload/*.app/Info.plist found in the IPA — is this a real "
                "iOS app archive?"
            )
        if len(info_candidates) > 1:
            raise AirshipError(
                f"Expected one app bundle, found {len(info_candidates)}: "
                f"{info_candidates}"
            )

        info_name = info_candidates[0]
        app_dir = info_name[: -len("/Info.plist")]  # Payload/Foo.app
        try:
            info = plistlib.loads(zf.read(info_name))
        except plistlib.InvalidFileException as exc:
            raise AirshipError(f"Could not parse {info_name}: {exc}") from exc

    if not isinstance(info, dict):
        raise AirshipError(
            f"{info_name} is a plist {type(info).__name__}, not the expected "
            "dictionary — is this a real iOS app archive?"
        )
    bundle_id = info.get("CFBundleIdentifier")
    if not bundle_id:
        raise AirshipError("Info.plist is missing CFBundleIdentifier.")

    # Manifest bundle-version is the build number (CFBundleVersion); fall back to
    # the marketing version.
    version = (
        info.get("CFBundleVersion") or info.get("CFBundleShortVersionString") or "0"
    )
    app_stem = Path(app_dir).name.removesuffix(".app")
    title = info.get("CFBundleDisplayName") or info.get("CFBundleName") or app_stem

    return {
        "bundle_id": str(bundle_id),
        "version": str(version),
        "title": str(title),
        "embedded_profile": f"{app_dir}/embedded.mobileprovision",
    }


def warn_on_signing(ipa_path: Path, profile_member: str) -> None:
    """Advisory preflight: decode embedded.mobileprovision and warn on the
    common silent 'Unable to Install' causes. Never fails the run."""
    try:
        with zipfile.ZipFile(ipa_path) as zf:
            if profile_member not in zf.namelist():
                warn(
                    "No embedded.mobileprovision in the IPA — if this is an App "
                    "Store build it will not install over the air."
                )
                return
            raw = zf.read(profile_member)
    except (KeyError, zipfile.BadZipFile):
        return  # best-effort only

    plist = _decode_cms_plist(raw)
    if plist is None:
        return

    expiry = plist.get("ExpirationDate")
    if isinstance(expiry, datetime.datetime):
        now = datetime.datetime.now(tz=expiry.tzinfo)
        if expiry < now:
            warn(f"Provisioning profile EXPIRED on {expiry:%Y-%m-%d}.")
        elif expiry - now < PROFILE_EXPIRY_WARN:
            warn(
                f"Provisioning profile expires {expiry:%Y-%m-%d} — after that "
                "the app stops launching. Rebuild with -allowProvisioningUpdates "
                "to renew it."
            )

    devices = plist.get("ProvisionedDevices")
    if not devices:
        # In-house/enterprise profiles provision every device — Apple supports
        # OTA install for those, so only a device-less, non-enterprise profile
        # (an App Store profile) is a problem.
        if not plist.get("ProvisionsAllDevices"):
            warn(
                "Provisioning profile has no ProvisionedDevices and is not an "
                "enterprise (ProvisionsAllDevices) profile — this looks like "
                "an App Store profile and cannot install OTA on a registered "
                "device."
            )
        return

    known = _known_device_udids()
    if known and not known & set(devices):
        warn(
            f"None of the {len(known)} device(s) this Mac knows about is in "
            f"the provisioning profile's {len(devices)} provisioned "
            "device(s) — install will likely fail."
        )


def _decode_cms_plist(raw: bytes) -> dict | None:
    """embedded.mobileprovision is a CMS-signed blob wrapping an XML plist.
    Returns None (callers skip, advisory-only) unless the blob decodes to the
    expected dictionary."""
    try:
        out = subprocess.run(
            ["security", "cms", "-D", "-i", "/dev/stdin"],
            input=raw,
            capture_output=True,
            check=True,
            timeout=10,
        )
        plist = plistlib.loads(out.stdout)
    except (
        subprocess.CalledProcessError,
        subprocess.TimeoutExpired,
        FileNotFoundError,
        plistlib.InvalidFileException,
    ):
        return None
    return plist if isinstance(plist, dict) else None


# Real iOS-family hardware carries a modern 8-16 UDID (00008120-000A11BB…)
# or a legacy 40-hex one; Macs and simulators carry standard 5-group UUIDs,
# which neither pattern matches.
_UDID_PATTERNS = (r"\b[0-9A-F]{8}-[0-9A-F]{16}\b", r"\b[0-9a-fA-F]{40}\b")


def parse_devicectl_udids(data: dict) -> frozenset[str]:
    """iOS-platform device UDIDs from `devicectl list devices` JSON."""
    udids: set[str] = set()
    for dev in (data.get("result") or {}).get("devices") or []:
        hw = (dev or {}).get("hardwareProperties") or {}
        if hw.get("platform") == "iOS" and hw.get("udid"):
            udids.add(str(hw["udid"]))
    return frozenset(udids)


def parse_xctrace_udids(text: str) -> frozenset[str]:
    """Device UDIDs from `xctrace list devices` text output (everything above
    the simulators section; the UDID patterns skip Macs and simulators).
    Unlike devicectl's JSON, the text carries no platform field, so non-iOS
    hardware (an Apple TV, a Watch) is included — acceptable looseness for an
    advisory fallback that only runs when devicectl is unusable."""
    head = text.split("== Simulators ==", 1)[0]
    found: set[str] = set()
    for pat in _UDID_PATTERNS:
        found.update(re.findall(pat, head))
    return frozenset(found)


def _known_device_udids() -> frozenset[str]:
    """UDIDs of iPhones/iPads this Mac has paired with, even if currently
    offline — the airship scenario is exactly a phone that is NOT cabled.
    Best-effort and purely advisory: CoreDevice's registry via `devicectl`
    (structured JSON, filterable to iOS), falling back to `xctrace` text.
    Empty when Xcode tooling is unavailable."""
    with tempfile.TemporaryDirectory() as td:
        out_path = Path(td) / "devices.json"
        try:
            subprocess.run(
                ["xcrun", "devicectl", "list", "devices", "--timeout", "5",
                 "--json-output", str(out_path), "--quiet"],
                capture_output=True, timeout=15, check=False,
            )
            # A parseable registry is authoritative, even when empty — don't
            # ask xctrace's looser text output for a second opinion. But only
            # a real registry counts: an error envelope (or any JSON without
            # "result") must fall back, not read as "no devices".
            # TypeError/AttributeError: advisory code must survive any JSON
            # shape devicectl emits, not just the object we expect.
            data = json.loads(out_path.read_text())
            if not isinstance(data, dict) or "result" not in data:
                raise ValueError("no result envelope")
            return parse_devicectl_udids(data)
        except (OSError, subprocess.TimeoutExpired, json.JSONDecodeError,
                ValueError, TypeError, AttributeError):
            pass  # devicectl unavailable or unusable — fall back to xctrace
    try:
        out = subprocess.run(
            ["xcrun", "xctrace", "list", "devices"],
            capture_output=True, text=True, timeout=15, check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return frozenset()
    return parse_xctrace_udids(out.stdout)


def find_newest_ipa(root: Path) -> Path:
    """Newest .ipa under root, skipping dot-directories and node_modules."""
    root = root.resolve()
    if root in (Path.home(), Path(root.anchor)):
        raise AirshipError(
            f"Refusing to hunt for .ipa files under {root} — run from a project "
            "directory or pass a path explicitly."
        )
    candidates: list[Path] = []
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [
            d for d in dirnames if not d.startswith(".") and d not in SKIP_DIRS
        ]
        candidates += [Path(dirpath) / f for f in filenames if f.endswith(".ipa")]
    if not candidates:
        raise AirshipError(f"No .ipa found under {root} — pass a path explicitly.")
    return max(candidates, key=lambda p: p.stat().st_mtime)


# --------------------------------------------------------------------------- #
# Tailscale
# --------------------------------------------------------------------------- #


def tailscale_base_url(https_port: int = DEFAULT_HTTPS_PORT) -> str:
    """Return https://<node>.<tailnet>.ts.net for `https_port`, trailing dot
    stripped. A non-443 port is appended, since that is a distinct origin."""
    if shutil.which("tailscale") is None:
        raise AirshipError("`tailscale` not found on PATH. Is Tailscale installed?")
    try:
        out = subprocess.run(
            ["tailscale", "status", "--json"],
            capture_output=True,
            text=True,
            check=True,
        )
    except subprocess.CalledProcessError as exc:
        raise AirshipError(
            "`tailscale status` failed — is this node up and logged in? "
            "(try `tailscale up`)\n" + exc.stderr.strip()
        ) from exc

    dns_name = json.loads(out.stdout).get("Self", {}).get("DNSName", "")
    host = dns_name.rstrip(".")  # FQDN comes back with a trailing dot
    if not host:
        raise AirshipError("Could not determine this node's Tailscale DNS name.")
    if https_port != DEFAULT_HTTPS_PORT:
        return f"https://{host}:{https_port}"
    return f"https://{host}"


def tailscale_self_ips() -> frozenset[str]:
    """This node's own Tailscale IPs (v4 and v6)."""
    try:
        out = subprocess.run(
            ["tailscale", "ip"], capture_output=True, text=True, check=True
        )
        return frozenset(line.strip() for line in out.stdout.splitlines() if line.strip())
    except subprocess.CalledProcessError:
        return frozenset()


def tailscale_ip() -> str:
    try:
        out = subprocess.run(
            ["tailscale", "ip", "-4"], capture_output=True, text=True, check=True
        )
        return out.stdout.strip().splitlines()[0]
    except (subprocess.CalledProcessError, IndexError):
        return "(unknown)"


def serve_status() -> dict:
    """Parsed `tailscale serve status --json`. FAILS CLOSED: callers decide
    whether `/` is safe to take based on this answer, so an unreadable status
    raises instead of reading as "nothing is mapped"."""
    try:
        out = subprocess.run(
            ["tailscale", "serve", "status", "--json"],
            capture_output=True,
            text=True,
            check=True,
        )
        return json.loads(out.stdout) or {}
    except (subprocess.CalledProcessError, json.JSONDecodeError) as exc:
        detail = exc.stderr.strip() if hasattr(exc, "stderr") and exc.stderr else exc
        raise AirshipError(
            "Could not read `tailscale serve status` — refusing to guess "
            f"whether `/` is free.\n{detail}"
        ) from exc


def inspect_serve_root(
    cfg: dict, https_port: int = DEFAULT_HTTPS_PORT
) -> tuple[str, str] | None:
    """Find an existing Serve handler on `/` of `https_port` (the only port
    airship will use) in a `serve status --json` dict.

    Returns (scope, target): scope is "background" (persistent `--bg` config,
    top-level Web key) or "foreground" (a live `tailscale serve` session under
    the Foreground key); target is the proxy URL or the raw handler. None when
    `/` is free.
    """

    suffix = f":{https_port}"

    def root_target(web: dict) -> str | None:
        for host, host_cfg in (web or {}).items():
            if not host.endswith(suffix):
                continue  # mappings on other HTTPS ports never conflict with us
            handler = ((host_cfg or {}).get("Handlers") or {}).get("/")
            if handler:
                return handler.get("Proxy") or json.dumps(handler)
        return None

    target = root_target(cfg.get("Web") or {})
    if target:
        return ("background", target)
    for session in (cfg.get("Foreground") or {}).values():
        target = root_target((session or {}).get("Web") or {})
        if target:
            return ("foreground", target)
    return None


def proxy_port(target: str) -> int | None:
    m = re.fullmatch(r"https?://(?:127\.0\.0\.1|localhost):(\d+)/?", target)
    return int(m.group(1)) if m else None


def _pid_command(pid: int) -> str | None:
    """Command line of a live process, or None if it is gone."""
    out = subprocess.run(
        ["ps", "-p", str(pid), "-o", "command="],
        capture_output=True,
        text=True,
        check=False,  # nonzero simply means the pid is gone
    )
    return out.stdout.strip() or None


def _terminate_pid(pid: int) -> None:
    try:
        os.kill(pid, signal.SIGTERM)
    except ProcessLookupError:
        pass


def _pid_command_matches(pid: int, needle: str) -> bool:
    """True when pid is alive and `needle` appears in its command line.

    CASE-INSENSITIVE ON PURPOSE. `/usr/local/bin/tailscale` is a two-line `sh`
    wrapper that execs `/Applications/Tailscale.app/Contents/MacOS/Tailscale`,
    and macOS `ps` reports that resolved executable path — which contains no
    lowercase "tailscale" anywhere. A case-sensitive `"tailscale" in cmd` test
    is therefore ALWAYS false for a real serve child on this Mac, which is how
    the orphan from 2026-09-09 (pid 90494, `/Applications/Tailscale.app/
    Contents/MacOS/Tailscale serve 4190`) survived four days and blocked the
    Gambatte ship on 09-10 with "Serve already maps `/` on :443".
    """
    return needle.lower() in (_pid_command(pid) or "").lower()


def _wait_until(predicate, timeout: float, interval: float = 0.5) -> bool:
    deadline = time.monotonic() + timeout
    while True:
        if predicate():
            return True
        if time.monotonic() >= deadline:
            return False
        time.sleep(interval)


def instance_path(https_port: int = DEFAULT_HTTPS_PORT) -> Path:
    return INSTANCE_DIR / f"airship-instance-{https_port}.json"


def read_instance(https_port: int = DEFAULT_HTTPS_PORT) -> dict:
    try:
        return json.loads(instance_path(https_port).read_text())
    except (OSError, json.JSONDecodeError):
        return {}


def write_instance(serve_pid: int, https_port: int = DEFAULT_HTTPS_PORT) -> None:
    instance_path(https_port).write_text(
        json.dumps({"pid": os.getpid(), "serve_pid": serve_pid})
    )


def ensure_serve_root_free(https_port: int = DEFAULT_HTTPS_PORT) -> None:
    """Make `/` on :`https_port` available before we serve.

    airship's own leftovers are identified positively via the instance file
    written on every run: a previous airship still running is SIGTERMed and
    taken over; an orphaned `tailscale serve` child from a crashed run is
    killed (its foreground session dies with it). Anything else holding `/`
    belongs to someone else and is never touched — airship refuses with
    instructions instead.

    Both recorded pids are checked, not one or the other: `pkill -f airship.py`
    matches the `uv run --script` wrapper as well as the python process, and uv
    then kills python outright, so the run can end with the serve child alive
    and no cleanup — the 2026-09-09 orphan. The ownership record survives a
    refusal (it is consumed only once `/` is free), so a run that refuses does
    not destroy the one piece of evidence the NEXT run needs to adopt the
    orphan. Before that, a single failed run made the leftover unadoptable and
    only a manual `kill` could clear it.
    """
    inst = read_instance(https_port)
    pid, serve_pid = inst.get("pid"), inst.get("serve_pid")
    if pid and _pid_command_matches(pid, "airship"):
        warn(f"Previous airship still running (pid {pid}) — taking over.")
        _terminate_pid(pid)
        if not _wait_until(lambda: _pid_command(pid) is None, timeout=15):
            raise AirshipError(
                f"Previous airship (pid {pid}) did not exit within 15s — "
                "kill it manually and rerun."
            )
    if serve_pid and _pid_command_matches(serve_pid, "tailscale"):
        warn(
            f"Cleaning up orphaned `tailscale serve` (pid {serve_pid}) "
            "left by a previous airship."
        )
        _terminate_pid(serve_pid)
        _wait_until(lambda: _pid_command(serve_pid) is None, timeout=10)

    # Whatever still maps `/` is not ours. Give teardown a moment, then refuse.
    if _wait_until(
        lambda: inspect_serve_root(serve_status(), https_port) is None, timeout=5
    ):
        instance_path(https_port).unlink(missing_ok=True)  # record consumed; `/` is ours
        return
    found = inspect_serve_root(serve_status(), https_port)
    if found is None:
        instance_path(https_port).unlink(missing_ok=True)
        return  # the conflict freed itself between the last poll and now
    scope, target = found
    raise AirshipError(
        f"Tailscale Serve already maps `/` on :{https_port} to {target} ({scope}). "
        "airship will not overwrite another service — if that mapping is stale, "
        f"clear it with `tailscale serve --https={https_port} off`; otherwise "
        f"stop the service that owns it, or pick a free port with "
        f"`--https-port <n>`."
    )


def claim_https_port(requested: int | None) -> int:
    """Return the HTTPS port this run owns, with `/` on it free.

    An explicit `--https-port` is strict: takeover of a previous airship on
    that port, refusal when anything else holds it. With no port given, walk
    AUTO_HTTPS_PORTS and take the first usable one, so several sessions can
    ship at once. A port where another airship is still alive is skipped, not
    taken over — that run belongs to another session. A port with a dead
    airship's record still gets the orphan cleanup.
    """
    if requested is not None:
        ensure_serve_root_free(requested)
        return requested
    refusals: list[str] = []
    for port in AUTO_HTTPS_PORTS:
        inst = read_instance(port)
        pid = inst.get("pid")
        if pid and _pid_command_matches(pid, "airship"):
            refusals.append(f":{port} another airship is serving (pid {pid})")
            continue
        if not inst:
            found = inspect_serve_root(serve_status(), port)
            if found is not None:  # foreign owner: no point waiting for teardown
                refusals.append(f":{port} `/` maps to {found[1]} ({found[0]})")
                continue
        try:
            ensure_serve_root_free(port)
        except AirshipError as exc:
            refusals.append(f":{port} {exc}")
            continue
        if port != DEFAULT_HTTPS_PORT:
            warn(f"Using HTTPS port {port} — " + "; ".join(refusals) + ".")
        return port
    raise AirshipError(
        "No free Tailscale Serve HTTPS port among "
        f"{', '.join(map(str, AUTO_HTTPS_PORTS))}:\n  "
        + "\n  ".join(refusals)
        + "\nPass `--https-port <n>` with a port you know is free."
    )


class ServeChild:
    """The foreground `tailscale serve` process plus its combined output.

    Output goes to an unlinked temp file rather than a pipe: nothing reads
    the child's output while airship serves (possibly for a long time), and
    a chatty child on a full pipe buffer would block forever."""

    def __init__(self, argv: list[str]) -> None:
        # No context manager (SIM115): the log must outlive this scope — it
        # lives as long as the child; the OS reclaims the unlinked file after.
        # errors="replace": output() runs on failure paths, where a stray
        # non-UTF-8 byte must not mask the real error with a decode crash.
        self.log = tempfile.TemporaryFile(  # noqa: SIM115
            mode="w+", encoding="utf-8", errors="replace"
        )
        self.proc = subprocess.Popen(
            argv, stdout=self.log, stderr=subprocess.STDOUT
        )

    def output(self) -> str:
        self.log.seek(0)
        return self.log.read().strip()


def start_serve(port: int, https_port: int = DEFAULT_HTTPS_PORT) -> ServeChild:
    """Run foreground `tailscale serve` and wait until `/` actually maps to our
    port (or fail with the serve CLI's own output)."""
    argv = ["tailscale", "serve"]
    if https_port != DEFAULT_HTTPS_PORT:
        argv.append(f"--https={https_port}")
    argv.append(str(port))
    child = ServeChild(argv)
    try:
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            if child.proc.poll() is not None:
                raise AirshipError(
                    f"`{' '.join(argv)}` exited immediately:\n{child.output()}"
                )
            try:
                found = inspect_serve_root(serve_status(), https_port)
            except AirshipError:
                # Transient status failure mid-poll: keep polling — the
                # deadline is the fail-closed backstop.
                found = None
            if found and proxy_port(found[1]) == port:
                return child
            time.sleep(0.5)
        raise AirshipError("Timed out waiting for Tailscale Serve to map `/`.")
    except BaseException:  # incl. Ctrl-C — never orphan the serve child
        if child.proc.poll() is None:
            child.proc.terminate()
            try:
                child.proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                child.proc.kill()
        child.log.close()
        raise


def probe_landing(url: str) -> None:
    """Confirm the HTTPS landing page answers before you walk to the phone.
    Uses curl (always present on macOS, trusts system roots — uv-managed
    Pythons may not have the system CA bundle)."""
    try:
        out = subprocess.run(
            ["curl", "-s", "-o", "/dev/null", "-w", "%{http_code}",
             "--max-time", "15", url],
            capture_output=True, text=True, timeout=20, check=False,
        )
        code = out.stdout.strip()
    except (subprocess.TimeoutExpired, FileNotFoundError):
        code = ""
    if code == "200":
        print(f"  Reachability: \033[32m✓\033[0m {url} answers from this Mac.")
    else:
        warn(
            f"Could not verify {url} from this Mac (HTTP {code or 'no response'}). "
            "If the phone can't load it either, check HTTPS certs and "
            "`tailscale serve status`."
        )


# Push notification. Credentials live in airship's OWN Varlock `.env.local`
# (next to this file), not the caller's environment: airship runs from other
# projects' directories, so it resolves them with `varlock run --path`. The
# send itself is kit's notifier (treycausey_kit.notify), run in a child Python
# that varlock starts with the secrets in its environment: they never appear
# on an argv that `ps` would show, and never enter this process.
#
# kit is NOT a dependency of this script: the install flow must work with a
# cold uv cache and no GitHub SSH access. Only when push is configured does
# the child fetch kit (`uv run --with`), and if that fails the run gets a
# "Push notification failed" warning and keeps serving.
PUSHOVER_BASE_URL = "https://api.pushover.net"
KIT_REQUIREMENT = (
    "treycausey-kit @ git+ssh://git@github.com/treycausey/kit.git@v0.26.0#subdirectory=python"
)
NOTIFY_TIMEOUT_S = 90  # a cold uv cache clones kit before the 15 s send
_NOTIFY_CHILD = """\
import json, os, sys
from treycausey_kit.notify import Notifier, NotifyError, is_stored_without_devices
title, message, url, url_title, base = sys.argv[1:6]
try:
    Notifier(os.environ.get("PUSHOVER_TOKEN"), os.environ.get("PUSHOVER_USER"),
             os.environ.get("PUSHOVER_BASE_URL") or base, timeout_s=15).send(
        message, title=title, url=url, url_title=url_title)
    print(json.dumps({"ok": True}))
except NotifyError as exc:  # kit scrubs the token and user from the message
    print(json.dumps({"ok": is_stored_without_devices(exc), "error": str(exc)}))
"""


def pushover_argv(landing: str, meta: dict[str, str], env_dir: Path) -> list[str]:
    title = f"{meta['title']} v{meta['version']} is ready"
    message = f"{meta['bundle_id']} — tap to open the install page, then tap Install."
    return [
        "varlock", "run", "--path", str(env_dir),
        "--filter", "PUSHOVER_TOKEN,PUSHOVER_USER,PUSHOVER_BASE_URL", "--",
        "uv", "run", "--quiet", "--no-project", "--with", KIT_REQUIREMENT,
        "python", "-I", "-c", _NOTIFY_CHILD,
        title, message, landing, f"Install {meta['title']}",
        PUSHOVER_BASE_URL,
    ]


def notify_ready(landing: str, meta: dict[str, str], env_dir: Path) -> None:
    """Send a Pushover notification whose link opens the install page.
    Off (with a note) when airship has no `.env.local`; every failure after
    that is a visible warning. Never fails the run: the URL and QR code are
    already on screen."""
    env_local = env_dir / ".env.local"
    try:
        configured = env_local.exists()
    except OSError as exc:  # e.g. an agent sandbox that denies stat on it
        warn(f"Push notification skipped: cannot check {env_local}: {exc}")
        return
    if not configured:
        print(f"  Push notification: off (no {env_local}).")
        return
    for tool in ("varlock", "uv"):
        if shutil.which(tool) is None:
            warn(f"Push notification skipped: `{tool}` not found on PATH.")
            return
    try:
        out = subprocess.run(
            pushover_argv(landing, meta, env_dir),
            capture_output=True, text=True, timeout=NOTIFY_TIMEOUT_S, check=False,
        )
    except subprocess.TimeoutExpired:
        warn(f"Push notification failed: no answer within {NOTIFY_TIMEOUT_S}s "
             "(fetching kit, or Pushover).")
        return
    except OSError as exc:
        warn(f"Push notification failed: {exc}")
        return
    try:
        result = json.loads(out.stdout.strip().splitlines()[-1])
        sent = out.returncode == 0 and result.get("ok") is True
        detail = str(result.get("error") or "")
    except (json.JSONDecodeError, AttributeError, IndexError):
        sent = False
        detail = (out.stdout + out.stderr).strip()
    if sent:
        print("  Push notification: \033[32m✓\033[0m sent via Pushover.")
    else:
        detail = _printable(detail or out.stderr.strip())[:500]
        warn(f"Push notification failed (exit {out.returncode}): {detail}")


# --------------------------------------------------------------------------- #
# Artifact staging
# --------------------------------------------------------------------------- #


def build_manifest(base_url: str, meta: dict[str, str]) -> bytes:
    """Generate the Apple OTA manifest as XML plist (no string templates)."""
    manifest = {
        "items": [
            {
                "assets": [
                    {"kind": "software-package", "url": f"{base_url}/{IPA_NAME}"}
                ],
                "metadata": {
                    "bundle-identifier": meta["bundle_id"],
                    "bundle-version": meta["version"],
                    "kind": "software",
                    "title": meta["title"],
                },
            }
        ]
    }
    return plistlib.dumps(manifest, fmt=plistlib.FMT_XML)


def itms_url(base_url: str) -> str:
    manifest_url = f"{base_url}/{MANIFEST_NAME}"
    return "itms-services://?action=download-manifest&url=" + quote(
        manifest_url, safe=""
    )


def build_index_html(base_url: str, meta: dict[str, str]) -> str:
    """Landing page. `&` in the href is HTML-escaped as `&amp;`."""
    href = itms_url(base_url).replace("&", "&amp;")
    title = escape(meta["title"])
    bundle_id = escape(meta["bundle_id"])
    version = escape(meta["version"])
    return f"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Install {title}</title>
<link rel="icon" href="/{ICON_NAME}" type="image/svg+xml">
<meta name="theme-color" content="#f5f5f7">
<style>
  body {{ font-family: -apple-system, system-ui, sans-serif; margin: 0;
         display: grid; place-items: center; min-height: 100vh;
         background: #f5f5f7; color: #1d1d1f; }}
  .card {{ background: #fff; padding: 2.5rem; border-radius: 18px;
          box-shadow: 0 8px 30px rgba(0,0,0,.08); text-align: center;
          max-width: 320px; }}
  h1 {{ font-size: 1.4rem; margin: 0 0 .25rem; }}
  .meta {{ color: #6e6e73; font-size: .85rem; margin-bottom: 1.75rem; }}
  a.install {{ display: inline-block; background: #0071e3; color: #fff;
              text-decoration: none; padding: .85rem 2rem; border-radius: 980px;
              font-weight: 600; font-size: 1.05rem; }}
</style>
</head>
<body>
  <div class="card">
    <h1>{title}</h1>
    <div class="meta">{bundle_id} &middot; v{version}</div>
    <a class="install" href="{href}">Install</a>
  </div>
</body>
</html>
"""


# Staging dirs are named airship-<pid>-<random> so a later run can tell whose
# they are. `pkill -TERM -f airship.py` hits uv's wrapper too, and uv kills
# python before `run()`'s cleanup finishes, leaking the dir (issue #3). Older
# runs used airship-<random>, which names no owner; those are swept only when
# no other airship is running at all, since one of them might be serving it.
STAGING_RE = re.compile(r"airship-(\d+)-[A-Za-z0-9_]+")
LEGACY_STAGING_RE = re.compile(r"airship-[A-Za-z0-9_]{8}")


def _other_airship_running() -> bool:
    """True when an airship process other than this run (or its uv wrapper) is alive."""
    out = subprocess.run(
        ["ps", "-Ao", "pid=,command="], capture_output=True, text=True, check=False
    )
    if out.returncode != 0:
        return True  # cannot tell, so assume one is
    own = {os.getpid(), os.getppid()}
    for line in out.stdout.splitlines():
        pid, _, cmd = line.strip().partition(" ")
        if pid.isdigit() and int(pid) not in own and "airship.py" in cmd:
            return True
    return False


def sweep_stale_staging(root: Path | None = None) -> None:
    """Remove staging dirs left behind by airship runs that are no longer alive."""
    root = root if root is not None else Path(tempfile.gettempdir())
    try:
        candidates = list(root.glob("airship-*"))
    except OSError:
        return
    legacy_ok: bool | None = None  # computed lazily: only legacy dirs need ps
    for path in candidates:
        if path.is_symlink() or not path.is_dir():
            continue
        if m := STAGING_RE.fullmatch(path.name):
            if _pid_command_matches(int(m.group(1)), "airship"):
                continue  # a live airship (maybe another session's) owns it
        elif LEGACY_STAGING_RE.fullmatch(path.name):
            if not (path / MANIFEST_NAME).is_file():
                continue  # not ours
            if legacy_ok is None:
                legacy_ok = not _other_airship_running()
            if not legacy_ok:
                continue  # an older-version airship may be serving it
        else:
            continue
        shutil.rmtree(path, ignore_errors=True)


def stage_artifacts(ipa_path: Path, base_url: str, meta: dict[str, str]) -> Path:
    staging = Path(tempfile.mkdtemp(prefix=f"airship-{os.getpid()}-"))
    # APFS clone: instant like a hardlink, but an immutable snapshot — a
    # rebuild of the source .ipa cannot corrupt an in-flight download.
    clone = subprocess.run(
        ["cp", "-c", str(ipa_path), str(staging / IPA_NAME)],
        capture_output=True,
        check=False,  # returncode is inspected: nonzero → non-APFS fallback
    )
    if clone.returncode != 0:
        shutil.copy2(ipa_path, staging / IPA_NAME)  # non-APFS fallback
    (staging / MANIFEST_NAME).write_bytes(build_manifest(base_url, meta))
    (staging / INDEX_NAME).write_text(build_index_html(base_url, meta))
    (staging / ICON_NAME).write_text(ICON_SVG)
    return staging


# --------------------------------------------------------------------------- #
# Local HTTP server
# --------------------------------------------------------------------------- #


class ServerState:
    """Shared between HTTP handler threads and the main wait loop."""

    def __init__(self, self_ips: frozenset[str] = frozenset()) -> None:
        self.self_ips = self_ips  # this node's IPs, to ignore local test fetches
        self.lock = threading.Lock()
        self.in_flight = 0
        self.last_request = time.monotonic()
        self.ipa_downloaded_at: float | None = None

    def note_request(self) -> None:
        self.last_request = time.monotonic()

    def note_ipa_downloaded(self) -> None:
        first = self.ipa_downloaded_at is None
        self.ipa_downloaded_at = time.monotonic()
        if first:
            ok(
                "IPA downloaded — the install is now running on the phone. "
                "Ctrl-C is safe from here."
            )

    def should_exit(self, now: float) -> bool:
        if self.ipa_downloaded_at is None or self.in_flight > 0:
            return False
        # Idle is measured from whichever happened last: the download finishing
        # (not starting) or any later request.
        return now - max(self.last_request, self.ipa_downloaded_at) >= IDLE_EXIT_GRACE


def make_handler(
    root: Path, state: ServerState
) -> type[http.server.SimpleHTTPRequestHandler]:
    class Handler(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, directory=str(root), **kwargs)

        def send_response(self, code, message=None):
            self._status = code
            super().send_response(code, message)
            # Every build is served at the same URL, so nothing may be cached:
            # a cached page or manifest would offer the previous build.
            self.send_header("Cache-Control", "no-store")

        def send_head(self):
            # Drop conditional headers so a client holding an old copy gets
            # the new build (200), never a 304 that keeps the stale one.
            for h in ("If-Modified-Since", "If-None-Match"):
                del self.headers[h]
            return super().send_head()

        def do_GET(self):
            with state.lock:
                state.in_flight += 1
            try:
                if self.path.split("?", 1)[0].endswith(".js"):
                    self._send_kill_switch_worker()
                    return
                super().do_GET()
                # Reached only when the full body streamed without error.
                if self._is_phone_ipa_download():
                    state.note_ipa_downloaded()
            finally:
                with state.lock:
                    state.in_flight -= 1

        def _send_kill_switch_worker(self) -> None:
            """See KILL_SWITCH_WORKER. `no-store` so the browser re-fetches on
            every update check instead of pinning a cached copy for 24h."""
            body = KILL_SWITCH_WORKER.encode()
            self.send_response(200)
            self.send_header("Content-Type", "text/javascript; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            # Lets a worker registered at `/` accept this script for that scope
            # even though the update fetch may be for a nested path.
            self.send_header("Service-Worker-Allowed", "/")
            self.end_headers()
            self.wfile.write(body)

        def _is_phone_ipa_download(self) -> bool:
            """A 200, fully-streamed GET of the IPA from another tailnet device.
            Tailscale Serve stamps X-Forwarded-For with the requester's tailnet
            IP; local verification fetches carry this node's own IP (or none)."""
            if self.path.split("?", 1)[0] != f"/{IPA_NAME}":
                return False
            if getattr(self, "_status", None) != 200:
                return False  # 304 / 404 responses send no body
            peer = (self.headers.get("X-Forwarded-For") or "").split(",")[0].strip()
            return bool(peer) and peer not in state.self_ips

        def log_request(self, code="-", size="-"):
            state.note_request()  # every handled request resets the idle clock
            super().log_request(code, size)

        def guess_type(self, path):
            for suffix, ctype in CONTENT_TYPES.items():
                if path.endswith(suffix):
                    return ctype
            return super().guess_type(path)

        def log_message(self, fmt, *args):
            sys.stderr.write("  [http] " + _printable(fmt % args) + "\n")

    return Handler


def start_server(
    root: Path, state: ServerState
) -> tuple[http.server.ThreadingHTTPServer, int]:
    """Bind 127.0.0.1 (Serve proxies from localhost; no LAN exposure needed).
    Prefer PREFERRED_PORT, fall back to an OS-assigned free port."""
    handler = make_handler(root, state)
    for port in (PREFERRED_PORT, 0):
        try:
            server = http.server.ThreadingHTTPServer(("127.0.0.1", port), handler)
            break
        except OSError:
            if port == 0:
                raise
            continue
    actual_port = server.server_address[1]
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server, actual_port


# --------------------------------------------------------------------------- #
# Orchestration
# --------------------------------------------------------------------------- #


def run(ipa_path: Path, stay: bool = False, https_port: int | None = None) -> int:
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))  # so cleanup runs
    # Same for SIGHUP: a backgrounded airship usually lives inside a tmux
    # window, and `tmux kill-session` SIGHUPs the pane. SIGHUP's default action
    # terminates the process outright, so without this the `finally` block below
    # never runs and the foreground `tailscale serve` child is reparented to
    # launchd still holding `/` on :443. That is how the Gambatte ship sessions
    # kept stranding serve mappings.
    signal.signal(signal.SIGHUP, lambda *_: sys.exit(0))
    # A shell that starts a job in the background WITHOUT job control (a script,
    # `sh -c 'airship.py &'`, a non-interactive SSH command) sets SIGINT to SIG_IGN
    # in the child, and that disposition survives every exec. Python deliberately
    # skips installing its KeyboardInterrupt handler when it inherits SIG_IGN, so
    # without this line ^C and `kill -INT`/`pkill -INT` are silently discarded and
    # the cleanup below never runs — :443 stays held. Re-installing the same handler
    # CPython would normally use keeps the interactive ^C path identical. (uv itself
    # forwards SIGINT to this process, so signalling either pid works — but note
    # that `pkill -TERM` matches uv's wrapper too and uv then kills us before the
    # cleanup finishes, so SIGINT is the right signal for stopping a background run.)
    signal.signal(signal.SIGINT, signal.default_int_handler)
    meta = read_ipa_metadata(ipa_path)
    warn_on_signing(ipa_path, meta["embedded_profile"])

    https_port = claim_https_port(https_port)
    base_url = tailscale_base_url(https_port)

    staging: Path | None = None
    server: http.server.ThreadingHTTPServer | None = None
    serve: ServeChild | None = None
    try:
        sweep_stale_staging()
        staging = stage_artifacts(ipa_path, base_url, meta)
        state = ServerState(self_ips=tailscale_self_ips())
        server, port = start_server(staging, state)
        serve = start_serve(port, https_port)
        write_instance(serve.proc.pid, https_port)

        _print_handoff(meta, base_url, port)
        probe_landing(f"{base_url}/")
        notify_ready(f"{base_url}/", meta, Path(__file__).resolve().parent)
        if stay:
            print("\n  Serving — press Ctrl-C when the install finishes.")
        else:
            print(
                "\n  Serving — exits by itself once the phone has downloaded "
                f"the app and {int(IDLE_EXIT_GRACE)}s pass (or press Ctrl-C)."
            )

        while True:
            time.sleep(0.5)
            if serve.proc.poll() is not None:
                raise AirshipError(
                    f"tailscale serve exited unexpectedly.\n{serve.output()}"
                )
            if not stay and state.should_exit(time.monotonic()):
                ok("Done — cleaning up. Rerun airship if you need the link again.")
                break
    except KeyboardInterrupt:
        print("\n  Stopping.")
    finally:
        signal.signal(signal.SIGINT, signal.SIG_IGN)  # don't let ^C abort cleanup
        if serve is not None and serve.proc.poll() is None:
            serve.proc.terminate()
            try:
                serve.proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                serve.proc.kill()
        if serve is not None:
            serve.log.close()
        if server is not None:
            server.shutdown()
            server.server_close()
        if staging is not None:
            shutil.rmtree(staging, ignore_errors=True)
        instance_path(https_port).unlink(missing_ok=True)
    return 0


def _print_handoff(meta: dict[str, str], base_url: str, port: int) -> None:
    import segno

    landing = f"{base_url}/"
    title, bundle_id, version = (
        _printable(meta[k]) for k in ("title", "bundle_id", "version")
    )
    print()
    print(f"  \033[1m{title}\033[0m  {bundle_id}  v{version}")
    print()
    print("  Open this on your iPhone (Safari), then tap Install:")
    print(f"  \033[36m{landing}\033[0m")
    print()
    segno.make(landing, error="m").terminal(compact=True)
    print()
    print(f"  Tailscale IP: {tailscale_ip()}  (local server on 127.0.0.1:{port})")
    print(f"  itms link (debug): {itms_url(base_url)}")


# --------------------------------------------------------------------------- #
# Shelf subcommands: `airship drop` and `airship pack`
# --------------------------------------------------------------------------- #
#
# The shelf (shelf/ in this repo) is a long-running service that keeps the
# current build of every app on one page. `drop` hands it an IPA; `pack` makes
# the IPA from an .xcarchive (or archives first). Exit codes for `drop` are part
# of the contract (docs/2026-12-03-shelf-proof-plan.md).

DEFAULT_SHELF = "http://127.0.0.1:4193"
EXIT_OK, EXIT_USAGE, EXIT_TIMEOUT, EXIT_SUPERSEDED, EXIT_UNREACHABLE, EXIT_REFUSED = 0, 2, 3, 4, 5, 6
NOTES_MAX_LINES = 20
FIRST_DROP_NOTES = 5  # with nothing on the shelf yet, the last few commits
STAMP_HINT = (
    "stamp the build number with CURRENT_PROJECT_VERSION=$(git rev-list --count HEAD) "
    "(`airship pack --project … --scheme …` does this)"
)
_BUILD_RE = re.compile(r"\d+(\.\d+)*")


class ShelfUnreachable(AirshipError):
    """The shelf did not answer (refused, reset, or timed out)."""


def _git(repo: Path | str, *args: str) -> str | None:
    try:
        out = subprocess.run(
            ["git", "-C", str(repo), *args],
            capture_output=True, text=True, timeout=15, check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    return out.stdout.strip() if out.returncode == 0 and out.stdout.strip() else None


# The shelf is on loopback (or the tailnet): never route it through a proxy.
_SHELF_OPENER = None


def _shelf_request(
    method: str,
    url: str,
    *,
    body: bytes | Iterator[bytes] | None = None,
    headers: dict[str, str] | None = None,
    timeout: float = 30,
) -> tuple[int, dict]:
    """(status, JSON body). HTTP errors are answers; no answer raises ShelfUnreachable.
    An iterator body is streamed; its caller must set Content-Length."""
    import urllib.error
    import urllib.request

    global _SHELF_OPENER
    if _SHELF_OPENER is None:
        _SHELF_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    req = urllib.request.Request(url, data=body, method=method, headers=headers or {})
    try:
        with _SHELF_OPENER.open(req, timeout=timeout) as resp:
            status, raw = resp.status, resp.read()
    except urllib.error.HTTPError as exc:
        status, raw = exc.code, exc.read()
    except (urllib.error.URLError, ConnectionError, TimeoutError, OSError) as exc:
        raise ShelfUnreachable(f"the shelf at {url.split('/api/')[0]} did not answer: {exc}") from exc
    try:
        data = json.loads(raw or b"{}")
    except json.JSONDecodeError:
        data = {"error": _printable(raw.decode("utf-8", "replace"))[:300]}
    return status, data if isinstance(data, dict) else {"value": data}


def shelf_current(shelf: str, bundle_id: str, timeout: float = 5) -> dict | None:
    """The shelf's current build for `bundle_id`, or None (none, or no answer)."""
    from urllib.parse import urlencode

    try:
        status, data = _shelf_request(
            "GET", f"{shelf}/api/builds?{urlencode({'bundle': bundle_id})}", timeout=timeout
        )
    except ShelfUnreachable:
        return None
    if status != 200:
        return None
    return next((b for b in data.get("builds") or [] if b.get("current")), None)


MULTIPART_CHUNK = 1024 * 1024


def _multipart(
    fields: dict[str, str], file_field: str, file_path: Path
) -> tuple[Callable[[], Iterator[bytes]], int, str]:
    """A streamed multipart body: (a function returning a fresh chunk iterator, its exact
    length, its Content-Type). The file is read in 1 MiB chunks, never whole; each retry
    calls the function again to start a new pass over the file."""
    boundary = f"airship-{os.urandom(12).hex()}"
    head = b"".join(
        f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n'.encode()
        + value.encode("utf-8") + b"\r\n"
        for name, value in fields.items()
    ) + (
        f'--{boundary}\r\nContent-Disposition: form-data; name="{file_field}"; '
        f'filename="app.ipa"\r\nContent-Type: application/octet-stream\r\n\r\n'.encode()
    )
    tail = f"\r\n--{boundary}--\r\n".encode()
    size = file_path.stat().st_size

    def chunks() -> Iterator[bytes]:
        yield head
        with file_path.open("rb") as f:
            while block := f.read(MULTIPART_CHUNK):
                yield block
        yield tail

    return chunks, len(head) + size + len(tail), f"multipart/form-data; boundary={boundary}"


_SHA_RE = re.compile(r"[0-9a-fA-F]{7,40}")


def default_notes(repo: str, commit: str, base_commit: str | None) -> str | None:
    """`git log --format='- %s'` from the shelf's current commit for this bundle to
    `commit`, at most NOTES_MAX_LINES lines. With no usable base, the last few commits.
    Both commits must be hex object names (the base comes from the shelf), and
    --end-of-options keeps either from ever being read as a git option."""
    if not _SHA_RE.fullmatch(commit):
        return None
    if base_commit and not _SHA_RE.fullmatch(base_commit):
        base_commit = None
    if base_commit and base_commit == commit:
        return None
    if base_commit and _git(repo, "rev-parse", "--verify", "--quiet", "--end-of-options",
                            f"{base_commit}^{{commit}}"):
        out = _git(repo, "log", f"-n{NOTES_MAX_LINES}", "--format=- %s", "--end-of-options",
                   f"{base_commit}..{commit}")
    else:
        out = _git(repo, "log", f"-n{FIRST_DROP_NOTES}", "--format=- %s", "--end-of-options", commit)
    return out


def _print_build(build: dict, created: bool) -> None:
    name, version, number = (_printable(str(build.get(k, ""))) for k in ("name", "version", "build"))
    if build.get("superseded"):
        head = f"{name} {version} ({number}) is stored, but the shelf already has a newer build"
    elif created:
        head = f"{name} {version} ({number}) is on the shelf"
    else:
        head = f"{name} {version} ({number}) was already on the shelf (same IPA)"
    ok(head)
    print(f"  {_paint('36', str(build.get('urls', {}).get('page', '')))}")
    state = "superseded" if build.get("superseded") else build.get("progress", "")
    push = build.get("push")
    if push == "skipped" and build.get("pushReason") == "no keys":
        push = "off (no keys)"
    print(f"  State: {state}" + (f" · push {push}" if push else ""))
    notes = (build.get("notes") or "").strip()
    if notes:
        print("  Notes:")
        for line in notes.splitlines():
            print(f"    {_printable(line)}")


def wait_opened(shelf: str, build_id: int, timeout: float) -> tuple[str, dict | None]:
    """Long-poll the shelf until the build is opened or superseded, or `timeout`
    seconds pass. Re-polls across shelf restarts, dropped connections and 5xx answers;
    each poll's server-side timeout is at most the time left, so this deadline is the
    longer one. A 4xx (404: the build is gone) cannot get better by waiting, so it
    returns ("refused", {"status": …, "error": …}) at once."""
    deadline = time.monotonic() + timeout
    last: dict | None = None
    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0.05:
            return "timeout", last
        server_timeout = round(min(remaining, 60.0), 2)
        try:
            status, data = _shelf_request(
                "GET",
                f"{shelf}/api/builds/{build_id}/wait?for=opened&timeout={server_timeout}",
                timeout=server_timeout + 15,
            )
        except ShelfUnreachable:
            time.sleep(min(1.0, max(0.0, deadline - time.monotonic())))
            continue
        if 400 <= status < 500 and status not in (408, 429):
            return "refused", {"status": status, "error": str(data.get("error") or "")}
        if status != 200:
            time.sleep(min(1.0, max(0.0, deadline - time.monotonic())))
            continue
        last = data.get("build") or last
        if data.get("result") in ("opened", "superseded"):
            return data["result"], last
        # "timeout" from the server: poll again until this deadline passes.


def cmd_drop(args: argparse.Namespace) -> int:
    ipa = Path(args.ipa)
    meta = read_ipa_metadata(ipa)
    shelf = args.shelf.rstrip("/")
    warn_on_signing(ipa, meta["embedded_profile"])
    if not _BUILD_RE.fullmatch(meta["version"]):
        warn(f"CFBundleVersion {meta['version']!r} is not a dotted-integer build number; "
             f"the shelf will refuse it. {STAMP_HINT}")

    if args.commit is not None and not _SHA_RE.fullmatch(args.commit):
        fail(f"--commit must be a commit id (7 to 40 hex digits), not {_printable(args.commit)!r}.")
        return EXIT_USAGE
    repo = args.repo or _git(ipa.resolve().parent, "rev-parse", "--show-toplevel")
    commit = args.commit or (_git(repo, "rev-parse", "HEAD") if repo else None)
    branch = _git(repo, "rev-parse", "--abbrev-ref", "HEAD") if repo else None
    notes = args.notes
    if notes is None and repo and commit:
        current = shelf_current(shelf, meta["bundle_id"])
        base = current.get("commit") if current and current.get("repo") in (None, repo) else None
        notes = default_notes(repo, commit, base)

    fields = {k: v for k, v in {
        "repo": str(Path(repo).resolve()) if repo else None,
        "commit": commit, "branch": branch if branch != "HEAD" else None, "notes": notes,
    }.items() if v}
    body, length, ctype = _multipart(fields, "ipa", ipa)
    status, data = 0, {}
    # A lost reply is safe to retry: the shelf answers a known sha256 with the same build (R3).
    for attempt in range(3):
        try:
            status, data = _shelf_request(
                "POST", f"{shelf}/api/builds", body=body(),
                headers={"Content-Type": ctype, "Content-Length": str(length)}, timeout=120,
            )
            break
        except ShelfUnreachable as exc:
            if attempt == 2:
                fail(f"{exc}")
                print("  Is the shelf running? "
                      "`launchctl print gui/$(id -u)/com.treycausey.airship-shelf`", file=sys.stderr)
                return EXIT_UNREACHABLE
            time.sleep(1 + attempt)
    # Exit 5 means no answer at all. Any answer that is not a stored build is a refusal
    # (400/409/413/422 by policy, or a guard's 403/421, or a server error): exit 6 with
    # the shelf's own message.
    if status not in (200, 201) or "build" not in data:
        reason = _printable(str(data.get("error") or data))[:300]
        fail(f"The shelf refused the build (HTTP {status}): {reason}")
        return EXIT_REFUSED
    build = data["build"]
    if not args.json:
        _print_build(build, bool(data.get("created")))

    code = EXIT_OK
    if build.get("superseded"):
        if not args.json:
            print("  A newer build of this app is already current, so this one gets no push "
                  "and will not be installed from the shelf.")
        code = EXIT_SUPERSEDED
    elif args.wait == "opened":
        if not args.json:
            print(f"  Waiting up to {int(args.timeout)}s for the app to open on the phone…")
        result, latest = wait_opened(shelf, int(build["id"]), args.timeout)
        if result == "refused":
            info = latest or {}
            fail(f"Stopped waiting: the shelf answered HTTP {info.get('status')} for build "
                 f"{build.get('id')}: {_printable(str(info.get('error', '')))[:300]}")
            if args.json:
                print(json.dumps(build, indent=2))
            return EXIT_REFUSED
        build = latest or build
        if result == "opened":
            if not args.json:
                ok(f"Opened on the phone: {_printable(str(build.get('name', '')))} "
                   f"({_printable(str(build.get('build', '')))}).")
        elif result == "superseded":
            if not args.json:
                warn("A newer build was dropped before this one was opened.")
            code = EXIT_SUPERSEDED
        else:
            if not args.json:
                warn(f"Not opened within {int(args.timeout)}s.")
            code = EXIT_TIMEOUT
    if args.json:
        print(json.dumps(build, indent=2))
    return code


def wait_for_file(path: Path, timeout: float) -> bool:
    """True once `path` exists, False after `timeout` seconds. Sleeps on a kqueue
    watch of the parent directory (woken by the rename that creates the file), with
    a 30 s backstop; falls back to a 1 s poll where kqueue is unavailable."""
    import select

    deadline = time.monotonic() + timeout
    if path.exists():
        return True
    try:
        kq = select.kqueue()
        fd = os.open(path.parent, os.O_RDONLY)
    except (AttributeError, OSError):
        return _wait_until(path.exists, timeout, interval=1.0)
    try:
        ev = select.kevent(
            fd, filter=select.KQ_FILTER_VNODE,
            flags=select.KQ_EV_ADD | select.KQ_EV_CLEAR, fflags=select.KQ_NOTE_WRITE,
        )
        while True:
            if path.exists():
                return True
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return False
            kq.control([ev], 1, min(remaining, 30.0))
    finally:
        os.close(fd)
        kq.close()


def archive_in_tmux(
    container: Path, kind: str, scheme: str, configuration: str, timeout: float
) -> Path:
    """`xcodebuild archive` with the build number stamped from the commit count, run in
    tmux session `main`: the login keychain (signing identities) is unlocked only there."""
    import shlex

    session = _env_override("AIRSHIP_TMUX_SESSION") or "main"
    src = container.resolve().parent
    count = _git(src, "rev-list", "--count", "HEAD")
    if not count:
        raise AirshipError(f"{src} is not in a git repo with commits; cannot stamp the build number.")
    if shutil.which("tmux") is None:
        raise AirshipError("`tmux` not found; archiving runs in tmux session `main`, where the keychain is unlocked.")
    if subprocess.run(["tmux", "has-session", "-t", session], capture_output=True, check=False).returncode:
        raise AirshipError(
            f"tmux session `{session}` is not running. Signing needs the unlocked login keychain, "
            "which only that session has; start it (`tmux new -d -s main`) from a logged-in terminal."
        )
    work = src / "tmp" / "airship-pack"
    work.mkdir(parents=True, exist_ok=True)
    stamp = f"{re.sub(r'[^A-Za-z0-9_-]', '_', scheme)}-{time.strftime('%Y%m%d-%H%M%S')}"
    archive = work / f"{stamp}.xcarchive"
    log = work / f"{stamp}.log"
    status = work / f"{stamp}.status"
    argv = [
        "xcodebuild", "archive", f"-{kind}", str(container.resolve()), "-scheme", scheme,
        "-configuration", configuration, "-destination", "generic/platform=iOS",
        "-archivePath", str(archive), "-allowProvisioningUpdates",
        f"CURRENT_PROJECT_VERSION={count}",
    ]
    q = shlex.quote
    shell = (
        f"cd {q(str(src))} && {' '.join(map(q, argv))} > {q(str(log))} 2>&1; "
        f"echo $? > {q(str(status))}.tmp && mv {q(str(status))}.tmp {q(str(status))}"
    )
    subprocess.run(
        ["tmux", "new-window", "-t", session, "-d", "-n", "airship-pack", shell],
        check=True, capture_output=True,
    )
    print(f"  Archiving {scheme} (build {count}) in tmux `{session}`; log: {log}")
    if not wait_for_file(status, timeout):
        raise AirshipError(
            f"xcodebuild did not finish within {int(timeout)}s; it may still be running in "
            f"tmux `{session}` (window airship-pack). Log: {log}"
        )
    code = status.read_text().strip()
    if code != "0":
        tail = "\n".join(log.read_text(errors="replace").splitlines()[-25:]) if log.exists() else ""
        raise AirshipError(f"xcodebuild archive failed (exit {code}). Log: {log}\n{tail}")
    return archive


def package_xcarchive(archive: Path, out: Path | None) -> Path:
    """Products/Applications/<App>.app → Payload/<App>.app → zipped .ipa. `ditto`
    keeps the bundle's symlinks (frameworks need them for their signature) and, with
    --norsrc --noextattr, writes no __MACOSX/ or ._ entries, like Xcode's own export."""
    apps = sorted((archive / "Products" / "Applications").glob("*.app"))
    if len(apps) != 1:
        raise AirshipError(
            f"Expected one .app in {archive}/Products/Applications, found {len(apps)}. "
            "Is this an iOS app archive?"
        )
    app = apps[0]
    out = (out or archive.parent / f"{app.stem}.ipa").resolve()
    out.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="airship-pack-") as td:
        payload = Path(td) / "Payload"
        payload.mkdir()
        subprocess.run(["ditto", str(app), str(payload / app.name)], check=True, capture_output=True)
        partial = Path(td) / "out.ipa"
        subprocess.run(
            ["ditto", "-c", "-k", "--norsrc", "--noextattr", "--keepParent", "Payload", str(partial)],
            cwd=td, check=True, capture_output=True,
        )
        shutil.move(str(partial), str(out))
    return out


def cmd_pack(args: argparse.Namespace) -> int:
    containers = [c for c in (args.project, args.workspace) if c]
    if args.archive and containers or len(containers) > 1 or not (args.archive or containers):
        fail("Give one of: an .xcarchive path, --project P.xcodeproj, or --workspace W.xcworkspace.")
        return EXIT_USAGE
    if containers and not args.scheme:
        fail("--scheme is required with --project or --workspace.")
        return EXIT_USAGE
    if containers:
        kind = "project" if args.project else "workspace"
        archive = archive_in_tmux(Path(containers[0]), kind, args.scheme, args.configuration, args.timeout)
    else:
        archive = Path(args.archive)
        if not archive.is_dir():
            raise AirshipError(f"Not an .xcarchive directory: {archive}")
    ipa = package_xcarchive(archive, Path(args.out) if args.out else None)
    meta = read_ipa_metadata(ipa)
    warn_on_signing(ipa, meta["embedded_profile"])
    build = meta["version"]
    if not _BUILD_RE.fullmatch(build):
        warn(f"CFBundleVersion {build!r} is not a dotted-integer build number; "
             f"the shelf will refuse it. {STAMP_HINT}")
    else:
        current = shelf_current(args.shelf.rstrip("/"), meta["bundle_id"], timeout=2)
        if current and str(current.get("build")) == build:
            warn(f"Build {build} of {meta['bundle_id']} is already the shelf's current build: "
                 f"a stale stamp? A different IPA with this number will be refused. {STAMP_HINT}")
    ok(f"{_printable(meta['title'])} ({_printable(build)}) packed")
    print(ipa)
    return EXIT_OK


def subcommand_main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(prog="airship", description="airship shelf commands")
    sub = parser.add_subparsers(dest="cmd", required=True)
    raw = argparse.RawDescriptionHelpFormatter

    d = sub.add_parser(
        "drop", help="Put an .ipa on the shelf", formatter_class=raw,
        description=(
            "Put a signed .ipa on the shelf: one card on the phone, one push.\n\n"
            "examples:\n"
            "  airship drop build/App.ipa\n"
            "  airship drop App.ipa --notes \"- Fixed sync on launch\"\n"
            "  airship drop App.ipa --wait opened --timeout 900   # exit 0 once the app opens"
        ),
        epilog=(
            "exit codes: 0 ok (or opened), 2 usage, 3 --wait timed out, 4 superseded by a\n"
            "newer build, 5 shelf unreachable, 6 refused by the shelf (message shown)."
        ),
    )
    d.add_argument("ipa", help="Path to the signed .ipa")
    d.add_argument("--repo", help="Git repo the build came from (default: the IPA's repo)")
    d.add_argument("--commit", help="Commit the build came from (default: the repo's HEAD)")
    d.add_argument("--notes", help="What changed (default: git log since the shelf's current build)")
    d.add_argument("--wait", choices=["opened"], help="Wait until the app opens on the phone")
    d.add_argument("--timeout", type=float, default=600, help="Seconds for --wait (default 600)")
    d.add_argument("--json", action="store_true", help="Print the final build record as JSON")
    d.add_argument("--shelf", default=_env_override("AIRSHIP_SHELF") or DEFAULT_SHELF,
                   help=f"Shelf URL (default {DEFAULT_SHELF}, or $AIRSHIP_SHELF)")

    p = sub.add_parser(
        "pack", help="Make an .ipa from an .xcarchive (or archive first)", formatter_class=raw,
        description=(
            "Make a signed .ipa from an .xcarchive, or archive a project first.\n\n"
            "examples:\n"
            "  airship pack build/App.xcarchive                    # writes build/App.ipa\n"
            "  airship pack App.xcarchive --out tmp/App.ipa\n"
            "  airship pack --project App.xcodeproj --scheme App   # archives in tmux `main`"
        ),
    )
    p.add_argument("archive", nargs="?", help="Path to the .xcarchive")
    p.add_argument("--out", help="Output .ipa (default: <App>.ipa next to the archive)")
    p.add_argument("--project", help="Archive this .xcodeproj first")
    p.add_argument("--workspace", help="Archive this .xcworkspace first")
    p.add_argument("--scheme", help="Scheme to archive")
    p.add_argument("--configuration", default="Release")
    p.add_argument("--timeout", type=float, default=1800, help="Seconds to wait for xcodebuild")
    p.add_argument("--shelf", default=_env_override("AIRSHIP_SHELF") or DEFAULT_SHELF)

    try:
        args = parser.parse_args(argv)
    except SystemExit as exc:  # argparse: 2 for usage errors, 0 for --help
        return int(exc.code or 0)
    try:
        return cmd_drop(args) if args.cmd == "drop" else cmd_pack(args)
    except KeyboardInterrupt:
        print("\n  Stopping.")
        return 130
    except ShelfUnreachable as exc:
        fail(str(exc))
        return EXIT_UNREACHABLE
    except (AirshipError, subprocess.CalledProcessError) as exc:
        detail = exc.stderr.decode(errors="replace").strip() if isinstance(
            exc, subprocess.CalledProcessError) and exc.stderr else str(exc)
        fail(detail)
        return EXIT_USAGE


def main(argv: list[str] | None = None) -> int:
    sys.stdout.reconfigure(line_buffering=True)  # banner must show through pipes/tee
    argv = sys.argv[1:] if argv is None else argv
    if argv and argv[0] in ("pack", "drop"):
        return subcommand_main(argv)
    parser = argparse.ArgumentParser(
        description="Install an iOS .ipa onto your iPhone over the air via Tailscale."
    )
    parser.add_argument(
        "ipa",
        nargs="?",
        type=Path,
        help="Path to the .ipa (default: newest .ipa under the current directory)",
    )
    parser.add_argument(
        "--stay",
        action="store_true",
        help="Keep serving until Ctrl-C instead of auto-exiting after the install",
    )
    parser.add_argument(
        "--https-port",
        type=int,
        default=None,
        metavar="N",
        help=(
            f"Tailscale Serve HTTPS port. Default: {DEFAULT_HTTPS_PORT}, or the "
            f"next free port of {', '.join(map(str, AUTO_HTTPS_PORTS[1:]))} when "
            "it is taken. An explicit port is strict: airship fails if it is "
            "not free. Use one "
            "when a caller needs a fixed URL, or "
            "when a service worker from another project has claimed that origin "
            "— a different port is a different origin, so it cannot intercept "
            "the install page."
        ),
    )
    args = parser.parse_args(argv)

    try:
        ipa = args.ipa
        if ipa is None:
            ipa = find_newest_ipa(Path.cwd())
            print(f"  Using newest .ipa: {ipa}")
        return run(ipa, stay=args.stay, https_port=args.https_port)
    except KeyboardInterrupt:
        print("\n  Stopping.")
        return 130
    except AirshipError as exc:
        print(f"\033[31m✗ {exc}\033[0m", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
