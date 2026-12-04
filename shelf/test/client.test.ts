// The page's client code against real shelf output, in a DOM (happy-dom): live updates keep
// per-card UI state (open notes, focus), and install progress never moves backwards.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { connect } from "node:net";
import { Window } from "happy-dom";
import { patchCards, renderSummary, SCRIPT, showProgress } from "../src/page.ts";
import { cleanup, drop, eventually, makeIpa, PHONE_IP, receipt, startTestShelf, type TestShelf } from "./helpers.ts";

let shelf: TestShelf;

beforeAll(async () => {
  shelf = await startTestShelf();
});

afterAll(async () => {
  await shelf?.stop();
  cleanup(shelf.dataDir);
});

const notes = Array.from({ length: 8 }, (_, i) => `- Change ${i + 1}`).join("\n");
const fragment = async () => (await fetch(`${shelf.url}/?fragment=1`)).text();

/** A DOM holding the shelf page's <main>, as the browser first renders it. */
const pageDom = async () => {
  const html = await (await fetch(`${shelf.url}/`)).text();
  const win = new Window({ url: shelf.url });
  const main = win.document.createElement("main");
  main.innerHTML = /<main>([\s\S]*)<\/main>/.exec(html)![1]!;
  win.document.body.appendChild(main);
  return { win, main: main as unknown as Element };
};

const cardOf = (main: Element, bundle: string) =>
  Array.from(main.children).find((c) => c.id === bundle) as HTMLElement | undefined;

test("open notes on card A survive an event for card B, and an event for A itself", async () => {
  const a = await drop(shelf.url, await makeIpa("com.client.a", "1", { name: "Alpha" }), { notes });
  await drop(shelf.url, await makeIpa("com.client.b", "1", { name: "Beta" }), { notes });
  expect(a.status).toBe(201);
  const { win, main } = await pageDom();
  const mem = new Map<string, number>();

  const cardA = cardOf(main, "com.client.a")!;
  const details = cardA.querySelector("details")!;
  details.setAttribute("open", "");
  const summary = cardA.querySelector("summary") as HTMLElement;
  summary.focus();
  // Node identity as booleans: a failed toBe on a DOM node prints the whole window.
  expect((win.document.activeElement as unknown) === summary).toBe(true);

  // A receipt for B: the page re-fetches the cards, as the SSE `change` handler does.
  await receipt(shelf.url, { bundle: "com.client.b", build: "1", device: "p" });
  patchCards(main, await fragment(), mem);
  expect(cardOf(main, "com.client.b")!.className).toContain("s-opened");
  expect(cardOf(main, "com.client.a")!.querySelector("details")!.hasAttribute("open")).toBe(true);
  expect(cardOf(main, "com.client.a") === cardA).toBe(true); // unchanged card: same node, not rebuilt
  expect((win.document.activeElement as unknown) === summary).toBe(true);

  // A receipt for A: A's card is rebuilt, but its notes stay open and focus moves with it.
  await receipt(shelf.url, { bundle: "com.client.a", build: "1", device: "p" });
  patchCards(main, await fragment(), mem);
  const newA = cardOf(main, "com.client.a")!;
  expect(newA.className).toContain("s-opened");
  expect(newA.querySelector("details")!.hasAttribute("open")).toBe(true);
  expect((win.document.activeElement as unknown) === newA.querySelector("summary")).toBe(true);
  // Order is the server's (newest drop first), with no duplicates.
  expect(Array.from(main.children).map((c) => c.id).filter((id) => id.startsWith("com.client."))).toEqual([
    "com.client.b",
    "com.client.a",
  ]);
  await win.happyDOM.close();
});

test("a page rendered mid-download starts from the live byte count, not 0", async () => {
  // A phone that has taken part of the IPA and stalled: a raw socket that stops reading, so the
  // server is mid-stream (fetch would buffer the whole body on loopback).
  const big = randomBytes(64 * 1024 * 1024);
  const d = await drop(shelf.url, await makeIpa("com.client.dl", "1", { name: "Dl", extra: { "big.bin": big } }));
  const size: number = d.body.build.size;
  const port = new URL(shelf.url).port;
  let got = 0;
  const sock = connect(Number(port), "127.0.0.1");
  sock.on("data", (b: Buffer) => {
    got += b.byteLength;
    if (got > 1_000_000) sock.pause();
  });
  sock.write(
    `GET /b/${d.body.build.id}/app.ipa HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nX-Forwarded-For: ${PHONE_IP}\r\n\r\n`,
  );
  try {
    await eventually(() => got > 1_000_000, 8000, "first megabyte");
    await Bun.sleep(200);
    const html = await fragment();
    const card = /<article class="app s-installing" id="com\.client\.dl"[^>]*data-bytes="(\d+)"/.exec(html);
    expect(card).not.toBeNull();
    expect(Number(card![1])).toBeGreaterThanOrEqual(256 * 1024);
    expect(Number(card![1])).toBeLessThan(size);
    const chunk = /id="com\.client\.dl"[\s\S]*?<\/article>/.exec(html)![0];
    expect(chunk).not.toContain(">0.0 of ");
  } finally {
    sock.destroy();
  }
});

