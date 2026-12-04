"""Tests for airship. Run with: uv run pytest

The Gambatte-fixture.ipa fixture carries a real Tauri iOS build's binary
Info.plist (real-world binary-plist parsing coverage) and a placeholder app
binary to keep it small. Its embedded.mobileprovision is synthetic and
unsigned: a real profile is CMS-signed and embeds the developer's identity
and device UDIDs, which do not belong in a public repo.
"""

from __future__ import annotations

import datetime
import io
import json
import os
import plistlib
import shutil
import signal
import sys
import time
import urllib.error
import urllib.request
import zipfile
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import airship

FIXTURE = Path(__file__).parent / "fixtures" / "Gambatte-fixture.ipa"
BASE_URL = "https://example-mac.tail1234.ts.net"


# --------------------------------------------------------------------------- #
# Metadata extraction (real-world IPA)
# --------------------------------------------------------------------------- #


def test_reads_metadata_from_real_ipa():
    meta = airship.read_ipa_metadata(FIXTURE)
    assert meta["bundle_id"] == "com.gambatte.app"
    assert meta["version"] == "0.1.0"  # CFBundleVersion
    # No CFBundleDisplayName in this build → falls back to the .app stem.
    assert meta["title"] == "Gambatte"
    assert meta["embedded_profile"] == "Payload/Gambatte.app/embedded.mobileprovision"


def test_missing_ipa_raises_clear_error(tmp_path):
    with pytest.raises(airship.AirshipError, match="not found"):
        airship.read_ipa_metadata(tmp_path / "nope.ipa")


def test_non_zip_raises_clear_error(tmp_path):
    bogus = tmp_path / "fake.ipa"
    bogus.write_text("not a zip")
    with pytest.raises(airship.AirshipError, match="valid .ipa"):
        airship.read_ipa_metadata(bogus)


def test_zip_without_app_bundle_raises(tmp_path):
    empty = tmp_path / "empty.ipa"
    with zipfile.ZipFile(empty, "w") as zf:
        zf.writestr("README.txt", "no app here")
    with pytest.raises(airship.AirshipError, match="No Payload"):
        airship.read_ipa_metadata(empty)


def test_missing_bundle_id_raises(tmp_path):
    bad = tmp_path / "bad.ipa"
    with zipfile.ZipFile(bad, "w") as zf:
        zf.writestr("Payload/Foo.app/Info.plist", plistlib.dumps({"CFBundleName": "Foo"}))
    with pytest.raises(airship.AirshipError, match="CFBundleIdentifier"):
        airship.read_ipa_metadata(bad)


def test_non_dict_info_plist_raises_clear_error(tmp_path):
    # A valid plist whose top level is an array must be a clean AirshipError,
    # not an AttributeError traceback.
    bad = tmp_path / "array.ipa"
    with zipfile.ZipFile(bad, "w") as zf:
        zf.writestr("Payload/Foo.app/Info.plist", plistlib.dumps(["not", "a", "dict"]))
    with pytest.raises(airship.AirshipError, match="dictionary"):
        airship.read_ipa_metadata(bad)


def test_version_falls_back_to_short_version(tmp_path):
    ipa = tmp_path / "v.ipa"
    info = {"CFBundleIdentifier": "a.b.c", "CFBundleShortVersionString": "9.9"}
    with zipfile.ZipFile(ipa, "w") as zf:
        zf.writestr("Payload/Foo.app/Info.plist", plistlib.dumps(info))
    meta = airship.read_ipa_metadata(ipa)
    assert meta["version"] == "9.9"


# --------------------------------------------------------------------------- #
# Manifest + itms link + landing page
# --------------------------------------------------------------------------- #


def test_manifest_is_valid_xml_plist_with_correct_fields():
    meta = airship.read_ipa_metadata(FIXTURE)
    raw = airship.build_manifest(BASE_URL, meta)
    parsed = plistlib.loads(raw)
    item = parsed["items"][0]
    assert item["assets"][0]["kind"] == "software-package"
    assert item["assets"][0]["url"] == f"{BASE_URL}/app.ipa"
    md = item["metadata"]
    assert md["bundle-identifier"] == "com.gambatte.app"
    assert md["bundle-version"] == "0.1.0"
    assert md["kind"] == "software"
    assert md["title"] == "Gambatte"


def test_manifest_is_emitted_as_xml():
    meta = airship.read_ipa_metadata(FIXTURE)
    raw = airship.build_manifest(BASE_URL, meta)
    assert raw.lstrip().startswith(b"<?xml")


# --------------------------------------------------------------------------- #
# Tailscale DNS name handling
# --------------------------------------------------------------------------- #


def test_base_url_strips_trailing_dot(monkeypatch):
    import subprocess

    class FakeRun:
        stdout = '{"Self": {"DNSName": "example-mac.tail1234.ts.net."}}'

    monkeypatch.setattr(airship.shutil, "which", lambda _: "/usr/local/bin/tailscale")
    monkeypatch.setattr(subprocess, "run", lambda *a, **k: FakeRun())
    url = airship.tailscale_base_url()
    assert url == "https://example-mac.tail1234.ts.net"
    assert ".ts.net." not in url


def test_base_url_errors_when_tailscale_absent(monkeypatch):
    monkeypatch.setattr(airship.shutil, "which", lambda _: None)
    with pytest.raises(airship.AirshipError, match="tailscale"):
        airship.tailscale_base_url()


# --------------------------------------------------------------------------- #
# Staging + content types + port fallback
# --------------------------------------------------------------------------- #


def test_stage_artifacts_writes_url_safe_names():
    meta = airship.read_ipa_metadata(FIXTURE)
    staging = airship.stage_artifacts(FIXTURE, BASE_URL, meta)
    try:
        assert (staging / "app.ipa").exists()
        assert (staging / "manifest.plist").exists()
        assert (staging / "index.html").exists()
        assert (staging / "icon.svg").exists()
        # manifest parses and points at the staged ipa name
        parsed = plistlib.loads((staging / "manifest.plist").read_bytes())
        assert parsed["items"][0]["assets"][0]["url"].endswith("/app.ipa")
    finally:
        import shutil

        shutil.rmtree(staging, ignore_errors=True)


def test_staging_dir_name_records_owner_pid(monkeypatch, tmp_path):
    monkeypatch.setattr(airship.tempfile, "tempdir", str(tmp_path))
    meta = airship.read_ipa_metadata(FIXTURE)
    staging = airship.stage_artifacts(FIXTURE, BASE_URL, meta)
    m = airship.STAGING_RE.fullmatch(staging.name)
    assert m is not None and int(m.group(1)) == os.getpid()


