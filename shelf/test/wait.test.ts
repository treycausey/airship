// R8: a waiter answers by what happened first, read from the row when it answers.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { cleanup, drop, makeIpa, receipt, startTestShelf, type TestShelf } from "./helpers.ts";

let shelf: TestShelf;
let base: string;

beforeAll(async () => {
  shelf = await startTestShelf();
  base = shelf.url;
});

afterAll(async () => {
  await shelf?.stop();
  cleanup(shelf.dataDir);
});

const wait = async (id: number, timeout: number) => {
  const res = await fetch(`${base}/api/builds/${id}/wait?for=opened&timeout=${timeout}`);
  return { status: res.status, body: (await res.json()) as any };
};

test("nothing happens: the waiter answers timeout after its timeout", async () => {
  const d = await drop(base, await makeIpa("com.test.wait-timeout", "1"));
  const t0 = Date.now();
  const w = await wait(d.body.build.id, 1);
  expect(w.body.result).toBe("timeout");
  expect(Date.now() - t0).toBeGreaterThanOrEqual(900);
});

test("a receipt mid-wait answers opened", async () => {
  const d = await drop(base, await makeIpa("com.test.wait-open", "1"));
  const pending = wait(d.body.build.id, 10);
  await Bun.sleep(300);
  await receipt(base, { bundle: "com.test.wait-open", build: "1", device: "phone-a" });
  const w = await pending;
  expect(w.body.result).toBe("opened");
  expect(w.body.build.progress).toBe("opened");
});

test("a newer drop mid-wait answers superseded, and a later receipt does not change that", async () => {
  const bundle = "com.test.wait-sup";
  const d = await drop(base, await makeIpa(bundle, "1"));
  const pending = wait(d.body.build.id, 10);
  await Bun.sleep(300);
  await drop(base, await makeIpa(bundle, "2"));
  expect((await pending).body.result).toBe("superseded");
  await receipt(base, { bundle, build: "1", device: "phone-a" });
  // Superseded happened first; the outcome column keeps it.
  expect((await wait(d.body.build.id, 0)).body.result).toBe("superseded");
});

test("opened first, then superseded: the waiter still answers opened", async () => {
  const bundle = "com.test.wait-first";
  const d = await drop(base, await makeIpa(bundle, "1"));
  await receipt(base, { bundle, build: "1", device: "phone-a" });
  await drop(base, await makeIpa(bundle, "2"));
  expect((await wait(d.body.build.id, 0)).body.result).toBe("opened");
});

test("bad wait requests are refused", async () => {
  expect((await fetch(`${base}/api/builds/1/wait?for=downloaded`)).status).toBe(400);
  expect((await fetch(`${base}/api/builds/99999/wait?for=opened&timeout=0`)).status).toBe(404);
});
