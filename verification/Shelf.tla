------------------------------- MODULE Shelf -------------------------------
(***************************************************************************)
(* airship's shelf: agents drop builds, the shelf stores them and pushes   *)
(* once, the phone downloads, and the installed app sends a receipt.       *)
(* docs/2026-12-03-shelf-proof-plan.md is the contract: its rules R1-R10   *)
(* are invariants or properties below, under the names the plan uses.      *)
(*                                                                         *)
(* Actors                                                                  *)
(*  Agent  `airship drop`: posts a build (one per hash), retries after a   *)
(*         lost reply up to MaxTries, gives up, or waits for `opened`.     *)
(*  Shelf  receives a drop and commits it in one transaction (row,         *)
(*         supersede, outbox row); the commit can fail; the outbox pushes; *)
(*         it serves downloads and takes receipts.                         *)
(*  Phone  partial and full IPA fetches of a current build.                *)
(*  App    installs a newer stored build, launches, keeps one pending      *)
(*         receipt per build until acked, retries, shows the note once.    *)
(*  Net    a bag (a set) of drop requests and receipts: it reorders them   *)
(*         freely, loses up to MaxLoss messages (shared with lost replies) *)
(*         and delivers a receipt again up to MaxDups times (a copy of a   *)
(*         drop request is the message an agent retry sends, so retries    *)
(*         already cover it). A drop reply or a                            *)
(*         receipt ack is delivered or lost in the step that sends it: the *)
(*         agent waits on one hash per post and the app keeps the highest  *)
(*         ack, so reordering replies or acks adds no behaviour, and a     *)
(*         duplicate of either is ignored by the receiver.                 *)
(*                                                                         *)
(* A build is identified by its hash h = <<bundle, build number>>: the     *)
(* model takes sha256 <-> (bundle, build) as one-to-one (README, G1).      *)
(* Each Broken* constant switches on one broken behaviour; all FALSE is    *)
(* the design.                                                             *)
(*                                                                         *)
(* Environment assumptions (not modelled):                                 *)
(*  R9  only a fetch from a tailnet peer other than this Mac reaches       *)
(*      FetchPartial/FetchFull; a local curl is not a phone action.        *)
(*  R7  "behind main" is a git query over the current build's commit.      *)
(*  Progress is the same function for every build, so the phone fetches    *)
(*  only current builds here; a fetch of a superseded build adds states,   *)
(*  not behaviour.                                                         *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS Bundles, MaxBuild, MaxTries, MaxLoss, MaxDups, MaxFaults, MaxPushTries,
          BrokenReceiptByBundle,        \* receipt marks the bundle's current build opened
          BrokenDropNotIdempotent,      \* a retried drop creates a new build row
          BrokenPushBeforeCommit,       \* push sent before the build row commits
          BrokenPushOnRetry,            \* a retried drop enqueues the push again
          BrokenDownloadRegresses,      \* a late partial fetch moves progress back
          BrokenWaiterIgnoresSupersede, \* waiter does not see a supersede
          BrokenAppForgetsPending,      \* relaunch drops other pending receipts
          BrokenInstalledLastArrival,   \* installed = last receipt to arrive (plan R7 as written)
          BrokenPushRetryOnTimeout,     \* outbox retries a push whose send timed out
          BrokenResendAfterCrash        \* a row found in `sending` at startup is sent again

None == "none"
Hashes == Bundles \X (1..MaxBuild)
B(h) == h[1]
N(h) == h[2]
Max(a, b) == IF a >= b THEN a ELSE b

Progs == {"none", "ready", "downloading", "downloaded", "opened"}
Rank(p) == CASE p = "none" -> 0 [] p = "ready" -> 1 [] p = "downloading" -> 2
             [] p = "downloaded" -> 3 [] p = "opened" -> 4

Msg(k, h) == [k |-> k, h |-> h]
Msgs == [k : {"drop", "rcpt"}, h : Hashes]

VARIABLES
  rows,       \* build rows stored per hash (1 in the design)
  txn,        \* hashes whose drop transaction is open
  prog,       \* progress per hash
  sup,        \* superseded flag per hash
  first,      \* which of opened/superseded happened first (the row's timestamps)
  outbox,     \* push outbox row per hash: none, pending, sending (committed before the send),
              \* settled (sent, unknown, dead or skipped: nothing reads which once `pushes`
              \* records the outcome)
  ptries,     \* push attempts per hash while the row is pending (0 once settled)
  pushes,     \* pushes the provider accepted per hash
  crashed,    \* the shelf has crashed and restarted once (bounds the crash step)
  rcv,        \* receipt rows: hashes the shelf has a receipt for (one device)
  installed,  \* shelf's installed build number per bundle (0 none)
  behind,     \* shelf's "behind" flag per bundle
  net, lost, dups, faults,
  ag,         \* agent per hash: idle, posting, waiting, done (exited, answered or gave up)
  tries,      \* drop posts per hash while posting (0 once the post ends)
  inst,       \* build number installed on the device per bundle (0 none)
  pend,       \* app's pending receipts per bundle (build numbers)
  lastAck,    \* app's highest acknowledged build per bundle
  launched,   \* history: hashes the app has launched
  notes,      \* times the build note was shown per hash
  regressed,  \* history: some progress write lowered a build's progress
  dupChanged, \* history: a duplicate receipt changed shelf state
  wrongAnswer \* history: a waiter answered other than by what happened first

shelfVars == <<rows, txn, prog, sup, first, outbox, ptries, pushes, crashed>>
rcptVars == <<rcv, installed, behind>>
netVars == <<net, lost, dups, faults>>
agentVars == <<ag, tries>>
appVars == <<inst, pend, lastAck, launched, notes>>
histVars == <<regressed, dupChanged, wrongAnswer>>
vars == <<shelfVars, rcptVars, netVars, agentVars, appVars, histVars>>

TypeOK ==
  /\ rows \in [Hashes -> 0..2] /\ txn \subseteq Hashes
  /\ prog \in [Hashes -> Progs] /\ sup \in [Hashes -> BOOLEAN]
  /\ first \in [Hashes -> {None, "opened", "superseded"}]
  /\ outbox \in [Hashes -> {None, "pending", "sending", "settled"}] /\ crashed \in BOOLEAN
  /\ ptries \in [Hashes -> 0..MaxPushTries] /\ pushes \in [Hashes -> Nat]
  /\ rcv \subseteq Hashes /\ installed \in [Bundles -> 0..MaxBuild] /\ behind \in [Bundles -> BOOLEAN]
  /\ net \subseteq Msgs
  /\ ag \in [Hashes -> {"idle", "posting", "waiting", "done"}] /\ tries \in [Hashes -> 0..MaxTries]
  /\ inst \in [Bundles -> 0..MaxBuild] /\ pend \in [Bundles -> SUBSET (1..MaxBuild)]
  /\ lastAck \in [Bundles -> 0..MaxBuild] /\ launched \subseteq Hashes
  /\ notes \in [Hashes -> Nat]
  /\ regressed \in BOOLEAN /\ dupChanged \in BOOLEAN /\ wrongAnswer \in BOOLEAN

Init ==
  /\ rows = [h \in Hashes |-> 0] /\ txn = {} /\ prog = [h \in Hashes |-> "none"]
  /\ sup = [h \in Hashes |-> FALSE] /\ first = [h \in Hashes |-> None]
  /\ outbox = [h \in Hashes |-> None] /\ crashed = FALSE /\ ptries = [h \in Hashes |-> 0] /\ pushes = [h \in Hashes |-> 0]
  /\ rcv = {} /\ installed = [b \in Bundles |-> 0] /\ behind = [b \in Bundles |-> FALSE]
  /\ net = {} /\ lost = 0 /\ dups = 0 /\ faults = 0
  /\ ag = [h \in Hashes |-> "idle"] /\ tries = [h \in Hashes |-> 0]
  /\ inst = [b \in Bundles |-> 0] /\ pend = [b \in Bundles |-> {}] /\ lastAck = [b \in Bundles |-> 0]
  /\ launched = {} /\ notes = [h \in Hashes |-> 0]
  /\ regressed = FALSE /\ dupChanged = FALSE /\ wrongAnswer = FALSE

\* The bundle's current build: stored and not superseded.
Live(b) == {h \in Hashes : B(h) = b /\ rows[h] > 0 /\ ~sup[h]}
CurrentOf(b) == IF Live(b) = {} THEN None ELSE CHOOSE h \in Live(b) : TRUE
CurN(b) == IF CurrentOf(b) = None THEN 0 ELSE N(CurrentOf(b))

\* Every progress write goes through here, so `regressed` records the history.
SetProg(h, p) == /\ prog' = [prog EXCEPT ![h] = p]
                 /\ regressed' = (regressed \/ Rank(p) < Rank(prog[h]))

\* Receive m: consume it, or (up to MaxDups times) leave it for a later redelivery.
NetAfter(m, keep, add) == (IF keep THEN net ELSE net \ {m}) \cup add
DupOK(keep) == /\ keep => dups < MaxDups
               /\ dups' = dups + (IF keep THEN 1 ELSE 0)

\* The shelf answers a drop of h. If the agent is still posting, the reply
\* reaches it (it exits or starts `--wait opened`) or is lost; otherwise
\* nobody is listening and the reply changes nothing.
ReplyTo(h) ==
  IF ag[h] = "posting"
    THEN \/ /\ \E next \in {"done", "waiting"} : ag' = [ag EXCEPT ![h] = next]
            /\ tries' = [tries EXCEPT ![h] = 0] /\ UNCHANGED lost
         \/ /\ lost < MaxLoss /\ lost' = lost + 1 /\ UNCHANGED agentVars
    ELSE UNCHANGED <<agentVars, lost>>

(* ----------------------------------------------------------------- agent *)

\* Drops of one bundle start in build order; their posts may still race.
AgentDrop(h) ==
  /\ ag[h] = "idle" /\ (IF N(h) = 1 THEN TRUE ELSE ag[<<B(h), N(h) - 1>>] # "idle")
  /\ ag' = [ag EXCEPT ![h] = "posting"] /\ tries' = [tries EXCEPT ![h] = 1]
  /\ net' = net \cup {Msg("drop", h)}
  /\ UNCHANGED <<shelfVars, rcptVars, lost, dups, faults, appVars, histVars>>

\* The reply did not come before the CLI's request timeout: post again.
AgentRetry(h) ==
  /\ ag[h] = "posting" /\ tries[h] < MaxTries
  /\ tries' = [tries EXCEPT ![h] = @ + 1] /\ net' = net \cup {Msg("drop", h)}
  /\ UNCHANGED <<shelfVars, rcptVars, lost, dups, faults, ag, appVars, histVars>>

\* Exit 5, shelf unreachable.
AgentGiveUp(h) ==
  /\ ag[h] = "posting" /\ tries[h] = MaxTries
  /\ ag' = [ag EXCEPT ![h] = "done"] /\ tries' = [tries EXCEPT ![h] = 0]
  /\ UNCHANGED <<shelfVars, rcptVars, netVars, appVars, histVars>>

\* What the waiter says: by what happened first, read at answer time.
Expected(h) == IF first[h] = None THEN "timeout" ELSE first[h]
Answer(h, a) == /\ ag' = [ag EXCEPT ![h] = "done"]
                /\ wrongAnswer' = (wrongAnswer \/ a # Expected(h) \/ (a = "opened" /\ prog[h] # "opened"))

\* R8: the server wakes the waiter when its build is opened or superseded.
WaiterWake(h) ==
  /\ ag[h] = "waiting" /\ first[h] # None
  /\ ~(BrokenWaiterIgnoresSupersede /\ first[h] = "superseded")
  /\ Answer(h, first[h])
  /\ UNCHANGED <<shelfVars, rcptVars, netVars, tries, appVars, regressed, dupChanged>>

\* R8: the timeout fires; the server re-reads the row before answering, so
\* an event that landed just before the timer still wins.
WaiterTimeout(h) ==
  /\ ag[h] = "waiting"
  /\ Answer(h, IF BrokenWaiterIgnoresSupersede /\ first[h] = "superseded" THEN "timeout" ELSE Expected(h))
  /\ UNCHANGED <<shelfVars, rcptVars, netVars, tries, appVars, regressed, dupChanged>>

(* ----------------------------------------------------------------- shelf *)

\* POST /api/builds. A known sha256 answers with the existing build (R3);
\* otherwise the drop transaction opens. A second post of a hash whose
\* transaction is open waits (the sha256 UNIQUE constraint serialises it).
ShelfRecvDrop(m) ==
  /\ m \in net /\ m.k = "drop" /\ m.h \notin txn
  /\ net' = net \ {m}
  /\ IF rows[m.h] > 0 /\ ~BrokenDropNotIdempotent
       THEN /\ ReplyTo(m.h)
            /\ IF BrokenPushOnRetry
                 THEN /\ outbox' = [outbox EXCEPT ![m.h] = "pending"]
                      /\ ptries' = [ptries EXCEPT ![m.h] = 0]
                 ELSE UNCHANGED <<outbox, ptries>>
            /\ UNCHANGED <<txn, pushes>>
       ELSE /\ txn' = txn \cup {m.h}
            /\ pushes' = IF BrokenPushBeforeCommit THEN [pushes EXCEPT ![m.h] = @ + 1] ELSE pushes
            /\ UNCHANGED <<outbox, ptries, agentVars, lost>>
  /\ UNCHANGED <<rows, prog, sup, first, crashed, rcptVars, dups, faults, appVars, histVars>>

\* The drop transaction commits: the row, the supersede of the previous
\* current build (R2) and the outbox row (R4), all at once. A drop older
\* than the current build is stored already superseded (README, G2).
ShelfCommit(h) ==
  /\ h \in txn
  /\ txn' = txn \ {h}
  /\ ReplyTo(h)
  /\ IF rows[h] > 0
       THEN /\ rows' = [rows EXCEPT ![h] = @ + 1]       \* only BrokenDropNotIdempotent
            /\ UNCHANGED <<prog, regressed, sup, first, outbox, behind>>
       ELSE LET cur == CurrentOf(B(h))
                older == cur # None /\ N(cur) > N(h)
                newCur == IF older THEN N(cur) ELSE N(h)
            IN /\ rows' = [rows EXCEPT ![h] = 1]
               /\ SetProg(h, "ready")
               /\ sup' = [x \in Hashes |-> IF x = h THEN older
                                          ELSE IF x = cur /\ ~older THEN TRUE ELSE sup[x]]
               /\ first' = [x \in Hashes |->
                              IF x = h /\ older THEN "superseded"
                              ELSE IF x = cur /\ ~older /\ first[x] = None THEN "superseded"
                              ELSE first[x]]
               /\ outbox' = [outbox EXCEPT ![h] = IF older THEN None
                                                  ELSE IF BrokenPushBeforeCommit THEN "settled"
                                                  ELSE "pending"]
               /\ behind' = [behind EXCEPT ![B(h)] = installed[B(h)] # 0 /\ installed[B(h)] # newCur]
  /\ UNCHANGED <<ptries, pushes, crashed, rcv, installed, net, dups, faults, appVars, dupChanged, wrongAnswer>>

\* The commit fails (5xx or crash): nothing is stored, no reply.
ShelfAbort(h) ==
  /\ h \in txn /\ faults < MaxFaults
  /\ txn' = txn \ {h} /\ faults' = faults + 1
  /\ UNCHANGED <<rows, prog, sup, first, outbox, ptries, pushes, crashed, rcptVars, net, lost, dups,
                 agentVars, appVars, histVars>>

\* Outbox: claim a pending row. The row is written `sending` and committed
\* before the request goes out (R4), so a crash after the send cannot resend.
PushBegin(h) ==
  /\ outbox[h] = "pending" /\ ~sup[h]
  /\ outbox' = [outbox EXCEPT ![h] = "sending"]
  /\ UNCHANGED <<rows, txn, prog, sup, first, ptries, pushes, crashed, rcptVars, netVars, agentVars,
                 appVars, histVars>>

\* Outbox: the build was superseded before its push went out: settled `skipped`.
PushSkip(h) ==
  /\ outbox[h] = "pending" /\ sup[h]
  /\ outbox' = [outbox EXCEPT ![h] = "settled"] /\ ptries' = [ptries EXCEPT ![h] = 0]
  /\ UNCHANGED <<rows, txn, prog, sup, first, pushes, crashed, rcptVars, netVars, agentVars, appVars,
                 histVars>>

\* Outbox: the provider accepts the push.
PushOk(h) ==
  /\ outbox[h] = "sending"
  /\ outbox' = [outbox EXCEPT ![h] = "settled"] /\ pushes' = [pushes EXCEPT ![h] = @ + 1]
  /\ ptries' = [ptries EXCEPT ![h] = 0]
  /\ UNCHANGED <<rows, txn, prog, sup, first, crashed, rcptVars, netVars, agentVars, appVars, histVars>>

\* Outbox: a definite failure (refused, 4xx/5xx): recorded, retried up to
\* MaxPushTries. Build state is untouched (R4).
PushFail(h) ==
  /\ outbox[h] = "sending" /\ ptries[h] < MaxPushTries
  /\ ptries' = [ptries EXCEPT ![h] = IF @ + 1 = MaxPushTries THEN 0 ELSE @ + 1]
  /\ outbox' = [outbox EXCEPT ![h] = IF ptries[h] + 1 = MaxPushTries THEN "settled" ELSE "pending"]
  /\ UNCHANGED <<rows, txn, prog, sup, first, pushes, crashed, rcptVars, netVars, agentVars, appVars, histVars>>

\* Outbox: the send timed out. The provider may or may not have accepted it
\* (`delivered`). The design marks the row unknown and does not retry
\* (README, G3); BrokenPushRetryOnTimeout retries as for a definite failure.
PushTimeout(h) ==
  /\ outbox[h] = "sending" /\ ptries[h] < MaxPushTries
  /\ \E delivered \in BOOLEAN :
       pushes' = [pushes EXCEPT ![h] = @ + (IF delivered THEN 1 ELSE 0)]
  /\ ptries' = [ptries EXCEPT ![h] =
                  IF BrokenPushRetryOnTimeout /\ @ + 1 < MaxPushTries THEN @ + 1 ELSE 0]
  /\ outbox' = [outbox EXCEPT ![h] =
                  IF ~BrokenPushRetryOnTimeout THEN "settled"   \* unknown
                  ELSE IF ptries[h] + 1 = MaxPushTries THEN "settled" ELSE "pending"]
  /\ UNCHANGED <<rows, txn, prog, sup, first, crashed, rcptVars, netVars, agentVars, appVars, histVars>>