def _legacy_staging(root: Path, name: str) -> Path:
    path = root / name
    path.mkdir()
    (path / airship.MANIFEST_NAME).write_text("x")
    os.utime(path, (time.time() - 3 * 86400,) * 2)
    return path


def test_sweep_removes_staging_left_by_a_killed_airship(monkeypatch, tmp_path):
    # Issue #3: `pkill -TERM -f airship.py` lets uv kill python before cleanup,
    # leaking the staging dir. Reproduce with a real process killed outright
    # mid-run (what uv does to it), then check the next run sweeps the dir.
    import subprocess

    monkeypatch.setattr(airship.tempfile, "tempdir", str(tmp_path))
    script = (
        "import sys, tempfile, time; sys.path.insert(0, sys.argv[1]); "
        "import airship; from pathlib import Path; "
        "tempfile.tempdir = sys.argv[2]; ipa = Path(sys.argv[3]); "
        "s = airship.stage_artifacts(ipa, 'https://x.ts.net', "
        "airship.read_ipa_metadata(ipa)); print(s, flush=True); time.sleep(60)"
    )
    # The child's argv mentions airship.py so the sweep sees it as an airship.
    child = subprocess.Popen(
        [sys.executable, "-c", script, str(Path(airship.__file__).parent),
         str(tmp_path), str(FIXTURE), "airship.py"],
        stdout=subprocess.PIPE, text=True,
    )
    try:
        leaked = Path(child.stdout.readline().strip())
        assert leaked.is_dir()
        airship.sweep_stale_staging()
        assert leaked.is_dir()  # owner alive: never swept
    finally:
        child.kill()  # SIGKILL: no `finally:` cleanup, like uv's kill
        child.wait()
        child.stdout.close()
    assert leaked.is_dir()  # the leak from the issue

    airship.sweep_stale_staging()

    assert not leaked.exists()


def test_sweep_keeps_a_live_owners_dir_whatever_its_age(monkeypatch, tmp_path):
    monkeypatch.setattr(airship.tempfile, "tempdir", str(tmp_path))
    meta = airship.read_ipa_metadata(FIXTURE)
    staging = airship.stage_artifacts(FIXTURE, BASE_URL, meta)
    other = tmp_path / staging.name.replace(f"-{os.getpid()}-", "-4242-")
    staging.rename(other)  # a --stay session from another shell
    os.utime(other, (time.time() - 3 * 86400,) * 2)
    alive = {4242: "uv run --script /x/airship.py --stay"}
    monkeypatch.setattr(airship, "_pid_command", lambda pid: alive.get(pid))

    airship.sweep_stale_staging()

    assert other.exists()


def test_sweep_removes_a_dead_owners_dir(monkeypatch, tmp_path):
    monkeypatch.setattr(airship.tempfile, "tempdir", str(tmp_path))
    meta = airship.read_ipa_metadata(FIXTURE)
    staging = airship.stage_artifacts(FIXTURE, BASE_URL, meta)
    dead = tmp_path / staging.name.replace(f"-{os.getpid()}-", "-4242-")
    staging.rename(dead)
    instance = tmp_path / "airship-instance-443.json"
    instance.write_text("{}")
    monkeypatch.setattr(airship, "_pid_command", lambda pid: None)

    airship.sweep_stale_staging()

    assert not dead.exists()
    assert instance.exists()  # the next run on that port consumes it


def test_sweep_keeps_legacy_dirs_while_any_airship_runs(monkeypatch, tmp_path):
    # airship-<random> dirs from older versions name no owner. A --stay session
    # of that version may have been serving one for days, so age proves nothing.
    legacy = _legacy_staging(tmp_path, "airship-ku4ssd8_")
    monkeypatch.setattr(airship, "_other_airship_running", lambda: True)

    airship.sweep_stale_staging(tmp_path)

    assert legacy.exists()


def test_sweep_removes_legacy_dirs_when_no_airship_runs(monkeypatch, tmp_path):
    legacy = _legacy_staging(tmp_path, "airship-ku4ssd8_")
    unrelated = tmp_path / "airship-notours1"
    unrelated.mkdir()  # no manifest: not an airship staging dir
    monkeypatch.setattr(airship, "_other_airship_running", lambda: False)

    airship.sweep_stale_staging(tmp_path)

    assert not legacy.exists()
    assert unrelated.exists()


def test_other_airship_running_ignores_this_run_and_its_uv_wrapper(monkeypatch):
    class Out:
        returncode = 0
        stdout = (
            f"  {os.getpid()} python /x/airship.py\n"
            f"  {os.getppid()} uv run --script /x/airship.py\n"
            "  77 /bin/zsh\n"
        )

    monkeypatch.setattr(airship.subprocess, "run", lambda *a, **k: Out)
    assert airship._other_airship_running() is False
    Out.stdout += "  78 python /y/airship.py --stay\n"
    assert airship._other_airship_running() is True


def test_run_sweeps_stale_staging_before_staging(monkeypatch, tmp_path):
    calls = []
    monkeypatch.setattr(airship.signal, "signal", lambda sig, handler: None)
    monkeypatch.setattr(airship, "INSTANCE_DIR", tmp_path)
    monkeypatch.setattr(airship, "read_ipa_metadata", lambda p: {"embedded_profile": None})
    monkeypatch.setattr(airship, "warn_on_signing", lambda *a: None)
    monkeypatch.setattr(airship, "claim_https_port", lambda p: 443)
    monkeypatch.setattr(airship, "tailscale_base_url", lambda p: BASE_URL)
    monkeypatch.setattr(airship, "sweep_stale_staging", lambda: calls.append("sweep"))

    def stop(*a):
        calls.append("stage")
        raise KeyboardInterrupt

    monkeypatch.setattr(airship, "stage_artifacts", stop)
    airship.run(FIXTURE)
    assert calls == ["sweep", "stage"]


def test_handler_sets_correct_content_types(tmp_path):
    handler_cls = airship.make_handler(tmp_path, airship.ServerState())
    # guess_type is a method; check the suffix mapping it relies on
    assert airship.CONTENT_TYPES[".ipa"] == "application/octet-stream"
    assert airship.CONTENT_TYPES[".plist"] == "text/xml"
    assert airship.CONTENT_TYPES[".svg"] == "image/svg+xml"
    # the handler class is constructed rooted at tmp_path
    assert handler_cls is not None


