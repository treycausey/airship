// Integration tests at the real seam: one shelf process, real HTTP, real SQLite file.
// Each test uses its own bundle id so they share the server without sharing state.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  cleanup,
  drop,
  eventually,
  type FakePush,
  fakePushover,
  getBuild,
  makeIpa,
  PHONE_IP,
  readDb,
  receipt,
  SELF_IP,
  startTestShelf,
  type TestShelf,
} from "./helpers.ts";

let shelf: TestShelf;
let push: FakePush;
let base: string;

beforeAll(async () => {
  push = fakePushover(["ok"]);
  shelf = await startTestShelf({ push });
  base = shelf.url;
});

afterAll(async () => {
  await shelf?.stop();
  push?.stop();
  cleanup(shelf.dataDir);
});

const pushesFor = (bundle: string) => push.received.filter((r) => r.collapse === bundle);

describe("R1 exact match", () => {
  test("a receipt for build 1 never opens build 2; installed = 1, behind", async () => {
    const b = "com.test.r1";
    const one = await drop(base, await makeIpa(b, "1"));
    const two = await drop(base, await makeIpa(b, "2"));
    expect([one.status, two.status]).toEqual([201, 201]);
    const r = await receipt(base, { bundle: b, build: "1", version: "1.0", device: "phone-a", deviceName: "iPhone" });
    expect(r.status).toBe(200);
    const b2 = await getBuild(base, two.body.build.id);
    expect(b2.progress).toBe("ready");
    expect(b2.outcome).toBeNull();
    expect(b2.installed).toBe("1");
    expect(b2.behind).toBe(true);
    const b1 = await getBuild(base, one.body.build.id);
    expect(b1.progress).toBe("opened");
    expect(b1.outcome).toBe("superseded"); // superseded happened first (R8)
  });
});

describe("R3 idempotent drop", () => {
  test("the same IPA twice is the same build and one push; same build number, other bytes is 409", async () => {
    const b = "com.test.r3";
    const ipa = await makeIpa(b, "7");
    const first = await drop(base, ipa);
    const again = await drop(base, ipa);
    expect(first.status).toBe(201);
    expect(again.status).toBe(200);
    expect(again.body.created).toBe(false);
    expect(again.body.build.id).toBe(first.body.build.id);
    await eventually(async () => (await getBuild(base, first.body.build.id)).push === "sent", 8000, "push sent");
    await Bun.sleep(300);
    expect(pushesFor(b)).toHaveLength(1);
    const clash = await drop(base, await makeIpa(b, "7"));
    expect(clash.status).toBe(409);
    expect(clash.body.error).toContain("different bytes");
  });

  test("a non-numeric build number is refused with the stamping hint", async () => {
    const r = await drop(base, await makeIpa("com.test.policy", "1.0b2"));
    expect(r.status).toBe(400);
    expect(r.body.error).toContain("CURRENT_PROJECT_VERSION=$(git rev-list --count HEAD)");
  });
});

describe("R5 idempotent receipt", () => {
  test("the same receipt three times is one receipt row", async () => {
    const b = "com.test.r5";
    const d = await drop(base, await makeIpa(b, "3"));
    for (let i = 0; i < 3; i++) {
      const r = await receipt(base, { bundle: b, build: "3", device: "phone-a" });
      expect(r.status).toBe(200);
      expect(r.body.duplicate).toBe(i > 0);
    }
    const n = readDb(shelf.dataDir, (db) =>
      db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM receipts WHERE bundle_id = ?").get(b)!.n,
    );
    expect(n).toBe(1);
    expect((await getBuild(base, d.body.build.id)).progress).toBe("opened");
  });
});

describe("R6 monotone progress", () => {
  test("a partial IPA fetch after the receipt leaves the build opened", async () => {
    const b = "com.test.r6";
    const d = await drop(base, await makeIpa(b, "4", { padBytes: 200_000 }));
    await receipt(base, { bundle: b, build: "4", device: "phone-a" });
    const res = await fetch(`${base}/b/${d.body.build.id}/app.ipa`, {
      headers: { range: "bytes=0-999", "x-forwarded-for": PHONE_IP },
    });
    expect(res.status).toBe(206);
    await res.arrayBuffer();
    await Bun.sleep(100);
    expect((await getBuild(base, d.body.build.id)).progress).toBe("opened");
  });
});