\* The shelf crashes while a row is `sending` and restarts (once). The send
\* may or may not have reached the provider. At startup the design turns the
\* row `unknown` and never resends (R4); BrokenResendAfterCrash puts it back
\* to pending.
ShelfCrash(h) ==
  /\ outbox[h] = "sending" /\ ~crashed
  /\ crashed' = TRUE
  /\ \E delivered \in BOOLEAN :
       pushes' = [pushes EXCEPT ![h] = @ + (IF delivered THEN 1 ELSE 0)]
  /\ outbox' = [outbox EXCEPT ![h] = IF BrokenResendAfterCrash THEN "pending" ELSE "settled"]
  /\ ptries' = [ptries EXCEPT ![h] = IF BrokenResendAfterCrash THEN @ ELSE 0]
  /\ UNCHANGED <<rows, txn, prog, sup, first, rcptVars, netVars, agentVars, appVars, histVars>>

\* The app gets the 2xx (or the ack is lost): the receipt is no longer
\* pending, and the running build's note shows once.
AckTo(h) ==
  LET b == B(h)
      n == N(h)
  IN \/ /\ pend' = [pend EXCEPT ![b] = @ \ {n}]
        /\ lastAck' = [lastAck EXCEPT ![b] = Max(@, n)]
        /\ notes' = IF n = inst[b] /\ notes[h] = 0 THEN [notes EXCEPT ![h] = 1] ELSE notes
        /\ UNCHANGED lost
     \/ /\ lost < MaxLoss /\ lost' = lost + 1 /\ UNCHANGED <<pend, lastAck, notes>>

