// A cancelled or failed download must not leave the card stuck on "Installing…" with no
// button: after SHELF_STALL_MS with no IPA bytes delivered it reads "Download stopped at N%"
// and the Install button is back. Decided on read; nothing new is stored.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { connect } from "node:net";
import { cleanup, drop, eventually, makeIpa, PHONE_IP, startTestShelf, type TestShelf } from "./helpers.ts";

let shelf: TestShelf;

beforeAll(async () => {
  shelf = await startTestShelf({ env: { SHELF_STALL_MS: "600" } });
});

afterAll(async () => {
  await shelf?.stop();
  cleanup(shelf.dataDir);
});

const cardHtml = async (bundle: string) => {
  const html = await (await fetch(`${shelf.url}/?fragment=1`)).text();
  return new RegExp(`<article class="app s-[a-z]+" id="${bundle.replace(/\./g, "\\.")}"[\\s\\S]*?</article>`).exec(html)?.[0] ?? "";
};

test("a download aborted mid-stream reads 'stopped' with the Install button back", async () => {
  const d = await drop(
    shelf.url,
    await makeIpa("com.stall.app", "1", { name: "Stall", extra: { "big.bin": randomBytes(32 * 1024 * 1024) } }),
  );
  const port = new URL(shelf.url).port;
  let got = 0;
  const sock = connect(Number(port), "127.0.0.1");
  sock.on("data", (b: Buffer) => {
    got += b.byteLength;
    if (got > 1_000_000) sock.pause(); // a slow phone: the server stays mid-stream
  });
  sock.write(`GET /b/${d.body.build.id}/app.ipa HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nX-Forwarded-For: ${PHONE_IP}\r\n\r\n`);
  await eventually(() => got > 1_000_000, 8000, "first megabyte");
  expect(await cardHtml("com.stall.app")).toContain("Installing…");
  sock.destroy(); // the phone cancels
  await eventually(async () => (await cardHtml("com.stall.app")).includes("s-stopped"), 5000, "stopped");
  const card = await cardHtml("com.stall.app");
  expect(card).toMatch(/Download stopped at \d{1,2}%/);
  expect(card).toContain('<a class="btn" href="itms-services://');
  expect(card).not.toContain("Installing…");
});
