# Shelf model

`Shelf.tla` is the TLA+ model of the shelf described in
[`docs/2026-12-03-shelf-proof-plan.md`](../docs/2026-12-03-shelf-proof-plan.md). It models the agent
(`airship drop`, retries, `--wait`), the shelf (drop transaction, supersede, push outbox, downloads, receipts),
the phone (partial and full fetches) and the app (pending receipts, retries, ack, relaunch, note), joined by a
lossy network.

## Bounds and modelling choices

- One bundle, builds 1..2, one device. Two builds are enough for every trace the rules need: a supersede, two
  posts racing, a late receipt for the older build, and "behind". Three builds made liveness checking too slow
  for a two-minute run without adding a new kind of trace.
- The network bag holds drop requests and receipts. It reorders them, loses up to `MaxLoss` messages (shared with
  lost replies and acks) and redelivers a receipt up to `MaxDups` times. A copy of a drop request is the same
  message an agent retry sends, so retries cover drop duplicates.
- A drop reply or a receipt ack is delivered or lost in the step that sends it. The agent waits on one hash per post
  and the app keeps the highest ack, so reordering them adds no behaviour, and a duplicate is ignored by its receiver.
- The design runs with `MaxFaults = 0`: an aborted commit stores nothing and sends no reply, which is the same as a
  lost drop request. `broken_push_before_commit` runs with 1, so its trace can show a push for a build that never
  commits.
- The design runs with `MaxPushTries = 1`: a retry after a definite push failure sends nothing, so it changes no
  rule. `check.sh` also runs the design a second time with `MaxPushTries = 2` (the shelf's default
  `SHELF_PUSH_TRIES`) to show the retry path keeps every rule. `broken_push_retry_on_timeout` runs with 2.
- The phone fetches only current builds. Progress is the same function for every build, so fetching a superseded
  build adds states, not behaviour.
- The outbox row has four states (none, pending, sending, settled). Sent, unknown, dead and skipped are all
  "settled"; `pushes` records how many pushes the provider accepted, which is what R4 checks. `PushBegin` claims a
  pending row for a current build (pending → sending); `PushSkip` settles a pending row whose build was superseded
  without sending. `PushOk`, `PushFail` and `PushTimeout` start from sending.
- `ShelfCrash` models the shelf dying while a row is `sending`: the push may or may not have reached the provider,
  and at restart the row is settled (`unknown` in the code) and never sent again. `crashed` allows one crash per
  run. `broken_resend_after_crash` puts the row back to pending instead, and the restarted shelf sends a second push.
- History flags (`regressed`, `dupChanged`, `wrongAnswer`) record a broken step when it happens, so the invariants
  can name it.

## Run

```bash
bash verification/check.sh                 # exit 0 as expected, 1 an expectation failed, 2 no jar or java
bash verification/check.sh --if-available  # exit 0 with SKIP when java or the jar is missing
```

The jar comes from `$TLA2TOOLS_JAR`, else `~/.cache/tla/tla2tools-1.7.4.jar`. Each TLC run is bounded by
`timeout 1200`, `TLC_WORKERS` (default 4) and `TLC_HEAP` (default 4g). Do not raise them to `auto` on a shared Mac.

The script passes only when the design (`Shelf.cfg`) holds every invariant and both liveness properties, every
reachability probe is reached, and every `broken_*.cfg` fails on the rule it names.

## Rules

| Rule | In one line | Model check |
| --- | --- | --- |
| R1 Exact match | A receipt opens only the build it names. | `OpenedOnlyByOwnReceipt` |
| R2 One current | At most one non-superseded build per bundle; the drop supersedes in its own transaction. | `OneCurrentPerBundle` |
| R3 Idempotent drop | The same sha256 again returns the existing build, with no new row and no new push. | `OneBuildPerHash` |
| R4 One push | A push only after the row commits, at most once; a failed push changes no build state. | `PushOnlyForCommittedBuild`, `AtMostOnePushPerBuild` |
| R5 Idempotent receipt | A duplicate receipt changes nothing. | `ReceiptIdempotent` |
| R6 Monotone | Progress never moves backwards. | `Monotone` |
| R7 Installed and behind | Behind = installed ≠ current; installed is the newest receipted build (see G4). | `BehindMeansInstalledNotCurrent`, `InstalledIsNewestReceipt` |
| R8 Waiters | A waiter answers opened, superseded or timeout by what happened first, and always ends. | `WaiterAnswersFirst`, `EveryWaiterEnds` (liveness) |
| R9 Remote downloads | Only a fetch from another tailnet peer counts. | Environment assumption: only such fetches are phone actions. |
| R10 Receipt delivery | One pending receipt per build until acked; the note shows at most once; every launched build is receipted. | `NoteAtMostOnce`, `EveryOpenReceipted` (liveness) |

