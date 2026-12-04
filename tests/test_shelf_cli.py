"""`airship drop` and `airship pack` against a real shelf process.

Each shelf runs from shelf/src/main.ts on a free loopback port with a temp data
dir, no tailscale, and a dead Pushover URL, so no test can push to a phone or
touch the real shelf's data.
"""

from __future__ import annotations

import json
import os
import plistlib
import shutil
import socket
import subprocess
import sys
import time
import urllib.request
import zipfile
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import airship

ROOT = Path(__file__).resolve().parent.parent
AIRSHIP = ROOT / "airship.py"
FIXTURE = Path(__file__).parent / "fixtures" / "Gambatte-fixture.ipa"
SHELF_MAIN = ROOT / "shelf" / "src" / "main.ts"

needs_shelf = pytest.mark.skipif(
    shutil.which("bun") is None or not (ROOT / "shelf" / "node_modules").is_dir(),
    reason="needs bun and `bun install` in shelf/",
)

_NO_PROXY_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class Shelf:
    def __init__(self, data: Path, port: int | None = None) -> None:
        self.data = data
        self.port = port or _free_port()
        self.url = f"http://127.0.0.1:{self.port}"
        env = {
            "PATH": os.environ["PATH"],
            "HOME": os.environ["HOME"],
            "TMPDIR": os.environ.get("TMPDIR", "/tmp"),
            "SHELF_PORT": str(self.port),
            "SHELF_DATA": str(data),
            "SHELF_NO_TAILSCALE": "1",
            "SHELF_PUBLIC_URL": "https://shelf.example.ts.net:4194",
            "PUSHOVER_BASE_URL": "http://127.0.0.1:9",
        }
        self.log = (data.parent / f"shelf-{self.port}.log").open("w")
        self.proc = subprocess.Popen(
            ["bun", "run", str(SHELF_MAIN)], env=env, stdout=self.log, stderr=subprocess.STDOUT,
            start_new_session=True,
        )
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            if self.proc.poll() is not None:
                raise RuntimeError(f"shelf exited: {(data.parent / f'shelf-{self.port}.log').read_text()}")
            try:
                with _NO_PROXY_OPENER.open(f"{self.url}/healthz", timeout=2) as r:
                    if r.status == 200:
                        return
            except OSError:
                time.sleep(0.1)
        self.stop()
        raise RuntimeError("shelf did not become healthy within 30s")

    def stop(self) -> None:
        if self.proc.poll() is None:
            os.killpg(self.proc.pid, 15)
            try:
                self.proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                os.killpg(self.proc.pid, 9)
                self.proc.wait(timeout=5)
        self.log.close()

    def receipt(self, bundle: str, build: str) -> int:
        req = urllib.request.Request(
            f"{self.url}/api/receipts", method="POST",
            data=json.dumps({"bundle": bundle, "build": build, "device": "test-phone"}).encode(),
            headers={"Content-Type": "application/json"},
        )
        with _NO_PROXY_OPENER.open(req, timeout=10) as r:
            return r.status


@pytest.fixture(scope="module")
def shelf(tmp_path_factory):
    s = Shelf(tmp_path_factory.mktemp("shelf") / "data")
    yield s
    s.stop()


def make_ipa(tmp: Path, bundle: str, build: str, salt: str = "") -> Path:
    """The fixture IPA with its bundle id and CFBundleVersion rewritten."""
    out = tmp / f"{bundle}-{build}-{salt or 'a'}.ipa"
    with zipfile.ZipFile(FIXTURE) as src, zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as dst:
        for item in src.infolist():
            data = src.read(item.filename)
            if item.filename == "Payload/Gambatte.app/Info.plist":
                info = plistlib.loads(data)
                info["CFBundleIdentifier"] = bundle
                info["CFBundleVersion"] = build
                data = plistlib.dumps(info, fmt=plistlib.FMT_BINARY)
            dst.writestr(item, data)
        dst.writestr("Payload/Gambatte.app/salt", salt or os.urandom(8).hex())
    return out