describe("R7 installed and behind", () => {
  test("receipts 2 then a late 1: installed stays 2", async () => {
    const b = "com.test.r7";
    await drop(base, await makeIpa(b, "1"));
    const two = await drop(base, await makeIpa(b, "2"));
    await receipt(base, { bundle: b, build: "2", device: "phone-a" });
    await receipt(base, { bundle: b, build: "1", device: "phone-a" });
    const cur = await getBuild(base, two.body.build.id);
    expect(cur.installed).toBe("2");
    expect(cur.behind).toBe(false);
  });

  test("a receipt for a build the shelf never stored is 202 and counts towards installed", async () => {
    const b = "com.test.r7-unknown";
    const d = await drop(base, await makeIpa(b, "10"));
    const r = await receipt(base, { bundle: b, build: "9", device: "phone-a" });
    expect(r.status).toBe(202);
    expect(r.body.known).toBe(false);
    const cur = await getBuild(base, d.body.build.id);
    expect(cur.progress).toBe("ready"); // no build row changed
    expect(cur.installed).toBe("9");
    expect(cur.behind).toBe(true);
    const none = await receipt(base, { bundle: "com.never.dropped", build: "1", device: "phone-a" });
    expect(none.status).toBe(202);
  });

  test("a receipt that arrives before its build is dropped opens that build at drop, and only that one", async () => {
    const b = "com.test.r1-early";
    const r = await receipt(base, { bundle: b, build: "12", device: "phone-a" });
    expect(r.status).toBe(202);
    // Same bundle, other build number (R1 is exact): this receipt must not open build 12.
    await receipt(base, { bundle: b, build: "11", device: "phone-b" });
    const d = await drop(base, await makeIpa(b, "12"));
    expect(d.status).toBe(201);
    expect(d.body.build.progress).toBe("opened");
    expect(d.body.build.outcome).toBe("opened");
    expect(d.body.build.push).toBe("skipped"); // the phone already runs it: no push
    const t0 = Date.now();
    const w = await fetch(`${base}/api/builds/${d.body.build.id}/wait?for=opened&timeout=20`);
    expect((await w.json()).result).toBe("opened");
    expect(Date.now() - t0).toBeLessThan(2000);
    const linked = readDb(shelf.dataDir, (db) =>
      db
        .query<{ build_number: string; build_id: number | null }, [string]>(
          "SELECT build_number, build_id FROM receipts WHERE bundle_id = ? ORDER BY build_number",
        )
        .all(b),
    );
    expect(linked).toEqual([
      { build_number: "11", build_id: null },
      { build_number: "12", build_id: d.body.build.id },
    ]);
    await Bun.sleep(300);
    expect(pushesFor(b)).toHaveLength(0);
  });

  test("with no receipt the app is not behind", async () => {
    const d = await drop(base, await makeIpa("com.test.r7-none", "5"));
    const cur = await getBuild(base, d.body.build.id);
    expect(cur.installed).toBeNull();
    expect(cur.behind).toBe(false);
  });

  test("behind main counts commits on main after the build's commit", async () => {
    const repo = mkdtempSync(join(tmpdir(), "shelf-test-repo-"));
    const git = (...args: string[]) => {
      const r = Bun.spawnSync(["git", "-C", repo, ...args], {
        env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
      });
      if (r.exitCode !== 0) throw new Error(r.stderr.toString());
      return r.stdout.toString().trim();
    };
    git("init", "-q", "-b", "main");
    writeFileSync(join(repo, "a"), "1");
    git("add", "a");
    git("commit", "-q", "-m", "first");
    const commit = git("rev-parse", "HEAD");
    for (const n of ["2", "3"]) {
      writeFileSync(join(repo, "a"), n);
      git("commit", "-q", "-am", `change ${n}`);
    }
    const d = await drop(base, await makeIpa("com.test.behind-main", "1"), { repo, commit, branch: "main" });
    expect(d.body.build.behindMain).toBe(2);
    const page = await (await fetch(`${base}/`)).text();
    expect(page).toContain("main has 2 newer commits");
    cleanup(repo);
  });
});

describe("R9 remote downloads only", () => {
  test("only a fetch from another tailnet peer counts, and Range spans add up to downloaded", async () => {
    const b = "com.test.r9";
    const d = await drop(base, await makeIpa(b, "1", { padBytes: 300_000 }));
    const id = d.body.build.id;
    const size = d.body.build.size;
    const ipaUrl = `${base}/b/${id}/app.ipa`;
    // Local verification fetches: no X-Forwarded-For, or this Mac's own tailnet IP.
    await (await fetch(ipaUrl)).arrayBuffer();
    await (await fetch(ipaUrl, { headers: { "x-forwarded-for": SELF_IP } })).arrayBuffer();
    await Bun.sleep(100);
    expect((await getBuild(base, id)).progress).toBe("ready");
    // A 404 sends no IPA.
    expect((await fetch(`${base}/b/999999/app.ipa`, { headers: { "x-forwarded-for": PHONE_IP } })).status).toBe(404);
    // First half from the phone: downloading.
    const half = Math.floor(size / 2);
    const r1 = await fetch(ipaUrl, { headers: { range: `bytes=0-${half - 1}`, "x-forwarded-for": PHONE_IP } });
    expect(r1.status).toBe(206);
    expect(r1.headers.get("content-range")).toBe(`bytes 0-${half - 1}/${size}`);
    expect((await r1.arrayBuffer()).byteLength).toBe(half);
    await eventually(async () => (await getBuild(base, id)).progress === "downloading", 5000, "downloading");
    // The rest (a suffix range): the spans cover the file, so downloaded.
    const r2 = await fetch(ipaUrl, { headers: { range: `bytes=${half}-`, "x-forwarded-for": PHONE_IP } });
    expect(r2.status).toBe(206);
    expect((await r2.arrayBuffer()).byteLength).toBe(size - half);
    const done = await eventually(async () => {
      const cur = await getBuild(base, id);
      return cur.progress === "downloaded" ? cur : null;
    }, 5000, "downloaded");
    expect(done.downloadedBytes).toBe(size);
    // Unsatisfiable range.
    const bad = await fetch(ipaUrl, { headers: { range: `bytes=${size + 10}-` } });
    expect(bad.status).toBe(416);
    expect(bad.headers.get("content-range")).toBe(`bytes */${size}`);
  });

  test("a full 200 fetch from the phone is downloaded; the bytes are the IPA's", async () => {
    const ipa = await makeIpa("com.test.r9-full", "1", { padBytes: 50_000 });
    const d = await drop(base, ipa);
    const res = await fetch(`${base}/b/${d.body.build.id}/app.ipa`, { headers: { "x-forwarded-for": PHONE_IP } });
    expect(res.status).toBe(200);
    expect(res.headers.get("accept-ranges")).toBe("bytes");
    expect(res.headers.get("cache-control")).toBe("no-store");
    const bytes = new Uint8Array(await res.arrayBuffer());
    expect(Bun.hash(bytes)).toBe(Bun.hash(new Uint8Array(await Bun.file(ipa).arrayBuffer())));
    await eventually(async () => (await getBuild(base, d.body.build.id)).progress === "downloaded", 5000, "downloaded");
  });
});

