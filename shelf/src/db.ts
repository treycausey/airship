// The shelf's SQLite state and every write to it. Each transition has one function here, and
// each runs in one BEGIN IMMEDIATE transaction, so two shelf processes on the same file (or a
// drop racing a receipt) serialise. docs/2026-12-03-shelf-proof-plan.md names the rules.
import type { Database } from "bun:sqlite";
import { migrate, openDb } from "@treycausey/kit/sqlite";
import { compareBuilds, maxBuild, parseBuild, STAMP_HINT } from "./version.ts";

export type Progress = "ready" | "downloading" | "downloaded" | "opened";
export type Outcome = "opened" | "superseded";
export type PushState = "pending" | "sending" | "sent" | "unknown" | "dead" | "skipped";

export type BuildRow = {
  id: number;
  bundle_id: string;
  build_number: string;
  version: string;
  name: string;
  sha256: string;
  size: number;
  repo: string | null;
  branch: string | null;
  commit_sha: string | null;
  notes: string | null;
  has_icon: number;
  progress: Progress;
  superseded: number;
  outcome: Outcome | null;
  covered_bytes: number;
  created_at: string;
  opened_at: string | null;
  superseded_at: string | null;
  downloaded_at: string | null;
};

export type OutboxRow = {
  build_id: number;
  state: PushState;
  tries: number;
  next_at: number;
  last_error: string | null;
  updated_at: string;
};

const STEPS = [
  {
    id: "0001-shelf",
    up: `
CREATE TABLE builds (
  id INTEGER PRIMARY KEY,
  bundle_id TEXT NOT NULL,
  build_number TEXT NOT NULL,
  version TEXT NOT NULL,
  name TEXT NOT NULL,
  sha256 TEXT NOT NULL UNIQUE,
  size INTEGER NOT NULL,
  repo TEXT,
  branch TEXT,
  commit_sha TEXT,
  notes TEXT,
  has_icon INTEGER NOT NULL DEFAULT 0,
  progress TEXT NOT NULL DEFAULT 'ready'
    CHECK (progress IN ('ready', 'downloading', 'downloaded', 'opened')),
  superseded INTEGER NOT NULL DEFAULT 0 CHECK (superseded IN (0, 1)),
  -- R8: which of opened/superseded happened first, set once in the writing transaction.
  outcome TEXT CHECK (outcome IN ('opened', 'superseded')),
  covered_bytes INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  opened_at TEXT,
  superseded_at TEXT,
  downloaded_at TEXT,
  UNIQUE (bundle_id, build_number)
);
-- R2: the database refuses a second current build for a bundle even if the code is wrong.
CREATE UNIQUE INDEX builds_one_current ON builds (bundle_id) WHERE superseded = 0;

CREATE TABLE download_spans (
  build_id INTEGER NOT NULL REFERENCES builds (id),
  start INTEGER NOT NULL,
  end_excl INTEGER NOT NULL
);
CREATE INDEX download_spans_build ON download_spans (build_id);

CREATE TABLE receipts (
  id INTEGER PRIMARY KEY,
  bundle_id TEXT NOT NULL,
  build_number TEXT NOT NULL,
  version TEXT,
  device TEXT NOT NULL,
  device_name TEXT,
  build_id INTEGER REFERENCES builds (id),
  received_at TEXT NOT NULL,
  UNIQUE (bundle_id, build_number, device)
);

CREATE TABLE outbox (
  build_id INTEGER PRIMARY KEY REFERENCES builds (id),
  state TEXT NOT NULL CHECK (state IN ('pending', 'sending', 'sent', 'unknown', 'dead', 'skipped')),
  tries INTEGER NOT NULL DEFAULT 0,
  next_at INTEGER NOT NULL,
  last_error TEXT,
  updated_at TEXT NOT NULL
);
`,
  },
];

export const openShelfDb = (path: string): Database => {
  const db = openDb(path);
  migrate(db, STEPS);
  return db;
};

const now = (): string => new Date().toISOString();

const getBuild = (db: Database, id: number): BuildRow | null =>
  db.query<BuildRow, [number]>("SELECT * FROM builds WHERE id = ?").get(id);

export const buildById = getBuild;

export const buildBySha = (db: Database, sha: string): BuildRow | null =>
  db.query<BuildRow, [string]>("SELECT * FROM builds WHERE sha256 = ?").get(sha);

export const currentBuild = (db: Database, bundle: string): BuildRow | null =>
  db
    .query<BuildRow, [string]>("SELECT * FROM builds WHERE bundle_id = ? AND superseded = 0")
    .get(bundle);