"Behind main" (R7, second half) is a git query and is not modelled.

Reachability probes, each violated in the design: `ProbeNeverOpened`, `ProbeNeverSuperseded`, `ProbeNeverBehind`.

## Broken variants

Each `broken_*.cfg` sets one `Broken*` constant to TRUE and names the one rule it must break.

| Variant | Broken behaviour | Breaks |
| --- | --- | --- |
| `broken_receipt_by_bundle` | receipt marks the bundle's current build opened | `OpenedOnlyByOwnReceipt` |
| `broken_drop_not_idempotent` | a retried drop creates a new build row | `OneBuildPerHash` |
| `broken_push_before_commit` | push sent before the row commits | `PushOnlyForCommittedBuild` |
| `broken_push_on_retry` | a retried drop enqueues the push again | `AtMostOnePushPerBuild` |
| `broken_download_regresses` | a late partial fetch moves `opened` back to `downloading` | `Monotone` |
| `broken_waiter_ignores_supersede` | the waiter does not see a supersede | `WaiterAnswersFirst` (plan says `EveryWaiterEnds`; see G5) |
| `broken_app_forgets_pending` | relaunch drops the other pending receipts | `EveryOpenReceipted` |
| `broken_installed_last_arrival` | installed = the receipt that arrived last (R7 as the plan words it) | `InstalledIsNewestReceipt` (G4) |
| `broken_push_retry_on_timeout` | the outbox retries a push whose send timed out | `AtMostOnePushPerBuild` (G3) |
| `broken_resend_after_crash` | a row left `sending` by a crash goes back to pending at restart | `AtMostOnePushPerBuild` |

The last three are not in the plan's table; the first two show plan gaps G3 and G4, and the third covers the
crash-in-sending case the plan's review added.

R7 in the code: `behind` is computed as installed < current (dotted-integer comparison), not installed ≠ current. In
the model installed can never be newer than current, so the two are the same there; the comment above
`BehindMeansInstalledNotCurrent` in `Shelf.tla` says so.

## Fairness

Only steps the code drives by itself are fair, and only the ones the two liveness properties need:

- `WaiterTimeout` (for `EveryWaiterEnds`): the server-side wait timer always fires.
- `SendReceipt` (for `EveryOpenReceipted`): the app's backoff timer fires while a receipt is pending.
- `ShelfRecvRcpt`, per receipt (for `EveryOpenReceipted`): the network eventually delivers a receipt that is sent
  again. Losses and duplicates are bounded, so a retried receipt gets through and its ack comes back.

Agent posts and retries, commits, pushes, phone fetches, installs and launches are not fair: neither property
depends on them. The comment above `Fairness` in `Shelf.tla` says the same.

## Choices the model makes where the plan is silent

- **G1** A build is identified by `(bundle, build number)`, taken as one-to-one with sha256. The code must refuse a
  drop whose `(bundle, build number)` is already stored under a different sha256, or R1's receipt match is ambiguous.
- **G2** "Newer" means a higher build number, not a later arrival. A drop older than the current build (two posts racing, the older one
  committing second) is stored already superseded and gets no push.
- **G3** The outbox retries only definite failures. A send that timed out may have been delivered, so the row goes to
  `unknown` and is not retried; otherwise R4's at-most-once fails (`broken_push_retry_on_timeout`).
- **G4** Installed is the newest receipted build, not the last receipt to arrive. With reordering and duplicates a
  late receipt for an older build would move installed backwards and break R5 (`broken_installed_last_arrival`).
- **G5** With the timeout fair, a waiter that ignores a supersede still ends (with `timeout`), so it cannot break
  `EveryWaiterEnds`. It breaks the safety half of R8 instead: `WaiterAnswersFirst`. The design's timeout path re-reads
  the row before answering.
- The code also accepts a receipt before its build is dropped (202). The drop that later stores that exact
  (bundle, build number) links the receipt and opens the row in the same transaction, and settles its push as
  skipped. The model does not include this step: it is R1's exact match applied at drop time instead of at
  receipt time, and it is covered by an integration test in `shelf/test/shelf.test.ts` and
  `tests/test_shelf_cli.py`.
- Every receipt the model sends names a stored build. A receipt for an unknown build (an Xcode install) must still get
  a 2xx, or the app retries it forever and `EveryOpenReceipted` has no end state for it.