\* POST /api/receipts {bundle, build, device}. R1: the receipt names its
\* build; R5: a duplicate changes nothing; R7: installed is the newest
\* receipted build (README, G4), and behind is recomputed.
ShelfRecvRcpt(m) ==
  /\ m \in net /\ m.k = "rcpt" /\ rows[m.h] > 0
  /\ LET h == m.h
         b == B(h)
         tgt == IF BrokenReceiptByBundle /\ CurrentOf(b) # None THEN CurrentOf(b) ELSE h
         newInst == IF BrokenInstalledLastArrival THEN N(h) ELSE Max(installed[b], N(h))
     IN /\ \E keep \in BOOLEAN : DupOK(keep) /\ net' = NetAfter(m, keep, {})
        /\ AckTo(h)
        /\ IF prog[tgt] = "opened" THEN UNCHANGED <<prog, regressed>> ELSE SetProg(tgt, "opened")
        /\ first' = IF first[tgt] = None THEN [first EXCEPT ![tgt] = "opened"] ELSE first
        /\ rcv' = rcv \cup {h}
        /\ installed' = [installed EXCEPT ![b] = newInst]
        /\ behind' = [behind EXCEPT ![b] = newInst # 0 /\ newInst # CurN(b)]
        /\ dupChanged' = (dupChanged \/ (h \in rcv /\ (newInst # installed[b] \/ prog[tgt] # "opened")))
  /\ UNCHANGED <<rows, txn, sup, outbox, ptries, pushes, crashed, faults, agentVars, inst, launched, wrongAnswer>>