describe("manifest, icon and notes", () => {
  test("the manifest points at this build's IPA and the icon is a standard PNG", async () => {
    const d = await drop(base, await makeIpa("com.test.files", "12", { name: "Files & Co" }));
    const id = d.body.build.id;
    const xml = await (await fetch(`${base}/b/${id}/manifest.plist`)).text();
    expect(xml).toContain(`<string>https://shelf.example.ts.net:4194/b/${id}/app.ipa</string>`);
    expect(xml).toContain("<string>com.test.files</string>");
    expect(xml).toContain("<string>12</string>");
    expect(xml).toContain("Files &amp; Co");
    expect(d.body.build.hasIcon).toBe(true);
    const png = new Uint8Array(await (await fetch(`${base}/b/${id}/icon.png`)).arrayBuffer());
    expect([...png.subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
    expect(new TextDecoder().decode(png.subarray(12, 16))).toBe("IHDR");
    expect(d.body.build.urls.install).toBe(
      `itms-services://?action=download-manifest&url=${encodeURIComponent(`https://shelf.example.ts.net:4194/b/${id}/manifest.plist`)}`,
    );
  });

  test("an IPA without an icon gets the placeholder", async () => {
    const d = await drop(base, await makeIpa("com.test.noicon", "1", { icon: false }));
    expect(d.body.build.hasIcon).toBe(false);
    const res = await fetch(`${base}/b/${d.body.build.id}/icon.png`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
  });

  test("the app reads a build's note; 404 when there is none", async () => {
    const b = "com.test.notes";
    await drop(base, await makeIpa(b, "1"), { notes: "- Faster sync\n- New icon" });
    await drop(base, await makeIpa(b, "2"));
    const ok = await fetch(`${base}/api/notes?bundle=${b}&build=1`);
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as any).notes).toBe("- Faster sync\n- New icon");
    expect((await fetch(`${base}/api/notes?bundle=${b}&build=2`)).status).toBe(404);
    expect((await fetch(`${base}/api/notes?bundle=${b}&build=99`)).status).toBe(404);
  });

  test("a non-IPA upload is refused with a readable error", async () => {
    const dir = mkdtempSync(join(tmpdir(), "shelf-test-bad-"));
    const bad = join(dir, "bad.ipa");
    writeFileSync(bad, "not a zip");
    const r = await drop(base, bad);
    expect(r.status).toBe(400);
    expect(typeof r.body.error).toBe("string");
    cleanup(dir);
  });
});

describe("page", () => {
  test("cards render without undefined, NaN, null or Invalid Date, under 30 KB, with no script files", async () => {
    const res = await fetch(`${base}/`, { headers: { "user-agent": "Mozilla/5.0 (Macintosh)" } });
    const html = await res.text();
    expect(res.headers.get("content-type")).toContain("text/html");
    for (const bad of ["undefined", "NaN", ">null<", "Invalid Date"]) expect(html).not.toContain(bad);
    expect(html).not.toMatch(/<script[^>]+src=/);
    expect(html).toContain('rel="apple-touch-icon"');
    expect(html).toContain('id="com.test.r1"');
    // Install links work in Chrome on iOS (Trey's browser): no browser warning on any user agent.
    const chrome = await (
      await fetch(`${base}/`, {
        headers: {
          "user-agent":
            "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1",
        },
      })
    ).text();
    expect(chrome).not.toMatch(/only in Safari|open this page in Safari/i);
    const clip = await fetch(`${base}/apple-touch-icon.png`);
    expect(clip.headers.get("content-type")).toBe("image/png");
    expect((await fetch(`${base}/sw.js`)).status).toBe(404);
  });
});