# --------------------------------------------------------------------------- #
# Staging: snapshot semantics (clone/copy, never a shared inode)
# --------------------------------------------------------------------------- #


@pytest.fixture
def staged():
    meta = airship.read_ipa_metadata(FIXTURE)
    staging = airship.stage_artifacts(FIXTURE, BASE_URL, meta)
    yield staging
    shutil.rmtree(staging, ignore_errors=True)


def test_stage_snapshots_ipa_without_sharing_inode(staged):
    # A rebuild of the source .ipa must not be able to corrupt what we serve:
    # the staged copy is a clone/copy (own inode), not a hardlink.
    src, dst = FIXTURE, staged / "app.ipa"
    assert dst.read_bytes() == src.read_bytes()
    assert dst.stat().st_ino != src.stat().st_ino


# --------------------------------------------------------------------------- #
# Serve-root inspection (Web + Foreground, scoped to :443)
# --------------------------------------------------------------------------- #


def test_inspect_serve_root_empty_config():
    assert airship.inspect_serve_root({}) is None
    assert airship.inspect_serve_root({"Web": {}}) is None


def test_inspect_serve_root_finds_background_mapping():
    cfg = {
        "Web": {
            "host.ts.net:443": {"Handlers": {"/": {"Proxy": "http://127.0.0.1:59999"}}}
        }
    }
    assert airship.inspect_serve_root(cfg) == ("background", "http://127.0.0.1:59999")


def test_inspect_serve_root_finds_foreground_session():
    # Shape captured from `tailscale serve status --json` (v1.98.8) while a
    # foreground `tailscale serve <port>` was running.
    cfg = {
        "Foreground": {
            "212a6bcdde35ed99": {
                "TCP": {"443": {"HTTPS": True}},
                "Web": {
                    "host.ts.net:443": {
                        "Handlers": {"/": {"Proxy": "http://127.0.0.1:58888"}}
                    }
                },
            }
        }
    }
    assert airship.inspect_serve_root(cfg) == ("foreground", "http://127.0.0.1:58888")


def test_inspect_serve_root_ignores_non_root_handlers():
    cfg = {
        "Web": {
            "host.ts.net:443": {"Handlers": {"/other": {"Proxy": "http://127.0.0.1:1"}}}
        }
    }
    assert airship.inspect_serve_root(cfg) is None


def test_inspect_serve_root_ignores_other_ports_by_default():
    # A mapping on another HTTPS port never conflicts with airship on its
    # default port, and must not block or be touched.
    cfg = {
        "Web": {
            "host.ts.net:8443": {"Handlers": {"/": {"Proxy": "http://127.0.0.1:3000"}}}
        }
    }
    assert airship.inspect_serve_root(cfg) is None


def test_proxy_port_parsing():
    assert airship.proxy_port("http://127.0.0.1:4190") == 4190
    assert airship.proxy_port("http://localhost:3000") == 3000
    assert airship.proxy_port("/some/static/path") is None


# --------------------------------------------------------------------------- #
# Instance-file ownership and takeover / recovery branches
# --------------------------------------------------------------------------- #


@pytest.fixture
def instance_file(monkeypatch, tmp_path):
    path = tmp_path / f"airship-instance-{airship.DEFAULT_HTTPS_PORT}.json"
    monkeypatch.setattr(airship, "INSTANCE_DIR", tmp_path)
    # Collapse the wait loops: evaluate the predicate once, no sleeping.
    monkeypatch.setattr(
        airship, "_wait_until", lambda pred, timeout, interval=0.5: pred()
    )
    return path


def test_instance_file_round_trip(instance_file):
    airship.write_instance(4243)
    assert airship.read_instance() == {"pid": os.getpid(), "serve_pid": 4243}


def test_ensure_root_free_when_nothing_running(instance_file, monkeypatch):
    monkeypatch.setattr(airship, "serve_status", dict)
    airship.ensure_serve_root_free()  # must not raise


def test_ensure_root_refuses_foreign_service(instance_file, monkeypatch):
    cfg = {
        "Web": {
            "h.ts.net:443": {"Handlers": {"/": {"Proxy": "http://127.0.0.1:3000"}}}
        }
    }
    monkeypatch.setattr(airship, "serve_status", lambda: cfg)
    killed = []
    monkeypatch.setattr(airship, "_terminate_pid", killed.append)
    with pytest.raises(airship.AirshipError, match="not overwrite"):
        airship.ensure_serve_root_free()
    assert killed == []  # never touches processes it cannot prove are airship's


def test_ensure_root_takes_over_previous_airship(instance_file, monkeypatch):
    instance_file.write_text('{"pid": 4242, "serve_pid": 4243}')
    alive = {4242: "python /Users/me/dev/airship/airship.py app.ipa"}
    monkeypatch.setattr(airship, "_pid_command", lambda pid: alive.get(pid))
    killed = []
    monkeypatch.setattr(
        airship, "_terminate_pid", lambda pid: (killed.append(pid), alive.pop(pid, None))
    )
    monkeypatch.setattr(airship, "serve_status", dict)
    airship.ensure_serve_root_free()
    assert killed == [4242]
    assert not instance_file.exists()


def test_ensure_root_kills_orphaned_serve_child(instance_file, monkeypatch):
    instance_file.write_text('{"pid": 4242, "serve_pid": 4243}')
    alive = {4243: "tailscale serve 4190"}  # airship pid gone, serve child orphaned
    monkeypatch.setattr(airship, "_pid_command", lambda pid: alive.get(pid))
    killed = []
    monkeypatch.setattr(
        airship, "_terminate_pid", lambda pid: (killed.append(pid), alive.pop(pid, None))
    )
    monkeypatch.setattr(airship, "serve_status", dict)
    airship.ensure_serve_root_free()
    assert killed == [4243]
    assert not instance_file.exists()


# Regression, 2026-09-13 (orphan from 09-09 blocked the 09-10 Gambatte ship).
# The command line above is the spelling `tailscale serve` NEVER has on this
# Mac: /usr/local/bin/tailscale is an `sh` wrapper that execs the app bundle, so
# `ps -o command=` reports the resolved path below. The old case-sensitive
# `"tailscale" in cmd` test could not match it, the orphan was never adopted,
# and airship refused its own leftover for four days.
GUI_SERVE_COMMAND = "/Applications/Tailscale.app/Contents/MacOS/Tailscale serve 4190"


