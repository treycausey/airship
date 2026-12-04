# Shelf proof plan (2026-12-03)

The shelf keeps per-build state that later code reads (receipts, waiters, "behind"), and events arrive out of order from three actors: agents dropping builds, the phone downloading, and the app sending receipts over a flaky network. Under the proof-before-code rule, this plan states the rules, draws the statechart, and maps each rule to a model check or test. The independent reviewer approves this plan before any code is written. The rigor budget is one model, one review round, and the tests below; edge cases past these rules go to issues, not more rounds.

## Actors and messages

- **Agent (CLI `airship drop`)**: `POST /api/builds` with the IPA, commit, repo, and notes. It may retry after a lost reply. It may then long-poll `GET /api/builds/:id/wait?for=opened&timeout=S`.
- **Shelf (Bun service)**: stores builds in SQLite; serves `/`, `/b/:id/manifest.plist`, `/b/:id/app.ipa`, and `/api/*`; sends one push per build.
- **Phone (browser + iOS installer)**: fetches the manifest, then the IPA (it may stop partway and retry).
- **App (TreyShelf in the installed app)**: on launch, if `(bundle, build)` differs from the last acknowledged receipt, it `POST /api/receipts {bundle, build, version, device}` and retries with backoff until it gets a 2xx. It then shows the build note once.

## Per-build states

`ready → downloading → downloaded → opened`, and separately the flag `superseded` (a newer build for the same bundle was dropped). Rollback is out of scope, so a superseded build never becomes current again.

```mermaid
stateDiagram-v2
  [*] --> ready: drop (new sha256)
  ready --> downloading: first IPA byte served to a tailnet peer
  downloading --> downloaded: full IPA served
  downloading --> downloading: partial fetch / retry
  ready --> opened: receipt(bundle, build) (installed some other way)
  downloading --> opened: receipt(bundle, build)
  downloaded --> opened: receipt(bundle, build)
  ready --> superseded: newer drop, same bundle
  downloading --> superseded: newer drop
  downloaded --> superseded: newer drop
  opened --> superseded: newer drop
```

`superseded` sits on top of the last progress state: a superseded build keeps its record and can still receive a late receipt, which updates *installed*, never *current*.

## Rules