// --------------------------------------------------------------------------- drop

export type DropInput = {
  bundleId: string;
  build: string;
  version: string;
  name: string;
  sha256: string;
  size: number;
  repo: string | null;
  branch: string | null;
  commit: string | null;
  notes: string | null;
  hasIcon: boolean;
};

export type DropResult =
  | { kind: "created"; build: BuildRow; supersededId: number | null }
  | { kind: "existing"; build: BuildRow }
  | { kind: "refused"; status: 400 | 409; error: string };

/**
 * R2/R3/R4: store a dropped build. In one IMMEDIATE transaction: return the existing row for a
 * known sha256 (R3); refuse a stored (bundle, build) with other bytes (409) or a non-numeric
 * build (400); insert the row; supersede the previous current build, or store this one already
 * superseded when it is older (R2, late older drop); queue its push (R4), and skip a push of
 * the build it supersedes that has not gone out yet.
 */
export const dropBuild = (db: Database, input: DropInput, pushDelayMs: number): DropResult =>
  db
    .transaction((): DropResult => {
      const known = buildBySha(db, input.sha256);
      if (known) return { kind: "existing", build: known };
      if (!parseBuild(input.build)) {
        return {
          kind: "refused",
          status: 400,
          error: `CFBundleVersion ${JSON.stringify(input.build)} is not a dotted-integer build number; ${STAMP_HINT}`,
        };
      }
      const same = db
        .query<BuildRow, [string]>("SELECT * FROM builds WHERE bundle_id = ?")
        .all(input.bundleId)
        .find((b) => parseBuild(b.build_number) && compareBuilds(b.build_number, input.build) === 0);
      if (same) {
        return {
          kind: "refused",
          status: 409,
          error: `${input.bundleId} build ${same.build_number} is already on the shelf with different bytes; bump the build number (${STAMP_HINT})`,
        };
      }
      const cur = currentBuild(db, input.bundleId);
      const older = cur !== null && compareBuilds(cur.build_number, input.build) > 0;
      const at = now();
      if (cur && !older) {
        db.query(
          `UPDATE builds SET superseded = 1, superseded_at = ?, outcome = COALESCE(outcome, 'superseded')
           WHERE id = ?`,
        ).run(at, cur.id);
        db.query(
          "UPDATE outbox SET state = 'skipped', updated_at = ? WHERE build_id = ? AND state = 'pending'",
        ).run(at, cur.id);
      }
      const row = db
        .query<{ id: number }, (string | number | null)[]>(
          `INSERT INTO builds (bundle_id, build_number, version, name, sha256, size, repo, branch,
             commit_sha, notes, has_icon, superseded, outcome, superseded_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
        )
        .get(
          input.bundleId,
          input.build,
          input.version,
          input.name,
          input.sha256,
          input.size,
          input.repo,
          input.branch,
          input.commit,
          input.notes,
          input.hasIcon ? 1 : 0,
          older ? 1 : 0,
          older ? "superseded" : null,
          older ? at : null,
          at,
        )!;
      // A receipt that named this exact build number before the drop (the app launched from an
      // Xcode install, or the receipt raced the drop) belongs to this row: R1 matches on
      // (bundle, build number), and R3 plus the 409 above make that one-to-one with the bytes.
      // Link it and open the row here, in the drop's own transaction, so a waiter answers
      // `opened` at once and the phone gets no push for a build it is already running.
      const early =
        db
          .query("UPDATE receipts SET build_id = ? WHERE bundle_id = ? AND build_number = ? AND build_id IS NULL")
          .run(row.id, input.bundleId, input.build).changes > 0;
      if (early) openBuild(db, row.id, at);
      if (!older) {
        db.query(
          "INSERT INTO outbox (build_id, state, tries, next_at, updated_at) VALUES (?, ?, 0, ?, ?)",
        ).run(row.id, early ? "skipped" : "pending", Date.now() + pushDelayMs, at);
      }
      return { kind: "created", build: getBuild(db, row.id)!, supersededId: cur && !older ? cur.id : null };
    })
    .immediate();

// --------------------------------------------------------------------------- progress

/** R6: progress only moves forward. `opened` also claims the outcome if nothing did first. */
const openBuild = (db: Database, id: number, at: string): void => {
  db.query(
    `UPDATE builds SET progress = 'opened', opened_at = COALESCE(opened_at, ?),
       outcome = COALESCE(outcome, 'opened')
     WHERE id = ? AND progress <> 'opened'`,
  ).run(at, id);
};

/** R9: the first IPA response to another tailnet peer. */
export const markDownloading = (db: Database, id: number): boolean =>
  db
    .transaction(
      () =>
        db.query("UPDATE builds SET progress = 'downloading' WHERE id = ? AND progress = 'ready'").run(id)
          .changes > 0,
    )
    .immediate();

/** Merged length of half-open spans. */
const coveredLength = (spans: { start: number; end_excl: number }[]): number => {
  const sorted = [...spans].sort((a, b) => a.start - b.start);
  let total = 0;
  let runStart = 0;
  let runEnd = -1;
  for (const s of sorted) {
    if (s.start > runEnd) {
      if (runEnd > runStart) total += runEnd - runStart;
      runStart = s.start;
      runEnd = s.end_excl;
    } else if (s.end_excl > runEnd) {
      runEnd = s.end_excl;
    }
  }
  if (runEnd > runStart) total += runEnd - runStart;
  return total;
};

/**
 * R9: bytes [start, endExcl) reached a remote peer. Updates the covered byte count, and moves
 * the build to `downloaded` once the spans cover the whole file (never backwards, R6).
 */
export const addDownloadSpan = (
  db: Database,
  id: number,
  start: number,
  endExcl: number,
): { covered: number; size: number; downloaded: boolean } =>
  db
    .transaction(() => {
      const b = getBuild(db, id);
      if (!b || endExcl <= start) return { covered: b?.covered_bytes ?? 0, size: b?.size ?? 0, downloaded: false };
      db.query("INSERT INTO download_spans (build_id, start, end_excl) VALUES (?, ?, ?)").run(
        id,
        start,
        endExcl,
      );
      const spans = db
        .query<{ start: number; end_excl: number }, [number]>(
          "SELECT start, end_excl FROM download_spans WHERE build_id = ?",
        )
        .all(id);
      const covered = Math.min(coveredLength(spans), b.size);
      db.query("UPDATE builds SET covered_bytes = ? WHERE id = ?").run(covered, id);
      let downloaded = false;
      if (covered >= b.size) {
        downloaded =
          db
            .query(
              `UPDATE builds SET progress = 'downloaded', downloaded_at = ?
               WHERE id = ? AND progress IN ('ready', 'downloading')`,
            )
            .run(now(), id).changes > 0;
      }
      return { covered, size: b.size, downloaded };
    })
    .immediate();

// --------------------------------------------------------------------------- receipts

export type ReceiptInput = {
  bundle: string;
  build: string;
  version: string | null;
  device: string;
  deviceName: string | null;
};

export type ReceiptResult = { known: boolean; duplicate: boolean; build: BuildRow | null };

/**
 * R1/R5/R7: the app reports a launch of (bundle, build). Only the build with exactly that
 * (bundle, build number) is opened (R1). A duplicate (same bundle, build, device) changes
 * nothing (R5). A build the shelf never stored is still recorded, so it counts towards
 * installed (R7), and answered 202.
 */
export const recordReceipt = (db: Database, r: ReceiptInput): ReceiptResult =>
  db
    .transaction((): ReceiptResult => {
      const b = db
        .query<BuildRow, [string, string]>(
          "SELECT * FROM builds WHERE bundle_id = ? AND build_number = ?",
        )
        .get(r.bundle, r.build);
      const at = now();
      const inserted =
        db
          .query(
            `INSERT OR IGNORE INTO receipts (bundle_id, build_number, version, device, device_name, build_id, received_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(r.bundle, r.build, r.version, r.device, r.deviceName, b?.id ?? null, at).changes > 0;
      if (inserted && b) openBuild(db, b.id, at);
      return { known: b !== null, duplicate: !inserted, build: b ? getBuild(db, b.id) : null };
    })
    .immediate();

/** R7: the highest build number any receipt has named for each bundle (not the last to arrive). */
export const installedByBundle = (db: Database): Map<string, string> => {
  const rows = db
    .query<{ bundle_id: string; build_number: string }, []>(
      "SELECT DISTINCT bundle_id, build_number FROM receipts",
    )
    .all();
  const by = new Map<string, string[]>();
  for (const r of rows) by.set(r.bundle_id, [...(by.get(r.bundle_id) ?? []), r.build_number]);
  const out = new Map<string, string>();
  for (const [bundle, builds] of by) {
    const best = maxBuild(builds);
    if (best) out.set(bundle, best);
  }
  return out;
};

/** R7: behind when installed < current; unknown (false) with no receipt. Derived, never stored. */
export const isBehind = (installed: string | undefined, current: BuildRow): boolean =>
  installed !== undefined && compareBuilds(installed, current.build_number) < 0;

// --------------------------------------------------------------------------- outbox

/** R4: a row left `sending` by a crash may have been delivered, so it is never resent. */
export const recoverSending = (db: Database): number =>
  db
    .transaction(
      () =>
        db
          .query(
            "UPDATE outbox SET state = 'unknown', last_error = 'shelf restarted mid-send', updated_at = ? WHERE state = 'sending'",
          )
          .run(now()).changes,
    )
    .immediate();

export type Claim =
  | { kind: "send"; build: BuildRow; tries: number }
  | { kind: "skipped"; buildId: number }
  | { kind: "none"; nextAt: number | null };

/**
 * R4: take the next due push. A build superseded since it was queued is settled `skipped`;
 * otherwise the row is committed `sending` (tries + 1) before the caller sends anything.
 */
export const claimPush = (db: Database, nowMs = Date.now()): Claim =>
  db
    .transaction((): Claim => {
      const row = db
        .query<OutboxRow & { superseded: number }, [number]>(
          `SELECT o.*, b.superseded FROM outbox o JOIN builds b ON b.id = o.build_id
           WHERE o.state = 'pending' AND o.next_at <= ? ORDER BY o.next_at LIMIT 1`,
        )
        .get(nowMs);
      if (!row) {
        const next = db
          .query<{ t: number | null }, []>("SELECT MIN(next_at) AS t FROM outbox WHERE state = 'pending'")
          .get();
        return { kind: "none", nextAt: next?.t ?? null };
      }
      if (row.superseded) {
        db.query("UPDATE outbox SET state = 'skipped', updated_at = ? WHERE build_id = ?").run(
          now(),
          row.build_id,
        );
        return { kind: "skipped", buildId: row.build_id };
      }
      db.query("UPDATE outbox SET state = 'sending', tries = tries + 1, updated_at = ? WHERE build_id = ?").run(
        now(),
        row.build_id,
      );
      return { kind: "send", build: getBuild(db, row.build_id)!, tries: row.tries + 1 };
    })
    .immediate();

/** `last_error` of a push settled `skipped` because the shelf has no push keys. */
export const PUSH_OFF_REASON = "no keys";

export type PushOutcome =
  | { kind: "sent" }
  | { kind: "off" }
  | { kind: "definite"; error: string }
  | { kind: "ambiguous"; error: string }
  | { kind: "fatal"; error: string };

/**
 * R4: record what happened to a send. Sent is final. A definite failure is retried after
 * `retryMs` until `maxTries`, then `dead`. A timeout, lost reply or 502/504 is `unknown` and
 * never retried. With no push keys at all nothing was sent and nothing is wrong: `skipped`,
 * with `last_error` = PUSH_OFF_REASON. Any other configuration error is `dead` at once.
 */
export const settlePush = (
  db: Database,
  buildId: number,
  tries: number,
  outcome: PushOutcome,
  maxTries: number,
  retryMs: number,
): PushState =>
  db
    .transaction((): PushState => {
      const state: PushState =
        outcome.kind === "sent"
          ? "sent"
          : outcome.kind === "off"
            ? "skipped"
            : outcome.kind === "definite"
            ? tries < maxTries
              ? "pending"
              : "dead"
            : outcome.kind === "ambiguous"
              ? "unknown"
              : "dead";
      db.query(
        `UPDATE outbox SET state = ?, next_at = ?, last_error = ?, updated_at = ?
         WHERE build_id = ? AND state = 'sending'`,
      ).run(
        state,
        Date.now() + (state === "pending" ? retryMs : 0),
        outcome.kind === "sent" ? null : outcome.kind === "off" ? PUSH_OFF_REASON : outcome.error.slice(0, 500),
        now(),
        buildId,
      );
      return state;
    })
    .immediate();

export const outboxRow = (db: Database, buildId: number): OutboxRow | null =>
  db.query<OutboxRow, [number]>("SELECT * FROM outbox WHERE build_id = ?").get(buildId);

// --------------------------------------------------------------------------- reads

export const allBuilds = (db: Database, bundle?: string): BuildRow[] =>
  bundle
    ? db
        .query<BuildRow, [string]>("SELECT * FROM builds WHERE bundle_id = ? ORDER BY created_at DESC, id DESC")
        .all(bundle)
    : db.query<BuildRow, []>("SELECT * FROM builds ORDER BY created_at DESC, id DESC").all();

/** The build a receipt or the app's note request names. */
export const buildByNumber = (db: Database, bundle: string, build: string): BuildRow | null =>
  db
    .query<BuildRow, [string, string]>("SELECT * FROM builds WHERE bundle_id = ? AND build_number = ?")
    .get(bundle, build);