def test_ensure_root_kills_orphan_started_through_the_gui_app_wrapper(
    instance_file, monkeypatch
):
    instance_file.write_text('{"pid": 4242, "serve_pid": 4243}')
    alive = {4243: GUI_SERVE_COMMAND}
    monkeypatch.setattr(airship, "_pid_command", lambda pid: alive.get(pid))
    killed = []
    monkeypatch.setattr(
        airship, "_terminate_pid", lambda pid: (killed.append(pid), alive.pop(pid, None))
    )
    monkeypatch.setattr(airship, "serve_status", dict)
    airship.ensure_serve_root_free()
    assert killed == [4243]
    assert not instance_file.exists()


def test_ensure_root_kills_serve_child_left_by_a_killed_previous_airship(
    instance_file, monkeypatch
):
    # `pkill -f airship.py` hits uv's wrapper too; uv kills python before the
    # cleanup finishes, so BOTH recorded pids can still be alive. Killing the
    # airship pid alone leaves the serve child holding `/`.
    instance_file.write_text('{"pid": 4242, "serve_pid": 4243}')
    alive = {
        4242: "uv run --script /Users/me/dev/airship/airship.py --stay app.ipa",
        4243: GUI_SERVE_COMMAND,
    }
    monkeypatch.setattr(airship, "_pid_command", lambda pid: alive.get(pid))
    killed = []
    monkeypatch.setattr(
        airship, "_terminate_pid", lambda pid: (killed.append(pid), alive.pop(pid, None))
    )
    monkeypatch.setattr(airship, "serve_status", dict)
    airship.ensure_serve_root_free()
    assert killed == [4242, 4243]
    assert not instance_file.exists()


def test_refusal_keeps_the_ownership_record_for_the_next_run(
    instance_file, monkeypatch
):
    # A run that refuses must not erase the record: it is the only proof the
    # next run has that the leftover is airship's own and may be killed.
    instance_file.write_text('{"pid": 4242, "serve_pid": 4243}')
    cfg = {
        "Foreground": {
            "sess-1": {
                "Web": {
                    "h.ts.net:443": {
                        "Handlers": {"/": {"Proxy": "http://127.0.0.1:4190"}}
                    }
                }
            }
        }
    }
    monkeypatch.setattr(airship, "serve_status", lambda: cfg)
    monkeypatch.setattr(airship, "_pid_command", lambda pid: None)  # both pids gone
    with pytest.raises(airship.AirshipError, match="not overwrite"):
        airship.ensure_serve_root_free()
    assert instance_file.exists()
    assert json.loads(instance_file.read_text())["serve_pid"] == 4243


def test_run_installs_sighup_cleanup_handler(monkeypatch):
    # tmux kill-session SIGHUPs the pane. SIGHUP's default action skips the
    # cleanup in run()'s finally block and orphans the serve child.
    installed = {}
    monkeypatch.setattr(
        airship.signal, "signal", lambda sig, handler: installed.setdefault(sig, handler)
    )

    def stop_here(*_args, **_kwargs):
        raise airship.AirshipError("stop before any real work")

    monkeypatch.setattr(airship, "read_ipa_metadata", stop_here)
    with pytest.raises(airship.AirshipError, match="stop before"):
        airship.run(Path("nonexistent.ipa"))
    assert signal.SIGTERM in installed
    assert signal.SIGHUP in installed


def test_ensure_root_returns_cleanly_when_mapping_frees_after_wait(
    instance_file, monkeypatch
):
    # The conflict present during the wait can vanish before the re-inspect
    # that names it; that must read as "root is free", not a crash.
    cfg = {
        "Web": {
            "h.ts.net:443": {"Handlers": {"/": {"Proxy": "http://127.0.0.1:3000"}}}
        }
    }
    statuses = iter([cfg])
    monkeypatch.setattr(airship, "serve_status", lambda: next(statuses, {}))
    airship.ensure_serve_root_free()  # must not raise


def test_ensure_root_ignores_stale_instance_with_reused_pids(instance_file, monkeypatch):
    instance_file.write_text('{"pid": 1, "serve_pid": 2}')
    # Both pids now belong to unrelated processes.
    monkeypatch.setattr(airship, "_pid_command", lambda pid: "/sbin/launchd")
    killed = []
    monkeypatch.setattr(airship, "_terminate_pid", killed.append)
    monkeypatch.setattr(airship, "serve_status", dict)
    airship.ensure_serve_root_free()
    assert killed == []
    assert not instance_file.exists()


# --------------------------------------------------------------------------- #
# No-arg IPA discovery
# --------------------------------------------------------------------------- #


def test_find_newest_ipa_picks_most_recent(tmp_path):
    old = tmp_path / "build" / "old.ipa"
    new = tmp_path / "new.ipa"
    old.parent.mkdir()
    old.write_bytes(b"old")
    new.write_bytes(b"new")
    os.utime(old, (1_000_000, 1_000_000))
    os.utime(new, (2_000_000, 2_000_000))
    assert airship.find_newest_ipa(tmp_path) == new


def test_find_newest_ipa_skips_hidden_and_node_modules(tmp_path):
    hidden = tmp_path / ".git" / "x.ipa"
    nm = tmp_path / "node_modules" / "y.ipa"
    real = tmp_path / "app.ipa"
    hidden.parent.mkdir()
    nm.parent.mkdir()
    hidden.write_bytes(b"h")
    nm.write_bytes(b"n")
    real.write_bytes(b"r")
    os.utime(real, (1, 1))  # oldest, but the only eligible one
    assert airship.find_newest_ipa(tmp_path) == real


def test_find_newest_ipa_errors_when_none(tmp_path):
    with pytest.raises(airship.AirshipError, match="No .ipa"):
        airship.find_newest_ipa(tmp_path)


# --------------------------------------------------------------------------- #
# Download tracking, landing page at /, and idle auto-exit
# --------------------------------------------------------------------------- #

SELF_IP = "100.64.0.5"
PHONE_IP = "100.64.0.7"


def _get(port: int, path: str, **headers) -> bytes:
    req = urllib.request.Request(f"http://127.0.0.1:{port}{path}", headers=headers)
    with urllib.request.urlopen(req) as resp:
        return resp.read()


def _wait_until(predicate, timeout=5.0, interval=0.01) -> bool:
    """Poll `predicate` until it's true or `timeout` seconds pass.

    The handler thread that serves a request stamps ServerState *after* the
    client already has the full response body (see do_GET in airship.py), so
    a client-side assertion made immediately after a request returns can race
    that stamp. Poll instead of reading the state exactly once.
    """
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(interval)
    return predicate()