(* ----------------------------------------------------------------- phone *)

\* The phone stops partway through the IPA. Progress only moves forward (R6).
FetchPartial(h) ==
  /\ rows[h] > 0 /\ ~sup[h]
  /\ LET p == CASE prog[h] = "ready" -> "downloading"
                [] BrokenDownloadRegresses /\ prog[h] \in {"downloaded", "opened"} -> "downloading"
                [] OTHER -> prog[h]
     IN p # prog[h] /\ SetProg(h, p)
  /\ UNCHANGED <<rows, txn, sup, first, outbox, ptries, pushes, crashed, rcptVars, netVars, agentVars, appVars,
                 dupChanged, wrongAnswer>>

FetchFull(h) ==
  /\ rows[h] > 0 /\ ~sup[h] /\ prog[h] \in {"ready", "downloading"}
  /\ SetProg(h, "downloaded")
  /\ UNCHANGED <<rows, txn, sup, first, outbox, ptries, pushes, crashed, rcptVars, netVars, agentVars, appVars,
                 dupChanged, wrongAnswer>>

(* ------------------------------------------------------------------- app *)

\* Installed from the shelf or some other way; no rollback.
Install(b, n) ==
  /\ n > inst[b] /\ rows[<<b, n>>] > 0
  /\ inst' = [inst EXCEPT ![b] = n]
  /\ UNCHANGED <<shelfVars, rcptVars, netVars, agentVars, pend, lastAck, launched, notes, histVars>>