def drop(shelf_url: str, *args: str, timeout: float = 60) -> subprocess.CompletedProcess:
    return subprocess.run(
        [sys.executable, str(AIRSHIP), "drop", *args, "--shelf", shelf_url],
        capture_output=True, text=True, timeout=timeout, check=False,
    )


def drop_json(shelf_url: str, *args: str) -> tuple[int, dict]:
    r = drop(shelf_url, *args, "--json")
    return r.returncode, json.loads(r.stdout) if r.stdout.strip() else {}


# --------------------------------------------------------------------------- #
# drop
# --------------------------------------------------------------------------- #


@needs_shelf
def test_drop_stores_then_same_ipa_is_the_same_build(shelf, tmp_path):
    ipa = make_ipa(tmp_path, "com.cli.store", "3")
    code, build = drop_json(shelf.url, str(ipa), "--notes", "- First drop")
    assert code == airship.EXIT_OK
    assert build["current"] is True and build["build"] == "3"
    assert build["notes"] == "- First drop"
    again = drop(shelf.url, str(ipa))
    assert again.returncode == airship.EXIT_OK
    assert "already on the shelf (same IPA)" in again.stdout
    assert "https://shelf.example.ts.net:4194/#com.cli.store" in again.stdout


@needs_shelf
def test_drop_without_push_keys_says_push_off_not_dead(shelf, tmp_path):
    # This shelf has no PUSHOVER_TOKEN or PUSHOVER_USER: a setting, not a fault.
    ipa = make_ipa(tmp_path, "com.cli.nokeys", "1")
    code, build = drop_json(shelf.url, str(ipa))
    assert code == airship.EXIT_OK
    deadline = time.monotonic() + 15
    while build.get("push") in ("pending", "sending") and time.monotonic() < deadline:
        time.sleep(0.2)
        with _NO_PROXY_OPENER.open(f"{shelf.url}/api/builds/{build['id']}", timeout=5) as r:
            build = json.load(r)["build"]
    assert build["push"] == "skipped"
    assert build["pushReason"] == "no keys"
    again = drop(shelf.url, str(ipa))
    assert again.returncode == airship.EXIT_OK
    assert "push off (no keys)" in again.stdout
    assert "push dead" not in again.stdout


@needs_shelf
def test_drop_refused_exits_6(shelf, tmp_path):
    drop(shelf.url, str(make_ipa(tmp_path, "com.cli.refuse", "4", salt="one")))
    clash = drop(shelf.url, str(make_ipa(tmp_path, "com.cli.refuse", "4", salt="two")))
    assert clash.returncode == airship.EXIT_REFUSED
    assert "different bytes" in clash.stderr
    bad = drop(shelf.url, str(make_ipa(tmp_path, "com.cli.refuse", "1.0b3")))
    assert bad.returncode == airship.EXIT_REFUSED
    assert "CURRENT_PROJECT_VERSION=$(git rev-list --count HEAD)" in bad.stderr


@needs_shelf
def test_late_older_drop_exits_4_without_wait(shelf, tmp_path):
    assert drop(shelf.url, str(make_ipa(tmp_path, "com.cli.late", "2"))).returncode == 0
    code, build = drop_json(shelf.url, str(make_ipa(tmp_path, "com.cli.late", "1")))
    assert code == airship.EXIT_SUPERSEDED
    assert build["superseded"] is True


@needs_shelf
def test_wait_timeout_exits_3(shelf, tmp_path):
    t0 = time.monotonic()
    r = drop(shelf.url, str(make_ipa(tmp_path, "com.cli.wait-t", "1")), "--wait", "opened", "--timeout", "3")
    assert r.returncode == airship.EXIT_TIMEOUT, r.stderr
    assert 2.5 <= time.monotonic() - t0 < 30