def test_server_serves_favicon_for_the_install_page(staged):
    """The install page is opened in Safari on the phone, so its favicon has
    to survive the whole seam: staged into the temp dir, mapped in
    CONTENT_TYPES, and served by the handler."""
    server, port = airship.start_server(staged, airship.ServerState())
    try:
        req = urllib.request.Request(f"http://127.0.0.1:{port}/icon.svg")
        with urllib.request.urlopen(req) as resp:
            assert resp.headers["Content-Type"] == "image/svg+xml"
            assert b"<svg" in resp.read()
        assert b'href="/icon.svg"' in _get(port, "/")
    finally:
        server.shutdown()


def test_server_never_lets_a_build_be_cached(staged):
    """Every build is served at the same URL, so the page, manifest and IPA
    must carry no-store, and a conditional GET must still get the body."""
    server, port = airship.start_server(staged, airship.ServerState())
    try:
        for path in ("/", f"/{airship.MANIFEST_NAME}", f"/{airship.IPA_NAME}"):
            req = urllib.request.Request(
                f"http://127.0.0.1:{port}{path}",
                headers={"If-Modified-Since": "Fri, 01 Jan 2100 00:00:00 GMT"},
            )
            with urllib.request.urlopen(req) as resp:
                assert resp.status == 200, path
                assert resp.headers.get_all("Cache-Control") == ["no-store"], path
    finally:
        server.shutdown()


def test_server_marks_download_only_for_remote_full_fetch(staged):
    state = airship.ServerState(self_ips=frozenset({SELF_IP}))
    server, port = airship.start_server(staged, state)
    try:
        assert b"Install" in _get(port, "/")  # index.html served at /
        # Local fetches (no X-Forwarded-For, or our own IP via the proxy) are
        # verification traffic and must not arm the auto-exit timer.
        _get(port, "/app.ipa")
        _get(port, "/app.ipa", **{"X-Forwarded-For": SELF_IP})
        # The client sees the response before the handler thread finishes its
        # own do_GET() and decides whether to stamp state — give it a moment
        # to settle before asserting the negative.
        time.sleep(0.05)
        assert state.ipa_downloaded_at is None
        # A 404 sends no IPA body and must not count.
        with pytest.raises(urllib.error.HTTPError) as exc:
            _get(port, "/app.ipa.missing", **{"X-Forwarded-For": PHONE_IP})
        assert exc.value.code == 404
        time.sleep(0.05)
        assert state.ipa_downloaded_at is None
        # A full 200 fetch from another tailnet device is the phone. The
        # handler thread stamps state after the client already sees EOF, so
        # poll rather than asserting immediately.
        _get(port, "/app.ipa", **{"X-Forwarded-For": PHONE_IP})
        assert _wait_until(lambda: state.ipa_downloaded_at is not None), (
            "ipa_downloaded_at was never stamped after a full phone fetch"
        )
    finally:
        server.shutdown()


def test_should_exit_semantics():
    state = airship.ServerState()
    state.last_request = 100.0
    assert state.should_exit(1e9) is False  # never downloaded → never auto-exit
    # Idle is measured from download completion, even when the transfer took
    # longer than the grace period (last_request stamps at request start).
    state.ipa_downloaded_at = 200.0
    assert state.should_exit(200.0 + airship.IDLE_EXIT_GRACE - 1) is False
    assert state.should_exit(200.0 + airship.IDLE_EXIT_GRACE + 1) is True
    # Never exit while a transfer is in flight, no matter how idle.
    state.in_flight = 1
    assert state.should_exit(1e9) is False
    state.in_flight = 0
    # A later request resets the idle clock.
    state.last_request = 300.0
    assert state.should_exit(300.0 + airship.IDLE_EXIT_GRACE - 1) is False


def test_find_newest_ipa_refuses_home_and_root():
    with pytest.raises(airship.AirshipError, match="project directory"):
        airship.find_newest_ipa(Path.home())
    with pytest.raises(airship.AirshipError, match="project directory"):
        airship.find_newest_ipa(Path("/"))


# --- concurrent ships: per-port records and automatic port choice (#5) ---- #


def test_auto_port_skips_a_live_airship_without_killing_it(instance_file, monkeypatch):
    instance_file.write_text('{"pid": 4242, "serve_pid": 4243}')
    alive = {4242: "python /Users/me/dev/airship/airship.py app.ipa"}
    monkeypatch.setattr(airship, "_pid_command", lambda pid: alive.get(pid))
    monkeypatch.setattr(airship, "serve_status", dict)
    killed = []
    monkeypatch.setattr(airship, "_terminate_pid", killed.append)
    assert airship.claim_https_port(None) == 4443
    assert killed == []  # the other session's ship keeps running
    assert instance_file.exists()


def test_auto_port_skips_a_foreign_service(instance_file, monkeypatch):
    cfg = {
        "Web": {
            "h.ts.net:443": {"Handlers": {"/": {"Proxy": "http://127.0.0.1:3000"}}}
        }
    }
    monkeypatch.setattr(airship, "serve_status", lambda: cfg)
    assert airship.claim_https_port(None) == 4443


def test_auto_port_fails_loud_when_every_port_is_taken(instance_file, monkeypatch):
    cfg = {
        "Web": {
            f"h.ts.net:{p}": {"Handlers": {"/": {"Proxy": "http://127.0.0.1:3000"}}}
            for p in airship.AUTO_HTTPS_PORTS
        }
    }
    monkeypatch.setattr(airship, "serve_status", lambda: cfg)
    with pytest.raises(airship.AirshipError, match="No free Tailscale Serve HTTPS port"):
        airship.claim_https_port(None)


def test_explicit_port_stays_strict(instance_file, monkeypatch):
    cfg = {
        "Web": {
            "h.ts.net:4443": {"Handlers": {"/": {"Proxy": "http://127.0.0.1:3000"}}}
        }
    }
    monkeypatch.setattr(airship, "serve_status", lambda: cfg)
    with pytest.raises(airship.AirshipError, match="not overwrite"):
        airship.claim_https_port(4443)


# --- --https-port: a different port is a different origin ----------------- #


def test_inspect_serve_root_matches_the_requested_port():
    # The same config that is invisible on 443 IS the conflict on 8444.
    cfg = {
        "Web": {
            "host.ts.net:8444": {"Handlers": {"/": {"Proxy": "http://127.0.0.1:3000"}}}
        }
    }
    assert airship.inspect_serve_root(cfg) is None
    assert airship.inspect_serve_root(cfg, 8444) == (
        "background",
        "http://127.0.0.1:3000",
    )


