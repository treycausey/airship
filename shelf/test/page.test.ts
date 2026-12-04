// TASTE.md quality bar: the page with 0 and 6 apps, under 30 KB, never showing broken values.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { cleanup, drop, makeIpa, receipt, startTestShelf, type TestShelf } from "./helpers.ts";
import { relTime } from "../src/page.ts";

let shelf: TestShelf;

beforeAll(async () => {
  shelf = await startTestShelf();
});

afterAll(async () => {
  await shelf?.stop();
  cleanup(shelf.dataDir);
});

const page = async () => (await fetch(`${shelf.url}/`)).text();

const clean = (html: string) => {
  for (const bad of ["undefined", "NaN", ">null<", "Invalid Date", "[object Object]"]) {
    expect(html).not.toContain(bad);
  }
};

test("the empty shelf says how a build gets here", async () => {
  const html = await page();
  expect(html).toContain("Nothing on the shelf yet");
  expect(html).toContain("airship drop App.ipa");
  clean(html);
});

test("six apps in every card state stay under 30 KB", async () => {
  const notes = Array.from({ length: 8 }, (_, i) => `- Change number ${i + 1} with a "quoted" word...`).join("\n");
  for (let i = 1; i <= 6; i++) {
    await drop(shelf.url, await makeIpa(`com.page.app${i}`, "1", { name: `App ${i}` }), { notes });
    await drop(shelf.url, await makeIpa(`com.page.app${i}`, "2", { name: `App ${i}` }), { notes, branch: "main" });
  }
  await receipt(shelf.url, { bundle: "com.page.app1", build: "1", device: "p" }); // behind
  await receipt(shelf.url, { bundle: "com.page.app2", build: "2", device: "p" }); // opened
  const html = await page();
  expect(new TextEncoder().encode(html).length).toBeLessThan(30 * 1024);
  clean(html);
  expect(html).toContain("Behind");
  expect(html).toContain("Opened");
  expect(html).toContain("Phone has build 1");
  expect(html).toContain("“quoted”"); // curly quotes in notes
  expect(html).toContain("…");
  expect((html.match(/class="app /g) ?? []).length).toBe(6);
});

test("relative times never render as broken values", () => {
  expect(relTime("not a date")).toBe("");
  expect(relTime(new Date(Date.now() - 12 * 60_000).toISOString())).toBe("12 min ago");
  expect(relTime(new Date(Date.now() + 60_000).toISOString())).toBe("just now");
});