@needs_shelf
def test_receipt_mid_wait_exits_0(shelf, tmp_path):
    ipa = make_ipa(tmp_path, "com.cli.wait-o", "5")
    proc = subprocess.Popen(
        [sys.executable, str(AIRSHIP), "drop", str(ipa), "--wait", "opened", "--timeout", "30",
         "--shelf", shelf.url, "--json"],
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
    )
    time.sleep(2)
    assert shelf.receipt("com.cli.wait-o", "5") == 200
    out, err = proc.communicate(timeout=30)
    assert proc.returncode == airship.EXIT_OK, err
    assert json.loads(out)["progress"] == "opened"


@needs_shelf
def test_newer_drop_mid_wait_exits_4(shelf, tmp_path):
    proc = subprocess.Popen(
        [sys.executable, str(AIRSHIP), "drop", str(make_ipa(tmp_path, "com.cli.wait-s", "1")),
         "--wait", "opened", "--timeout", "30", "--shelf", shelf.url],
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
    )
    time.sleep(2)
    assert drop(shelf.url, str(make_ipa(tmp_path, "com.cli.wait-s", "2"))).returncode == 0
    proc.communicate(timeout=30)
    assert proc.returncode == airship.EXIT_SUPERSEDED


@needs_shelf
def test_wait_survives_a_shelf_restart(tmp_path):
    data = tmp_path / "data"
    first = Shelf(data)
    proc = subprocess.Popen(
        [sys.executable, str(AIRSHIP), "drop", str(make_ipa(tmp_path, "com.cli.restart", "1")),
         "--wait", "opened", "--timeout", "45", "--shelf", first.url],
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
    )
    time.sleep(2)
    first.stop()
    time.sleep(1)
    second = Shelf(data, port=first.port)
    try:
        time.sleep(1.5)
        assert second.receipt("com.cli.restart", "1") == 200
        proc.communicate(timeout=40)
        assert proc.returncode == airship.EXIT_OK
    finally:
        second.stop()


def test_unreachable_shelf_exits_5(tmp_path):
    r = drop(f"http://127.0.0.1:{_free_port()}", str(make_ipa(tmp_path, "com.cli.down", "1")))
    assert r.returncode == airship.EXIT_UNREACHABLE
    assert "did not answer" in r.stderr


def test_drop_usage_errors_exit_2(tmp_path):
    assert airship.main(["drop"]) == airship.EXIT_USAGE
    assert airship.main(["drop", str(tmp_path / "missing.ipa"), "--shelf", "http://127.0.0.1:9"]) == airship.EXIT_USAGE


def test_drop_rejects_a_commit_that_is_not_a_hex_id(tmp_path):
    ipa = str(make_ipa(tmp_path, "com.cli.commit", "1"))
    for bad in ("--commit=--output=/tmp/x", "--commit=HEAD~1"):
        r = drop("http://127.0.0.1:9", ipa, bad)
        assert r.returncode == airship.EXIT_USAGE
        assert "--commit must be a commit id" in r.stderr


def test_default_notes_never_pass_an_option_to_git(tmp_path, monkeypatch):
    calls: list[tuple[str, ...]] = []
    monkeypatch.setattr(airship, "_git", lambda repo, *a: calls.append(a) or None)
    assert airship.default_notes(str(tmp_path), "--output=/tmp/x", None) is None
    assert calls == []  # not hex: git is never run
    airship.default_notes(str(tmp_path), "a" * 40, "-p")  # a bad base is dropped, not passed
    assert calls and all("--end-of-options" in c for c in calls)
    assert not any("-p" in c for c in calls)