def test_inspect_serve_root_foreground_honours_the_port():
    cfg = {
        "Foreground": {
            "abc": {
                "Web": {
                    "host.ts.net:8444": {
                        "Handlers": {"/": {"Proxy": "http://127.0.0.1:4190"}}
                    }
                }
            }
        }
    }
    assert airship.inspect_serve_root(cfg, 8444) == (
        "foreground",
        "http://127.0.0.1:4190",
    )
    assert airship.inspect_serve_root(cfg) is None


def _fake_dns(monkeypatch):
    import subprocess

    class FakeRun:
        stdout = '{"Self": {"DNSName": "example-mac.tail1234.ts.net."}}'

    monkeypatch.setattr(airship.shutil, "which", lambda _: "/usr/local/bin/tailscale")
    monkeypatch.setattr(subprocess, "run", lambda *a, **k: FakeRun())


def test_base_url_appends_a_non_default_port(monkeypatch):
    # The port has to reach the URL, or the manifest and landing page would
    # advertise an origin nothing is listening on.
    _fake_dns(monkeypatch)
    assert (
        airship.tailscale_base_url(8444)
        == "https://example-mac.tail1234.ts.net:8444"
    )


# --------------------------------------------------------------------------- #
# Signing preflight (synthetic fixture profile; CMS decode bypassed)
# --------------------------------------------------------------------------- #

PROFILE_MEMBER = "Payload/Gambatte.app/embedded.mobileprovision"
KNOWN_IPHONE = "00008120-000A11BB22CC33DD"  # in the fixture's ProvisionedDevices


@pytest.fixture
def warnings(monkeypatch):
    seen: list[str] = []
    monkeypatch.setattr(airship, "warn", seen.append)
    return seen


def _fixture_profile() -> dict:
    with zipfile.ZipFile(FIXTURE) as zf:
        return plistlib.loads(zf.read(PROFILE_MEMBER))


def _preflight(monkeypatch, profile: dict, known: frozenset[str]) -> None:
    monkeypatch.setattr(airship, "_decode_cms_plist", lambda raw: profile)
    monkeypatch.setattr(airship, "_known_device_udids", lambda: known)
    airship.warn_on_signing(FIXTURE, PROFILE_MEMBER)


def test_signing_warns_on_expired_profile(warnings, monkeypatch):
    profile = _fixture_profile()
    profile["ExpirationDate"] = datetime.datetime(
        2020, 1, 1, tzinfo=datetime.UTC
    )
    _preflight(monkeypatch, profile, frozenset())
    assert any("EXPIRED" in w for w in warnings)


def test_signing_warns_when_profile_expires_soon(warnings, monkeypatch):
    profile = _fixture_profile()
    profile["ExpirationDate"] = datetime.datetime.now(
        tz=datetime.UTC
    ) + datetime.timedelta(days=3)
    _preflight(monkeypatch, profile, frozenset({KNOWN_IPHONE}))
    assert any("expires" in w and "EXPIRED" not in w for w in warnings)


def test_signing_warns_when_profile_has_no_devices(warnings, monkeypatch):
    profile = _fixture_profile()
    del profile["ProvisionedDevices"]
    _preflight(monkeypatch, profile, frozenset({KNOWN_IPHONE}))
    assert any("ProvisionedDevices" in w for w in warnings)


def test_signing_warns_when_no_known_device_is_provisioned(warnings, monkeypatch):
    _preflight(
        monkeypatch, _fixture_profile(), frozenset({"00008888-DEADBEEF00000001"})
    )
    assert any("install will likely fail" in w for w in warnings)


def test_signing_quiet_when_a_known_device_is_provisioned(warnings, monkeypatch):
    _preflight(monkeypatch, _fixture_profile(), frozenset({KNOWN_IPHONE}))
    assert warnings == []


def test_signing_quiet_for_enterprise_profile(warnings, monkeypatch):
    # ProvisionsAllDevices (enterprise in-house) profiles have no
    # ProvisionedDevices yet Apple supports OTA install for them — no warning.
    profile = _fixture_profile()
    del profile["ProvisionedDevices"]
    profile["ProvisionsAllDevices"] = True
    _preflight(monkeypatch, profile, frozenset({KNOWN_IPHONE}))
    assert warnings == []


def test_signing_quiet_when_no_devices_are_known(warnings, monkeypatch):
    # No discoverable devices → the UDID check is skipped, not a false alarm.
    _preflight(monkeypatch, _fixture_profile(), frozenset())
    assert warnings == []


def test_decode_cms_plist_rejects_unsigned_input():
    # The fixture's profile is intentionally NOT CMS-signed; the strict
    # decoder must return None for it rather than crash or half-parse.
    with zipfile.ZipFile(FIXTURE) as zf:
        raw = zf.read(PROFILE_MEMBER)
    assert airship._decode_cms_plist(raw) is None


# --------------------------------------------------------------------------- #
# Known-device UDID discovery (devicectl JSON primary, xctrace text fallback)
# --------------------------------------------------------------------------- #

# Shape captured from `xcrun devicectl list devices --json-output` (Xcode 26)
# on a real Mac; names and identifiers replaced.
DEVICECTL_JSON = {
    "result": {
        "devices": [
            {
                "deviceProperties": {"name": "Living Room"},
                "hardwareProperties": {
                    "udid": "00008110-000E44FF55AA66EE",
                    "platform": "tvOS",
                    "deviceType": "appleTV",
                },
            },
            {
                "deviceProperties": {"name": "My iPhone"},
                "hardwareProperties": {
                    "udid": KNOWN_IPHONE,
                    "platform": "iOS",
                    "deviceType": "iPhone",
                },
            },
            {
                "deviceProperties": {"name": "My iPad"},
                "hardwareProperties": {
                    "udid": "00008132-000B77CC88DD99EE",
                    "platform": "iOS",
                    "deviceType": "iPad",
                },
            },
            {"deviceProperties": {"name": "half-paired, no hardware info"}},
        ]
    }
}


def test_devicectl_udids_keeps_ios_devices_only():
    udids = airship.parse_devicectl_udids(DEVICECTL_JSON)
    assert udids == {KNOWN_IPHONE, "00008132-000B77CC88DD99EE"}


def test_devicectl_udids_tolerates_empty_and_malformed():
    assert airship.parse_devicectl_udids({}) == frozenset()
    assert airship.parse_devicectl_udids({"result": {}}) == frozenset()
    assert airship.parse_devicectl_udids({"result": {"devices": [{}]}}) == frozenset()


