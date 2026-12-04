# Shelf proof plan (2026-12-03)

The shelf keeps per-build state that later code reads (receipts, waiters, "behind"), and events arrive out of order from three actors: agents dropping builds, the phone downloading, and the app sending receipts over a flaky network. Under the proof-before-code rule, this plan states the rules, draws the statechart, and maps each rule to a model check or test. The independent reviewer approves this plan before any code is written. The rigor budget is one model, one review round, and the tests below; edge cases past these rules go to issues, not more rounds.

## Actors and messages

- **Agent (CLI `airship drop`)**: `POST /api/builds` with the IPA, commit, repo, and notes. It may retry after a lost reply. It may then long-poll `GET /api/builds/:id/wait?for=opened&timeout=S`.
- **Shelf (Bun service)**: stores builds in SQLite; serves `/`, `/b/:id/manifest.plist`, `/b/:id/app.ipa`, and `/api/*`; sends one push per build.
- **Phone (Safari + iOS installer)**: fetches the manifest, then the IPA (it may stop partway and retry).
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
2. **R2 One current.** At most one non-superseded build per bundle; a drop supersedes the previous current build in the same transaction.
3. **R3 Idempotent drop.** Dropping the same IPA (same sha256) again returns the existing build and creates neither a new build nor a second push.
4. **R4 One push per build.** The push for a build is sent at most once, and only after the build row is committed. A failed push never changes build state; it is recorded and retried at most N times by the outbox.
5. **R5 Idempotent receipt.** A duplicate receipt (same bundle, build, device) changes nothing after the first.
6. **R6 Monotone progress.** Progress never moves backwards (`opened` is not undone by a late download event; `downloaded` is not undone by a new partial fetch).
7. **R7 Installed and behind.** For each bundle, *installed* is the build named by the receipt that arrived last. The app is **behind** when installed ≠ current. Separately, the shelf is **behind main** when the repo's `main` has commits after the current build's commit.
8. **R8 Waiters end correctly.** A waiter for build B returns `opened` only if B is opened; `superseded` if B is superseded first; `timeout` otherwise. Every waiter ends (liveness, with the timeout as the fair step).
9. **R9 Remote downloads only.** Only a fetch from a tailnet peer that is not this Mac counts towards `downloading`/`downloaded` (carried over from `airship.py`'s rule, so an agent's curl cannot fake a delivery).
10. **R10 App receipt delivery.** The app keeps one pending receipt per build until it is acknowledged; a relaunch after acknowledgement sends nothing; the build note is shown at most once per build. Eventually-delivered under fair network.

## Model

`verification/Shelf.tla`, checked by `verification/check.sh` (same pattern as `~/dev/intake/verification/check.sh`, jar at `~/.cache/tla/tla2tools-1.7.4.jar`, bounded with `timeout`). Small constants: 1–2 bundles, builds 1..3, 1 device, a lossy, duplicating, reordering network bag for receipts and drop replies.

Broken variants the checker must reject, each on its named rule:

| Variant | Broken behaviour | Must violate |
| --- | --- | --- |
| `broken_receipt_by_bundle` | receipt marks the current build of that bundle opened | R1 `OpenedOnlyByOwnReceipt` |
| `broken_drop_not_idempotent` | a retried drop creates a new build | R3 `OneBuildPerHash` |
| `broken_push_before_commit` | push sent before the build row commits | R4 `PushOnlyForCommittedBuild` |
| `broken_push_on_retry` | retried drop pushes again | R4 `AtMostOnePushPerBuild` |
| `broken_download_regresses` | late partial fetch moves `opened` back to `downloading` | R6 `Monotone` |
| `broken_waiter_ignores_supersede` | waiter keeps waiting for a superseded build | R8 `EveryWaiterEnds` |
| `broken_app_forgets_pending` | app drops a pending receipt on relaunch | R10 `EveryOpenReceipted` |

Reachability probes, each of which must be violated (so the design run is not vacuous): `ProbeNeverOpened`, `ProbeNeverSuperseded`, `ProbeNeverBehind`.

## Rule → proof map

| Rule | Model | Code test |
| --- | --- | --- |
| R1 | `OpenedOnlyByOwnReceipt` + `broken_receipt_by_bundle` | shelf integration: drop 1, drop 2, receipt for 1 → build 2 still `ready`, installed = 1, behind = true |
| R2 | `OneCurrentPerBundle` | integration: concurrent drops of two builds → exactly one current |
| R3 | `OneBuildPerHash` + broken variant | integration: same IPA twice → same id, one push in the fake notifier |
| R4 | `PushOnlyForCommittedBuild`, `AtMostOnePushPerBuild` + 2 variants | integration: notifier throws → build `ready`, outbox retries, never twice after success |
| R5 | `ReceiptIdempotent` | integration: same receipt ×3 → one receipt row |
| R6 | `Monotone` + variant | integration: receipt, then partial IPA fetch → still `opened` |
| R7 | `BehindMeansInstalledNotCurrent` | integration + webshot of a "Behind" card; git fixture repo for behind-main |
| R8 | `EveryWaiterEnds` (liveness) + variant | CLI e2e: `drop --wait opened --timeout 3` exits with the timeout code; receipt mid-wait exits 0; newer drop mid-wait exits with the superseded code |
| R9 | (environment assumption) | port the existing `test_server_marks_download_only_for_remote_full_fetch` to the shelf |
| R10 | `EveryOpenReceipted` (liveness) + variant | TreyShelf Swift tests with a fake transport: failure → pending kept across relaunch; ack → no resend; note shown once |

## Exit codes for `airship drop --wait`

0 opened · 3 timeout · 4 superseded · 5 shelf unreachable · 2 usage. `--json` prints the final build record.