class _Stub:
    """A loopback HTTP server answering each (method, path prefix) with a fixed status and JSON."""

    def __init__(self, routes: dict[tuple[str, str], tuple[int, dict]]) -> None:
        import http.server
        import threading

        stub = self
        self.hits: list[str] = []

        class H(http.server.BaseHTTPRequestHandler):
            def _answer(self) -> None:
                length = int(self.headers.get("Content-Length") or 0)
                while length > 0:
                    length -= len(self.rfile.read(min(length, 1 << 20)))
                stub.hits.append(f"{self.command} {self.path}")
                for (method, prefix), (status, body) in routes.items():
                    if self.command == method and self.path.startswith(prefix):
                        raw = json.dumps(body).encode()
                        self.send_response(status)
                        self.send_header("Content-Type", "application/json")
                        self.send_header("Content-Length", str(len(raw)))
                        self.end_headers()
                        self.wfile.write(raw)
                        return
                self.send_error(500)

            do_GET = do_POST = _answer

            def log_message(self, *a):
                pass

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.url = f"http://127.0.0.1:{self.server.server_port}"

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()


@pytest.mark.parametrize("status", [403, 421, 500])
def test_any_http_answer_that_is_not_a_build_exits_6_with_the_shelf_message(tmp_path, status):
    stub = _Stub({("POST", "/api/builds"): (status, {"error": f"refused with {status}"})})
    try:
        r = drop(stub.url, str(make_ipa(tmp_path, "com.cli.guard", "1")))
    finally:
        stub.close()
    assert r.returncode == airship.EXIT_REFUSED, r.stderr
    assert f"refused with {status}" in r.stderr
    assert "did not answer" not in r.stderr


def test_wait_fails_fast_when_the_build_is_gone(tmp_path):
    build = {"id": 7, "name": "G", "version": "1", "build": "1", "current": True, "superseded": False,
             "progress": "ready", "urls": {"page": "https://shelf.example.ts.net:4194/#g"}}
    stub = _Stub({
        ("POST", "/api/builds"): (201, {"created": True, "build": build}),
        ("GET", "/api/builds/7/wait"): (404, {"error": "no build 7"}),
    })
    t0 = time.monotonic()
    try:
        r = drop(stub.url, str(make_ipa(tmp_path, "com.cli.gone", "1")), "--wait", "opened", "--timeout", "60")
    finally:
        stub.close()
    assert r.returncode == airship.EXIT_REFUSED, r.stderr
    assert time.monotonic() - t0 < 15
    assert "no build 7" in r.stderr
    assert sum(h.startswith("GET /api/builds/7/wait") for h in stub.hits) == 1


def test_wait_keeps_retrying_a_5xx_until_its_deadline(tmp_path):
    build = {"id": 8, "name": "G", "version": "1", "build": "1", "current": True, "superseded": False,
             "progress": "ready", "urls": {"page": ""}}
    stub = _Stub({
        ("POST", "/api/builds"): (201, {"created": True, "build": build}),
        ("GET", "/api/builds/8/wait"): (503, {"error": "busy"}),
    })
    t0 = time.monotonic()
    try:
        r = drop(stub.url, str(make_ipa(tmp_path, "com.cli.busy", "1")), "--wait", "opened", "--timeout", "3")
    finally:
        stub.close()
    assert r.returncode == airship.EXIT_TIMEOUT, r.stderr
    assert time.monotonic() - t0 >= 2.5
    assert sum(h.startswith("GET /api/builds/8/wait") for h in stub.hits) >= 2


@needs_shelf
def test_receipt_before_drop_opens_the_build_and_wait_exits_0_at_once(shelf, tmp_path):
    assert shelf.receipt("com.cli.early", "9") == 202  # the app launched before the drop
    t0 = time.monotonic()
    code, build = drop_json(shelf.url, str(make_ipa(tmp_path, "com.cli.early", "9")),
                            "--wait", "opened", "--timeout", "60")
    assert code == airship.EXIT_OK
    assert build["progress"] == "opened"
    assert time.monotonic() - t0 < 15