# Shape captured from `xcrun xctrace list devices` (Xcode 26) on a real Mac;
# names and identifiers replaced. Macs and simulators carry standard 5-group
# UUIDs; iOS-family hardware carries 8-16 UDIDs (legacy devices: 40 hex).
XCTRACE_OUTPUT = """\
== Devices ==
My Mac Studio (A1B2C3D4-0000-4000-8000-00000000F00D)

== Devices Offline ==
Living Room (26.4) (00008110-000E44FF55AA66EE)
My iPhone (27.0) (00008120-000A11BB22CC33DD)
Old iPhone (12.5) (abcdef0123456789abcdef0123456789abcdef01)

== Simulators ==
iPhone 17 Simulator (26.0) (5EED0000-1111-4222-8333-444455556666)
"""


def test_xctrace_udids_finds_hardware_and_skips_macs_and_simulators():
    assert airship.parse_xctrace_udids(XCTRACE_OUTPUT) == {
        "00008110-000E44FF55AA66EE",
        KNOWN_IPHONE,
        "abcdef0123456789abcdef0123456789abcdef01",
    }


def test_xctrace_udids_empty_output():
    assert airship.parse_xctrace_udids("") == frozenset()


def test_known_udids_trusts_an_empty_devicectl_registry(monkeypatch, tmp_path):
    # devicectl answering "no iOS devices" is authoritative: no xctrace
    # second opinion (which would cost another subprocess and could smuggle
    # in non-iOS hardware).
    calls: list[list[str]] = []

    def fake_run(argv, **kwargs):
        calls.append(argv)
        Path(argv[argv.index("--json-output") + 1]).write_text(
            '{"result": {"devices": []}}'
        )
        return type("R", (), {"stdout": ""})()

    monkeypatch.setattr(airship.subprocess, "run", fake_run)
    assert airship._known_device_udids() == frozenset()
    assert all("xctrace" not in argv for argv in calls)


def test_known_udids_falls_back_to_xctrace_when_devicectl_unusable(monkeypatch):
    def fake_run(argv, **kwargs):
        if "devicectl" in argv:
            raise FileNotFoundError("xcrun")  # e.g. no Xcode CLT devicectl
        return type("R", (), {"stdout": XCTRACE_OUTPUT})()

    monkeypatch.setattr(airship.subprocess, "run", fake_run)
    assert KNOWN_IPHONE in airship._known_device_udids()


def test_known_udids_treats_error_envelope_as_unusable(monkeypatch):
    # devicectl writing parseable JSON WITHOUT a result envelope (an error
    # report) must fall back to xctrace, not read as "zero devices".
    def fake_run(argv, **kwargs):
        if "devicectl" in argv:
            Path(argv[argv.index("--json-output") + 1]).write_text(
                '{"error": {"code": 1}}'
            )
            return type("R", (), {"stdout": ""})()
        return type("R", (), {"stdout": XCTRACE_OUTPUT})()

    monkeypatch.setattr(airship.subprocess, "run", fake_run)
    assert KNOWN_IPHONE in airship._known_device_udids()


# --------------------------------------------------------------------------- #
# serve_status fails closed
# --------------------------------------------------------------------------- #


def test_serve_status_raises_when_status_unreadable(monkeypatch):
    # An unreadable status must never read as "nothing is mapped" — that is
    # the answer that authorizes taking over `/`.
    import subprocess

    def fake_run(argv, **kwargs):
        raise subprocess.CalledProcessError(1, argv, stderr="tailscaled hiccup")

    monkeypatch.setattr(airship.subprocess, "run", fake_run)
    with pytest.raises(airship.AirshipError, match="refusing to guess"):
        airship.serve_status()


def test_start_serve_passes_https_flag_only_when_non_default(monkeypatch):
    calls: list[list[str]] = []

    class FakeProc:
        pid = 4321

        def poll(self):
            return None

    def fake_popen(argv, **kwargs):
        calls.append(argv)
        return FakeProc()

    monkeypatch.setattr(airship.subprocess, "Popen", fake_popen)
    monkeypatch.setattr(
        airship,
        "inspect_serve_root",
        lambda cfg, port=443: ("foreground", "http://127.0.0.1:4190"),
    )
    monkeypatch.setattr(airship, "serve_status", dict)

    airship.start_serve(4190)
    assert calls[-1] == ["tailscale", "serve", "4190"]

    airship.start_serve(4190, 8444)
    assert calls[-1] == ["tailscale", "serve", "--https=8444", "4190"]


def test_server_answers_every_script_request_with_the_kill_switch_worker(staged):
    """Regression for a phone whose stale PWA service worker (registered when
    some app was served from this shared origin) keeps serving that app's
    cached shell in place of the install page. The worker's update check
    fetches its own script URL; airship must answer *any* script name with a
    worker that clears caches, unregisters, and reloads -- and must never
    cache-pin it."""
    server, port = airship.start_server(staged, airship.ServerState())
    try:
        for path in ("/sw.js", "/service-worker.js", "/assets/workbox-abc123.js?v=2"):
            req = urllib.request.Request(f"http://127.0.0.1:{port}{path}")
            with urllib.request.urlopen(req) as resp:
                assert resp.status == 200
                assert resp.headers["Content-Type"].startswith("text/javascript")
                assert resp.headers["Cache-Control"] == "no-store"
                assert resp.headers["Service-Worker-Allowed"] == "/"
                body = resp.read().decode()
            assert "self.skipWaiting()" in body
            assert "caches.delete(" in body
            assert "self.registration.unregister()" in body
            assert "client.navigate(" in body
        # The rule is only safe because the install page ships no script of
        # its own; if one is ever added, route the kill switch by name instead.
        assert b"<script" not in _get(port, "/")
    finally:
        server.shutdown()


# --------------------------------------------------------------------------- #
# Push notification (real sh + curl; stub varlock, local stand-in for Pushover)
# --------------------------------------------------------------------------- #


FAKE_VARLOCK = """#!/bin/sh
# Stub: drop everything up to `--`, inject fake credentials, run the rest.
while [ "$1" != "--" ]; do shift; done; shift
PUSHOVER_TOKEN=tok123 PUSHOVER_USER=usr456 exec "$@"
"""


def _fake_pushover(reply: bytes):
    import http.server
    import threading

    received: list[dict] = []

    class H(http.server.BaseHTTPRequestHandler):
        def do_POST(self):
            from urllib.parse import parse_qs

            body = self.rfile.read(int(self.headers["Content-Length"])).decode()
            received.append({k: v[0] for k, v in parse_qs(body).items()})
            self.send_response(200)
            self.end_headers()
            self.wfile.write(reply)

        def log_message(self, *a):
            pass

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server, received


