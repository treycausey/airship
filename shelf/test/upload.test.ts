// Upload limits and the streaming multipart reader: the IPA goes to disk as it arrives, the
// shelf refuses anything over its cap with 413, and leftovers from a crash are swept at start.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { memberSizes } from "../src/ipa.ts";
import { encodePng } from "../src/png.ts";
import { cleanup, drop, makeIpa, startTestShelf, type TestShelf } from "./helpers.ts";

const CAP = 200_000;
let shelf: TestShelf;

beforeAll(async () => {
  shelf = await startTestShelf({ env: { SHELF_MAX_IPA_BYTES: String(CAP) } });
});

afterAll(async () => {
  await shelf?.stop();
  cleanup(shelf.dataDir);
});

const incomingFiles = () => readdirSync(join(shelf.dataDir, "incoming"));

/** A multipart body for `ipa` plus text fields, as raw bytes. */
const multipart = (ipa: Uint8Array, fields: Record<string, string>, boundary: string): Uint8Array => {
  const enc = new TextEncoder();
  const head = Object.entries(fields)
    .map(([k, v]) => `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`)
    .join("");
  const fileHead = `--${boundary}\r\nContent-Disposition: form-data; name="ipa"; filename="app.ipa"\r\nContent-Type: application/octet-stream\r\n\r\n`;
  const tail = `\r\n--${boundary}--\r\n`;
  return Buffer.concat([enc.encode(head + fileHead), ipa, enc.encode(tail)]);
};

/** Streams `body` in `size`-byte chunks with no Content-Length (chunked transfer). */
const trickle = (body: Uint8Array, size: number): ReadableStream<Uint8Array> => {
  let at = 0;
  return new ReadableStream({
    pull(c) {
      if (at >= body.length) return c.close();
      c.enqueue(body.subarray(at, at + size));
      at += size;
    },
  });
};

/** Incompressible bytes, so the zipped IPA is really this big. */
const noise = (n: number): Uint8Array => {
  const out = new Uint8Array(n);
  for (let at = 0; at < n; at += 65536) crypto.getRandomValues(out.subarray(at, at + 65536));
  return out;
};
const bigIpa = (bundle: string) => makeIpa(bundle, "1", { extra: { "pad.bin": noise(CAP + 50_000) } });

const sha256 = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

describe("upload limit", () => {
  test("an IPA over the cap is 413 and leaves no temp file", async () => {
    const r = await drop(shelf.url, await bigIpa("com.test.big"));
    expect(r.status).toBe(413);
    expect(r.body.error).toContain("limit");
    expect(incomingFiles()).toEqual([]);
  });

  test("a chunked body with no Content-Length is cut off at the cap too", async () => {
    const ipa = readFileSync(await bigIpa("com.test.big-chunked"));
    const boundary = "b0undary";
    const res = await fetch(`${shelf.url}/api/builds`, {
      method: "POST",
      headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
      body: trickle(multipart(ipa, {}, boundary), 16 * 1024),
    });
    expect(res.status).toBe(413);
    await Bun.sleep(100);
    expect(incomingFiles()).toEqual([]);
  });
});

describe("streaming multipart", () => {
  test("a body split into 7-byte chunks stores the exact bytes and fields", async () => {
    const ipa = readFileSync(await makeIpa("com.test.trickle", "3", { padBytes: 20_000 }));
    const boundary = "----airship-test-7";
    const notes = "- Line one\r\n- Line “two” …";
    const res = await fetch(`${shelf.url}/api/builds`, {
      method: "POST",
      headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
      body: trickle(multipart(ipa, { notes, branch: "main" }, boundary), 7),
    });
    expect(res.status).toBe(201);
    const { build } = (await res.json()) as any;
    expect(build.sha256).toBe(sha256(ipa));
    expect(build.size).toBe(ipa.length);
    expect(build.notes).toBe("- Line one\n- Line “two” …");
    expect(build.branch).toBe("main");
    const stored = readFileSync(join(shelf.dataDir, "ipas", `${build.sha256}.ipa`));
    expect(sha256(stored)).toBe(sha256(ipa));
  });

  test("a body that ends before the closing boundary is 400 and leaves no temp file", async () => {
    const ipa = readFileSync(await makeIpa("com.test.cut", "1"));
    const body = multipart(ipa, {}, "cut");
    const res = await fetch(`${shelf.url}/api/builds`, {
      method: "POST",
      headers: { "content-type": "multipart/form-data; boundary=cut" },
      body: new Blob([Uint8Array.from(body.subarray(0, body.length - 200))]),
    });
    expect(res.status).toBe(400);
    expect(incomingFiles()).toEqual([]);
  });
});

describe("startup sweep", () => {
  test("a stale temp file in incoming/ is removed at start; a fresh one is left alone", async () => {
    const other = await startTestShelf();
    const dir = join(other.dataDir, "incoming");
    await other.stop();
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "stale.ipa"), "x");
    writeFileSync(join(dir, "fresh.ipa"), "y");
    const old = new Date(Date.now() - 2 * 60 * 60_000);
    utimesSync(join(dir, "stale.ipa"), old, old);
    const again = await startTestShelf({ dataDir: other.dataDir });
    try {
      expect(existsSync(join(dir, "stale.ipa"))).toBe(false);
      expect(existsSync(join(dir, "fresh.ipa"))).toBe(true);
    } finally {
      await again.stop();
      cleanup(other.dataDir);
    }
  });
});

describe("icon extraction limits", () => {
  test("unzip -l sizes parse, names with spaces included", async () => {
    const ipa = await makeIpa("com.test.sizes", "1", { extra: { "My Icon.png": new Uint8Array(1234) } });
    const listing = Bun.spawnSync(["/usr/bin/unzip", "-l", ipa]).stdout.toString();
    const sizes = memberSizes(listing);
    expect(sizes.get("Payload/Demo.app/My Icon.png")).toBe(1234);
    expect(sizes.has("Payload/Demo.app/Info.plist")).toBe(true);
  });

  test("a root PNG over 10 MB is never extracted; the normal icon still is", async () => {
    // A valid PNG header claiming 1024 px, padded past the 10 MB per-member cap: if it were
    // extracted it would win as the largest icon.
    const huge = new Uint8Array(11 * 1024 ** 2);
    huge.set(encodePng(1024, 1, new Uint8Array(1024 * 3)));
    // Its own shelf: the zeros compress well, but keep clear of the capped shelf above.
    const roomy = await startTestShelf();
    try {
      const ok = await drop(
        roomy.url,
        await makeIpa("com.test.hugeicon", "1", { extra: { "AppIcon1024x1024.png": huge } }),
      );
      expect(ok.status).toBe(201);
      expect(ok.body.build.hasIcon).toBe(true);
      const png = Buffer.from(await (await fetch(`${roomy.url}/b/${ok.body.build.id}/icon.png`)).arrayBuffer());
      expect(png.readUInt32BE(16)).toBe(120); // IHDR width: the normal 120 px icon, not the 1024 px one
    } finally {
      await roomy.stop();
      cleanup(roomy.dataDir);
    }
  });
});