def test_multipart_streams_the_file_in_chunks(tmp_path, monkeypatch):
    big = tmp_path / "big.ipa"
    payload = os.urandom(airship.MULTIPART_CHUNK * 2 + 123)
    big.write_bytes(payload)
    monkeypatch.setattr(Path, "read_bytes", lambda self: pytest.fail("read the whole file"))
    chunks, length, ctype = airship._multipart({"notes": "- x"}, "ipa", big)
    first = list(chunks())
    assert len(first) >= 4  # head, three file chunks, tail
    assert max(len(c) for c in first) <= airship.MULTIPART_CHUNK
    assert sum(map(len, first)) == length
    assert payload in b"".join(first)
    assert b"".join(chunks()) == b"".join(first)  # a retry gets a fresh, identical pass
    assert ctype.startswith("multipart/form-data; boundary=airship-")


def test_subcommand_help_leads_with_examples():
    for cmd in ("drop", "pack"):
        r = subprocess.run([sys.executable, str(AIRSHIP), cmd, "--help"],
                           capture_output=True, text=True, timeout=30, check=False)
        assert r.returncode == 0
        assert "examples:" in r.stdout
        assert r.stdout.index("examples:") < r.stdout.index("options:")
        assert f"airship {cmd} " in r.stdout


def test_no_ansi_colour_when_output_is_piped(tmp_path):
    # Not a TTY: pack's ✓ line and drop's ✗ line come out plain.
    archive = make_xcarchive(tmp_path)
    packed = subprocess.run([sys.executable, str(AIRSHIP), "pack", str(archive), "--shelf", "http://127.0.0.1:9"],
                            capture_output=True, text=True, timeout=60, check=False)
    assert packed.returncode == 0, packed.stderr
    assert "✓" in packed.stdout
    down = drop(f"http://127.0.0.1:{_free_port()}", str(make_ipa(tmp_path, "com.cli.plain", "1")))
    assert "✗" in down.stderr
    for text in (packed.stdout, packed.stderr, down.stdout, down.stderr):
        assert "\x1b[" not in text


def _git(repo: Path, *args: str) -> str:
    env = {**os.environ, "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@t",
           "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@t"}
    return subprocess.run(["git", "-C", str(repo), *args], check=True, capture_output=True,
                          text=True, env=env).stdout.strip()


def _commit(repo: Path, msg: str) -> str:
    (repo / "f").write_text(msg)
    _git(repo, "add", "f")
    _git(repo, "commit", "-q", "-m", msg)
    return _git(repo, "rev-parse", "HEAD")


@needs_shelf
def test_default_notes_are_the_commits_since_the_shelf_build(shelf, tmp_path):
    repo = tmp_path / "app"
    repo.mkdir()
    _git(repo, "init", "-q", "-b", "main")
    _commit(repo, "Start the app")
    _commit(repo, "Add the timer")
    code, first = drop_json(shelf.url, str(make_ipa(repo, "com.cli.notes", "2")))
    assert code == 0
    assert first["notes"] == "- Add the timer\n- Start the app"
    assert first["repo"] == str(repo.resolve())
    assert first["branch"] == "main"
    _commit(repo, "Fix the “pause” button")
    code, second = drop_json(shelf.url, str(make_ipa(repo, "com.cli.notes", "3")))
    assert code == 0
    assert second["notes"] == "- Fix the “pause” button"


def test_legacy_cli_still_dispatches_to_run(monkeypatch):
    calls = []
    monkeypatch.setattr(airship, "run", lambda ipa, stay=False, https_port=None: calls.append(
        (ipa, stay, https_port)) or 0)
    assert airship.main([str(FIXTURE), "--stay", "--https-port", "4443"]) == 0
    assert calls == [(FIXTURE, True, 4443)]


# --------------------------------------------------------------------------- #
# pack
# --------------------------------------------------------------------------- #