# Stub: `uv run … --with <kit> python ARGS` runs ARGS on the test interpreter, which has
# kit from the dev dependency group, so the real kit notifier runs with no network fetch.
FAKE_UV = f"""#!/bin/sh
while [ "$1" != "python" ]; do shift; done; shift
exec {sys.executable} "$@"
"""

# Stub: a cold uv cache on a machine with no GitHub SSH.
FAKE_UV_NO_KIT = """#!/bin/sh
echo "error: Failed to fetch: git+ssh://git@github.com/treycausey/kit.git" >&2
echo "  Caused by: ssh: Could not resolve hostname github.com" >&2
exit 2
"""


@pytest.fixture
def notify_env(tmp_path, monkeypatch):
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    (bin_dir / "varlock").write_text(FAKE_VARLOCK)
    (bin_dir / "varlock").chmod(0o755)
    (bin_dir / "uv").write_text(FAKE_UV)
    (bin_dir / "uv").chmod(0o755)
    monkeypatch.setenv("PATH", f"{bin_dir}:{os.environ['PATH']}")
    env_dir = tmp_path / "airship"
    env_dir.mkdir()
    (env_dir / ".env.local").write_text("")
    return env_dir


META = {"title": "Gam & bat", "version": "1.2", "bundle_id": "com.x.y"}


def test_notify_posts_encoded_fields_with_secrets_off_argv(notify_env, monkeypatch, capsys):
    server, received = _fake_pushover(b'{"status":1,"request":"r"}')
    monkeypatch.setattr(airship, "PUSHOVER_BASE_URL", f"http://127.0.0.1:{server.server_port}")
    argv = airship.pushover_argv(f"{BASE_URL}/", META, notify_env)
    assert not any("tok123" in a or "usr456" in a for a in argv)

    airship.notify_ready(f"{BASE_URL}/", META, notify_env)
    server.shutdown()

    assert received == [{
        "token": "tok123",
        "user": "usr456",
        "title": "Gam & bat v1.2 is ready",
        "message": "com.x.y — tap to open the install page, then tap Install.",
        "url": f"{BASE_URL}/",
        "url_title": "Install Gam & bat",
    }]
    assert "sent via Pushover" in capsys.readouterr().out


def test_notify_warns_when_pushover_rejects(notify_env, monkeypatch, capsys):
    server, _ = _fake_pushover(b'{"status":0,"errors":["application token is invalid"]}')
    monkeypatch.setattr(airship, "PUSHOVER_BASE_URL", f"http://127.0.0.1:{server.server_port}")
    airship.notify_ready(f"{BASE_URL}/", META, notify_env)
    server.shutdown()
    assert "token is invalid" in capsys.readouterr().err


def test_script_header_needs_no_git_dependency():
    # The legacy install path must run with a cold uv cache and no GitHub access:
    # kit is fetched only by the push child, only when push is configured.
    header = (Path(airship.__file__).read_text().split("# ///", 2)[1])
    assert "git+" not in header and "treycausey-kit" not in header
    assert "segno" in header


def test_notify_runs_kit_through_uv_with_the_pinned_requirement(notify_env):
    argv = airship.pushover_argv(f"{BASE_URL}/", META, notify_env)
    tail = argv[argv.index("--") + 1:]
    assert tail[:6] == ["uv", "run", "--quiet", "--no-project", "--with", airship.KIT_REQUIREMENT]
    assert "@v0.26.0#subdirectory=python" in airship.KIT_REQUIREMENT


def test_notify_child_that_cannot_fetch_kit_is_only_a_warning(notify_env, capsys):
    (notify_env.parent / "bin" / "uv").write_text(FAKE_UV_NO_KIT)
    airship.notify_ready(f"{BASE_URL}/", META, notify_env)  # must not raise
    err = capsys.readouterr().err
    assert "Push notification failed" in err
    assert "Could not resolve hostname github.com" in err


def test_notify_skipped_without_uv(notify_env, monkeypatch, capsys):
    real_which = shutil.which
    monkeypatch.setattr(airship.shutil, "which", lambda name: None if name == "uv" else real_which(name))
    airship.notify_ready(f"{BASE_URL}/", META, notify_env)
    assert "`uv` not found" in capsys.readouterr().err


class _Tty(io.StringIO):
    def isatty(self) -> bool:
        return True


def test_colour_only_on_a_tty_and_never_with_no_color(monkeypatch):
    monkeypatch.delenv("NO_COLOR", raising=False)
    out, err = _Tty(), _Tty()
    monkeypatch.setattr(sys, "stdout", out)
    monkeypatch.setattr(sys, "stderr", err)
    airship.ok("done")
    airship.warn("careful")
    assert "\x1b[32m✓ done" in out.getvalue() and "\x1b[33m⚠ careful" in err.getvalue()

    monkeypatch.setenv("NO_COLOR", "1")
    out2, err2 = _Tty(), _Tty()
    monkeypatch.setattr(sys, "stdout", out2)
    monkeypatch.setattr(sys, "stderr", err2)
    airship.ok("done")
    airship.warn("careful")
    airship.fail("broken")
    assert out2.getvalue() == "\n  ✓ done\n"
    assert err2.getvalue() == "⚠ careful\n✗ broken\n"

    monkeypatch.delenv("NO_COLOR")
    piped_out, piped_err = io.StringIO(), io.StringIO()  # not a TTY
    monkeypatch.setattr(sys, "stdout", piped_out)
    monkeypatch.setattr(sys, "stderr", piped_err)
    airship.ok("done")
    airship.warn("careful")
    assert "\x1b" not in piped_out.getvalue() + piped_err.getvalue()


def test_notify_off_without_env_local(tmp_path, capsys):
    airship.notify_ready(f"{BASE_URL}/", META, tmp_path)
    assert "Push notification: off" in capsys.readouterr().out


def test_notify_warns_when_env_local_cannot_be_checked(tmp_path, monkeypatch, capsys):
    # An agent sandbox that denies reads of .env.local makes stat() raise.
    # That must not crash an install run.
    def denied(self):
        raise PermissionError(1, "Operation not permitted")

    monkeypatch.setattr(airship.Path, "exists", denied)
    airship.notify_ready(f"{BASE_URL}/", META, tmp_path)
    assert "Push notification skipped" in capsys.readouterr().err
