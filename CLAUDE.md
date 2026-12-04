# airship — shared OTA install tool

airship is a standalone, single-file Python CLI (`airship.py`, run via
`uv run`) that installs a finished iOS `.ipa` onto an iPhone over the air via
Tailscale. It is not owned by one app — other projects depend on it as their
device-install path. sous (formerly mise) uses it today; flusso is adopting it.

Read `README.md` for full usage and `docs/2026-06-24-airship-design.md` for
the original design rationale before changing behavior. This file states the
contract other projects rely on — do not break it silently.

## Contract for consuming projects

- **Input is a signed `.ipa`, never a bare `.app`.** airship reads
  `CFBundleIdentifier` / `CFBundleVersion` / display name out of the IPA's
  `Info.plist` and validates it is ad-hoc/development signed (or enterprise
  in-house with `ProvisionsAllDevices`) for the target iPhone's UDID. Package
  a `.xcarchive`'s `Products/Applications/*.app` into a `Payload/` dir and zip
  it — do not hand airship the `.app` directly.
- **Serves from `127.0.0.1`, published via `tailscale serve`.** The local HTTP
  server intentionally binds loopback only; Tailscale Serve is what makes it
  reachable tailnet-wide with a real HTTPS cert. Never point a caller at the
  local port directly — the phone must use the `https://<node>.ts.net/` URL
  airship prints.
- **Auto-exits 45s after the phone finishes downloading.** No cleanup step is
  needed by the caller; airship tears down its own Serve mapping and temp
  staging dir on exit (and never runs a node-wide `tailscale serve reset`).
  Pass `--stay` to keep it serving indefinitely instead (e.g. for scripted or
  unattended flows where the caller controls the Ctrl-C).
- **Every `*.js` request gets a kill-switch service worker**, not a 404
  (`KILL_SWITCH_WORKER` in `airship.py`). It exists to evict a stray PWA
  worker that another app registered on this shared origin, whose update
  check fetches its own script URL. This is only safe because the install
  page ships no JavaScript -- if a script is ever added to the page, route
  the kill switch by worker name instead of by suffix.
- **The HTTPS port is chosen automatically when `--https-port` is absent.**
  airship tries `DEFAULT_HTTPS_PORT`, then the rest of `AUTO_HTTPS_PORTS` in
  `airship.py`, and takes the first port whose `/` is free, so several sessions
  can ship at once. It never stops another live airship in this mode. Callers
  must read the URL airship prints; do not assume 443.
- **`--https-port N`** pins one Tailscale Serve HTTPS port and is strict:
  airship takes over a previous airship on that port and refuses if anything
  else owns `/` there. Use this
  when a caller's own project already owns `/` on 443, or when a service
  worker from another app has claimed that origin and would intercept the
  install page — a different port is a different origin. Default is defined
  by `DEFAULT_HTTPS_PORT` in `airship.py`.
- **Legacy CLI surface is exactly three args**: positional `ipa` (optional —
  defaults to the newest `.ipa` under the current directory), `--stay`,
  `--https-port`. It is unchanged by the shelf.
- **Subcommands `drop` and `pack` are stable surface too** (approved by Trey,
  2026-12-03). `airship.py drop <ipa> [--repo] [--commit] [--notes]
  [--wait opened] [--timeout S] [--json] [--shelf URL]` puts a build on the
  shelf; its exit codes are a contract: 0 ok, 2 usage, 3 wait timed out,
  4 superseded, 5 shelf unreachable (no answer at all), 6 refused (any answer
  that did not store the build, or a 4xx while waiting; the message is
  printed). `airship.py pack
  [<xcarchive>] [--out] [--project|--workspace --scheme --configuration
  --timeout]` makes a signed `.ipa` (archiving first in tmux session `main`
  when given a project). A first positional of `drop` or `pack` selects the
  subcommand; anything else is the legacy CLI. Anything not listed here is an
  implementation detail of `airship.py`.
- **The shelf** (`shelf/`, Bun + TypeScript) binds `127.0.0.1:4193` and is
  published with `tailscale serve --https=4194`. Callers use `airship drop`,
  not its HTTP API. It finds its public URL from `tailscale status`; never
  hardcode the tailnet hostname anywhere in this public repo. The rules it
  must keep (R1–R10) are in `docs/2026-12-03-shelf-proof-plan.md` and are
  model-checked by `verification/check.sh`; change the model with the code.
- **Push notification needs no caller setup.** When airship's own
  Varlock schema resolves `PUSHOVER_TOKEN` (vault item `airship`) and
  `PUSHOVER_USER` (shared item `pushover-user`) from the self-hosted
  Vaultwarden via `bwp()`, it sends a Pushover
  notification that links to the install page once the page is live. It
  reads those keys through `varlock run --path <airship dir>`, not from the
  caller's environment, in a child process that sends with kit's
  `treycausey_kit.notify` (so no secret enters airship's own process). That
  child gets kit lazily via `uv run --with <KIT_REQUIREMENT>`; kit is never a
  dependency of the script itself, so the install flow works with a cold uv
  cache and no GitHub SSH. A failed send (including a failed kit fetch) prints
  a warning and never stops the run. The shelf sends its
  own push, at most one per build, with the same vault items.

## Do not edit

- `.env`, `.env.local`, `.env.*.local`: local secrets (gitignored). `.env.local` holds the real Pushover token and user key, which override `.env.schema`.

## Cross-project usage

The `apple-ship` skill (in `~/.claude/skills/`) encodes
how other projects are expected to invoke airship end to end — keychain
preflight, packaging the `.ipa` from an `.xcarchive`, XcodeGen regeneration,
Tailscale-up checks, and the airship handoff itself. Consult that skill
before wiring a new project's device-install flow instead of re-deriving the
sequence here.

## Development

- Single-file `uv` inline-script (`# /// script` header declares
  `requires-python` and the one dependency, `segno`). Run directly as
  `./airship.py`; no separate install step. Do not add a git dependency to the
  header (a test enforces this). `pyproject.toml` is for the dev environment
  only (`package = false`, kit in the `dev` group); keep its kit pin equal to
  `KIT_REQUIREMENT` in `airship.py`.
- Tests: `uv run --with pytest --with segno pytest tests/` (see README's
  Development section). Shelf: `cd shelf && bun run test` and
  `bun run typecheck`. Model: `TLC_WORKERS=2 bash verification/check.sh`. Fixtures live under `tests/fixtures/`, including a
  synthetic unsigned `.ipa` built from a real iOS binary's `Info.plist`.
- This file (`file-length: accept` marker at the top of `airship.py`) is
  deliberately kept as one file — do not split it into a package without
  discussing the tradeoff first.