def make_xcarchive(tmp: Path, build: str | None = None) -> Path:
    """An .xcarchive whose Products/Applications holds the fixture IPA's app."""
    archive = tmp / "Gambatte.xcarchive"
    apps = archive / "Products" / "Applications"
    apps.mkdir(parents=True)
    with zipfile.ZipFile(FIXTURE) as z:
        z.extractall(tmp / "unzipped")
    shutil.move(str(tmp / "unzipped" / "Payload" / "Gambatte.app"), str(apps / "Gambatte.app"))
    if build is not None:
        plist = apps / "Gambatte.app" / "Info.plist"
        info = plistlib.loads(plist.read_bytes())
        info["CFBundleVersion"] = build
        plist.write_bytes(plistlib.dumps(info, fmt=plistlib.FMT_BINARY))
    (archive / "Info.plist").write_bytes(plistlib.dumps({"Name": "Gambatte"}))
    return archive


def test_pack_makes_an_ipa_from_an_xcarchive(tmp_path, capsys):
    archive = make_xcarchive(tmp_path, build="12")
    out = tmp_path / "out" / "Gambatte.ipa"
    code = airship.main(["pack", str(archive), "--out", str(out), "--shelf", "http://127.0.0.1:9"])
    assert code == airship.EXIT_OK
    assert capsys.readouterr().out.strip().splitlines()[-1] == str(out.resolve())
    with zipfile.ZipFile(out) as z:
        names = z.namelist()
    assert "Payload/Gambatte.app/Info.plist" in names
    assert all(n.startswith("Payload/") for n in names)
    meta = airship.read_ipa_metadata(out)
    assert (meta["bundle_id"], meta["version"]) == ("com.gambatte.app", "12")


def test_pack_default_out_is_next_to_the_archive(tmp_path):
    archive = make_xcarchive(tmp_path, build="7")
    assert airship.main(["pack", str(archive), "--shelf", "http://127.0.0.1:9"]) == 0
    assert (tmp_path / "Gambatte.ipa").is_file()


def test_pack_warns_on_a_non_numeric_build(tmp_path, capsys):
    archive = make_xcarchive(tmp_path, build="1.0b2")
    assert airship.main(["pack", str(archive), "--shelf", "http://127.0.0.1:9"]) == 0
    assert "CURRENT_PROJECT_VERSION=$(git rev-list --count HEAD)" in capsys.readouterr().err


@needs_shelf
def test_pack_warns_when_the_build_is_already_current_on_the_shelf(shelf, tmp_path, capsys):
    assert drop(shelf.url, str(make_ipa(tmp_path, "com.gambatte.app", "88"))).returncode == 0
    archive = make_xcarchive(tmp_path, build="88")
    assert airship.main(["pack", str(archive), "--shelf", shelf.url]) == 0
    assert "already the shelf's current build" in capsys.readouterr().err


def test_pack_usage_errors_exit_2(tmp_path):
    assert airship.main(["pack"]) == airship.EXIT_USAGE
    assert airship.main(["pack", "--project", "X.xcodeproj"]) == airship.EXIT_USAGE  # no scheme
    assert airship.main(["pack", "a.xcarchive", "--project", "X.xcodeproj", "--scheme", "S"]) == airship.EXIT_USAGE
    assert airship.main(["pack", str(tmp_path / "none.xcarchive")]) == airship.EXIT_USAGE


FAKE_TMUX = """#!/bin/sh
# Fake tmux: has-session succeeds; new-window runs its shell command detached.
case "$1" in
  has-session) exit 0 ;;
  new-window) for last; do :; done; nohup sh -c "$last" >/dev/null 2>&1 & exit 0 ;;
esac
exit 1
"""