1. **R1 Exact match.** A receipt changes only the build whose `(bundle_id, build_number)` it names. It never marks the current build opened when it names an older one.
2. **R2 One current.** At most one non-superseded build per bundle; a drop supersedes the previous current build in the same `BEGIN IMMEDIATE` transaction, and a partial unique index (one non-superseded row per bundle) makes the database refuse a second current build even if the code is wrong. "Newer" means a higher `build_number`: a drop whose build number is lower than the bundle's current build (a race lost by an older build) is stored already superseded and gets no push; `airship drop` reports this in its output and exits 4 even without `--wait`. **Build-number policy:** `CFBundleVersion` is compared as a tuple of dotted integers (sampled 2026-12-03: 12 of 13 recent IPAs use a git commit count such as 178 or 771, and one uses `0.1.0`). A non-numeric value is refused with a message that says to stamp `CURRENT_PROJECT_VERSION=$(git rev-list --count HEAD)`.
3. **R3 Idempotent drop.** Dropping the same IPA (same sha256) again returns the existing build and creates neither a new build nor a second push. `(bundle_id, build_number)` and sha256 are one-to-one: a drop that names a stored `(bundle_id, build_number)` with a different sha256 is refused with 409, so a receipt always names exactly one build.
4. **R4 One push per build.** The push for a build is sent at most once, and only after the build row is committed. A failed push never changes build state. The outbox retries only *definite* failures (connection refused before the request was sent, or an HTTP 4xx/5xx answer), at most N times. A timeout, a lost reply, or a 502/504 leaves the row `unknown` and is never retried, because the provider may already have taken it. The outbox writes `sending` (committed) before each send; a row found in `sending` at startup becomes `unknown`, so a crash between send and record never resends. A push whose build is superseded by the time it would be sent is settled `skipped`. The push carries Squillo's `collapse=<bundle id>` once that field is live.
5. **R5 Idempotent receipt.** A duplicate receipt (same bundle, build, device) changes nothing after the first.
6. **R6 Monotone progress.** Progress never moves backwards (`opened` is not undone by a late download event; `downloaded` is not undone by a new partial fetch).
7. **R7 Installed and behind.** For each bundle, *installed* is the highest build number any receipt has named (arrival order is not used: the network reorders and duplicates receipts, and rollback is out of scope). The app is **behind** when installed < current; with no receipt yet, it is not behind (unknown). The model writes `installed # current`, which equals `<` because the model never receipts a build above current; the code uses `<`. *behind* is derived on read, never stored. *installed* is per bundle, not per device (one phone; stated limitation). A receipt credits the stored build with that number even if a different binary with the same number was installed by Xcode (follows from R3; stated limitation). A receipt for a build the shelf never stored (an Xcode or devicectl install) is accepted with 202, counts towards *installed*, and changes no build row. Separately, the shelf is **behind main** when the repo's `main` has commits after the current build's commit.
8. **R8 Waiters end correctly.** A waiter for build B answers by whichever happened first, read from the build row at the moment it answers: `opened` if B is opened, else `superseded` if B is superseded, else `timeout`. The timeout path re-reads the row before answering (safety: `WaiterAnswersFirst`). "First" is decided by a single per-build `outcome` column set once in the writing transaction (or a monotonic event sequence number), never by comparing wall-clock timestamps. `wait` is re-runnable: after a shelf restart or a dropped connection the CLI re-polls until its own deadline, which is longer than the server's `?timeout=`. Every waiter ends (liveness: `EveryWaiterEnds`, with the timeout as the fair step).
9. **R9 Remote downloads only.** `downloading` = the first IPA response (200 or 206) to a tailnet peer that is not this Mac; `downloaded` = the bytes served to such peers for that build cover the whole file (Range requests counted by covered span). Both are informational; `opened` comes only from the receipt.
   Original wording: Only a fetch from a tailnet peer that is not this Mac counts towards `downloading`/`downloaded` (carried over from `airship.py`'s rule, so an agent's curl cannot fake a delivery).
