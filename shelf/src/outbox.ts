// R4: one push per build, sent only after the build row commits. The worker claims a due row
// (committed `sending` first), sends through kit's notifier, then settles it. Definite failures
// are retried; a timeout, lost reply or 502/504 is `unknown` and never resent.
import type { Database } from "bun:sqlite";
import { createNotifier, isStoredWithoutDevices, type Notifier, NotifyError } from "@treycausey/kit/notify";
import type { Config } from "./config.ts";
import { type BuildRow, claimPush, type PushOutcome, recoverSending, settlePush } from "./db.ts";

/** How long the worker sleeps when nothing is due, so rows another process queued still go out. */
const IDLE_POLL_MS = 60_000;

const REFUSED = /ECONNREFUSED|ConnectionRefused|Unable to connect|ENOTFOUND|getaddrinfo|EHOSTUNREACH/i;

/** True when the error chain says the connection never opened, so nothing was sent. */
const refusedBeforeSend = (err: unknown): boolean => {
  for (let e: unknown = err, depth = 0; e && depth < 5; depth++) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === "string" && REFUSED.test(code)) return true;
    if (e instanceof Error && REFUSED.test(e.message)) return true;
    e = (e as { cause?: unknown }).cause;
  }
  return false;
};

/** Sorts a send failure into the outbox's outcomes (R4). */
export const classify = (err: unknown): PushOutcome => {
  const error = err instanceof Error ? err.message : String(err);
  if (isStoredWithoutDevices(err)) return { kind: "sent" };
  if (err instanceof NotifyError) {
    if (err.code === "notify_invalid") return { kind: "fatal", error };
    if (err.code === "notify_timeout") return { kind: "ambiguous", error };
    if (err.code === "notify_http") {
      return err.status === 502 || err.status === 504 || err.status === null
        ? { kind: "ambiguous", error }
        : { kind: "definite", error };
    }
    if (err.code === "notify_network") {
      return refusedBeforeSend(err) ? { kind: "definite", error } : { kind: "ambiguous", error };
    }
  }
  return { kind: "ambiguous", error };
};

export const pushMessage = (b: BuildRow, publicUrl: string) => ({
  message: `${b.name} ${b.version} (${b.build_number}) is on the shelf`,
  url: `${publicUrl}/#${encodeURIComponent(b.bundle_id)}`,
  urlTitle: "Open the shelf",
  // Squillo replaces the lock-screen row of an older build's push with this one.
  collapse: b.bundle_id,
  // Priority 0: Squillo holds priority <= 0 overnight for the morning brief, which suits builds.
  priority: 0 as const,
});

export type Outbox = { kick: () => void; stop: () => void; idle: () => Promise<void> };

export const startOutbox = (
  db: Database,
  cfg: Config,
  onSettled: (buildId: number) => void,
  notifier: Notifier | null = null,
): Outbox => {
  const recovered = recoverSending(db);
  if (recovered > 0) console.warn(`shelf: ${recovered} push(es) were mid-send at the last stop; marked unknown, not resent`);
  let push: Notifier | null = notifier;
  let pushError: string | null = null;
  // No keys at all is a setting, not a fault: such pushes settle `skipped` (reason "no keys").
  const pushOff = !notifier && !cfg.pushoverToken && !cfg.pushoverUser;
  if (!push && !pushOff) {
    try {
      push = createNotifier({
        token: cfg.pushoverToken,
        user: cfg.pushoverUser,
        baseUrl: cfg.pushoverBaseUrl,
        timeoutMs: cfg.pushTimeoutMs,
      });
    } catch (err) {
      pushError = err instanceof Error ? err.message : String(err);
    }
  }

  let timer: ReturnType<typeof setTimeout> | null = null;
  let running: Promise<void> | null = null;
  let stopped = false;

  const schedule = (ms: number) => {
    if (stopped) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(run, Math.max(0, Math.min(ms, IDLE_POLL_MS)));
  };

  const loop = async () => {
    while (!stopped) {
      const claim = claimPush(db);
      if (claim.kind === "none") {
        schedule(claim.nextAt === null ? IDLE_POLL_MS : claim.nextAt - Date.now());
        return;
      }
      if (claim.kind === "skipped") {
        onSettled(claim.buildId);
        continue;
      }
      let outcome: PushOutcome;
      if (pushOff) {
        outcome = { kind: "off" };
      } else if (!push) {
        outcome = { kind: "fatal", error: `push is not configured: ${pushError}` };
      } else {
        try {
          await push.send(pushMessage(claim.build, cfg.publicUrl));
          outcome = { kind: "sent" };
        } catch (err) {
          outcome = classify(err);
        }
      }
      const state = settlePush(db, claim.build.id, claim.tries, outcome, cfg.pushTries, cfg.pushRetryMs);
      if (outcome.kind !== "sent" && outcome.kind !== "off") {
        console.warn(`shelf: push for build ${claim.build.id} ${state}: ${outcome.error}`);
      }
      onSettled(claim.build.id);
    }
  };

  function run() {
    timer = null;
    if (running || stopped) return;
    running = loop()
      .catch((err) => {
        console.error("shelf: outbox loop failed", err);
        schedule(5_000);
      })
      .finally(() => {
        running = null;
      });
  }

  schedule(0);
  return {
    kick: () => schedule(0),
    stop: () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    },
    idle: async () => {
      await running;
    },
  };
};