\* Launch (or relaunch): R10, a build not yet acknowledged gets a pending
\* receipt, kept with any others still pending.
Launch(b) ==
  /\ inst[b] # 0
  /\ LET h == <<b, inst[b]>>
         np == (IF BrokenAppForgetsPending THEN {} ELSE pend[b])
                 \cup (IF inst[b] # lastAck[b] THEN {inst[b]} ELSE {})
     IN /\ (h \notin launched \/ np # pend[b])
        /\ launched' = launched \cup {h}
        /\ pend' = [pend EXCEPT ![b] = np]
  /\ UNCHANGED <<shelfVars, rcptVars, netVars, agentVars, inst, lastAck, notes, histVars>>

\* The backoff timer fires and the app posts a pending receipt.
SendReceipt(b, n) ==
  /\ n \in pend[b] /\ Msg("rcpt", <<b, n>>) \notin net
  /\ net' = net \cup {Msg("rcpt", <<b, n>>)}
  /\ UNCHANGED <<shelfVars, rcptVars, lost, dups, faults, agentVars, appVars, histVars>>

(* ------------------------------------------------------------------- net *)

Lose(m) ==
  /\ m \in net /\ lost < MaxLoss
  /\ net' = net \ {m} /\ lost' = lost + 1
  /\ UNCHANGED <<shelfVars, rcptVars, dups, faults, agentVars, appVars, histVars>>

Recv(m) == ShelfRecvDrop(m) \/ ShelfRecvRcpt(m)

Next ==
  \/ \E h \in Hashes :
       \/ AgentDrop(h) \/ AgentRetry(h) \/ AgentGiveUp(h) \/ WaiterWake(h) \/ WaiterTimeout(h)
       \/ ShelfCommit(h) \/ ShelfAbort(h) \/ PushBegin(h) \/ PushSkip(h)
       \/ PushOk(h) \/ PushFail(h) \/ PushTimeout(h) \/ ShelfCrash(h)
       \/ FetchPartial(h) \/ FetchFull(h)
  \/ \E b \in Bundles : Launch(b) \/ \E n \in 1..MaxBuild : Install(b, n) \/ SendReceipt(b, n)
  \/ \E m \in net : Recv(m) \/ Lose(m)

(***************************************************************************)
(***************************************************************************)
(* Fairness. Only steps the code drives by itself are fair, and only the   *)
(* ones the two liveness properties need. Agent posts and retries, drop    *)
(* commits, pushes, phone fetches, installs and launches are not fair:     *)
(* neither property depends on them.                                       *)
(*  - WaiterTimeout (EveryWaiterEnds): the wait has a server-side timer    *)
(*    (`?timeout=S`) that always fires, whatever else happens. A wake on   *)
(*    open or supersede is not needed for liveness.                        *)
(*  - SendReceipt (EveryOpenReceipted): the app's backoff timer fires      *)
(*    while a receipt is pending (TreyShelf retries until a 2xx).          *)
(*  - ShelfRecvRcpt, per receipt (EveryOpenReceipted): the network         *)
(*    eventually delivers a receipt that is sent again, and the shelf      *)
(*    handles it. Losses (MaxLoss) and duplicates (MaxDups) are bounded,   *)
(*    so a retried receipt gets through and its ack comes back ("fair      *)
(*    network").                                                           *)
(***************************************************************************)
Fairness ==
  /\ \A h \in Hashes : WF_vars(WaiterTimeout(h))
  /\ \A b \in Bundles : \A n \in 1..MaxBuild : WF_vars(SendReceipt(b, n))
  /\ \A h \in Hashes : WF_vars(ShelfRecvRcpt(Msg("rcpt", h)))

Spec == Init /\ [][Next]_vars /\ Fairness

(* ------------------------------------------------------------ the rules *)

\* R1: a build is opened only by a receipt that names it.
OpenedOnlyByOwnReceipt == \A h \in Hashes : prog[h] = "opened" => h \in rcv

\* R2: at most one non-superseded build per bundle.
OneCurrentPerBundle == \A b \in Bundles : Cardinality(Live(b)) <= 1

\* R3: one build row per sha256.
OneBuildPerHash == \A h \in Hashes : rows[h] <= 1

\* R4: a push only for a committed build, and at most one per build.
PushOnlyForCommittedBuild == \A h \in Hashes : pushes[h] > 0 => rows[h] > 0
AtMostOnePushPerBuild == \A h \in Hashes : pushes[h] <= 1

\* R5: a duplicate receipt changes nothing.
ReceiptIdempotent == ~dupChanged

\* R6: progress never moves backwards (superseded is never cleared: no step sets sup to FALSE).
Monotone == ~regressed

\* R7: behind is installed # current, and installed is the newest receipted build.
\* The code computes behind as installed < current. The two agree here: every
\* receipt in the model names a stored build, and no stored build is above
\* current (current is the highest build number), so installed <= current.
BehindMeansInstalledNotCurrent ==
  \A b \in Bundles : behind[b] <=> (installed[b] # 0 /\ installed[b] # CurN(b))
NewestReceipt(b) == LET ns == {N(h) : h \in {x \in rcv : B(x) = b}}
                    IN IF ns = {} THEN 0 ELSE CHOOSE n \in ns : \A k \in ns : k <= n
InstalledIsNewestReceipt == \A b \in Bundles : installed[b] = NewestReceipt(b)

\* R8 (safety): opened only if opened; superseded if superseded first; timeout otherwise.
WaiterAnswersFirst == ~wrongAnswer

\* R10 (safety): the note is shown at most once per build.
NoteAtMostOnce == \A h \in Hashes : notes[h] <= 1

\* R8 (liveness): every waiter ends.
EveryWaiterEnds == \A h \in Hashes : (ag[h] = "waiting") ~> (ag[h] = "done")

\* R10 (liveness): every launched build's receipt reaches the shelf.
EveryOpenReceipted == \A h \in Hashes : (h \in launched) ~> (h \in rcv)

(* ------------------------------------------- reachability probes *)
\* Each must be violated in the design, or the design run is vacuous.
ProbeNeverOpened == \A h \in Hashes : prog[h] # "opened"
ProbeNeverSuperseded == \A h \in Hashes : ~sup[h]
ProbeNeverBehind == \A b \in Bundles : ~behind[b]

=============================================================================
