// R4: one push per build, after the commit; definite failures retried, ambiguous ones never.
// Each test runs its own shelf process against its own fake Pushover.
import { afterEach, expect, test } from "bun:test";
import {
  cleanup,
  drop,
  eventually,
  type FakePush,
  fakePushover,
  getBuild,
  makeIpa,
  readDb,
  restartOn,
  startTestShelf,
  type TestShelf,
} from "./helpers.ts";

const live: { shelves: TestShelf[]; pushes: FakePush[]; dirs: string[] } = { shelves: [], pushes: [], dirs: [] };

afterEach(async () => {
  for (const s of live.shelves) await s.stop();
  for (const p of live.pushes) p.stop();
  cleanup(...live.dirs);
  live.shelves = [];
  live.pushes = [];
  live.dirs = [];
});

const setup = async (replies: FakePush["replies"], env: Record<string, string> = {}) => {
  const push = fakePushover(replies);
  const shelf = await startTestShelf({ push, env });
  live.pushes.push(push);
  live.shelves.push(shelf);
  live.dirs.push(shelf.dataDir);
  return { push, shelf, base: shelf.url };
};

const outbox = (dataDir: string, id: number) =>
  readDb(dataDir, (db) =>
    db.query<{ state: string; tries: number }, [number]>("SELECT state, tries FROM outbox WHERE build_id = ?").get(id),
  );

test("one push after the commit, carrying the message, the page anchor and collapse = bundle id", async () => {
  const { push, base } = await setup(["ok"]);
  const d = await drop(base, await makeIpa("com.test.push", "41", { name: "Pushy", version: "2.3.1" }));
  await eventually(async () => (await getBuild(base, d.body.build.id)).push === "sent", 8000, "sent");
  await Bun.sleep(150);
  expect(push.received).toHaveLength(1);
  const msg = push.received[0]!;
  expect(msg.message).toBe("Pushy 2.3.1 (41) is on the shelf");
  expect(msg.url).toBe("https://shelf.example.ts.net:4194/#com.test.push");
  expect(msg.collapse).toBe("com.test.push");
  expect(msg.priority).toBe("0");
  expect(msg.token).toBe("tok-test");
});

test("a 500 is a definite failure: retried once, then sent; never twice after success", async () => {
  const { push, shelf, base } = await setup(["500", "ok"]);
  const d = await drop(base, await makeIpa("com.test.push500", "1"));
  await eventually(async () => (await getBuild(base, d.body.build.id)).push === "sent", 8000, "sent");
  await Bun.sleep(180); // longer than SHELF_PUSH_RETRY_MS
  expect(push.received).toHaveLength(2);
  expect(outbox(shelf.dataDir, d.body.build.id)).toEqual({ state: "sent", tries: 2 });
});

test("two definite failures with SHELF_PUSH_TRIES=2: dead, and the build state is untouched", async () => {
  const { push, shelf, base } = await setup(["500"]);
  const d = await drop(base, await makeIpa("com.test.pushdead", "1"));
  await eventually(async () => (await getBuild(base, d.body.build.id)).push === "dead", 8000, "dead");
  await Bun.sleep(150);
  expect(push.received).toHaveLength(2);
  const b = await getBuild(base, d.body.build.id);
  expect(b.progress).toBe("ready");
  expect(b.current).toBe(true);
  expect(outbox(shelf.dataDir, d.body.build.id)?.tries).toBe(2);
});

test("a connection refused before sending is definite and retried", async () => {
  const shelf = await startTestShelf({ env: { PUSHOVER_BASE_URL: "http://127.0.0.1:9" } });
  live.shelves.push(shelf);
  live.dirs.push(shelf.dataDir);
  const d = await drop(shelf.url, await makeIpa("com.test.refused", "1"));
  await eventually(async () => (await getBuild(shelf.url, d.body.build.id)).push === "dead", 8000, "dead");
  expect(outbox(shelf.dataDir, d.body.build.id)?.tries).toBe(2);
});

test("no push keys at all: skipped with reason `no keys`, never dead", async () => {
  const shelf = await startTestShelf({ env: { PUSHOVER_TOKEN: "", PUSHOVER_USER: "" } });
  live.shelves.push(shelf);
  live.dirs.push(shelf.dataDir);
  const d = await drop(shelf.url, await makeIpa("com.test.nokeys", "1"));
  await eventually(async () => (await getBuild(shelf.url, d.body.build.id)).push === "skipped", 8000, "skipped");
  const b = await getBuild(shelf.url, d.body.build.id);
  expect(b.pushReason).toBe("no keys");
  expect(b.progress).toBe("ready");
});

test("a timeout is unknown and never resent", async () => {
  const { push, base } = await setup(["hang"]);
  const d = await drop(base, await makeIpa("com.test.timeout", "1"));
  await eventually(async () => (await getBuild(base, d.body.build.id)).push === "unknown", 8000, "unknown");
  await Bun.sleep(200);
  expect(push.received).toHaveLength(1);
});

test("a 502 is unknown and never resent", async () => {
  const { push, base } = await setup(["502", "ok"]);
  const d = await drop(base, await makeIpa("com.test.502", "1"));
  await eventually(async () => (await getBuild(base, d.body.build.id)).push === "unknown", 8000, "unknown");
  await Bun.sleep(180);
  expect(push.received).toHaveLength(1);
});

test("killed with a row in sending: after the restart it is unknown and not resent", async () => {
  // The fake never answers and the push timeout is long, so the row stays `sending`.
  const { push, shelf, base } = await setup(["hang"], { SHELF_PUSH_TIMEOUT_MS: "60000" });
  const d = await drop(base, await makeIpa("com.test.crash", "1"));
  const id = d.body.build.id;
  await eventually(() => push.received.length === 1, 8000, "send started");
  expect(outbox(shelf.dataDir, id)?.state).toBe("sending");
  process.kill(-shelf.pid, "SIGKILL"); // no cleanup runs: a crash between send and record
  await eventually(() => {
    try {
      process.kill(shelf.pid, 0);
      return false;
    } catch {
      return true;
    }
  }, 5000, "shelf dead");
  push.replies = ["ok"];
  const again = await restartOn(shelf, push);
  live.shelves.push(again);
  expect(outbox(shelf.dataDir, id)?.state).toBe("unknown");
  await Bun.sleep(200);
  expect(push.received).toHaveLength(1);
  expect((await getBuild(again.url, id)).push).toBe("unknown");
});

test("build 1's push still pending when build 2 commits: build 1 skipped, build 2 sent", async () => {
  const { push, base } = await setup(["ok"], { SHELF_PUSH_DELAY_MS: "400" });
  const one = await drop(base, await makeIpa("com.test.skip", "1"));
  const two = await drop(base, await makeIpa("com.test.skip", "2"));
  await eventually(async () => (await getBuild(base, two.body.build.id)).push === "sent", 10_000, "sent");
  expect((await getBuild(base, one.body.build.id)).push).toBe("skipped");
  expect(push.received.map((r) => r.message)).toEqual(["Demo 1.0 (2) is on the shelf"]);
});