10. **R10 App receipt delivery.** iOS suspends apps, so retries run on every launch and every return to the foreground, plus a backoff timer while foregrounded (that is the fairness the model's `WF(SendReceipt)` stands for). The app keeps one pending receipt per build, persisted, until it is acknowledged; a relaunch after acknowledgement sends nothing; the build note is shown at most once per build. Eventually-delivered under fair network.

## Model

`verification/Shelf.tla`, checked by `verification/check.sh` (same pattern as `~/dev/intake/verification/check.sh`, jar at `~/.cache/tla/tla2tools-1.7.4.jar`, bounded with `timeout`). Small constants (see Shelf.cfg): 1 bundle, builds 1..2, 1 device, a lossy, duplicating, reordering network bag for receipts and drop replies.

Broken variants the checker must reject, each on its named rule:

| Variant | Broken behaviour | Must violate |
| --- | --- | --- |
| `broken_receipt_by_bundle` | receipt marks the current build of that bundle opened | R1 `OpenedOnlyByOwnReceipt` |
| `broken_drop_not_idempotent` | a retried drop creates a new build | R3 `OneBuildPerHash` |
| `broken_push_before_commit` | push sent before the build row commits | R4 `PushOnlyForCommittedBuild` |
| `broken_push_on_retry` | retried drop pushes again | R4 `AtMostOnePushPerBuild` |
| `broken_download_regresses` | late partial fetch moves `opened` back to `downloading` | R6 `Monotone` |
| `broken_waiter_ignores_supersede` | waiter keeps waiting for a superseded build and answers `timeout` | R8 `WaiterAnswersFirst` |
| `broken_push_retry_on_timeout` | outbox retries a push whose send timed out | R4 `AtMostOnePushPerBuild` |
| `broken_installed_last_arrival` | installed = the receipt that arrived last | R7 `InstalledIsNewestReceipt` |
| `broken_app_forgets_pending` | app drops a pending receipt on relaunch | R10 `EveryOpenReceipted` |

Reachability probes, each of which must be violated (so the design run is not vacuous): `ProbeNeverOpened`, `ProbeNeverSuperseded`, `ProbeNeverBehind`.

## Rule → proof map

| Rule | Model | Code test |
| --- | --- | --- |
| R1 | `OpenedOnlyByOwnReceipt` + `broken_receipt_by_bundle` | shelf integration: drop 1, drop 2, receipt for 1 → build 2 still `ready`, installed = 1, behind = true |
| R2 | `OneCurrentPerBundle` | integration: concurrent drops of two builds → exactly one current |
| R3 | `OneBuildPerHash` + broken variant | integration: same IPA twice → same id, one push in the fake notifier; same build number, different bytes → 409 |
| R2 (late older drop) | model: lower build stored superseded | integration: drop 2 then drop 1 → 1 superseded, no push for 1; CLI exits 4 |
| R2 (concurrency) | `OneCurrentPerBundle` | integration: two real concurrent writer processes drop builds 5 and 6 → exactly one current (6); the partial unique index refuses a hand-inserted second current row |
| Build-number policy | — | unit: `0.1.0` < `0.1.1` < `2`; non-numeric refused with the stamping hint |
| R4 | `PushOnlyForCommittedBuild`, `AtMostOnePushPerBuild` + 3 variants; design also run once with `MaxPushTries=2`; crash-in-`sending` step in the model | integration: notifier answers 500 → retried once; notifier times out → row `unknown`, never resent; never twice after success; kill the shelf with a row in `sending`, restart → `unknown`, no resend; build 1 push pending when build 2 commits → build 1 `skipped` |
| R5 | `ReceiptIdempotent` | integration: same receipt ×3 → one receipt row |
| R6 | `Monotone` + variant | integration: receipt, then partial IPA fetch → still `opened` |
| R7 | `InstalledIsNewestReceipt` + `broken_installed_last_arrival` | integration: receipts 2 then late 1 → installed 2; unknown build receipt → 202; webshot of a "Behind" card; git fixture repo for behind-main |
| R8 | `WaiterAnswersFirst` + variant, `EveryWaiterEnds` (liveness) | CLI e2e: `drop --wait opened --timeout 3` exits with the timeout code; receipt mid-wait exits 0; newer drop mid-wait exits with the superseded code |
| R9 | (environment assumption) | port the existing `test_server_marks_download_only_for_remote_full_fetch` to the shelf |
| R10 | `EveryOpenReceipted` (liveness) + variant | TreyShelf Swift tests with a fake transport: failure → pending kept across relaunch; ack → no resend; note shown once |

## Exit codes for `airship drop --wait`

0 opened · 3 timeout · 4 superseded · 5 shelf unreachable · 6 refused · 2 usage. `--json` prints the final build record.
5 means no answer at all (connection refused, reset or timed out). 6 means the shelf answered but did not store the
build (400/409/413/422 by policy, a guard's 403/421, or a server error), or `--wait` got a 4xx such as 404 for a build
that is gone; the shelf's message is printed. (6 added 2026-12-03 at review.)

## Review

Independent review (architecture-mentor, 2026-12-03): APPROVE WITH CHANGES. All six required changes are folded in above (R7 `<` and unknown, R4 `sending`, build-number policy, superseded drop exit 4, `BEGIN IMMEDIATE` + partial unique index + outcome column, R10 foreground retries), plus the recommended ones (derive behind on read, skip superseded pushes, MaxPushTries=2 run, the downloaded signal).