test("progress is monotone per build: a re-render with fewer bytes does not move it back", () => {
  const win = new Window();
  const main = win.document.createElement("main") as unknown as Element;
  const card = (bytes: number, sig: string) =>
    `<article class="app s-installing" id="com.x" data-id="7" data-sig="${sig}" data-bytes="${bytes}" data-size="10000000"><span class="bytes">${(bytes / 1e6).toFixed(1)} of 10 MB</span><span class="bar"><i style="width:0%"></i></span></article>`;
  const mem = new Map<string, number>();
  patchCards(main, card(0, "a"), mem);
  showProgress(main.querySelector(".app")!, 9_100_000, 10_000_000, mem); // SSE progress: 91%
  expect(main.querySelector(".bytes")!.textContent).toBe("9.1 of 10 MB");
  patchCards(main, card(0, "b"), mem); // a full re-render that read 0 bytes from the database
  expect(main.querySelector(".bytes")!.textContent).toBe("9.1 of 10 MB");
  expect((main.querySelector(".bar i") as HTMLElement).style.width).toBe("91%");
  showProgress(main.querySelector(".app")!, 5_000_000, 10_000_000, mem); // a stale event
  expect(main.querySelector(".bytes")!.textContent).toBe("9.1 of 10 MB");
  void win.happyDOM.close();
});

/** A stand-in EventSource the page's own script wires up; the test fires its handlers. */
class FakeEventSource {
  static last: FakeEventSource | null = null;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  listeners: Record<string, (e: { data: string }) => void> = {};
  constructor(_url: string) {
    FakeEventSource.last = this;
  }
  addEventListener(type: string, fn: (e: { data: string }) => void) {
    this.listeners[type] = fn;
  }
  close() {}
}

/** The whole page in happy-dom, running its real inline script against the real shelf. */
const livePage = async () => {
  const html = await (await fetch(`${shelf.url}/`)).text();
  const win = new Window({ url: `${shelf.url}/` });
  win.document.documentElement.innerHTML = html.replace(/<script>[\s\S]*<\/script>/, "").replace(/^<!doctype html>\s*<html lang="en">|<\/html>\s*$/g, "");
  const w = win as unknown as Record<string, unknown>;
  w.EventSource = FakeEventSource;
  (w.eval as (s: string) => unknown)(SCRIPT);
  return { win, es: FakeEventSource.last!, main: win.document.querySelector("main") as unknown as Element };
};

test("after a reconnect the page refetches: a receipt sent while the stream was down shows", async () => {
  await drop(shelf.url, await makeIpa("com.recon.app", "1", { name: "Recon" }));
  await receipt(shelf.url, { bundle: "com.recon.app", build: "1", device: "p" });
  await drop(shelf.url, await makeIpa("com.recon.app", "2", { name: "Recon" }));
  const { win, es, main } = await livePage();
  expect(cardOf(main, "com.recon.app")!.className).toContain("s-behind");
  expect(main.querySelector("#summary")!.textContent).toContain("1 app on your phone is behind");
  es.onopen!(); // first open: nothing to fetch
  es.onerror!(); // the shelf goes away
  await receipt(shelf.url, { bundle: "com.recon.app", build: "2", device: "p" }); // in the gap: no event
  es.onopen!(); // reconnected
  await eventually(() => cardOf(main, "com.recon.app")!.className.includes("s-opened"), 5000, "card patched");
  expect(win.document.getElementById("live")!.textContent).toBe("Live");
  expect(main.querySelector("#summary")).toBeNull(); // nothing behind any more: the line goes
  await win.happyDOM.close();
});

test("the summary line counts behind apps and behind-main builds, singular for 1", () => {
  const base = {
    id: 1, bundle: "com.s.a", name: "A", version: "1", build: "2", notes: null, createdAt: "2026-12-03T00:00:00Z",
    branch: null, commit: null, hasIcon: false, state: "behind" as const, bytes: 0, size: 1, older: 0,
    installed: "1", behindMain: null, installUrl: "itms-services://x",
  };
  const behind = { ...base };
  const mainOnly = { ...base, id: 2, bundle: "com.s.b", state: "install" as const, installed: null, behindMain: 3 };
  const quiet = { ...base, id: 3, bundle: "com.s.c", state: "opened" as const, installed: null };
  expect(renderSummary([behind, mainOnly, quiet])).toContain(">1 app on your phone is behind · 1 behind main</a>");
  expect(renderSummary([behind, { ...behind, id: 4, bundle: "com.s.d" }])).toContain(">2 apps on your phone are behind</a>");
  expect(renderSummary([mainOnly])).toContain(">1 app behind main</a>");
  expect(renderSummary([behind, mainOnly])).toContain('href="#com.s.a"'); // scrolls to the first behind card
  expect(renderSummary([quiet])).toBe("");
});

test("a focused Install that becomes Install again keeps focus on the card's new control", async () => {
  await drop(shelf.url, await makeIpa("com.focus.app", "1", { name: "Focus" }));
  const { win, main } = await pageDom();
  const btn = cardOf(main, "com.focus.app")!.querySelector("a.btn") as HTMLElement;
  btn.focus();
  await receipt(shelf.url, { bundle: "com.focus.app", build: "1", device: "p" });
  patchCards(main, await fragment(), new Map());
  const card = cardOf(main, "com.focus.app")!;
  expect(card.className).toContain("s-opened");
  const active = win.document.activeElement as unknown as Element;
  expect(active.tagName === "BODY").toBe(false);
  expect(active === card.querySelector("a.again")).toBe(true);
  await win.happyDOM.close();
});

test("the inline script compiles with the client functions embedded", () => {
  expect(() => new Function(SCRIPT)).not.toThrow();
  expect(SCRIPT).toContain("function patchCards(");
  expect(SCRIPT).toContain("function showProgress(");
  expect(SCRIPT).not.toContain("</script");
});