FAKE_XCODEBUILD = """#!/usr/bin/env python3
# Fake xcodebuild archive: writes an .xcarchive from the fixture app, stamped with
# CURRENT_PROJECT_VERSION, and records its argv.
import plistlib, shutil, sys, zipfile, os
from pathlib import Path
args = sys.argv[1:]
open(os.environ["FAKE_XCODEBUILD_LOG"], "w").write("\\n".join(args))
archive = Path(args[args.index("-archivePath") + 1])
build = next(a.split("=", 1)[1] for a in args if a.startswith("CURRENT_PROJECT_VERSION="))
apps = archive / "Products" / "Applications"
apps.mkdir(parents=True)
tmp = archive.parent / "fake-unzip"
with zipfile.ZipFile(os.environ["FAKE_FIXTURE"]) as z:
    z.extractall(tmp)
shutil.move(str(tmp / "Payload" / "Gambatte.app"), str(apps / "Gambatte.app"))
plist = apps / "Gambatte.app" / "Info.plist"
info = plistlib.loads(plist.read_bytes())
info["CFBundleVersion"] = build
plist.write_bytes(plistlib.dumps(info, fmt=plistlib.FMT_BINARY))
print("** ARCHIVE SUCCEEDED **")
"""


def test_pack_project_archives_in_tmux_with_the_commit_count(tmp_path, monkeypatch, capsys):
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    for name, body in (("tmux", FAKE_TMUX), ("xcodebuild", FAKE_XCODEBUILD)):
        (bin_dir / name).write_text(body)
        (bin_dir / name).chmod(0o755)
    monkeypatch.setenv("PATH", f"{bin_dir}:{os.environ['PATH']}")
    monkeypatch.setenv("FAKE_XCODEBUILD_LOG", str(tmp_path / "xcodebuild-argv"))
    monkeypatch.setenv("FAKE_FIXTURE", str(FIXTURE))
    repo = tmp_path / "proj"
    repo.mkdir()
    _git(repo, "init", "-q", "-b", "main")
    for msg in ("one", "two", "three"):
        _commit(repo, msg)
    (repo / "App.xcodeproj").mkdir()

    code = airship.main(["pack", "--project", str(repo / "App.xcodeproj"), "--scheme", "App",
                         "--timeout", "60", "--shelf", "http://127.0.0.1:9"])
    assert code == airship.EXIT_OK, capsys.readouterr().err
    ipa = Path(capsys.readouterr().out.strip().splitlines()[-1])
    assert airship.read_ipa_metadata(ipa)["version"] == "3"
    argv = (tmp_path / "xcodebuild-argv").read_text().splitlines()
    assert argv[:3] == ["archive", "-project", str((repo / "App.xcodeproj").resolve())]
    assert "CURRENT_PROJECT_VERSION=3" in argv and "-allowProvisioningUpdates" in argv


def test_pack_project_reports_an_archive_failure(tmp_path, monkeypatch, capsys):
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    (bin_dir / "tmux").write_text(FAKE_TMUX)
    (bin_dir / "xcodebuild").write_text("#!/bin/sh\necho 'error: No signing certificate'\nexit 65\n")
    for n in ("tmux", "xcodebuild"):
        (bin_dir / n).chmod(0o755)
    monkeypatch.setenv("PATH", f"{bin_dir}:{os.environ['PATH']}")
    repo = tmp_path / "proj"
    repo.mkdir()
    _git(repo, "init", "-q", "-b", "main")
    _commit(repo, "one")
    (repo / "App.xcodeproj").mkdir()
    code = airship.main(["pack", "--project", str(repo / "App.xcodeproj"), "--scheme", "App", "--timeout", "30"])
    assert code == airship.EXIT_USAGE
    err = capsys.readouterr().err
    assert "exit 65" in err and "No signing certificate" in err


def test_wait_for_file_wakes_on_creation_and_times_out(tmp_path):
    target = tmp_path / "status"
    assert airship.wait_for_file(target, 0.2) is False
    subprocess.Popen(["sh", "-c", f"sleep 0.3; echo 0 > {target}.tmp && mv {target}.tmp {target}"])
    t0 = time.monotonic()
    assert airship.wait_for_file(target, 10) is True
    assert time.monotonic() - t0 < 5
