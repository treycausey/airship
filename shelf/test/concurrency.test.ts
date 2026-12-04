// R2: one current build per bundle, with two real shelf processes writing the same database,
// a late older drop, and the partial unique index as the backstop.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import {
  cleanup,
  drop,
  type FakePush,
  fakePushover,
  getBuild,
  makeIpa,
  restartOn,
  startTestShelf,
  type TestShelf,
  eventually,
} from "./helpers.ts";

let a: TestShelf;
let b: TestShelf;
let push: FakePush;

beforeAll(async () => {
  push = fakePushover(["ok"]);
  a = await startTestShelf({ push });
  b = await restartOn(a, push); // a second process on the same data dir
});

afterAll(async () => {
  await a?.stop();
  await b?.stop();
  push?.stop();
  cleanup(a.dataDir);
});

test("two writer processes drop builds 5 and 6 at once: exactly one current, and it is 6", async () => {
  for (let round = 0; round < 4; round++) {
    const bundle = `com.test.race${round}`;
    const [five, six] = await Promise.all([makeIpa(bundle, "5"), makeIpa(bundle, "6")]);
    // Alternate which process gets which build, so both orders of commit happen.
    const [r5, r6] = await Promise.all(
      round % 2 === 0 ? [drop(a.url, five), drop(b.url, six)] : [drop(b.url, five), drop(a.url, six)],
    );
    expect([r5.status, r6.status]).toEqual([201, 201]);
    const builds = ((await (await fetch(`${a.url}/api/builds?bundle=${bundle}`)).json()) as any).builds;
    const current = builds.filter((x: any) => x.current);
    expect(current).toHaveLength(1);
    expect(current[0].build).toBe("6");
    expect(builds.find((x: any) => x.build === "5").superseded).toBe(true);
  }
});

test("the partial unique index refuses a hand-inserted second current build", async () => {
  const db = new Database(join(a.dataDir, "shelf.db"));
  try {
    expect(() =>
      db
        .query(
          `INSERT INTO builds (bundle_id, build_number, version, name, sha256, size, created_at)
           VALUES ('com.test.race0', '99', '1', 'x', 'deadbeef', 1, '2026-12-03T00:00:00Z')`,
        )
        .run(),
    ).toThrow(/UNIQUE/);
  } finally {
    db.close();
  }
});

test("a late older drop is stored superseded and gets no push", async () => {
  const bundle = "com.test.late";
  const two = await drop(a.url, await makeIpa(bundle, "2"));
  const one = await drop(a.url, await makeIpa(bundle, "1"));
  expect(one.status).toBe(201);
  expect(one.body.build.superseded).toBe(true);
  expect(one.body.build.outcome).toBe("superseded");
  expect(one.body.build.push).toBeNull();
  expect((await getBuild(a.url, two.body.build.id)).current).toBe(true);
  await eventually(async () => (await getBuild(a.url, two.body.build.id)).push === "sent", 8000, "sent");
  await Bun.sleep(300);
  expect(push.received.filter((r) => r.collapse === bundle).map((r) => r.message)).toEqual([
    "Demo 1.0 (2) is on the shelf",
  ]);
});
