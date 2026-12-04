# airship

Install a finished iOS `.ipa` onto your iPhone **over the air** — no cable, no
shared WiFi. Both devices just need to be on the same Tailscale tailnet.

airship reads the app's metadata out of the `.ipa`, generates Apple's
over-the-air install manifest, serves it over Tailscale (which provides a
real HTTPS cert that iOS trusts), and prints a URL + QR code. You open the link
in Safari on the phone and tap **Install**. That single tap is the only manual
step — it is inherent to Apple's OTA mechanism.

airship is build-agnostic: point it at any `.ipa` (Tauri, Xcode, Expo, …). It
does not build the app.

## Prerequisites

- **Tailscale** running on this Mac and on the iPhone, both on the same
  tailnet, with the `tailscale` CLI reachable on `PATH` (the macOS app ships
  it — enable the CLI in the app's settings if `tailscale` is not found).
- **HTTPS certs enabled** for your tailnet (Tailscale admin console → DNS →
  *Enable HTTPS*). Without this, Tailscale Serve cannot get a cert and install
  will fail.
- **Tailscale ACLs** must allow the iPhone (your user) to reach this Mac on
  the HTTPS port airship uses — 443 by default, or whatever you pass with
  `--https-port`. The default "allow all" policy already does.
- The iPhone needs **internet access during install** — iOS contacts Apple to
  validate the app's signing certificate. Being on the tailnet alone is not
  enough.
- The `.ipa` must be **ad-hoc or development signed** with the iPhone's UDID in
  its provisioning profile — or enterprise in-house signed with a
  `ProvisionsAllDevices` profile, which Apple also supports for OTA install.
  (App Store builds cannot install this way.) Development-signed apps
  additionally need **Developer Mode** enabled on the iPhone.
  airship warns you before you walk to the phone if the embedded
  provisioning profile is expired or expires within 14 days, has no provisioned devices, or lists none of
  the iPhones/iPads this Mac has paired with. (That last check reads Xcode's
  device registry via `xcrun devicectl` / `xcrun xctrace` when available and is
  skipped otherwise — the phone does not need to be plugged in.)
- [`uv`](https://docs.astral.sh/uv/) installed (runs the single-file script and
  its one dependency, `segno`, with no setup).

## Usage

```sh
./airship.py path/to/YourApp.ipa   # explicit path
./airship.py                       # newest .ipa under the current directory
./airship.py --stay                # keep serving until Ctrl-C (no auto-exit)
./airship.py --https-port 8445     # serve on exactly this HTTPS port (see below)
```

You'll see something like:

```
  YourApp  com.you.yourapp  v1.4.2

  Open this on your iPhone (Safari), then tap Install:
  https://your-mac.tailXXXXXX.ts.net/

  [ QR code ]

  Tailscale IP: 100.x.y.z  (local server on 127.0.0.1:4190)
  itms link (debug): itms-services://?action=download-manifest&url=https://your-mac.tailXXXXXX.ts.net/manifest.plist

  Reachability: ✓ https://your-mac.tailXXXXXX.ts.net/ answers from this Mac.
  Serving — exits by itself once the phone has downloaded the app and 45s pass (or press Ctrl-C).
```

On the iPhone: scan the QR (or open the URL) in **Safari**, tap **Install**, and
confirm. Once the phone has downloaded the IPA, airship prints a confirmation
and exits on its own after 45 quiet seconds — no need to come back to the
terminal. Ctrl-C works anytime; `--stay` keeps it serving indefinitely.

To stop a **backgrounded** airship (no TTY), use `pkill -INT -f airship.py`.
Not `pkill -TERM`: that also signals uv's wrapper process, and uv kills
airship before its cleanup finishes, leaving the staging dir under `$TMPDIR`
until the next run sweeps it.

> Use Safari specifically — `itms-services://` install links do not work in
> Chrome or other iOS browsers.

### Push notification (optional)

When the install page is live, airship can send a [Pushover](https://pushover.net)
notification whose link opens that page, so you do not need the terminal or
the QR code. Set it up once:

1. On pushover.net, create an application for airship and copy its API token.
   Copy your user key from the dashboard too.
2. Make `PUSHOVER_TOKEN` and `PUSHOVER_USER` resolvable by
   [Varlock](https://varlock.dev) in the airship directory. The shipped
   `.env.schema` reads them from a self-hosted Vaultwarden with `bwp()`
   (token in the `airship` item, user key in the `pushover-user` item); edit
   it to point at your own secret store. A key set in `.env.local` overrides
   the schema, so `.env.local` is the simplest place for a setup without a
   vault. Optional `PUSHOVER_BASE_URL` sends to a self-hosted
   Pushover-compatible server instead of `api.pushover.net`.

airship reads these values with `varlock run --path <airship dir>`, so the
notification works whichever directory you call airship from. The send uses
kit's notifier, which airship fetches only at this point, with
`uv run --with treycausey-kit@…` (GitHub over SSH, then cached by uv). The
install itself never needs it: if the fetch fails (a cold cache with no SSH),
airship prints `Push notification failed …` and keeps serving. With no
`.env.local`, airship prints `Push notification: off` and continues. If a
send fails, airship prints a warning and keeps serving. Install links work
only in Safari: if the link opens in another browser view and **Install**
does nothing, open the same page in Safari.

### If the phone shows a different app at that URL

443 is a **shared origin**. A PWA served from your Mac's bare `ts.net` address
even once registers a service worker there, and that worker then controls the
whole origin — it will serve its own cached shell in place of airship's install
page, on a device where that app is not running and its dev server is not even
up. curl the URL from the Mac to tell the two apart: if the Mac gets the install
page and the phone does not, it is the phone's service worker, not airship.

airship heals this on its own: it answers every `*.js` request (the install
page has none of its own) with a tiny service worker that clears the stray
worker's caches, unregisters it, and reloads the page. A worker checks for
updates on each navigation by fetching its own script URL, so the first visit
to the install page swaps the stray worker for the kill switch and the second
load is the real page — usually within the same visit, since the kill switch
reloads for you. This works for any PWA toolchain and for any browser's own
data store (Chrome on iOS keeps one separate from Safari's, with no per-site
deletion, which is why clearing site data by hand was never a good answer).

If it still shows the wrong app, cheapest first:

- Open the URL in a **Private / Incognito tab** — no service workers run there.
- `./airship.py --https-port 8445 …` — a different port is a different origin, so
  a worker registered on 443 cannot intercept it. This is also the answer when
  something legitimately owns `/` on 443 and you would rather not disturb it.
- Fix the offending app to only register its worker on an origin it owns
  (check `location.hostname` before calling `navigator.serviceWorker.register`).

airship never overwrites another service's Serve mapping: it refuses with
instructions instead. A mapping on any port *other* than the one it is using is
not a conflict and is left alone.

## The shelf: `airship drop` and `airship pack`

The legacy command above serves one build until the phone fetches it. The
**shelf** is a long-running service (`shelf/`, Bun + TypeScript) that always
holds the current build of every app an agent has dropped. It serves one page
with one card per app showing what changed, an Install button, and the
build's state: Install, Installing… (with bytes), Installed, Opened or Behind.
The app reports "Opened" itself: its first launch posts a receipt. The design
and its rules are in
[`docs/2026-12-03-shelf-proof-plan.md`](docs/2026-12-03-shelf-proof-plan.md),
and the model that checks them is in [`verification/`](verification/README.md).

```sh
./airship.py drop path/to/App.ipa                  # put a build on the shelf (one push to the phone)
./airship.py drop App.ipa --notes "- Fixed sync"   # say what changed (default: git log since the shelf's build)
./airship.py drop App.ipa --wait opened --timeout 900   # block until the app opens on the phone
./airship.py pack path/to/App.xcarchive            # make App.ipa next to the archive
./airship.py pack --project App.xcodeproj --scheme App  # archive in tmux, then pack
```

`drop` flags: `--repo` and `--commit` (default: the IPA's git repo and its
HEAD), `--notes`, `--wait opened`, `--timeout` (seconds, default 600),
`--json` (print the final build record) and `--shelf` (default
`http://127.0.0.1:4193`, or `$AIRSHIP_SHELF`). Dropping the same file twice is
safe: the shelf matches it by sha256 and returns the existing build, with no
second push. The build number (`CFBundleVersion`) must be dotted integers and
must differ from the current build's.

`drop` exit codes, a stable contract for agents:

| Code | Meaning |
| --- | --- |
| 0 | Stored (or, with `--wait opened`, the app opened this build) |
| 2 | Usage error |
| 3 | `--wait` timed out |
| 4 | Superseded: a newer build is current (also a late, older drop) |
| 5 | The shelf is unreachable: no answer at all (refused, reset, timed out) |
| 6 | The shelf answered but refused: not an iOS app, a non-numeric or equal build number, over 1 GiB (413), a guard's 403/421, a server error, or `--wait` found the build gone (404). Its message is printed |

`--commit` must be a commit id (7 to 40 hex digits). `--wait` keeps polling through
shelf restarts, dropped connections and 5xx answers until its own `--timeout`.

**Receipts that arrive before the drop.** If the app already reported this exact
build number (for example it was installed from Xcode, or its first launch beat
the drop), the drop links that receipt and the build is `opened` at once:
`--wait opened` exits 0 immediately and no push is sent. The match is exact
(bundle id and build number), which is why the shelf refuses a second IPA with
the same build number. The limitation: such a build counts as opened even if the
copy on the phone came from somewhere else, as long as it carries the same
build number.

`pack` zips `Products/Applications/*.app` from an `.xcarchive` into
`Payload/` with `ditto --norsrc --noextattr --keepParent`, so the result keeps
its signature and has no `__MACOSX` entries. It warns when the build number is
not numeric or equals the shelf's current build. With `--project` or
`--workspace` (plus `--scheme`, `--configuration`, `--timeout`) it first runs
`xcodebuild archive` in a window of the tmux session `main` (or
`$AIRSHIP_TMUX_SESSION`), because only a login session can read the signing
keychain.

### Running the shelf

The shelf binds `127.0.0.1:4193`. To reach it from the phone, publish it once
on the tailnet: `tailscale serve --bg --https=4194 http://127.0.0.1:4193`. The
shelf finds its public URL (for the push link and the install manifest) from
`tailscale status`, so no hostname is configured anywhere.

```sh
cd shelf
bun install
varlock run -- bun run start   # dev run; the push keys come from .env.schema
bun run test                   # bun test with a 20 s per-test timeout
bun run typecheck
```

As a launchd service it is installed with kit's deploy tool from
`shelf/deploy.config.json` (label `com.treycausey.airship-shelf`): it runs the
typecheck and the tests, writes the plist (with `HOME` set and `varlock run`
in front), loads it and polls `/healthz`:

```sh
cd shelf
bun run node_modules/@treycausey/kit/bin/deploy-launchd.ts install deploy.config.json  # first time
bun run node_modules/@treycausey/kit/bin/deploy-launchd.ts deploy deploy.config.json   # later releases
bun run deploy:check   # diff the installed plist against the config
```

The service must run from a checkout of `main` (not an agent worktree), since
launchd keeps the working directory in the plist.

Settings (environment, all optional):

| Variable | Default | Meaning |
| --- | --- | --- |
| `SHELF_PORT` | `4193` | Loopback port |
| `SHELF_PUBLIC_PORT` | `4194` | Tailscale Serve HTTPS port |
| `SHELF_DATA` | `~/Library/Application Support/airship-shelf` | SQLite, IPAs and icons |
| `SHELF_PUBLIC_URL` | from `tailscale status` | Override the public URL |
| `SHELF_SELF_IPS` | from `tailscale ip` | This Mac's tailnet IPs; its own fetches never count as downloads |
| `SHELF_NO_TAILSCALE` | unset | Skip the tailscale lookups (tests) |
| `PUSHOVER_TOKEN`, `PUSHOVER_USER` | from the vault | Push keys; with neither, each push is settled `skipped` with reason `no keys`, and `airship drop` prints `push off (no keys)` |
| `PUSHOVER_BASE_URL` | Pushover | A Pushover-compatible server such as Squillo. Set it in `shelf/.env.local` (not a secret) when the token belongs to Squillo: without it the shelf sends to api.pushover.net, which answers 400 for a Squillo token and the push ends `dead` |
| `SHELF_PUSH_TRIES` | `2` | Sends per build after definite failures |
| `SHELF_PUSH_TIMEOUT_MS` | `15000` | One send's timeout |
| `SHELF_PUSH_DELAY_MS` | `3000` | Wait before the first send |
| `SHELF_PUSH_RETRY_MS` | `30000` | Wait between sends |
| `SHELF_STALL_MS` | `30000` | A download with no IPA bytes delivered for this long shows "Download stopped at N%" with the Install button back (decided on read; nothing is stored) |
| `SHELF_MAX_IPA_BYTES` | `1073741824` (1 GiB, also the maximum) | Largest IPA a drop accepts; larger gets 413 |

Uploads are streamed: the shelf writes the IPA to `incoming/` as it arrives and
hashes it on the way, so memory stays small whatever the IPA's size. Temp files
older than an hour in `incoming/` are removed at startup.

Each build sends at most one push, at priority 0 with `collapse` set to the
bundle id, so a newer build's push replaces the older one on the lock screen.
A send that timed out may have been delivered, so it is never retried.

Routes: `GET /` (the page; `?fragment=1` returns just the cards),
`GET /events` (server-sent events), `GET /healthz`,
`GET /apple-touch-icon.png`, `GET /b/<id>/manifest.plist`,
`GET /b/<id>/app.ipa` (supports `Range`), `GET /b/<id>/icon.png`,
`POST /api/builds` (multipart: `ipa`, `repo`, `commit`, `branch`, `notes`),
`GET /api/builds`, `GET /api/builds/<id>`,
`GET /api/builds/<id>/wait?timeout=<s>`, `POST /api/receipts`
(`{bundle, build, device, deviceName}`) and `GET /api/notes`.

## How it works

1. Reads `CFBundleIdentifier` / `CFBundleVersion` / display name from the IPA's
   `Info.plist`.
2. Stages the IPA (APFS-cloned — instant, immutable snapshot; plain-copied on
   non-APFS filesystems), a `manifest.plist`, a one-button `index.html`, and
   the page's `icon.svg` favicon in a temp dir under stable, URL-safe names.
3. Serves them from `127.0.0.1` (an arbitrary free port, preferring 4190).
4. Runs `tailscale serve <port>` so `https://<your-node>.ts.net/` proxies to
   it, verifies the mapping actually appears in `tailscale serve status`, and
   probes the HTTPS URL before telling you to pick up the phone.
5. Prints the install URL and a QR code.
6. Watches the request log; once the phone has fetched the whole IPA and 45
   quiet seconds pass, it exits and cleans up by itself (Ctrl-C also works).
   It tears down only its own Serve mapping and temp dir — it never runs the
   node-wide `tailscale serve reset`.

If `/` on your node is already claimed, airship recovers on its own where it
can prove ownership: every run writes an instance file for its HTTPS port (its
pid and its `tailscale serve` child's pid), and an orphaned serve child from a
crashed run is cleaned up.

Several sessions can ship at once. With no `--https-port`, airship tries 443,
then 4443 through 4449, and takes the first port whose `/` is free. It skips a
port where another airship is still alive and does not stop that run. It prints
which ports it skipped and why, and the URL it prints carries the chosen port.
An explicit `--https-port N` is strict: a previous airship on that port is
killed and taken over, and anything else on it makes airship refuse.
Anything airship cannot prove is its own — including stale-looking mappings —
is never touched; it refuses and tells you the exact command to clear it.

## Security model

The install page and the IPA are served without authentication to your
tailnet: while airship is running, any device (and any user) on the tailnet
can download the app. That is the intended trust model for a personal
tailnet; if yours is shared, scope access with Tailscale ACLs. Nothing is
ever exposed to the public internet (airship uses Tailscale Serve, never
Funnel), and the local HTTP server binds `127.0.0.1` only.

## Troubleshooting

- **"Unable to Install" on the phone** — almost always signing. The IPA must be
  ad-hoc/development signed with this iPhone's UDID (or enterprise in-house
  signed). For development-signed apps, check Developer Mode is on (Settings →
  Privacy & Security → Developer Mode). Heed airship's signing warnings.
- **Connection refused / cert errors** — HTTPS certs aren't enabled for your
  tailnet, or the iPhone isn't on the tailnet. Check the Tailscale app on the
  phone.
- **Install link does nothing** — you opened it in a browser other than Safari.

## Development

```sh
uv run --with pytest --with segno pytest tests/
```

`pyproject.toml` exists only so `uv` can build a dev environment for editors and
tests (kit is in its `dev` dependency group, so the notify tests run kit's real
notifier); `airship.py` itself still runs from its inline `# /// script` header,
which has only `segno`. `tests/test_shelf_cli.py` drives `drop` and `pack` against a real
shelf process on a throwaway data dir, with fake `tmux` and `xcodebuild`.

Tests use `tests/fixtures/Gambatte-fixture.ipa`, built from a real iOS build's
binary `Info.plist` plus a synthetic, unsigned provisioning profile (a real
profile embeds the developer's identity and device UDIDs).

### End-to-end suite

`tests/e2e/` spawns a real `airship.py` subprocess and drives it over real
HTTPS with `httpx` — no browser, no real Tailscale, no real Pushover network
access. Fakes for `tailscale`, `varlock`, `curl`, `xcrun`, and `security`
(`tests/e2e/fake_*.py`) stand in for the real ones: `tailscale` terminates
TLS with a throwaway self-signed cert and proxies to airship's local HTTP
server exactly like `tailscale serve` does; `varlock` and `curl` block
anything that isn't a loopback request (so a real `.env.local` sitting next
to the script under test can never result in a real Pushover push); `xcrun`
and `security` are stubbed as belt-and-suspenders. The child process also
gets a dead proxy (`HTTP(S)_PROXY=http://127.0.0.1:9`) and `UV_OFFLINE=1`, so
nothing it does can reach the real network even if a fake were bypassed.
These tests are slower (they start a real process and do a real TLS
handshake) and excluded from the default run (`-m "not e2e"` in
`pytest.ini`). Run them explicitly:

```sh
uv run --with pytest --with segno --with httpx pytest -m e2e tests/
```

Two env vars exist solely so this suite can isolate a real airship.py run
from the machine it's running on; their defaults reproduce today's hardcoded
behavior exactly, an empty value is treated as unset (falls back to the
default, never becomes the current directory or an unhandled crash), and
`AIRSHIP_PREFERRED_PORT` is range-checked (0–65535) with a readable error
naming the variable on bad input:

- `AIRSHIP_INSTANCE_DIR` — where `airship-instance-<port>.json` lives.
  Default: the system temp dir (unchanged). The suite points this at a
  throwaway directory so it never reads or writes a real instance record.
- `AIRSHIP_PREFERRED_PORT` — the local HTTP server's preferred port before
  falling back to an OS-assigned one. Default: `4190` (unchanged). The suite
  always sets this to a port it chose itself (never touching the real,
  currently-live ships on 4190/4443/4444), and uses it to force the fallback
  path deterministically in the free-port test.

`.githooks/pre-commit` runs this suite automatically for a commit that
touches `airship.py`, `tests/`, or a dependency file. Enable it with
`git config core.hooksPath .githooks`.

## License

MIT — see [LICENSE](LICENSE).
